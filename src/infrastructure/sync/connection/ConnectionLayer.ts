/**
 * ConnectionLayer - Single source of truth for gateway connection management
 *
 * Responsibilities:
 * - Owns the SDK Client instance
 * - Manages connection state
 *
 * Failover is handled by the backend - this layer just connects directly.
 */

import {
  createClient,
  LogoutError,
  type Client,
  type HttpClient,
  type TokenRefresher,
} from "@orama-network/orama";
import { SDK_CONFIG } from "@/infrastructure/sdk/config";
import { AsyncStorageAdapter } from "@/infrastructure/sdk/AsyncStorageAdapter";
import { SeedStorage } from "@/data/crypto/mnemonic/SeedStorage";
import { EventEmitter } from "@/shared/EventEmitter";
import { noStoreFetch } from "@/infrastructure/sdk/noStoreFetch";
import { isJwtExpired } from "@/auth/jwt";
import { isDeviceRevokedRefusal } from "@/auth/signInFailure";

export type ConnectionState = "connected" | "reconnecting";

/**
 * Who renews a signed-in user's session: the session manager
 * (JwtSessionManager), which registers itself. Module-level, so a connection
 * layer rebuilt for another account finds it too.
 */
let sessionRenewer: (() => Promise<void>) | null = null;

export function setSessionRenewer(renew: (() => Promise<void>) | null): void {
  sessionRenewer = renew;
}

/**
 * What a request outside the SDK presents (`gatewayCredential`): the session's
 * JWT. Pure. An expired one is renewed BEFORE it is handed out — some callers
 * (a library that makes its own request) cannot renew on the 401 and send
 * again. The app holds no key, so with no session there is
 * nothing to present, and that is said rather than sent.
 */
export async function presentedCredential(deps: {
  jwt: () => string | null;
  renew: () => Promise<boolean>;
  ensure: () => Promise<string | undefined>;
}): Promise<string> {
  const jwt = deps.jwt();
  if (jwt && isJwtExpired(jwt)) await deps.renew();
  const token = await deps.ensure();
  if (!token) throw new Error("[ConnectionLayer] no credential: not signed in");
  return token;
}

/**
 * What the SDK calls on a 401 to renew the session (Orama 0.3 replays the
 * request with what this returns). A refresh token rotates on every use, and
 * the gateway grants one lost response a grace, not two renewals racing — so a
 * user session has ONE owner, the session manager, which renews it on a timer
 * and on every 401 path single-flight; the SDK's 401 joins that. Without a user
 * session (no refresh token) the SDK's own renewal is left to answer, and with
 * no key it has nothing to renew.
 */
export function routedSessionRefresher(deps: {
  hasRefreshToken: () => Promise<boolean>;
  sdkOwn: TokenRefresher;
  renewer: () => (() => Promise<void>) | null;
  currentJwt: () => string | null;
}): TokenRefresher {
  return async () => {
    const renew = deps.renewer();
    if (!renew || !(await deps.hasRefreshToken())) return deps.sdkOwn();
    await renew();
    return deps.currentJwt();
  };
}

/** What `ConnectionLayer.logout` is asked, and what it reports back. */
interface ConnectionLogoutOptions {
  /** Tell the gateway to end the session. False for a device it already revoked. */
  server?: boolean;
  /**
   * Called when the gateway, told of the logout, answered that this device was
   * revoked. Handed the refusal as the SDK raised it: it carries the
   * revocation, which the caller checks before acting.
   */
  onDeviceRevoked?: (err: unknown) => void;
}

class ConnectionLayer extends EventEmitter {
  private gateway: string;
  private client: Client | null = null;
  /** The SDK client's own HTTP client: the one credential and the one
   *  renewal every request to the gateway goes through. */
  private sdkHttp: HttpClient | null = null;
  private state: ConnectionState = "connected";
  private initialized: boolean = false;
  private storage: AsyncStorageAdapter;

  constructor(gateway: string) {
    super();
    this.gateway = gateway;
    this.storage = new AsyncStorageAdapter();

    console.log(`[ConnectionLayer] Initialized with gateway: ${gateway}`);
  }

