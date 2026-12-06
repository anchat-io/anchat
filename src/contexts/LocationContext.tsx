/**
 * Location Context
 * Provides geolocation data fetched from GeoJS via the Anyone proxy.
 * Displays the ANONYMIZED location (the Anyone exit node's city/country) in the
 * app header — deliberate: it shows the privacy layer working, never the user's
 * real location. Only fetches when authenticated (proxy requires auth).
 *
 * OPTIMIZATION: Caches location in AsyncStorage with a 30-minute TTL to avoid
 * a ~960ms network fetch on every cold start. Shows cached location instantly,
 * then refreshes in background.
 */

import React, {
  createContext,
  useContext,
  useState,
  useEffect,
  useCallback,
  useRef,
  ReactNode,
} from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { GEOJS_NO_LOCATION, parseGeoJs } from "@/shared/geoJs";
import { ProxyResponseInvalidError, proxyFetchJson } from "@/shared/proxyClient";
import { authStore } from "@/state/stores/authStore";
import { getConnectionLayer } from "@/infrastructure/sync/connection";
import { isJwtExpired } from "@/auth/jwt";
import { useAuthUser } from "@/shared/hooks/useAuthUser";
import { useDeviceServing } from "@/providers/useDeviceServing";

const LOCATION_CACHE_KEY = "@anchat:cache:location";
const LOCATION_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes

interface LocationData {
  city?: string;
  region?: string;
  country?: string;
  country_name?: string;
  latitude?: number;
  longitude?: number;
  ip?: string;
  org?: string;
}

interface CachedLocation {
  data: LocationData;
  timestamp: number;
}

interface LocationContextType {
  location: LocationData | null;
  loading: boolean;
  error: string | null;
  locationText: string;
  refresh: () => Promise<void>;
}

const LocationContext = createContext<LocationContextType | undefined>(undefined);

// Retry backoff for a failed location fetch. The fetch goes through the gateway
// proxy, so it fails whenever the connection is down (e.g. during WS reconnect).
// We NEVER substitute a fake/hardcoded location — we keep the last real value
// (or null) and keep retrying until the real one resolves.
const LOCATION_RETRY_BACKOFF_MS = [5_000, 10_000, 20_000, 30_000];

async function loadCachedLocation(): Promise<LocationData | null> {
  try {
    const raw = await AsyncStorage.getItem(LOCATION_CACHE_KEY);
    if (!raw) return null;
    const cached: CachedLocation = JSON.parse(raw);
    if (Date.now() - cached.timestamp > LOCATION_CACHE_TTL_MS) return null;
    // A location names its country: an entry without one is the empty
    // answer an earlier build held as a place, never a location.
    if (typeof cached.data?.country !== "string" || cached.data.country === "") return null;
    return cached.data;
  } catch {
    return null;
  }
}

async function saveCachedLocation(data: LocationData): Promise<void> {
  try {
    const cached: CachedLocation = { data, timestamp: Date.now() };
    await AsyncStorage.setItem(LOCATION_CACHE_KEY, JSON.stringify(cached));
  } catch {
    // Non-critical
  }
}

interface LocationProviderProps {
  children: ReactNode;
}

