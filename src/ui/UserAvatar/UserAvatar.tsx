/**
 * UserAvatar Component
 * Theme-aware avatar with gradient background
 * Migrated and refactored from anchat-ios
 */

import { useTheme } from "@/ui/theme";
import {
  cacheAvatarFromDataUri,
  getCachedAvatarUri,
  clearCachedAvatar,
} from "@/shared/avatarCache";
import { proxyFetchImage } from "@/shared/proxyClient";
import { openAccountFileOrMiss } from "@/shared/foreignAccountPath";
import { activeMediaAccount } from "@/shared/mediaPaths";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { getJwtSessionManager } from "@/infrastructure/auth";
import { useStorageReadyGate } from "@/shared/hooks/useStorageReadyGate";
import { Text, View } from "react-native";
import { Spinner } from "@/ui/motion";
// expo-image keeps the decoded bitmap in memory keyed by URI. On a second
// mount with the same source, the image is displayed from the in-memory
// bitmap cache with no re-decode and no iOS cross-fade — eliminating the
// "avatars reload when I exit + re-enter the chat" flicker. RN's bundled
// Image lacks both behaviors (cache is fileURL-level only, fade-in is
// hard-coded on iOS).
import { Image } from "expo-image";
import { LinearGradient } from "expo-linear-gradient";
import { SealedImage } from "@/ui/SealedImage";
import { hasStorageReadSession } from "@/data/attachments/storageAuth";
import { authStore } from "@/state/stores/authStore";
import { AvatarSize, createStyles } from "./UserAvatar.styles";
import {
  avatarDrawn,
  gatewayRetryDelayMs,
  outcomeOfFailure,
  rearmsOnAuthStatus,
  keyHeldSinceLoad,
  rearmsOnMediaKey,
  retryOnConnection,
  SETTLED_VIEW,
  startOfLoad,
  viewAfter,
  waitsForMediaKey,
  type AvatarFetchOutcome,
  type AvatarLoadView,
  type FailureCause,
} from "./avatarFetchOutcome";
import {
  connectionStateNow,
  inFlightAvatarFetches,
  loadUserAvatarFile,
  registerInFlightAvatarFetch,
  resolveAvatarCacheKey,
  sessionAvatarUri,
  sessionAvatarUriCache,
  useHeldAvatarFile,
  userAvatarCacheKey,
  withAvatarFetchSlot,
} from "./avatarFetch";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";
import { IconSymbol } from "@/ui";
import { logger } from "@/infrastructure/logger";
import { mediaKeyHeldEpoch, onMediaKeyHeld } from "@/shared/plainMedia";

interface UserAvatarProps {
  /**
   * The name to SHOW: a person's display name, or a group/room name. Drives the
   * initials placeholder. Pass `display_name || username` for users — never the
   * username alone. Deliberately NOT called `username`: that name led
   * every caller to pass the handle instead of the name.
   */
  displayName?: string;
  avatarUrl?: string | null;
  size?: AvatarSize;
  /** Avatar shape variant - 'circular' (default) or 'rounded' (10px border radius) */
  variant?: "circular" | "rounded";
  showBadge?: boolean;
  badgeColor?: string;
  /** Show muted badge icon in top-right corner */
  showMutedBadge?: boolean;
  /**
   * Two distinct meanings, which is why the placeholder colour does NOT read this
   * blindly (see `colorSeed`):
   * - person avatars: the subject's own user id — also the stable colour seed.
   * - group/room avatars: the CURRENT user, i.e. decrypt context — whose keys
   *   derive the conversation key for the encrypted download. NOT the subject.
   * Also part of the avatar cache key.
   */
  userId?: string;
  // For encrypted group avatars
  conversationId?: string;
  encryptionKey?: string;
  /** For user profile avatars - uses raw key decryption (no conversation key) */
  isUserAvatar?: boolean;
  /**
   * For group/room avatars, which are intentionally uploaded as plaintext IPFS
   * bytes (see GroupProfileScreen.tsx:895 — "Group avatars are uploaded as
   * plaintext IPFS bytes"). When set, a bare IPFS CID with no encryption_key
   * is allowed to plain-fetch through the proxy instead of being refused as
   * "encrypted-without-context". User avatars stay encrypted —
   * only callers that render group/room conversation avatars should set this.
   */
  isGroupAvatar?: boolean;
  /**
   * The phone's own copy of an avatar the person just chose and that is not uploaded yet
   * (`pendingAvatarCopyPathFor`). Drawn at once, in place of the avatar the
   * profile holds: nothing is fetched and `avatarUrl` is not read while it is set.
   */
  pendingFileUri?: string | null;
  /**
   * Draws the picture as a profile's cover (`ProfileCoverHero`): square, blurred
   * (`BACKDROP_BLUR`), no badge, and with no picture a gradient of the placeholder's
   * colours with no initials. Fetched and decrypted exactly as the avatar is.
   */
  backdrop?: boolean;
}