  /**
   * Initialize the connection layer - creates the client
   */
  async initialize(jwt?: string): Promise<Client> {
    if (this.initialized && this.client) {
      return this.client;
    }

    // MULTI-ACCOUNT: point the SDK storage's per-account session keys
    // (jwt/refreshToken) at the device's active account BEFORE reading the JWT.
    // The active-wallet pointer is a plain AsyncStorage value (readable at boot,
    // no keychain), so this is ordering-safe; the adapter migrates a legacy
    // global token into the per-account slot on first read. A null rootId
    // (fresh device / pre-onboarding) falls back to the legacy global slot.
    try {
      const activeRootId = await SeedStorage.getActiveWallet();
      this.storage.setSessionRootId(activeRootId);
      // One-time legacy→per-account migration. Runs only here (initialize is
      // guarded to run once per process) where the active account is the
      // rightful owner of any legacy global token — NOT on account switch.
      await this.storage.migrateLegacyGlobalSession();
    } catch (err) {
      console.warn("[ConnectionLayer] could not resolve active rootId for session storage:", err);
    }

    // Load credentials from storage if not provided. Empty string is the
    // sentinel `clearJwt()` writes — treat it as "no JWT" so we don't
    // initialise the SDK with the stale-token marker.
    if (!jwt) {
      const stored = await this.storage.get("jwt");
      jwt = stored && stored.length > 0 ? stored : undefined;
    }

    // No key: the app holds none. The user's JWT is the
    // credential; before sign-in nothing the app does needs one.

    console.log(`[ConnectionLayer] Connecting to ${this.gateway}...`);

    this.client = await this.createClient(jwt);
    this.initialized = true;
    this.setState("connected");

    // Signal first-time readiness. setState above does NOT emit here (the state
    // was already "connected"), so subscribers that care about "the client now
    // exists" — e.g. useStorageReadyGate gating storage reads — would otherwise
    // have no event to hang on and would be forced to poll. Emitting once on
    // init (and again after a logout→login that re-runs initialize) lets them
    // stay fully event-driven.
    this.emit("initialized", { gateway: this.gateway });

    console.log(`[ConnectionLayer] Connected to ${this.gateway}`);

    return this.client;
  }

  /**
   * Get the current SDK client
   * Throws if not initialized
   */
  getClient(): Client {
    if (!this.client) {
      throw new Error("[ConnectionLayer] Not initialized. Call initialize() first.");
    }
    return this.client;
  }

  /**
   * Check if the connection layer is initialized
   */
  isInitialized(): boolean {
    return this.initialized && this.client !== null;
  }

  /**
   * Get current connection state
   */
  getState(): ConnectionState {
    return this.state;
  }

  /**
   * Get current gateway URL
   */
  getCurrentGateway(): string {
    return this.gateway;
  }

  /**
   * Get all gateway URLs (returns single gateway for compatibility)
   */
  getAllGateways(): string[] {
    return [this.gateway];
  }

  /**
   * Return the current wallet-session JWT, or null if not signed in.
   *
   * The SDK's `client.auth.getToken()` falls back to the API key when
   * no JWT is set — sending that as `Bearer <api-key>` makes the gateway
   * 401. To avoid that leak, we read the JWT explicitly:
   *   1. From the SDK auth's internal `currentJwt` field (kept in sync
   *      with `setJwt`).
   *   2. Else from AsyncStorage at the SDK's `"jwt"` key, written by
   *      Auth.setJwt at sign-in time.
   * Returns null only when there is genuinely no JWT — never the API key.
   */
  getJwt(): string | null {
    if (this.client) {
      const auth = this.client.auth as unknown as { currentJwt?: string };
      if (auth.currentJwt && auth.currentJwt.length > 0) return auth.currentJwt;
    }
    return null;
  }

  /**
   * The bearer a request outside the SDK presents: the session's JWT, renewed
   * first when it has expired (`presentedCredential`). Throws when there is no
   * session.
   */
  async gatewayCredential(): Promise<string> {
    const http = this.requireSdkHttp();
    return presentedCredential({
      jwt: () => this.getJwt(),
      renew: () => this.renewGatewaySession(),
      ensure: () => http.ensureCredential(),
    });
  }

