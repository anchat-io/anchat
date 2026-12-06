/**
 * DeviceSessionBinder — binds this session to this device (serverless/device-bind).
 *
 * The server names a device by its AnChat id, which a client states, and the
 * session by the gateway's `did`, which it cannot: a hardware key the gateway
 * proved. Every call naming a device is taken only from the session that
 * device bound (oramahost/devicesession.go), so a device the account removed —
 * its session still good at the gateway until it expires — cannot name another
 * and go on as it. The device binds with its own Ed25519 key, the one its
 * credential and roster list, over `anchat-device-session-v1 ‖ user ‖ device ‖
 * did`.
 *
 * Bound once the account is live and this install has its device identity,
 * and again whenever the server says this device is not bound to this session
 * (DEVICE_UNBOUND, DEVICE_SESSION_MISMATCH): a device approved a moment ago, a
 * binding the server lost, a session made over a new hardware key. Whether
 * the device may bind is the server's to say (device-bind refuses a device
 * waiting, denied or removed by name) — never this device's copy of its
 * roster, which lags its own approval. Until it is bound the router takes
 * nothing else from the device, so nothing else is sent: what acts for the
 * account starts on the binding (`DeviceMembership`, `useDeviceServing`), the
 * outbox waits without spending an attempt (OutboxFlusher), and an answer the
 * server could not give is asked again on a backoff: a held subscribe waits
 * for nothing else.
 *
 * Only over the device's own gateway key: before it signs, the
 * session-key gate must say the session runs on the key this device took — a
 * device never binds a `did` another AnChat device of this install bound, so
 * no removed device's binding can name the session a live one runs on.
 *
 * And by that key too (migration 0163): the device's Ed25519
 * key signs whatever bytes it is handed, a binding over any `did` included, so
 * the session's own hardware key signs the same bytes beside it
 * (`sessionKeyBinding.ts`). The server takes the binding only with both.
 *
 * KEPT ACROSS PROCESSES (local migration 0334). The server keeps a binding for its
 * session, so the pair the server answered is kept too (`stored`): a new stack whose session and
 * device are that pair is bound without a proof or a round trip — a killed app's push wake spent
 * ~1-1.4 s re-proving it. The server stays the judge: a refusal that says this session is not this
 * device's (`refused`) deletes the kept pair, and the next bind proves and asks again. A pair the
 * refusal made untrusted is never read back while its deletion is on its way.
 */

import type { StoredSessionBinding } from "@/data/repositories/DeviceSessionBindingRepository";
import { logger } from "@/infrastructure/logger";
import { wakeMark } from "@/infrastructure/notify/wakeMark";
import { RpcError, type RpcClient } from "@/infrastructure/sync/types";
import { describeRefusal, type SessionKeyGate } from "./sessionKeyGate";

/** Emitted the first time this process binds its session to this device; no payload. */
export const DEVICE_SESSION_BOUND = "device_session_bound";

/** Emitted when the server says this session is not bound to this device; payload `{ op, code }`. */
export const DEVICE_SESSION_UNBOUND = "device_session_unbound";

// What a device signs to bind its session lives beside the proof both keys
// make of it (`sessionKeyBinding.ts`), which the session-key gate imports: one
// definition, and no import cycle through the gate.
export { deviceSessionMessage } from "./sessionKeyBinding";

export interface DeviceSessionBinderDeps {
  rpc: Pick<RpcClient, "invoke">;
  /** The account's `users.user_id`, or null with no account. */
  userId: () => string | null;
  /** This install's device id once it has its device identity, or why not yet. */
  device: () => Promise<{ deviceId: string } | { deferred: string }>;
  /** The session's `did` (the access token's), or null for a session bound to no device. */
  sessionDid: () => Promise<string | null>;
  /**
   * Whether the session runs on this device's own gateway key, and
   * the proof both keys make that it is this device's.
   */
  sessionKey: Pick<SessionKeyGate, "proveBinding">;
  /** Sign with this device's Ed25519 key. */
  sign: (message: Uint8Array) => Promise<Uint8Array>;
  /**
   * The pair the server last answered a bind for, kept across processes (local 0334): read on a
   * new stack, saved when a bind is answered, cleared on a refusal.
   */
  stored: {
    find(): Promise<StoredSessionBinding | null>;
    save(binding: StoredSessionBinding): Promise<void>;
    clear(): Promise<void>;
  };
  /**
   * The binding landed: what waited for it may go. Called on every binding
   * made, the first and each one after the server said this session was not
   * this device's — what was refused then runs again on it.
   */
  onBound: () => void;
}

