/**
 * Device attestation: the device proves to
 * the gateway that it runs the genuine AnChat build on genuine hardware, and
 * the session's token carries the gateway's verdict (`att`) from then on.
 *
 *   auth.attestChallenge()              → { challenge, device_id }
 *   binding = SHA-256(challenge ‖ device_id)
 *   Android: a Keystore key attested over the binding → auth.attestAndroid
 *   iOS:     an App Attest key attested over the binding → auth.attestIOS
 *   → { access_token } — the session's token from then on
 *
 * The proof is bound to the session's device (`did`, deviceSessionKey): a
 * session bound to no device cannot attest. Android proves itself again on the
 * policy's interval and after every app update, with a new key; between, a
 * refresh carries the attestation forward. iOS proves itself again on every
 * refresh with an assertion by its App Attest key, which the SDK sends with
 * the refresh's device proof (`iosRefreshAssertion`); a key
 * whose assertions the gateway stops carrying is replaced, at most once an
 * hour (`IOS_REKEY_QUIET_SECONDS`).
 *
 * The SDK's attestation calls go through a client scoped to the one session
 * they attest (`scopedAttestationApi`), never through the session's own: that
 * one would write an attested token of a session that ended meanwhile over the
 * one that replaced it, and its 401 renewal attests — so an attestation that
 * waited on one would wait on itself.
 *
 * Nothing here fails a sign-in or a refresh: what the namespace does with an
 * unattested session is its policy's (monitor counts, enforce refuses), and
 * each outcome is said by name.
 */

import {
  AuthClient,
  HttpClient,
  MemoryStorage,
  NetworkError,
  SDKError,
  attestationBinding as gatewayBinding,
  type AndroidAttestation,
  type AppAttestAssertionProvider,
  type AttestationChallenge,
  type AttestedSession,
  type IOSAttestation,
} from "@orama-network/orama";
import { appAttestAssert, appAttestKey, attestAndroidKey } from "anchat-device-key";
import * as Application from "expo-application";
import * as SecureStore from "expo-secure-store";
import { secureStoreSetItem } from "@/infrastructure/keychain/secureStoreWrite";
import { Buffer } from "buffer";
import { Platform } from "react-native";
import { ENV } from "@/config/env";
import { decodeJwtPayload, isJwtExpired } from "@/auth/jwt";
import { logger } from "@/infrastructure/logger";
import {
  APP_ATTEST_KEY_ID_OPTS,
  appAttestKeyIdName,
  deviceKeyAlias,
} from "@/infrastructure/auth/deviceSessionKey";
import { attestationChainFacts } from "@/infrastructure/auth/androidChainFacts";
import { noStoreFetch } from "@/infrastructure/sdk/noStoreFetch";
import { RequestDeadlineError } from "@/infrastructure/sdk/boundedFetch";
import { getConnectionLayer } from "@/infrastructure/sync/connection/ConnectionLayer";
import { appRefusalStore, type AppRefusal } from "@/state/stores/appRefusal";

/** The verdict an access token carries (the gateway's `att` claim). */
export interface AttestationClaim {
  /** "ios" or "android". */
  p: string;
  /** "TEAMID.bundle.id" on iOS, the package on Android. */
  app: string;
  /** The build the platform signed; absent when it signed none (iOS 26 and older). */
  v?: string;
  dev?: boolean;
  gos?: boolean;
  /** When the device last attested, unix seconds. */
  at: number;
}

/**
 * How long an Android attestation lasts: the devnet policy's reattest interval
 * (`pnpm attest:policy`, 168h). Attested again an hour before it runs out,
 * so a session never reaches the gateway with one already lapsed.
 */
export const ANDROID_REATTEST_SECONDS = 7 * 24 * 3600;
const REATTEST_MARGIN_SECONDS = 3600;

/**
 * How soon after attesting an App Attest key this install may replace it with
 * a new one. A refresh whose token came back without `att` while the key is
 * held means the gateway did not take its assertion; a new key is the way
 * back, but each is one more key Apple counts, so a gateway that refuses every
 * assertion gets one new key an hour, never one each quarter-hour refresh.
 */
export const IOS_REKEY_QUIET_SECONDS = 3600;

export type AttestationNeed =
  | { kind: "none" }
  | { kind: "no_device" }
  | {
      kind: "attest";
      reason: "absent" | "app_updated" | "expiring" | "required" | "assertion_refused";
    }
  /** The held App Attest key's assertions are refused, and it was attested too recently to replace. */
  | { kind: "ios_assertion_refused" }
  /**
   * The last refresh sent no assertion (Apple could not answer, a deadline):
   * a refresh that sends one is owed, never a new key.
   */
  | { kind: "ios_assertion_not_sent" };

/**
 * Whether this session's token needs a (new) attestation. Pure: the token, the
 * platform, the running build, when this install attested the App Attest key
 * it holds for the session's device (iOS; null when it holds none), and now.
 */