/** The blur of a backdrop picture (expo-image `blurRadius`). */
export const BACKDROP_BLUR = 40;

function UserAvatarInner({
  displayName,
  avatarUrl: heldAvatarUrl,
  size = "large",
  variant = "circular",
  showBadge = false,
  badgeColor,
  showMutedBadge = false,
  userId,
  conversationId,
  encryptionKey,
  isUserAvatar = false,
  isGroupAvatar = false,
  pendingFileUri = null,
  backdrop = false,
}: UserAvatarProps) {
  // A pending avatar is drawn from its file: the avatar the profile holds is not asked for.
  const avatarUrl = pendingFileUri ? null : heldAvatarUrl;
  const { theme } = useTheme();
  const styles = useMemo(() => createStyles(theme, size, variant), [theme, size, variant]);
  // A backdrop is square and blurred; everything else about the picture is the avatar's.
  const flat = backdrop ? { borderRadius: 0 } : null;
  const blurRadius = backdrop ? BACKDROP_BLUR : undefined;

  // localImage is updated by the async fetch path (cache miss → download).
  // KEYED to the cacheKey it came from: when avatarUrl/encryptionKey/isUserAvatar
  // change (e.g. own-profile avatar switches custom→NFT), a stale image from the
  // PREVIOUS key must NOT be rendered. effectiveLocalUri trusts this state only
  // when its stored key === the current cacheKey; otherwise it falls back to the
  // session map (which IS keyed) — preserving the no-flash cache-hit path while
  // fixing the "thumbnail stuck on the previous avatar" bug (the fast-path skip
  // near the effect's top returns early without re-setting state when the new URL
  // is already session-cached, so an UNKEYED state would strand the old image).
  const [localImage, setLocalImage] = useState<{ key: string; uri: string } | null>(null);
  const [imageLoading, setImageLoading] = useState(false);
  const [imageError, setImageError] = useState(false);
  // No session to download with: initials, no spinner, no timed retry.
  // A different fact from `imageError` — see avatarFetchOutcome.ts.
  const [awaitingSession, setAwaitingSession] = useState(false);
  // WHY the download failed (connection down / gateway / other): decides which
  // trigger tries it again. null for an error that is not a download's.
  const [failureCause, setFailureCause] = useState<FailureCause | null>(null);
  const [retryCount, setRetryCount] = useState(0);
  const MAX_RETRIES = 2;

  // The file to draw: the state when an async resolve of THIS component set it for the current
  // key, otherwise the session map's entry for the current key — SUBSCRIBED:
  // a file another load lands for this avatar (the same contact drawn elsewhere, a load of this
  // component cancelled by its next props after the download stored the file) re-renders this
  // view, and only views of that avatar. The map read used to sit in a `useMemo` keyed to the
  // props, which a file landing later never moved: the avatar kept its placeholder until a
  // remount. On props that arrive late the first render already reads the held file (no flash).
  const mediaAccount = activeMediaAccount();
  const cacheKey =
    avatarUrl && typeof avatarUrl === "string"
      ? resolveAvatarCacheKey(avatarUrl, userId, conversationId, encryptionKey, isUserAvatar)
      : null;
  const heldFile = useHeldAvatarFile(cacheKey);
  // Trust the async-resolved state ONLY when it belongs to the CURRENT cacheKey (a stale image
  // of the previous avatar is never drawn). It holds a file resolved under the account that was
  // open then; a component that outlives an account switch keeps it, so it is asked the same
  // question as the map's. `mediaAccount` is a dependency so a switch re-asks.
  const effectiveLocalUri = useMemo(() => {
    if (cacheKey === null) return null;
    if (localImage && localImage.key === cacheKey) {
      return openAccountFileOrMiss("UserAvatar.localImage", localImage.uri);
    }
    return heldFile;
  }, [cacheKey, localImage, heldFile, mediaAccount]);

  // Reset retry counts when avatar URL changes
  const [connectRetry, setConnectRetry] = useState(0);
  // Timed retries spent on a download the gateway failed (see below). The
  // budget is a ref and the trigger a counter: resetting the budget (a new
  // avatar, a transition, a file on screen) must not re-run the download effect,
  // which with a retry already counted would clear a file just fetched.
  const gatewayAttemptRef = useRef(0);
  const [gatewayTick, setGatewayTick] = useState(0);
  useEffect(() => {
    setRetryCount(0);
    setConnectRetry(0);
    gatewayAttemptRef.current = 0;
  }, [avatarUrl]);
  // A file on screen ends the run of failures: the next one starts a fresh budget.
  useEffect(() => {
    if (effectiveLocalUri) gatewayAttemptRef.current = 0;
  }, [effectiveLocalUri]);

  // Two failures, two triggers. A download that failed because the
  // CONNECTION was down is tried again when the connection is established again:
  // the rpc client turning `connected`, once per transition, the same fact the
  // trial claim waits for. A download the GATEWAY failed while the connection was
  // up (a 504 on a cold CID) changes nothing to wait for, so it gets a
  // short fixed backoff (GATEWAY_RETRY_DELAYS_MS, three attempts) and then waits
  // for the next transition like any other failure. The cause is decided once,
  // from the download's own error and the connection at the moment it failed
  // (`classifyFailure`), never guessed here. Offline never arms a timer.
  //
  // Only for `imageError`, which a download that FAILED sets and a download that
  // had no session to present does not (`awaitingSession`): a
  // connection cannot sign anyone in, that avatar waits for its session below.
  // Both retries go through the download effect, so the in-flight dedupe and the
  // admission cap apply to them as to any download. `connectRetry` and
  // `gatewayTick` are counters of their own, apart from `retryCount`, so they
  // do not spend the render path's budget for a bad cached file (which clears the
  // file first). A transition gives the backoff a fresh budget.
  //
  // With no infra (the account picker, a torn-down account) there is no
  // connection to watch.
  const infra = useInfra();
  const failureViewRef = useRef({ imageError, awaitingSession, cause: failureCause });
  failureViewRef.current = { imageError, awaitingSession, cause: failureCause };
  useEffect(() => {
    if (!avatarUrl || !infra) return;
    return retryOnConnection(
      infra.rpc,
      () => failureViewRef.current,
      () => {
        gatewayAttemptRef.current = 0;
        setConnectRetry(n => n + 1);
      },
    );
  }, [avatarUrl, infra]);
  useEffect(() => {
    if (!avatarUrl) return;
    const delay = gatewayRetryDelayMs(
      { imageError, awaitingSession, cause: failureCause },
      gatewayAttemptRef.current,
    );
    if (delay === null) return;
    const timer = setTimeout(() => {
      gatewayAttemptRef.current += 1;
      setGatewayTick(n => n + 1);
    }, delay);
    return () => clearTimeout(timer);
  }, [imageError, awaitingSession, failureCause, gatewayTick, avatarUrl]);

  // Re-attempt a failed avatar download once the user's JWT becomes available.
  // Storage READS require a real user JWT (scoped-key split):
  // an avatar fetched during a pre-JWT window (wallet locked / mid account-
  // switch on the account picker) 401s and lands on the initials fallback. The
  // download effect's deps carry no auth signal, so without this it never
  // re-runs when the wallet unlocks and a JWT is minted. JwtSessionManager
  // emits `refresh_succeeded` on every mint — re-trigger ONLY when we're
  // currently on the error fallback (a bump would otherwise needlessly clear a
  // good cache and re-download an already-rendered avatar). This is also the ONLY
  // thing an avatar that is `awaitingSession` waits for. Read the
  // state via a ref so this subscribes once, not on every error toggle.
  const retryOnSessionRef = useRef(imageError || awaitingSession);
  retryOnSessionRef.current = imageError || awaitingSession;
  const awaitingSessionRef = useRef(awaitingSession);
  awaitingSessionRef.current = awaitingSession;

  // The session an avatar is waiting for can also simply APPEAR: the auth status
  // turning `authenticated`. Neither the JWT mint nor the storage-ready
  // epoch is guaranteed to fire for it on a screen that stays mounted.
  useEffect(() => {
    if (!avatarUrl) return;
    let previous = authStore.getState().status;
    const unsubscribe = authStore.subscribe(state => {
      const rearm = rearmsOnAuthStatus(previous, state.status, awaitingSessionRef.current);
      previous = state.status;
      if (rearm) setRetryCount(c => c + 1);
    });
    return () => {
      unsubscribe();
    };
  }, [avatarUrl]);
  useEffect(() => {
    if (!avatarUrl) return;
    let mgr: ReturnType<typeof getJwtSessionManager>;
    try {
      mgr = getJwtSessionManager();
    } catch {
      return;
    }
    const onJwtReady = () => {
      if (retryOnSessionRef.current) setRetryCount(c => c + 1);
    };
    mgr.on("refresh_succeeded", onJwtReady);
    return () => {
      mgr.off("refresh_succeeded", onJwtReady);
    };
  }, [avatarUrl]);

  // The sibling to the JWT-ready retry above. A download can also fail
  // because the SDK CLIENT isn't up yet (getClient() throws pre-init) — e.g. a
  // cold-start-from-push renders avatars before ConnectionLayer.initialize()
  // completes. readyEpoch bumps on each transition into ready (first init + every
  // reconnect); re-attempt ONLY when we're currently on the error fallback, so a
  // good cache is never needlessly cleared.
  const { readyEpoch } = useStorageReadyGate();
  useEffect(() => {
    if (readyEpoch > 0 && retryOnSessionRef.current) setRetryCount(c => c + 1);
  }, [readyEpoch]);

  // A load that ended on the LOCK (the account's media key not held: the cache cannot be read
  // yet) loads again when the key is held, the unlock. Its own counter, apart from
  // `retryCount`: that one clears the sealed cache first, and a good cache must not be cleared
  // because the phone was locked when the list mounted.
  const [awaitingKey, setAwaitingKey] = useState(false);
  const [keyRetry, setKeyRetry] = useState(0);
  const awaitingKeyRef = useRef(awaitingKey);
  awaitingKeyRef.current = awaitingKey;
  useEffect(() => {
    if (!avatarUrl) return;
    return onMediaKeyHeld(() => {
      // MUTATION: routed through retryCount — the unlock clears a good cache and downloads it.
      if (rearmsOnMediaKey(awaitingKeyRef.current)) setKeyRetry(n => n + 1);
    });
  }, [avatarUrl]);

  // Initials come from the DISPLAY name, never the username. The prop
  // used to be called `username`, and callers dutifully passed one — so "Μαρία
  // Παπαδοπούλου" with the handle maria_p_1990 rendered "MA" instead of "ΜΠ"
  // across search, profile and chat. The name change is the fix: the prop now
  // states what it is for, so a caller cannot reach for the wrong field.
  const initials = useMemo(() => {
    if (!displayName) return "?";
    const parts = displayName.trim().split(" ");
    if (parts.length >= 2) {
      return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
    }
    return displayName.substring(0, 2).toUpperCase();
  }, [displayName]);

  // Placeholder colour is seeded from the avatar's SUBJECT.
  //
  // For a person that is `userId`: the colour is how people recognise each other
  // in a list, so it must be stable, and a display name is not (rename yourself
  // and your colour changed under everyone). userId is immutable.
  //
  // For a group/room it MUST be the name, because `userId` there is NOT the
  // subject — those callers pass the CURRENT user, whose keys derive the
  // conversation key for the encrypted-avatar download (see the branch below and
  // ChatListItem / ChatHeader / GroupProfileScreen, which all pass `userId ||
  // undefined` for groups). Seeding a group's colour from it gave every group row
  // in the chat list the same colour — the viewer's own — while the pinned orb,
  // which passes no userId for groups, kept a distinct colour per group. Same
  // group, two colours, depending on pinned state.
  const colorSeed = isGroupAvatar ? displayName : userId || displayName;
  const gradientColors = useMemo(() => {
    if (!colorSeed) return ["#6366F1", "#8B5CF6"];

    let hash = 0;
    for (let i = 0; i < colorSeed.length; i++) {
      hash = colorSeed.charCodeAt(i) + ((hash << 5) - hash);
    }

    const hue = Math.abs(hash % 360);
    return [`hsl(${hue}, 70%, 60%)`, `hsl(${(hue + 30) % 360}, 70%, 50%)`];
  }, [colorSeed]);

  // Check if URL is external (should be proxied) or IPFS
  const isExternalUrl = (url: string): boolean => {
    if (typeof url !== "string") {
      return false;
    }
    return (
      url.startsWith("http://") ||
      url.startsWith("https://") ||
      url.startsWith("ipfs://") ||
      // Handle IPFS CIDs (v0 and v1)
      /^(Qm[1-9A-HJ-NP-Za-km-z]{44,}|ba[A-Za-z2-7]{57,}|f[0-9a-f]{50,})$/.test(url)
    );
  };

  // Fetch and cache external images
  // Deferred for encrypted avatars to prevent UI blocking when entering a chat
  useEffect(() => {
    // The whole view at once, so no state of an earlier load outlives the load that set it.
    const applyView = (view: AvatarLoadView) => {
      setAwaitingKey(false);
      setImageLoading(view.imageLoading);
      setImageError(view.imageError);
      setAwaitingSession(view.awaitingSession);
      setFailureCause(view.cause);
    };
    if (!avatarUrl || typeof avatarUrl === "number") {
      applyView(SETTLED_VIEW);
      return;
    }

    // FAST PATH: if the session map already has this cacheKey, the render
    // path's `effectiveLocalUri` useMemo already returned the cached URI
    // synchronously — there is nothing for the async disk lookup to do
    // except confirm. Skip it entirely to avoid the wasted round-trip
    // (and the visual "still loading" delay it would cause for repeat
    // viewers of the same avatar). It still settles the view: the file it
    // found may be the one a load this run replaced (cancelled with its
    // spinner up) had just stored (`startOfLoad`).
    const fileHeld =
      retryCount === 0 &&
      sessionAvatarUri(
        resolveAvatarCacheKey(avatarUrl, userId, conversationId, encryptionKey, isUserAvatar),
      ) !== null;
    const start = startOfLoad(fileHeld);
    applyView(start.view);
    if (!start.fetch) return;

    let cancelled = false;
    // Don't preemptively flip imageLoading=true here. On a cache hit
    // (the steady-state hot path), getCachedAvatarUri resolves in <5ms;
    // showing an ActivityIndicator for that microsecond window causes
    // the "tiny loader flashes on every reaction-popup open" UX bug. We only flip imageLoading=true inside the slow
    // path (after cache miss), so cache hits stream straight to the
    // initials placeholder (one frame) → final image, with no loader.

    // The file is on disk: show it, over whatever the run left (the 15 s
    // timeout's error included: the download it gave up on did land).
    const showFile = (key: string, uri: string) => {
      setLocalImage({ key, uri });
      applyView(SETTLED_VIEW);
    };

    // The cache could not be read because the phone is locked: the initials, no error to
    // retry, and the next load when the media key is held. A key held while this load was
    // refused (the unlock lands between the refusal and the wait being drawn, which the
    // listener cannot see yet) is caught here by the epoch the load started at: it loads again
    // at once instead of waiting for an unlock that already happened.
    const keyAtLoad = mediaKeyHeldEpoch();
    const waitForKey = () => {
      if (cancelled) return;
      logger.info("avatar.load_waits_unlock", { reason: "media.locked" });
      setImageError(false);
      setImageLoading(false);
      // MUTATION: the epoch not compared — an unlock during the refusal leaves the initials.
      if (keyHeldSinceLoad(keyAtLoad, mediaKeyHeldEpoch())) {
        setKeyRetry(n => n + 1);
        return;
      }
      awaitingKeyRef.current = true;
      setAwaitingKey(true);
    };

    // A download that did not produce a file: record WHICH kind it was (failed
    // vs no session) and drop the spinner. Returns the file's URI when it did.
    const uriOrSettle = (outcome: AvatarFetchOutcome): string | null => {
      if (outcome.kind === "ready") return outcome.uri;
      const view = viewAfter(outcome);
      setImageError(view.imageError);
      setAwaitingSession(view.awaitingSession);
      setFailureCause(view.cause);
      setImageLoading(false);
      return null;
    };

    // The account this load is FOR. Every write after an await goes to its map
    // (`setIn` stores nothing once another account is open).
    const account = activeMediaAccount();
    const loadAvatar = async () => {
      try {
        // Handle encrypted user profile avatars (raw key, no conversation key)
        if (isUserAvatar && encryptionKey && avatarUrl) {
          try {
            // Check if already cached
            const cacheKey = userAvatarCacheKey(userId, avatarUrl);

            // Always clear external URL cache that might have corrupted encrypted data
            // (This happens if we loaded before encryption info was available)
            await clearCachedAvatar(avatarUrl);

            // Clear our own encrypted cache on retry
            if (retryCount > 0) {
              console.log(
                "[UserAvatar] Retry attempt",
                retryCount,
                "- clearing stale encrypted user avatar cache",
              );
              await clearCachedAvatar(cacheKey);
              sessionAvatarUriCache.deleteIn(account, cacheKey);
            }

            const cachedUri = await getCachedAvatarUri(cacheKey);
            if (cachedUri) {
              // Only update component state if we're still mounted.
              // Previously this was a single `if (cachedUri && !cancelled)`
              // which DROPPED the cache hit on cancellation and fell
              // through to start a fresh download — that's why the log
              // showed re-downloads on every chat re-enter even though
              // the avatar was already on disk.
              if (!cancelled) {
                // Cache hit is authoritative — populate the session map so a
                // later mount with the same cacheKey can read it synchronously
                // from useState's lazy initializer. Only while this load is
                // current, and only into the account it was for.
                sessionAvatarUriCache.setIn(account, cacheKey, cachedUri);
                showFile(cacheKey, cachedUri);
              }
              return;
            }

            // Cache miss. Thundering-herd dedup: if a sibling instance is
            // already fetching this exact cacheKey, await their result
            // instead of starting a parallel download. The first caller
            // through this branch owns the inFlight slot; everyone else
            // arrives here, sees the existing promise, and awaits it.
            //
            // With nobody signed in (the account picker) there is nothing to
            // download WITH: show what the device holds (the cache check above
            // came up empty, so the initials) and start nothing.
            if (!hasStorageReadSession()) {
              if (!cancelled) {
                setAwaitingSession(true);
                setImageLoading(false);
              }
              return;
            }
            if (!cancelled) setImageLoading(true);
            // The one download path of a user's avatar, shared with the
            // full-screen viewer (avatarFetch.ts): it joins a download already
            // running for this file and holds the admission cap.
            const result = await loadUserAvatarFile(avatarUrl, encryptionKey, userId);
            if (cancelled) return;
            const localUri = uriOrSettle(result);
            if (!localUri) return;

            showFile(cacheKey, localUri);
            return;
          } catch (error) {
            if (waitsForMediaKey(error)) {
              waitForKey();
              return;
            }
            console.warn("[UserAvatar] Failed to load user avatar:", error);
            if (!cancelled) {
              setImageError(true);
              setImageLoading(false);
            }
            return;
          }
        }

        // Handle encrypted group avatars
        if (encryptionKey && conversationId && userId) {
          try {
            // Check if already cached (fast path, no deferral needed)
            const cacheKey = `avatar_${conversationId}_${avatarUrl}`;

            // Always clear external URL cache that might have corrupted encrypted data
            // (This happens if we loaded before encryption info was available)
            await clearCachedAvatar(avatarUrl);

            // Clear our own encrypted cache on retry
            if (retryCount > 0) {
              console.log(
                "[UserAvatar] Retry attempt",
                retryCount,
                "- clearing stale group avatar cache",
              );
              await clearCachedAvatar(cacheKey);
              sessionAvatarUriCache.deleteIn(account, cacheKey);
            }

            const cachedUri = await getCachedAvatarUri(cacheKey);
            if (cachedUri) {
              if (!cancelled) {
                sessionAvatarUriCache.setIn(account, cacheKey, cachedUri);
                showFile(cacheKey, cachedUri);
              }
              return;
            }

            // Cache miss. Same thundering-herd dedup as the user-avatar
            // branch: if a sibling instance is already fetching this same
            // cacheKey, await their promise instead of starting a parallel
            // download + decrypt.
            if (!cancelled) setImageLoading(true);
            const existingGroup = inFlightAvatarFetches.get(cacheKey);
            let groupLocalUri: string | null;
            if (existingGroup) {
              const result = await existingGroup;
              if (cancelled) return;
              groupLocalUri = uriOrSettle(result);
            } else {
              const fetchPromise = withAvatarFetchSlot(async (): Promise<AvatarFetchOutcome> => {
                try {
                  // A CONVERSATION-ENCRYPTED AVATAR IS A v1 ROW AND CANNOT BE
                  // OPENED ANY MORE. It was sealed with the shared group key,
                  // which no longer exists — and it never had an
                  // `avatar_key_version` to route by either, so even under v1
                  // one rotation made it a guess. A group avatar is uploaded as
                  // a plain CID today (`uploadPublicImage`), so nothing writes
                  // this shape; only rows from before do.
                  //
                  // Failing here renders the initials fallback, which is the
                  // truthful outcome: there is an avatar and this device has no
                  // way to see it.
                  throw new Error("conversation-encrypted avatar (v1) can no longer be opened");
                } catch (error) {
                  console.warn("[UserAvatar] Failed to load encrypted avatar:", error);
                  return outcomeOfFailure(error, connectionStateNow());
                }
              });
              const release = registerInFlightAvatarFetch(account, cacheKey, fetchPromise);
              try {
                const result = await fetchPromise;
                if (cancelled) return;
                groupLocalUri = uriOrSettle(result);
              } finally {
                release();
              }
            }
            if (!groupLocalUri) return;
            sessionAvatarUriCache.setIn(account, cacheKey, groupLocalUri);
            showFile(cacheKey, groupLocalUri);
            return;
          } catch (error) {
            if (waitsForMediaKey(error)) {
              waitForKey();
              return;
            }
            console.warn("[UserAvatar] Failed to load encrypted avatar:", error);
            // Fall through to show placeholder if decryption fails
            if (!cancelled) {
              setImageError(true);
              setImageLoading(false);
            }
            return;
          }
        }

        // Handle unencrypted external images
        const isExternal = isExternalUrl(avatarUrl);
        if (!isExternal) {
          setImageLoading(false);
          return;
        }

        // Defense-in-depth: a bare IPFS CID in our system is always encrypted
        // content (user avatars, attachments). Group/room avatars are the
        // explicit exception — they're uploaded as plaintext (see
        // GroupProfileScreen.tsx:895). If we reached this branch with a bare
        // CID without `isGroupAvatar`, the encrypted paths above didn't match
        // (missing encryptionKey, missing isUserAvatar/conversationId+userId),
        // so we have no way to decrypt. Plain-fetching would cache encrypted
        // bytes as a JPEG and trigger "Error decoding image data" on iOS.
        // Surface as placeholder + warning instead of corrupting cache.
        const isBareIpfsCid =
          /^(Qm[1-9A-HJ-NP-Za-km-z]{44,}|ba[A-Za-z2-7]{57,}|f[0-9a-f]{50,})$/.test(avatarUrl);
        if (isBareIpfsCid && !isGroupAvatar) {
          console.warn(
            `[UserAvatar] Refusing to plain-fetch bare IPFS CID without decryption context`,
            {
              displayName,
              userId,
              cidPrefix: avatarUrl.substring(0, 12),
              hasEncryptionKey: !!encryptionKey,
              isUserAvatar,
              hasConversationContext: !!(conversationId && userId),
            },
          );
          if (!cancelled) {
            setImageError(true);
            setImageLoading(false);
          }
          return;
        }

        // Clear stale cache entry on retry (file may have been deleted after app update)
        if (retryCount > 0) {
          console.log(
            "[UserAvatar] Retry attempt",
            retryCount,
            "- clearing stale external avatar cache",
          );
          await clearCachedAvatar(avatarUrl);
          sessionAvatarUriCache.deleteIn(account, avatarUrl);
        }

        // Check persistent cache first
        const cachedUri = await getCachedAvatarUri(avatarUrl);
        if (cachedUri) {
          if (!cancelled) {
            sessionAvatarUriCache.setIn(account, avatarUrl, cachedUri);
            showFile(avatarUrl, cachedUri);
          }
          return;
        }

        // Cache miss. Thundering-herd dedup keyed on the URL (external
        // path cacheKey === URL).
        if (!cancelled) setImageLoading(true);
        const existingExternal = inFlightAvatarFetches.get(avatarUrl);
        let externalLocalUri: string | null;
        if (existingExternal) {
          const result = await existingExternal;
          if (cancelled) return;
          externalLocalUri = uriOrSettle(result);
        } else {
          const fetchPromise = withAvatarFetchSlot(async (): Promise<AvatarFetchOutcome> => {
            try {
              const fetchUrl =
                !avatarUrl.startsWith("http") && !avatarUrl.startsWith("ipfs://")
                  ? `ipfs://${avatarUrl}`
                  : avatarUrl;
              const dataUri = await proxyFetchImage(fetchUrl);
              return { kind: "ready", uri: await cacheAvatarFromDataUri(avatarUrl, dataUri) };
            } catch (error) {
              return outcomeOfFailure(error, connectionStateNow());
            }
          });
          const release = registerInFlightAvatarFetch(account, avatarUrl, fetchPromise);
          try {
            const result = await fetchPromise;
            if (cancelled) return;
            externalLocalUri = uriOrSettle(result);
          } finally {
            release();
          }
        }
        if (!externalLocalUri) return;
        sessionAvatarUriCache.setIn(account, avatarUrl, externalLocalUri);
        showFile(avatarUrl, externalLocalUri);
      } catch (error) {
        // The media cache opens only while the device is unlocked: a locked phone shows the
        // initials and loads again at the unlock (`waitForKey`).
        if (waitsForMediaKey(error)) {
          waitForKey();
          return;
        }
        console.error("[UserAvatar] Failed to load avatar:", avatarUrl, error);
        if (!cancelled) {
          setImageError(true);
          setImageLoading(false);
        }
      }
    };

    // Add a timeout to prevent infinite loading states
    const timeoutId = setTimeout(() => {
      if (!cancelled) {
        setImageLoading(false);
        setImageError(true);
      }
    }, 15000); // 15 second timeout

    loadAvatar().finally(() => clearTimeout(timeoutId));

    return () => {
      cancelled = true;
      clearTimeout(timeoutId);
    };
  }, [
    avatarUrl,
    encryptionKey,
    conversationId,
    userId,
    isUserAvatar,
    retryCount,
    connectRetry,
    gatewayTick,
    keyRetry,
    // A switch of the open account re-runs it: the load in flight is the old one's.
    mediaAccount,
  ]);

  if (pendingFileUri) {
    return (
      <View style={styles.container}>
        <SealedImage
          uri={pendingFileUri}
          style={[styles.image, flat]}
          blurRadius={blurRadius}
          contentFit="cover"
          transition={0}
          recyclingKey={pendingFileUri}
        />
        {showBadge && !backdrop && (
          <View style={[styles.badge, badgeColor ? { backgroundColor: badgeColor } : undefined]} />
        )}
      </View>
    );
  }

  // A backdrop with no picture on screen (none, loading, failed): its colours, nothing written.
  const backdropPlaceholder = (
    <LinearGradient
      colors={[gradientColors[0], gradientColors[1]]}
      start={{ x: 0.2, y: 0.1 }}
      end={{ x: 0.9, y: 1 }}
      style={[styles.placeholder, flat]}
    />
  );

  // A held file wins over this component's own load view (`avatarDrawn`): a spinner or an error
  // of a load of its own never hides a file another load landed for the same avatar.
  const drawn = avatarDrawn(effectiveLocalUri, {
    imageLoading,
    imageError,
    awaitingSession,
    cause: failureCause,
  });

  if (backdrop && drawn === "loading") {
    return <View style={styles.container}>{backdropPlaceholder}</View>;
  }

  // Show loading indicator while fetching
  if (drawn === "loading") {
    return (
      <View style={styles.container}>
        <View
          style={[
            styles.placeholder,
            {
              backgroundColor: gradientColors[0],
            },
          ]}
        >
          <Spinner size={20} tone="onPrimary" />
        </View>
        {showBadge && (
          <View style={[styles.badge, badgeColor ? { backgroundColor: badgeColor } : undefined]} />
        )}
        {showMutedBadge && (
          <View style={styles.mutedBadge}>
            <IconSymbol name="bell.slash.fill" size={10} color={theme.colors.textSecondary} />
          </View>
        )}
      </View>
    );
  }

  // Check if avatar URL exists and should be displayed
  const shouldShowImage = avatarUrl && !imageError;
  const isModuleId = typeof avatarUrl === "number";
  const isExternal = avatarUrl && typeof avatarUrl === "string" ? isExternalUrl(avatarUrl) : false;

  // The initials: the placeholder, and what a sealed picture shows while the phone is locked
  // and it cannot be read (`whileLocked`), never an empty box.
  const initialsPlaceholder = (
    <View
      style={[
        styles.placeholder,
        {
          backgroundColor: gradientColors[0],
        },
      ]}
    >
      <Text style={styles.initials}>{initials}</Text>
    </View>
  );
  const lockedStandIn = backdrop ? backdropPlaceholder : initialsPlaceholder;

  return (
    <View style={styles.container}>
      {drawn === "file" && effectiveLocalUri ? (
        // Show image from local cache. The file is an envelope at rest: SealedImage decrypts it for as long as this mounts, and
        // keeps the decoded bitmap in memory only (never expo-image's disk cache),
        // keyed by the stable cache path via recyclingKey. transition={0}
        // disables the cross-fade on first decode too.
        <SealedImage
          uri={effectiveLocalUri}
          style={[styles.image, flat]}
          blurRadius={blurRadius}
          contentFit="cover"
          transition={0}
          recyclingKey={effectiveLocalUri}
          whileLocked={lockedStandIn}
          // Only a failure that is NOT a locked phone arrives here: a read the
          // lock refused (a ring on a locked iPhone) waits inside SealedImage and
          // reads again at the unlock, so it never spends a retry or clears the
          // sealed cache below (`usePlainReadRetry`).
          onError={e => {
            console.log(
              "[UserAvatar] Image load failed for",
              displayName,
              "uri:",
              effectiveLocalUri?.substring(0, 80),
              "error:",
              e,
            );
            setLocalImage(null);
            if (retryCount < MAX_RETRIES) {
              console.log("[UserAvatar] Image load failed, triggering retry", retryCount + 1);
              setRetryCount(prev => prev + 1);
            } else {
              console.log("[UserAvatar] Max retries reached, showing placeholder");
              // A file that will not open is not a held file: dropped, or it would win the
              // draw over the error (`avatarDrawn`) and be opened again for nothing.
              if (cacheKey !== null) sessionAvatarUriCache.deleteIn(mediaAccount, cacheKey);
              setImageError(true);
            }
          }}
        />
      ) : shouldShowImage && isModuleId ? (
        // Show image from module ID directly (require() results)
        <Image
          source={avatarUrl}
          style={[styles.image, flat]}
          blurRadius={blurRadius}
          contentFit="cover"
          cachePolicy="memory-disk"
          transition={0}
          onError={() => setImageError(true)}
        />
      ) : shouldShowImage && !isExternal ? (
        // Show image directly from URI (for local file paths)
        <SealedImage
          uri={avatarUrl}
          style={[styles.image, flat]}
          blurRadius={blurRadius}
          contentFit="cover"
          transition={0}
          whileLocked={lockedStandIn}
          onError={() => {
            if (retryCount < MAX_RETRIES) {
              setRetryCount(prev => prev + 1);
            } else {
              setImageError(true);
            }
          }}
        />
      ) : backdrop ? (
        backdropPlaceholder
      ) : (
        initialsPlaceholder
      )}

      {showBadge && !backdrop && (
        <View style={[styles.badge, badgeColor ? { backgroundColor: badgeColor } : undefined]} />
      )}

      {showMutedBadge && !backdrop && (
        <View style={styles.mutedBadge}>
          <IconSymbol name="bell.slash.fill" size={10} color={theme.colors.textSecondary} />
        </View>
      )}
    </View>
  );
}

// React.memo with default shallow compare. Avatars sit inside MessageBubble +
// ChatListItem + ChatHeader; without memo every parent re-render re-mounts
// the image-loading useEffect (verified via log-spam in v11 audit). All
// scalar props are primitives or stable refs, so shallow compare is enough.
const UserAvatar = React.memo(UserAvatarInner);
export default UserAvatar;