  /**
   * Renew what `gatewayCredential` presents, through the SDK's one renewal
   * (single-flight, routed to the session manager for a user session).
   * True when there is a new credential.
   */
  async renewGatewaySession(): Promise<boolean> {
    const http = this.requireSdkHttp() as unknown as { renewSession: () => Promise<string | null> };
    return (await http.renewSession()) !== null;
  }

  private requireSdkHttp(): HttpClient {
    if (!this.sdkHttp) throw new Error("[ConnectionLayer] the SDK client is not created yet");
    return this.sdkHttp;
  }

  /**
   * Async variant — falls back to AsyncStorage when the in-memory
   * `currentJwt` isn't populated yet (cold-start path between
   * ConnectionLayer.initialize and the first auth.setJwt call).
   */
  async getJwtAsync(): Promise<string | null> {
    const inMemory = this.getJwt();
    if (inMemory) return inMemory;
    try {
      const stored = await this.storage.get("jwt");
      return stored && stored.length > 0 ? stored : null;
    } catch {
      return null;
    }
  }

  /**
   * Clear the cached wallet-session JWT — both runtime and persisted.
   * Called on 401 to break out of stale-token loops; the next sign-in
   * will mint a fresh one.
   */
  async clearJwt(): Promise<void> {
    if (this.client) {
      // SDK's setJwt typing doesn't accept undefined publicly, but writing
      // an empty string blanks out `currentJwt` + the HttpClient field
      // because the SDK stores the value verbatim.
      (this.client.auth as { setJwt: (jwt: string) => void }).setJwt("");
    }
    try {
      // AsyncStorageAdapter has no per-key delete; setting to empty string
      // achieves the same outcome since `getJwtAsync` treats falsy as null.
      await this.storage.set("jwt", "");
    } catch {
      /* non-fatal */
    }
    this.emit("auth:expired");
  }

  /** The account whose session slot the SDK storage currently points at. */
  getSessionAccount(): string | null {
    return this.storage.getSessionRootId();
  }

  /**
   * Whether this install holds a refresh token for the current session slot.
   * A failed READ of the slot throws (it is not "no token"): the adapter throws
   * on a read failure of a key whose absence the SDK acts on.
   */
  async hasRefreshToken(): Promise<boolean> {
    return Boolean(await this.storage.get("refreshToken"));
  }

  /**
   * MULTI-ACCOUNT: repoint the SDK storage's per-account session keys
   * at a different rootId on account switch, so the SDK reads/writes the
   * incoming account's jwt/refreshToken slot — never the outgoing account's.
   * Call BEFORE the new account's unlock/verify on switch.
   */
  setSessionAccount(rootId: string | null): void {
    this.storage.setSessionRootId(rootId);
    // The device key the SDK holds is the outgoing account's, and
    // so is its App Attest assertion: the incoming account's are
    // set by its own sign-in or refresh.
    this.client?.auth.setDeviceSigner(undefined);
    this.client?.auth.setAppAttestAssertion(undefined);
  }

  /**
   * Blank the per-account session tokens (jwt + refreshToken) for ONE rootId
   * without touching other accounts or the namespace API key. Used on switch so
   * the outgoing account's tokens cannot linger and be reused.
   */
  async clearSessionKeysForRootId(rootId: string): Promise<void> {
    await this.storage.clearSessionKeysForRootId(rootId);
  }

  /**
   * Update authentication credentials
   */
  async updateAuth(jwt?: string): Promise<void> {
    if (!this.client) {
      throw new Error("[ConnectionLayer] Not initialized");
    }

    if (jwt) {
      this.client.auth.setJwt(jwt);
      await this.storage.set("jwt", jwt);
      // Signal that an external code path mutated the JWT. The
      // JwtSessionManager subscribes to this to re-evaluate its schedule
      // against the new exp. Mirrors `auth:expired` from clearJwt().
      this.emit("auth:jwt_changed");
    }
  }

  /**
   * Check if client is authenticated
   */
  async isAuthenticated(): Promise<boolean> {
    if (!this.client) return false;

    try {
      const info = await this.client.auth.whoami();
      return info.authenticated;
    } catch {
      return false;
    }
  }