export function attestationNeed(args: {
  jwt: string | null;
  platform: "ios" | "android";
  build: string;
  /** Unix seconds; null when this install holds no App Attest key for the session (or on Android). */
  iosKeyAttestedAt: number | null;
  /**
   * Whether this process's last refresh of the session sent an App Attest
   * assertion (iOS); undefined before any. Two facts a token without `att`
   * cannot tell apart: the gateway refused the assertion, or none was sent.
   */
  iosAssertionSent?: boolean;
  nowSeconds: number;
  /**
   * The gateway refused this token ATTESTATION_REQUIRED: its policy, not this
   * app's reckoning (an interval shorter than ours, a verdict it no longer
   * takes), says the attestation is owed.
   */
  required?: boolean;
}): AttestationNeed {
  const payload = args.jwt ? (decodeJwtPayload(args.jwt) as Record<string, unknown> | null) : null;
  if (!payload || typeof payload.did !== "string" || payload.did === "") {
    return { kind: "no_device" };
  }
  const iosKeyHeld = args.platform === "ios" && args.iosKeyAttestedAt !== null;
  // The key an iOS install holds proves it on every refresh: a token without
  // `att`, or one the gateway says owes an attestation, means the gateway no
  // longer takes the key's assertions.
  const replaceIosKey = (): AttestationNeed => {
    if (args.iosAssertionSent === false) return { kind: "ios_assertion_not_sent" };
    return args.nowSeconds - (args.iosKeyAttestedAt ?? 0) < IOS_REKEY_QUIET_SECONDS
      ? { kind: "ios_assertion_refused" }
      : { kind: "attest", reason: "assertion_refused" };
  };
  const att = payload.att as AttestationClaim | undefined;
  if (!att) {
    return iosKeyHeld ? replaceIosKey() : { kind: "attest", reason: "absent" };
  }
  if (args.platform === "android") {
    // The version is fixed in the key when it is generated: an updated app
    // attests again with a new key, or the gateway judges the old build.
    if (att.v !== args.build) return { kind: "attest", reason: "app_updated" };
    if (args.nowSeconds - att.at > ANDROID_REATTEST_SECONDS - REATTEST_MARGIN_SECONDS) {
      return { kind: "attest", reason: "expiring" };
    }
  }
  if (args.required) {
    return iosKeyHeld ? replaceIosKey() : { kind: "attest", reason: "required" };
  }
  return { kind: "none" };
}

/** SHA-256(challenge ‖ device_id) — the bytes the platform's proof is over — in standard base64. */
export async function attestationBinding(challenge: string, deviceId: string): Promise<string> {
  return Buffer.from(await gatewayBinding(challenge, deviceId)).toString("base64");
}

export type AttestationOutcome =
  | { outcome: "attested"; platform: string; appVersion: string | null }
  | { outcome: "not_needed"; need: AttestationNeed["kind"] }
  /** The namespace attests nothing (its policy is `off`). */
  | { outcome: "not_configured" }
  /** The gateway refused the proof, by name: nothing on this device will change it. */
  | { outcome: "refused"; code: string }
  /** Apple's service or the gateway could not answer now: asked again on a later refresh. */
  | { outcome: "unavailable"; reason: string }
  /** The platform made no proof (its code, ATTEST_*): the namespace's policy decides. */
  | { outcome: "failed"; code: string }
  /**
   * The challenge named a device other than this session's: the binding would
   * attest someone else's session with this phone's hardware. Never signed.
   */
  | { outcome: "foreign_challenge" }
  /**
   * The session changed while the device attested (a sign-out, an account
   * switch, a sign-in): the attested token is of a session that is gone, and
   * is dropped.
   */
  | { outcome: "session_changed" };

/** The App Attest key this install attested for a session device, and when. */
export interface HeldAppAttestKey {
  keyId: string;
  /** Unix seconds; 0 for a key kept before the time was (it may be replaced). */
  attestedAt: number;
}

/**
 * The App Attest key this install attested for the account's session device
 * (`did`), or null — one attested for another device key (an account signed in
 * again) is not this session's.
 */
async function iosAttestKey(address: string, did: string): Promise<HeldAppAttestKey | null> {
  const stored = await SecureStore.getItemAsync(
    appAttestKeyIdName(address),
    APP_ATTEST_KEY_ID_OPTS,
  );
  if (stored === null) return null;
  const held = JSON.parse(stored) as { did?: unknown; keyId?: unknown; attestedAt?: unknown };
  if (typeof held.did !== "string" || typeof held.keyId !== "string") {
    throw new Error("the stored App Attest key id is not {did, keyId}");
  }
  if (held.did !== did) return null;
  return {
    keyId: held.keyId,
    attestedAt: typeof held.attestedAt === "number" ? held.attestedAt : 0,
  };
}