type BindOutcome =
  | { outcome: "bound"; deviceId: string; did: string }
  | { outcome: "already"; deviceId: string; did: string }
  /** The pair kept from an earlier process (local 0334) is this session's: bound, nothing sent. */
  | { outcome: "kept"; deviceId: string; did: string }
  /** Nothing to bind yet: no account, no session device, or not on the roster. */
  | { outcome: "deferred"; reason: string }
  /** The server refused the binding, by name. */
  | { outcome: "refused"; code: string }
  /** The server could not answer now: bound on the next ask. */
  | { outcome: "unavailable"; code: string };

const BIND_TIMEOUT_MS = 15_000;
/** The first wait before asking again an answer the server could not give; doubled each time. */
export const BIND_RETRY_BASE_MS = 5_000;
/** The longest wait between two asks. */
export const BIND_RETRY_CAP_MS = 60_000;

export class DeviceSessionBinder {
  /** The (device, session) this process last bound; asked again only when the server says otherwise. */
  private bound: { deviceId: string; did: string } | null = null;
  private inFlight: Promise<BindOutcome> | null = null;
  /** Asked again while one was in flight: run once more when it settles. */
  private again = false;
  /** Answers the server could not give, in a row: how long the next wait is. */
  private unavailableRuns = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  /** The server said this session is not bound while a bind was in flight. */
  private refusedDuringBind = false;
  /**
   * The kept pair is not to be believed (a refusal said so): deleted by the next bind before it
   * proves and asks again, never read back meanwhile.
   */
  private keptRefused = false;

  constructor(private readonly deps: DeviceSessionBinderDeps) {}

  /** Bind this session to this device, unless this process already did. One at a time. */
  ensureBound(reason: string): Promise<BindOutcome> {
    if (this.stopped) return Promise.resolve({ outcome: "deferred", reason: "stopped" });
    if (this.inFlight) {
      this.again = true;
      return this.inFlight;
    }
    const run = this.bind(reason)
      .then(outcome => {
        this.afterBind(outcome);
        return outcome;
      })
      .finally(() => {
        this.inFlight = null;
        if (this.again) {
          this.again = false;
          void this.ensureBound("asked_again").catch(err =>
            logger.error("device_session.bind_failed", err, { reason: "asked_again" }),
          );
        }
      });
    this.inFlight = run;
    return run;
  }