export function LocationProvider({ children }: LocationProviderProps) {
  // The lookup goes through the gateway's proxy, which serves a device that
  // serves its account and nobody else: a phone waiting for approval was
  // refused it every 5-30 s behind the approval cover, and a retry armed
  // before a sign-out fired after it with no session at all. Nothing of the account runs behind the cover.
  const { userId } = useAuthUser();
  const serving = useDeviceServing(userId || undefined);
  const servingRef = useRef(serving);
  servingRef.current = serving;
  const [location, setLocation] = useState<LocationData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Track whether we ever fetched a real location (survives stale closures)
  const hasRealLocationRef = useRef(false);
  // Background retry state — survives across renders.
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryAttemptRef = useRef(0);
  // Stable self-reference so the retry timer always calls the latest fetcher
  // without re-creating it (avoids a self-referential useCallback).
  const fetchLocationRef = useRef<() => void>(() => {});

  const clearRetry = useCallback(() => {
    if (retryTimerRef.current) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  }, []);

  const fetchLocation = useCallback(async () => {
    try {
      setLoading(true);
      setError(null);

      const startTime = performance.now();
      // GeoJS for IP geolocation (free, no API key, no hard rate limits) via the
      // Anyone proxy. Replaces ipapi.co, whose free per-IP quota is consumed
      // collectively by everything exiting the same Anyone node → persistent
      // HTTP 429s (observed live). Geolocating the EXIT node is the
      // intended behavior here — the header shows the anonymized location, not
      // the user's real one (deliberate product decision).
      // The answer is a third party's claim: validated before anything reads it.
      const geo = await proxyFetchJson("https://get.geojs.io/v1/ip/geo.json", parseGeoJs);
      // Map to the LocationData shape (ipapi semantics: country = ISO code,
      // country_name = full name) so consumers/cache stay untouched.
      const data: LocationData = {
        city: geo.city,
        region: geo.region,
        country: geo.country_code,
        country_name: geo.country,
        latitude: geo.latitude,
        longitude: geo.longitude,
        ip: geo.ip,
        org: geo.organization_name,
      };
      const fetchTime = performance.now() - startTime;

      setLocation(data);
      hasRealLocationRef.current = true;
      retryAttemptRef.current = 0;
      clearRetry();
      saveCachedLocation(data); // Fire and forget
      // City and country only — NOT the whole `data`.
      //
      // The IP in that object is the EXIT NODE's, not the user's: traffic
      // leaves through it, so this lookup resolves the node. A device log shows
      // it jumping between countries within minutes, with `org` naming hosting
      // providers rather than consumer ISPs. So this does not disclose where
      // anyone lives — the concern is narrower and worth stating precisely:
      // over time the pairing of a session with a specific exit node and
      // provider is linkable infrastructure metadata, the same category as the
      // TURN rungs in the call log, and it is not what this line is
      // read for.
      //
      // What is left is exactly that: whether the lookup resolved, how long it
      // took, and roughly where it landed. The cached-hit log below has always
      // printed this much, so the file already agreed with itself in one branch
      // and not the other.
      console.log(
        `[LocationContext] ⏱️ Location fetched in ${fetchTime.toFixed(2)}ms:`,
        data.city,
        data.country_name,
        data.country,
      );
    } catch (err) {
      // Location fetch failed (typically the gateway proxy is unreachable while
      // the WS is reconnecting). NO fake/hardcoded fallback — keep the last real
      // location (or null) and retry with backoff until the real one resolves.
      // GeoJS answering that it has no location for this exit is its own fact, said by
      // name: not a location, and not a lookup that failed to arrive.
      const noLocation =
        err instanceof ProxyResponseInvalidError && err.refusal === GEOJS_NO_LOCATION;
      const errorMsg = noLocation
        ? GEOJS_NO_LOCATION
        : err instanceof Error
          ? err.message
          : "Failed to fetch location";
      setError(errorMsg);
      // Stopped serving while this lookup was on the wire: nothing to retry
      // for. Serving again runs the lookup afresh.
      if (!servingRef.current) return;

      const idx = Math.min(retryAttemptRef.current, LOCATION_RETRY_BACKOFF_MS.length - 1);
      const delay = LOCATION_RETRY_BACKOFF_MS[idx];
      retryAttemptRef.current += 1;
      clearRetry();
      retryTimerRef.current = setTimeout(() => {
        retryTimerRef.current = null;
        fetchLocationRef.current();
      }, delay);
      console.warn(
        noLocation
          ? `[LocationContext] GeoJS named no location for this exit. Retrying in ${delay}ms.`
          : `[LocationContext] Location fetch failed: ${errorMsg}. Retrying in ${delay}ms (no fake fallback).`,
      );
    } finally {
      setLoading(false);
    }
  }, [clearRetry]);

  // Keep the ref pointing at the latest fetcher for the retry timer.
  useEffect(() => {
    fetchLocationRef.current = fetchLocation;
  }, [fetchLocation]);

  // Fetch location only when a REAL, unexpired user JWT is resident — NOT on
  // authStore.status. The geo fetch goes through /v1/proxy/anon, which requires
  // a logged-in user JWT; authStore flips to "authenticated"
  // from PERSISTED state BEFORE the JWT is wired into the SDK, so gating on it
  // fires a doomed pre-JWT proxy call that 401-retries every 5s.
  // getConnectionLayer().getJwt() returns the real JWT (never the api-key
  // fallback). We re-evaluate on two triggers: authStore changes (login/logout)
  // and JwtSessionManager's "refresh_succeeded" — the event the SDK actually
  // emits when a fresh JWT lands (a token refresh does NOT change
  // authStore.status, and ConnectionLayer's "auth:jwt_changed" is never emitted
  // in production, so relying on it alone would miss the refresh self-heal).
  useEffect(() => {
    const conn = getConnectionLayer();
    let jwtUnsub: (() => void) | null = null;
    let cancelled = false;

    const evaluate = async () => {
      if (!serving) {
        clearRetry();
        setLoading(false);
        return;
      }
      const jwt = conn.getJwt();
      if (!jwt || isJwtExpired(jwt)) {
        // No usable user JWT yet (pre-JWT boot window, expired-pending-refresh,
        // or logged out). Don't fire a doomed proxy call — "refresh_succeeded"
        // (or an authStore change) re-runs this the moment a fresh JWT lands.
        // Keep the last real location (or null); never fake one.
        clearRetry();
        setLoading(false);
        return;
      }

      // Try cache first for instant display.
      const cached = await loadCachedLocation();
      if (cached) {
        console.log(
          "[LocationContext] ✅ Using cached location:",
          cached.city,
          cached.country_name,
        );
        setLocation(cached);
        hasRealLocationRef.current = true;
        setLoading(false);
        // Refresh in background (don't block UI).
        fetchLocation();
        return;
      }

      // No cache — fetch from network.
      fetchLocation();
    };

    // authStore covers login/logout status transitions; refresh_succeeded covers
    // a fresh JWT landing WITHOUT an authStore change (token refresh, or a warm
    // boot where the JWT isn't resident yet when status flips). Mirrors the
    // JWT-landing subscription in useDeviceRegistration / useOramaPushRegistration
    // / WsRpcClient; dynamic import matches their pattern and avoids an init-order
    // cycle on the auth singleton.
    const unsubscribe = authStore.subscribe(() => evaluate());
    void (async () => {
      const { getJwtSessionManager } = await import("@/infrastructure/auth");
      if (cancelled) return;
      const mgr = getJwtSessionManager();
      mgr.on("refresh_succeeded", evaluate);
      jwtUnsub = () => mgr.off("refresh_succeeded", evaluate);
    })();
    evaluate(); // initial

    return () => {
      cancelled = true;
      unsubscribe();
      jwtUnsub?.();
      clearRetry();
    };
  }, [fetchLocation, clearRetry, serving]);

  // Generate location text for display. Only ever surface a REAL location.
  // Until we have one, show a neutral "resolving" state — never a fake or
  // misleading place (we keep retrying in the background until the real one
  // arrives, so this self-resolves).
  const locationText = (() => {
    if (location) {
      const parts: string[] = [];
      if (location.city) {
        parts.push(location.city);
      } else if (location.region) {
        // GeoJS omits `city` for some (coarse) exit-node IPs but still returns
        // the region/state — surface that instead of dropping straight to
        // country-only. For fully coarse anycast IPs (no city AND no region)
        // only the country shows; we never fabricate a city.
        parts.push(location.region);
      }
      if (location.country_name) {
        parts.push(location.country_name);
      } else if (location.country) {
        parts.push(location.country);
      }
      if (parts.length > 0) {
        return parts.join(" • ");
      }
    }
    return "Fetching location...";
  })();

  const value: LocationContextType = {
    location,
    loading,
    error,
    locationText,
    refresh: fetchLocation,
  };

  return <LocationContext.Provider value={value}>{children}</LocationContext.Provider>;
}

export function useLocationContext(): LocationContextType {
  const context = useContext(LocationContext);
  if (context === undefined) {
    throw new Error("useLocationContext must be used within a LocationProvider");
  }
  return context;
}