  /**
   * Logout and clear credentials. `server: false` ends the session on this
   * device only, without telling the gateway: for a device the gateway already
   * revoked, where the call could only be refused. The local clear
   * is the same either way.
   *
   * `onDeviceRevoked` is handed the gateway's DEVICE_REVOKED answer
   * (`isDeviceRevokedRefusal` on the LogoutError, which carries the failed
   * request's code and status) because this is the only place that sees that
   * error. The logout still completes locally.
   */
  async logout(opts: ConnectionLogoutOptions = {}): Promise<void> {
    if (this.client) {
      try {
        await this.client.auth.logout({ server: opts.server ?? true });
      } catch (err) {
        if (isDeviceRevokedRefusal(err)) opts.onDeviceRevoked?.(err);
        // A LogoutError: signed out on this device, the gateway not told (the
        // session lapses at expiry). Anything else — a session key that could
        // not be read — stopped the SDK before it cleared its own session, so
        // the token it still holds is blanked here.
        if (!(err instanceof LogoutError)) {
          (this.client.auth as { setJwt: (jwt: string) => void }).setJwt("");
        }
        console.warn("[ConnectionLayer] Logout error:", err);
      }
      // The session is over; its device key and its App Attest assertion are
      // not handed to whatever comes next.
      this.client.auth.setDeviceSigner(undefined);
      this.client.auth.setAppAttestAssertion(undefined);
    }
    await this.storage.clear();
  }

  /**
   * Reset the connection layer
   */
  reset(): void {
    this.client = null;
    this.initialized = false;
    this.state = "connected";
    this.removeAllListeners();
  }

  // ============================================================================
  // Private Methods
  // ============================================================================

  private async createClient(jwt?: string): Promise<Client> {
    const client = createClient({
      baseURL: this.gateway,
      timeout: SDK_CONFIG.timeout,
      maxRetries: SDK_CONFIG.maxRetries,
      retryDelayMs: SDK_CONFIG.retryDelayMs,
      storage: this.storage,
      jwt,
      fetch: noStoreFetch,
    });
    this.routeSessionRenewal(client);
    return client;
  }

  /** The SDK's 401 renewal, routed through the session's one owner
   *  (`routedSessionRefresher`). The SDK keeps both on its private HTTP client:
   *  read once here, and refused loudly if a release moved them. */
  private routeSessionRenewal(client: Client): void {
    const http = (client.auth as unknown as { httpClient?: HttpClient }).httpClient;
    const sdkOwn = (http as unknown as { refresher?: TokenRefresher } | undefined)?.refresher;
    const renew = (http as unknown as { renewSession?: unknown } | undefined)?.renewSession;
    if (!http || !sdkOwn || typeof renew !== "function") {
      throw new Error(
        "[ConnectionLayer] the SDK has no session renewal where 0.3 keeps it (auth.httpClient.refresher, renewSession)",
      );
    }
    this.sdkHttp = http;
    http.setTokenRefresher(
      routedSessionRefresher({
        hasRefreshToken: () => this.hasRefreshToken(),
        sdkOwn,
        renewer: () => sessionRenewer,
        currentJwt: () => this.getJwt(),
      }),
    );
  }

  private setState(state: ConnectionState): void {
    if (this.state !== state) {
      const previousState = this.state;
      this.state = state;
      console.log(
        `[ConnectionLayer] State: ${previousState} → ${state} (gateway: ${this.gateway})`,
      );
      this.emit("state_changed", { state, gateway: this.gateway });
    }
  }
}

// ============================================================================
// Singleton Export
// ============================================================================

let instance: ConnectionLayer | null = null;

/**
 * Get the ConnectionLayer singleton
 */
export function getConnectionLayer(): ConnectionLayer {
  if (!instance) {
    // Use first gateway URL from config
    const gateway = SDK_CONFIG.gatewayURLs[0];
    instance = new ConnectionLayer(gateway);
  }
  return instance;
}

/**
 * Reset the ConnectionLayer singleton (for testing)
 */
export function resetConnectionLayer(): void {
  if (instance) {
    instance.reset();
    instance = null;
  }
}

export { ConnectionLayer };