/**
 * The App Attest assertion a refresh of `address`'s session carries (iOS): by
 * the key this install attested for the session's device, over the bytes the
 * SDK names for the refresh's proof. None when the install holds no key for
 * that device — the refresh's token then has no `att`, and the attestation
 * that follows the refresh makes one (JwtSessionManager). A refresh is never
 * failed for an assertion: what an unattested token gets is the policy's.
 */
/**
 * Whether this process's last refresh of a session device (`did`) sent an App
 * Attest assertion. Kept in memory: across a restart nothing is known, and a
 * token without `att` is read as the gateway's refusal.
 */
const lastRefreshAsserted = new Map<string, boolean>();

export function iosRefreshAssertion(address: string): AppAttestAssertionProvider {
  return async request => {
    const assertion = await makeIosRefreshAssertion(address, request);
    lastRefreshAsserted.set(request.deviceId, assertion !== undefined);
    return assertion;
  };
}

async function makeIosRefreshAssertion(
  address: string,
  { deviceId, clientDataHash }: { deviceId: string; clientDataHash: Uint8Array },
): Promise<string | undefined> {
  const held = await iosAttestKey(address, deviceId);
  if (!held) return undefined;
  try {
    return await withinDeadline(
      appAttestAssert(held.keyId, Buffer.from(clientDataHash).toString("base64")),
      "app-attest-assert",
    );
  } catch (err) {
    if (err instanceof RequestDeadlineError) {
      logger.warn("attest.ios_assertion_unavailable", { step: "deadline" });
      return undefined;
    }
    const code = (err as { code?: unknown }).code;
    if (code === "ATTEST_KEY_INVALID") {
      // A key the service no longer has (a restore, a reset): forgotten, so
      // the attestation after this refresh makes a new one.
      await SecureStore.deleteItemAsync(appAttestKeyIdName(address), APP_ATTEST_KEY_ID_OPTS);
      logger.warn("attest.ios_key_invalid", {});
      return undefined;
    }
    if (code === "ATTEST_UNAVAILABLE") {
      logger.warn("attest.ios_assertion_unavailable", { step: "apple" });
      return undefined;
    }
    // The binding is the SDK's: one the platform calls invalid is a bug.
    if (code === "ATTEST_BINDING_INVALID") throw err;
    if (typeof code === "string" && code.startsWith("ATTEST_")) {
      logger.error("attest.ios_assertion_failed", undefined, { code });
      return undefined;
    }
    throw err;
  }
}

/**
 * Whether the token a refresh returned still carries the attestation, said by
 * name. This is the one fact the app can read of whether the gateway took the
 * refresh's proof (the assertion on iOS; Android carries it forward by
 * itself): a token without `att` is read BEFORE the attestation that follows
 * the refresh can mend it, so a gateway that drops `att` on every refresh shows
 * here and not as a quiet re-attest (this is what the device test
 * reads before `IOS_REFRESH_PROVEN` may turn true).
 *
 * `assertion_sent` is the iOS refresh's own fact (an assertion was made for
 * it), null on Android where none is made, and null when this process made no
 * refresh of that device: absent, never false.
 */
export type RefreshAttestation = "kept" | "dropped" | "no_device";

export function noteRefreshAttestation(jwt: string | null): RefreshAttestation {
  const session = sessionOf(jwt);
  if (!session) {
    logger.info("attest.refresh_no_device", {});
    return "no_device";
  }
  const platform = platformOf();
  const payload = decodeJwtPayload(jwt as string) as Record<string, unknown> | null;
  const att = payload?.att as AttestationClaim | undefined;
  if (att) {
    logger.info("attest.refresh_kept", {
      platform,
      age_seconds: Math.max(0, Math.floor(Date.now() / 1000) - att.at),
    });
    return "kept";
  }
  logger.warn("attest.refresh_dropped", {
    platform,
    assertion_sent: platform === "ios" ? (lastRefreshAsserted.get(session.did) ?? null) : null,
  });
  return "dropped";
}

/** What a refresh of `address`'s session sends with its device proof: an assertion on iOS, nothing on Android. */
export function refreshAssertionFor(address: string): AppAttestAssertionProvider | undefined {
  return platformOf() === "ios" ? iosRefreshAssertion(address) : undefined;
}

/** The session's device (`did`) and subject, read from its token; null when it has no device. */
function sessionOf(jwt: string | null): { did: string; sub: string; sid: string } | null {
  const payload = jwt ? (decodeJwtPayload(jwt) as Record<string, unknown> | null) : null;
  if (!payload || typeof payload.did !== "string" || payload.did === "") return null;
  return {
    did: payload.did,
    sub: typeof payload.sub === "string" ? payload.sub : "",
    sid: typeof payload.sid === "string" ? payload.sid : "",
  };
}