  /** The stack is closing: nothing more is asked. */
  stop(): void {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  /** An answer the server could not give is asked again on a backoff; any other ends the wait. */
  private afterBind(outcome: BindOutcome): void {
    if (this.refusedDuringBind) {
      this.refusedDuringBind = false;
      this.bound = null;
      this.keptRefused = true;
    }
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (outcome.outcome !== "unavailable") {
      this.unavailableRuns = 0;
      return;
    }
    const delay = Math.min(BIND_RETRY_BASE_MS * 2 ** this.unavailableRuns, BIND_RETRY_CAP_MS);
    this.unavailableRuns += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.ensureBound("retry").catch(err =>
        logger.error("device_session.bind_failed", err, { reason: "retry" }),
      );
    }, delay);
  }

  /**
   * The server says this device is not bound to this session: forget what this
   * process bound, and bind again.
   */
  refused(code: string): Promise<BindOutcome> {
    this.bound = null;
    // MUTATION: the kept pair still believed — a session the server lost is "bound" from the
    //   database on every ask, and nothing that acts for the account is ever taken again.
    this.keptRefused = true;
    // Heard while a bind is in flight: its answer may predate the refusal, so
    // what it records is not trusted — the run after it binds again.
    if (this.inFlight) this.refusedDuringBind = true;
    // Deleted at once, not at the next bind's start (which a deferral — no token yet, no
    // identity — may never reach in this process): a later process must not believe it either
    // and pay one refused call per wake. A bind in flight that saves after this is not believed
    // (`refusedDuringBind`), and the run after it deletes again; `keptRefused` stays the guard.
    // MUTATION: deleted only at the next bind — a refusal followed by a deferral leaves the pair
    //   kept, and the next process is refused again.
    const cleared = this.deps.stored.clear();
    return cleared.then(() => this.ensureBound(`refused:${code}`));
  }

  private async bind(reason: string): Promise<BindOutcome> {
    const userId = this.deps.userId();
    if (!userId) return { outcome: "deferred", reason: "no-account" };
    const did = await this.deps.sessionDid();
    if (!did) {
      // No token yet (a cold start refreshing it), or a session bound to no
      // device: the next connection asks again.
      logger.info("device_session.bind_deferred", { reason: "no-session-device", asked: reason });
      return { outcome: "deferred", reason: "no-session-device" };
    }
    const device = await this.deps.device();
    if ("deferred" in device) {
      logger.info("device_session.bind_deferred", { reason: device.deferred, asked: reason });
      return { outcome: "deferred", reason: device.deferred };
    }
    const { deviceId } = device;
    if (this.bound?.deviceId === deviceId && this.bound.did === did) {
      return { outcome: "already", deviceId, did };
    }
    if (this.keptRefused) {
      await this.deps.stored.clear();
      this.keptRefused = false;
    } else {
      // The pair an earlier process bound: the server keeps the binding for its
      // session, so the same device on the same session is bound — `onBound` as for a bind made
      // now, on this stack's first. The `did` is the session key's thumbprint: the same `did`
      // is the same key the gate let this device bind over then.
      // MUTATION: not read — every wake proves and asks again (~1-1.4 s on the Seeker).
      const kept = await this.deps.stored.find();
      if (kept?.deviceId === deviceId && kept.did === did) {
        this.bound = { deviceId, did };
        logger.info("device_session.bound_kept", { asked: reason });
        // The wake's timeline (`wakeMark`).
        wakeMark("binding_reused");
        this.deps.onBound();
        return { outcome: "kept", deviceId, did };
      }
    }
    // Never a binding over a key this device did not take: the gate starts
    // what is owed (a sign-in on its key) and the next ask binds. The proof is
    // made over the session the gate claimed, by both keys.
    const sessionKey = await this.deps.sessionKey.proveBinding(
      { userId, deviceId },
      this.deps.sign,
    );
    if (!sessionKey.ok || sessionKey.did !== did) {
      const why = sessionKey.ok
        ? "session-key:session-moved"
        : `session-key:${describeRefusal(sessionKey.refusal)}`;
      logger.warn("device_session.bind_deferred", { reason: why, asked: reason });
      return { outcome: "deferred", reason: why };
    }
    const { proof } = sessionKey;
    try {
      await this.deps.rpc.invoke(
        "device.bind",
        {
          device_id: deviceId,
          session_device_id: did,
          signature: proof.binding_sig,
          session_key_sig: proof.session_key_sig,
          session_key_jwk: proof.session_key_jwk,
        },
        { timeoutMs: BIND_TIMEOUT_MS },
      );
    } catch (err) {
      if (!(err instanceof RpcError)) throw err;
      if (err.retryable) {
        logger.warn("device_session.bind_unavailable", { code: err.code, asked: reason });
        return { outcome: "unavailable", code: err.code };
      }
      // A device that is removed, waiting or denied is told so by every call;
      // a signature refused is this app's bug — its key is the one its
      // credential lists, and the session key is the session's (checked
      // before the request left).
      if (err.code === "DEVICE_SIGNATURE_INVALID") {
        logger.error("device_session.bind_refused", err, { code: err.code });
      } else {
        logger.warn("device_session.bind_refused", { code: err.code, asked: reason });
      }
      return { outcome: "refused", code: err.code };
    }
    // Kept before anything acts on it: a process that ends after `onBound` finds it next time.
    // A save that fails fails the bind as it is (said by the caller), and records nothing in
    // memory either: the next ask binds again rather than answer "already" with no `onBound`.
    // MUTATION: not saved — the next process proves and asks again.
    await this.deps.stored.save({ deviceId, did });
    this.bound = { deviceId, did };
    logger.info("device_session.bound", { asked: reason });
    this.deps.onBound();
    return { outcome: "bound", deviceId, did };
  }
}