/** The gateway's attestation routes, as one session presents them. */
export interface AttestationApi {
  challenge(): Promise<AttestationChallenge>;
  ios(params: IOSAttestation): Promise<AttestedSession>;
  android(params: AndroidAttestation): Promise<AttestedSession>;
}

/**
 * How long one attestation request may take. A renewal waits on the
 * attestation, so a request that never answers must not hold it for good.
 */
const ATTEST_REQUEST_MS = 15_000;

/**
 * The SDK's attestation calls for the session holding `jwt`, and for nothing
 * else: a client of its own that presents that token AS IT IS. Its token is
 * never the session's (the attested one is adopted only after it is checked to
 * be this session's, `adopt`), and it has no way to renew: no refresh token and
 * no key, so a 401 is an answer, not a reason to renew.
 */
export function scopedAttestationApi(
  jwt: string,
  fetchImpl: typeof noStoreFetch = noStoreFetch,
): AttestationApi {
  const auth = new AuthClient({
    httpClient: new HttpClient({
      baseURL: ENV.GATEWAY_URL,
      timeout: ATTEST_REQUEST_MS,
      maxRetries: 0,
      fetch: fetchImpl,
    }),
    storage: new MemoryStorage(),
    jwt,
  });
  return {
    challenge: () => auth.attestChallenge(),
    ios: params => auth.attestIOS(params),
    android: params => auth.attestAndroid(params),
  };
}

export interface AttestationDeps {
  /** The session's current access token. */
  jwt: () => string | null;
  /** The attestation routes, presenting `jwt` as it is and never renewing (`scopedAttestationApi`). */
  api: (jwt: string) => AttestationApi;
  /** Make `jwt` the session's token (SDK, storage, the socket). */
  adopt: (jwt: string) => Promise<void>;
}

/**
 * The session as the app holds it: its token from the connection layer, the
 * gateway reached with that token and nothing else, and an attested token
 * handed back to the SDK and storage (updateAuth). The socket takes it at the
 * `refresh_succeeded` that follows.
 */
function sessionAttestationDeps(): AttestationDeps {
  return {
    jwt: () => getConnectionLayer().getJwt(),
    api: jwt => scopedAttestationApi(jwt),
    adopt: jwt => getConnectionLayer().updateAuth(jwt),
  };
}

/**
 * How long the platform may take to make a proof: App Attest asks Apple's
 * service, and a renewal waits on it. The native call goes on; its answer is
 * no longer waited for.
 */
export const ATTEST_PLATFORM_MS = 30_000;

function withinDeadline<T>(work: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new RequestDeadlineError(what, ATTEST_PLATFORM_MS)),
      ATTEST_PLATFORM_MS,
    );
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

/** The running build: CFBundleVersion on iOS, versionCode on Android. */
function runningBuild(): string {
  const build = Application.nativeBuildVersion;
  if (!build) throw new Error("the app reports no native build version");
  return build;
}

function platformOf(): "ios" | "android" {
  if (Platform.OS === "ios" || Platform.OS === "android") return Platform.OS;
  throw new Error(`device attestation has no ${Platform.OS} path`);
}

/**
 * The gateway's answer to one attestation request, as the SDK raised it: a
 * refusal by name, or none it could give now (the network, a timeout, a 5xx
 * or 429). Anything that is not the SDK's error is this app's bug.
 */
type Unanswered = { refused: string } | { unavailable: string };

function unansweredBy(step: string, err: unknown): Unanswered {
  if (err instanceof NetworkError) return { unavailable: `${step}_${err.code.toLowerCase()}` };
  if (!(err instanceof SDKError)) throw err;
  if (err.httpStatus >= 500 || err.httpStatus === 429) {
    return { unavailable: `${step}_${err.httpStatus}` };
  }
  return { refused: err.code };
}

export interface AttestOptions {
  /** The gateway said this token owes an attestation (`attestationNeed`'s `required`). */
  required?: boolean;
  /**
   * A new session (a sign-in): on iOS it is attested with a new App Attest
   * key, as a key this install may hold from before (a reinstall keeps the
   * Keychain, not the key) proves nothing for it.
   */
  signIn?: boolean;
}

/**
 * Attest this device when the session's token needs it, and make the attested
 * token the session's. One at a time per account: a second caller joins the
 * first.
 */
const inFlight = new Map<string, { required: boolean; outcome: Promise<AttestationOutcome> }>();

export function ensureAttested(
  address: string,
  deps: AttestationDeps,
  opts: AttestOptions = {},
): Promise<AttestationOutcome> {
  const joined = inFlight.get(address);
  if (joined) {
    // One that found nothing owed by this app's reckoning does not answer a
    // caller the gateway told one is owed: it asks again once it settles.
    if (opts.required && !joined.required) {
      return joined.outcome.then(o =>
        o.outcome === "not_needed" ? ensureAttested(address, deps, opts) : o,
      );
    }
    return joined.outcome;
  }
  const running = attestIfNeeded(address, deps, opts)
    .catch((err: unknown): AttestationOutcome => {
      if (!(err instanceof RequestDeadlineError)) throw err;
      logger.warn("attest.unavailable", { step: "deadline", url: err.url });
      return { outcome: "unavailable", reason: "deadline" };
    })
    .then(outcome => {
      recordStanding(address, outcome);
      return outcome;
    })
    .finally(() => {
      inFlight.delete(address);
    });
  inFlight.set(address, { required: opts.required === true, outcome: running });
  return running;
}

/**
 * How many attestations in a row an Android phone's Keystore may fail
 * (`ATTEST_FAILED`) before a refusal of the gateway is shown as this phone
 * being unable to prove itself (`DEVICE_CANNOT_ATTEST`), and nothing more is
 * asked until the app starts again. One failure may pass (a Keystore busy, a
 * StrongBox that gave up and a TEE that answered next); three in a row,
 * each after a quiet, is the phone.
 */
export const ANDROID_ATTEST_FAILED_LIMIT = 3;

/**
 * What this device's own attestations of an account have said, in this
 * process: every outcome of `ensureAttested` — the sign-in's, a
 * refresh's, a refusal's — is recorded here, and a refusal of the gateway acts
 * on it. Nothing here is shown by itself: under `monitor` a device the policy
 * would refuse is let through, so only the gateway's own refusal (which says
 * the namespace enforces) turns a recorded verdict into what the person sees.
 */
interface AttestationStanding {
  /** A verdict nothing on this device will change: the gateway's refusal of the proof, or a phone with no attestation. */
  final: AppRefusal | null;
  /** Android `ATTEST_FAILED` outcomes in a row, reset by an attestation the gateway took. */
  androidFailures: number;
}
const standings = new Map<string, AttestationStanding>();

function recordStanding(address: string, outcome: AttestationOutcome): void {
  const held = standings.get(address) ?? { final: null, androidFailures: 0 };
  switch (outcome.outcome) {
    case "attested":
      standings.delete(address);
      return;
    case "refused":
      if (outcome.code === "ATTESTATION_INVALID" || outcome.code === "APP_UPDATE_REQUIRED") {
        standings.set(address, { ...held, final: outcome.code });
      }
      return;
    case "failed":
      if (outcome.code === "ATTEST_UNSUPPORTED") {
        standings.set(address, { ...held, final: "ATTESTATION_INVALID" });
      } else if (outcome.code === "ATTEST_FAILED" && Platform.OS === "android") {
        standings.set(address, { ...held, androidFailures: held.androidFailures + 1 });
      }
      return;
    default:
      return;
  }
}

/**
 * The refusal a recorded standing names, or null: a final verdict, or an
 * Android Keystore that failed `ANDROID_ATTEST_FAILED_LIMIT` times in a row.
 */
function standingRefusal(address: string): AppRefusal | null {
  const held = standings.get(address);
  if (!held) return null;
  if (held.final) return held.final;
  return held.androidFailures >= ANDROID_ATTEST_FAILED_LIMIT ? "DEVICE_CANNOT_ATTEST" : null;
}

/**
 * A namespace that attests nothing (its policy `off`) is not asked again on
 * every refresh for this long. A refusal saying it now enforces asks anyway.
 */
export const NOT_CONFIGURED_RECHECK_MS = 60 * 60_000;
let notConfiguredUntil = 0;

async function attestIfNeeded(
  address: string,
  deps: AttestationDeps,
  opts: AttestOptions,
): Promise<AttestationOutcome> {
  const required = opts.required === true;
  const platform = platformOf();
  const alias = deviceKeyAlias(ENV.NAMESPACE, address);
  const jwt = deps.jwt();
  const session = sessionOf(jwt);
  const heldKey =
    platform === "ios" && opts.signIn !== true && session !== null
      ? await iosAttestKey(address, session.did)
      : null;
  const need = attestationNeed({
    jwt,
    platform,
    build: runningBuild(),
    iosKeyAttestedAt: heldKey?.attestedAt ?? null,
    iosAssertionSent: session ? lastRefreshAsserted.get(session.did) : undefined,
    nowSeconds: Math.floor(Date.now() / 1000),
    required,
  });
  if (need.kind !== "attest" || !session || !jwt) {
    if (need.kind === "ios_assertion_refused") {
      logger.error("attest.ios_assertion_refused", undefined, { required });
    }
    if (need.kind === "ios_assertion_not_sent") {
      logger.warn("attest.ios_assertion_not_sent", { required });
    }
    return { outcome: "not_needed", need: need.kind };
  }

  if (!required && Date.now() < notConfiguredUntil) return { outcome: "not_configured" };
  const api = deps.api(jwt);
  let issued: AttestationChallenge;
  try {
    issued = await api.challenge();
  } catch (err) {
    if (err instanceof SDKError && err.code === "ATTESTATION_NOT_CONFIGURED") {
      logger.info("attest.not_configured", {});
      notConfiguredUntil = Date.now() + NOT_CONFIGURED_RECHECK_MS;
      return { outcome: "not_configured" };
    }
    return unanswered("challenge", unansweredBy("challenge", err));
  }
  notConfiguredUntil = 0;
  if (typeof issued?.challenge !== "string" || typeof issued?.device_id !== "string") {
    throw new Error("the attestation challenge answer has no challenge or device_id");
  }
  if (issued.device_id !== session.did) {
    logger.error("attest.foreign_challenge", new Error("the challenge names another device"));
    return { outcome: "foreign_challenge" };
  }
  // This session's own device, never the one an answer names.
  const binding = await attestationBinding(issued.challenge, session.did);

  let proof: AttestedSession;
  let sentChain: string[] | null = null;
  try {
    if (platform === "android") {
      const chain = await withinDeadline(attestAndroidKey(alias, binding), "android-keystore");
      sentChain = chain;
      proof = await api.android({ challenge: issued.challenge, chain });
    } else {
      const { keyId, attestation } = await withinDeadline(appAttestKey(binding), "app-attest");
      proof = await api.ios({ challenge: issued.challenge, keyId, attestation });
      await secureStoreSetItem(
        appAttestKeyIdName(address),
        JSON.stringify({ did: session.did, keyId, attestedAt: Math.floor(Date.now() / 1000) }),
        APP_ATTEST_KEY_ID_OPTS,
      );
    }
  } catch (err) {
    if (err instanceof SDKError) {
      const answer = unansweredBy("proof", err);
      if ("refused" in answer && sentChain) logRefusedChain(sentChain, binding, answer.refused);
      return unanswered("proof", answer);
    }
    const code = (err as { code?: unknown }).code;
    if (code === "ATTEST_UNAVAILABLE")
      return { outcome: "unavailable", reason: "apple_unavailable" };
    // The binding is ours: one the platform calls invalid is this app's bug.
    if (code === "ATTEST_BINDING_INVALID") throw err;
    // The platform's own refusal (no attestation on this phone, a Keystore
    // that will not attest): said by its code; anything else is a bug.
    if (typeof code === "string" && code.startsWith("ATTEST_")) {
      logger.error("attest.platform_failed", undefined, { platform, code });
      return { outcome: "failed", code };
    }
    throw err;
  }

  const token = proof.access_token;
  // The same session, now attested — never another account's or device's.
  const attested = decodeJwtPayload(token) as Record<string, unknown> | null;
  if (
    !attested ||
    attested.sub !== session.sub ||
    attested.did !== session.did ||
    (attested.sid ?? "") !== session.sid ||
    typeof attested.att !== "object" ||
    attested.att === null
  ) {
    throw new Error("the attestation answer's token is not this session, attested");
  }
  // Still this session: a sign-out or a switch during the proof leaves a
  // token for a session that is gone, never to be written over the new one.
  const now = sessionOf(deps.jwt());
  if (!now || now.sub !== session.sub || now.did !== session.did || now.sid !== session.sid) {
    logger.warn("attest.session_changed", {});
    return { outcome: "session_changed" };
  }
  await deps.adopt(token);
  const verdict = proof.attestation;
  logger.info("attest.attested", {
    reason: need.reason,
    platform: verdict?.platform ?? platform,
    app_version: verdict?.app_version || null,
  });
  return {
    outcome: "attested",
    platform: verdict?.platform ?? platform,
    appVersion: verdict?.app_version || null,
  };
}

/**
 * The facts of a chain the gateway refused. ATTESTATION_INVALID is
 * one code for every check that refused it, and the gateway does not say which
 * (its log does); the chain this phone sent can say what it carried.
 */
function logRefusedChain(chain: string[], binding: string, code: string): void {
  let facts;
  try {
    facts = attestationChainFacts(chain, binding);
  } catch (err) {
    // A chain this app cannot read is a fact of its own, said as one.
    logger.error("attest.chain_unreadable", err, { code });
    return;
  }
  logger.warn("attest.chain_facts", { code, chain: facts });
}

/** A refusal by name, or an answer the gateway could not give now. */
function unanswered(step: string, answer: Unanswered): AttestationOutcome {
  if ("unavailable" in answer) {
    logger.warn("attest.unavailable", { step, reason: answer.unavailable });
    return { outcome: "unavailable", reason: answer.unavailable };
  }
  logger.error("attest.refused", undefined, { step, code: answer.refused });
  return { outcome: "refused", code: answer.refused };
}

/**
 * Attest after the session changed (a sign-in, a refresh). What the namespace
 * does with an unattested session is its policy's, so a failure here never
 * fails the sign-in or the refresh — and is never quiet: a bug is logged as
 * one, every other outcome by name (ensureAttested). The outcome is recorded
 * (`recordStanding`), and the gateway's first refusal of the session acts on
 * it (`attestAfterRefusal`); null for a bug.
 */
export async function attestSession(
  address: string,
  opts: AttestOptions = {},
): Promise<AttestationOutcome | null> {
  try {
    return await ensureAttested(address, sessionAttestationDeps(), opts);
  } catch (err) {
    logger.error("attest.error", err);
    return null;
  }
}

/**
 * The sign-in's attestation, and what follows from its outcome.
 * Said by name in the sign-in's log; never a failed sign-in, since under
 * `monitor` an unattested session is served. A verdict nothing on this device
 * will change (the gateway refused the proof, a phone with no attestation) is
 * recorded, so the gateway's first refusal of the session shows it at once
 * instead of making another proof that ends the same.
 */
export async function attestSignIn(address: string): Promise<AttestationOutcome | null> {
  const outcome = await attestSession(address, { signIn: true });
  logger.info("attest.sign_in_outcome", {
    outcome: outcome?.outcome ?? "error",
    ...(outcome && "code" in outcome ? { code: outcome.code } : {}),
    held_refusal: standingRefusal(address),
  });
  return outcome;
}

/** What a refused call's attestation needs beyond the attestation itself. */
export interface RefusalDeps extends AttestationDeps {
  /** Renew the session (JwtSessionManager): a renewal attests by need, and hands its token on. */
  renew: () => Promise<void>;
  /**
   * Hand an attested token to the socket, as a renewal does
   * (`refresh_succeeded`); resolves once the socket has been given it, so a
   * call sent after it goes behind the socket's token refresh.
   */
  handOn: (jwt: string) => Promise<void>;
}

function sessionRefusalDeps(): RefusalDeps {
  const manager = async () => (await import("@/infrastructure/auth")).getJwtSessionManager();
  return {
    ...sessionAttestationDeps(),
    renew: async () => {
      await (await manager()).requestRefresh();
    },
    handOn: async jwt => {
      (await manager()).emit("refresh_succeeded", { jwt, tier: 1 });
    },
  };
}

/**
 * After an attestation that did not finish (the gateway or Apple could not
 * answer, a challenge refused, nothing owed by this app's reckoning), a
 * refused call does not start another for this long: each attempt is a
 * challenge, and on iOS a key Apple throttles.
 */
const REFUSAL_QUIET_MS = 60_000;
let refusalQuietUntil = 0;
/** When an attestation made after a refusal was last handed on to the socket. */
let lastHandedOnAt = 0;

/**
 * The socket was refused on the namespace's attestation policy: the token
 * owes an attestation (ATTESTATION_REQUIRED), or the build its attestation
 * names is below the policy's minimum (APP_UPDATE_REQUIRED — an updated app
 * attests again, and only a refusal of that is final). The attestation is made
 * whatever this app reckons (`required`); an attested token goes to the socket
 * as a renewal does, and what cannot change is shown (AppRefusalBanner) and
 * asks nothing more. A token already expired is renewed instead: the renewal
 * attests, and a refusal of its token comes back here.
 */
export async function attestAfterRefusal(
  address: string,
  code: "ATTESTATION_REQUIRED" | "APP_UPDATE_REQUIRED",
  deps: RefusalDeps = sessionRefusalDeps(),
): Promise<boolean> {
  if (appRefusalStore.get()) return false;
  // The namespace enforces (it refused): a verdict this device's attestations
  // already gave — at the sign-in, a refresh, an earlier refusal — is what the
  // person is told, by name, and no proof is made again to end the same way.
  // MUTATION: ignored — a refused phone makes a challenge and a key on every
  // refusal, and an Android phone whose Keystore cannot attest loops silently.
  const held = code === "ATTESTATION_REQUIRED" ? standingRefusal(address) : null;
  if (held) {
    logger.error("attest.refused_by_standing", undefined, { code, refusal: held });
    appRefusalStore.set(held);
    return false;
  }
  if (Date.now() < refusalQuietUntil) {
    logger.info("attest.refusal_quiet", { code });
    return false;
  }
  const jwt = deps.jwt();
  if (!jwt || isJwtExpired(jwt)) {
    try {
      await deps.renew();
    } catch (err) {
      logger.error("attest.renew_failed", err, { code });
    }
    return false;
  }
  const quiet = () => {
    refusalQuietUntil = Date.now() + REFUSAL_QUIET_MS;
  };
  if (Date.now() - lastHandedOnAt < REFUSAL_QUIET_MS) {
    // Refused again right after an attestation the gateway took. An update
    // required of a fresh attestation is the policy's word on this build;
    // otherwise what the gateway judges and what it attested disagree (a node
    // that does not read `att`), and attesting again would only repeat it.
    if (code === "APP_UPDATE_REQUIRED") {
      appRefusalStore.set(code);
      return false;
    }
    logger.error("attest.refused_right_after_attesting", undefined, { code });
    quiet();
    return false;
  }
  let outcome: AttestationOutcome;
  try {
    outcome = await ensureAttested(address, deps, { required: true });
  } catch (err) {
    quiet();
    logger.error("attest.error", err, { code });
    return false;
  }
  switch (outcome.outcome) {
    case "attested": {
      const attested = deps.jwt();
      if (!attested) {
        logger.error("attest.token_not_adopted", new Error("no session token after attesting"), {
          code,
        });
        return false;
      }
      lastHandedOnAt = Date.now();
      await deps.handOn(attested);
      return true;
    }
    case "refused":
      if (outcome.code === "APP_UPDATE_REQUIRED" || outcome.code === "ATTESTATION_INVALID") {
        appRefusalStore.set(outcome.code);
        return false;
      }
      quiet();
      return false;
    case "failed": {
      // A phone that cannot attest at all, where the namespace requires it
      // (ATTEST_UNSUPPORTED), or an Android Keystore that failed too many
      // times in a row (ANDROID_ATTEST_FAILED_LIMIT): told by name, asked
      // nothing more. Any other platform failure may pass: asked again after
      // the quiet.
      const refusal = standingRefusal(address);
      if (refusal) {
        logger.error("attest.refused_by_standing", undefined, { code, refusal });
        appRefusalStore.set(refusal);
        return false;
      }
      quiet();
      return false;
    }
    case "not_needed":
      // Nothing this device can attest now: an iOS install whose key's
      // assertions are refused, attested too recently to replace it
      // (IOS_REKEY_QUIET_SECONDS), or whose last refresh sent none. The
      // gateway's verdict on this token stands — an update required is shown;
      // an assertion not sent is sent by a renewal now (its refresh asserts);
      // an attestation owed otherwise waits, logged, for the key to be
      // replaced.
      if (code === "APP_UPDATE_REQUIRED") {
        appRefusalStore.set(code);
        return false;
      }
      if (outcome.need === "ios_assertion_not_sent") {
        quiet();
        try {
          await deps.renew();
        } catch (err) {
          logger.error("attest.renew_failed", err, { code });
        }
        return false;
      }
      logger.warn("attest.required_but_not_made", { need: outcome.need });
      quiet();
      return false;
    case "session_changed":
      // Another session's to attest, if it owes one.
      return false;
    case "not_configured":
    case "unavailable":
    case "foreign_challenge":
      // Each logged by name in ensureAttested.
      quiet();
      return false;
  }
}

/**
 * A call over HTTP the gateway refused ATTESTATION_REQUIRED: the
 * ONE place such a call attests, and the caller sends it again ONCE when this
 * says true (`authRpc`). The refusal is the gateway's, as on the socket, so it
 * is acted on as one (`attestAfterRefusal`: a verdict already held is shown, an
 * attestation is made and handed on). A token that already carries an
 * attestation the refused call's did not — the socket's refusal attested
 * meanwhile — is sent as it is, with no proof made again.
 */
export async function attestForHttpRetry(
  address: string,
  sentJwt: string | null,
  deps: RefusalDeps = sessionRefusalDeps(),
): Promise<boolean> {
  const held = deps.jwt();
  const sent = sessionOf(sentJwt);
  const now = sessionOf(held);
  if (
    held !== null &&
    held !== sentJwt &&
    !isJwtExpired(held) &&
    now !== null &&
    (sent === null || (now.sub === sent.sub && now.did === sent.did)) &&
    (decodeJwtPayload(held) as Record<string, unknown> | null)?.att
  ) {
    logger.info("attest.http_retry_attested_meanwhile", {});
    return true;
  }
  // MUTATION: false — every HTTP call refused for an attestation owed fails,
  // though one proof would have let it through.
  const attested = await attestAfterRefusal(address, "ATTESTATION_REQUIRED", deps);
  logger.info("attest.http_retry", { attested });
  return attested;
}

/**
 * Attest this session for a call whose function gives what it gives only to
 * an attested caller (the trial) — whatever this app reckons owed,
 * as the function said it is — and hand the attested token to the socket.
 * true once the socket has it: the call asked next carries the attestation.
 * false when none was made, said by its outcome. Not a refusal of the session,
 * so none of the socket's refusal handling (attestAfterRefusal) applies.
 */
export async function attestForCall(
  address: string,
  deps: RefusalDeps = sessionRefusalDeps(),
): Promise<boolean> {
  const outcome = await ensureAttested(address, deps, { required: true });
  if (outcome.outcome !== "attested") {
    logger.warn("attest.for_call_not_attested", { outcome: outcome.outcome });
    return false;
  }
  const jwt = deps.jwt();
  if (!jwt) {
    logger.error("attest.token_not_adopted", new Error("no session token after attesting"), {
      code: "for_call",
    });
    return false;
  }
  await deps.handOn(jwt);
  return true;
}
