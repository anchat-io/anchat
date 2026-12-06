/**
 * The server refused THIS DEVICE — heard wherever it is said.
 *
 * Since the router refuses every call from a device its account removed
 * (`oh.ConnectionRefusal`), `DEVICE_REVOKED` can come back from any call at
 * all: a sync page, a queued write, a search, a wallet read. Each caller used
 * to be the one that noticed — the sync engine announced one kind, the outbox
 * failure handler another, and everything else noticed nothing. Now the one
 * layer every call passes through says it, once per refusal, and the caller
 * still gets its error: whether to retry is its question, the removal is not.
 *
 * What it announces is a SUSPICION to check, not the fact itself. The fact is
 * our own roster (`self_revoked_at`), which the listener re-reviews: the
 * server's word is not enough to wipe a screen, the account's signature is.
 * (One exception, and not this layer's: the gateway refusing the session at
 * sign-in as a revoked device erases the device on its word alone —
 * JwtSessionManager.)
 *
 * The same for `ACCOUNT_NOT_FOUND`: the router's word that this
 * session's wallet maps to no account. Also only a suspicion — the account may
 * have been vanished from another device, and only the signed vanish statement,
 * verified against our own roster, settles that (`confirmAccountVanished`).
 *
 * And `ACCOUNT_UNFINISHED`: the account's signup never finished, so
 * the server takes no write past signup. Heard from every call — a queued
 * write or a direct one — so finalize is run again (`useAccountActivation`).
 *
 * And APP_UPDATE_REQUIRED: the router refuses this build. Every
 * other call that succeeds says the namespace takes this build and device
 * again (a minimum lowered, an attestation made) — the app stops saying it
 * cannot send.
 *
 * And DEVICE_UNBOUND / DEVICE_SESSION_MISMATCH: this session is not bound to
 * this device (DeviceSessionBinder) — a binding the server lost, a session made
 * over a new hardware key. Heard from every call, so the device binds again.
 *
 * And DEVICE_PENDING_APPROVAL: the GATEWAY holds
 * this session restricted — the namespace has yet to admit its device. Not
 * DEVICE_PENDING, which is the router's word that no roster lists the device.
 * For a device AnChat has admitted it is a token that predates the approval and
 * a refresh ends it, so the session is refreshed on hearing it, whichever call
 * heard it (`onSessionRestricted`).
 */

import { DEVICE_PENDING_APPROVAL } from "@/auth/devicePendingApproval";
import {
  RpcError,
  SENT_ON_ANY_BUILD,
  isSessionBindingRefusal,
  type InvokeOptions,
  type LivenessHint,
  type RpcClient,
} from "@/infrastructure/sync/types";

export class DeviceRevocationWatch implements RpcClient {
  constructor(
    private readonly inner: RpcClient,
    private readonly onRefused: (op: string, code: "DEVICE_REVOKED" | "DEVICE_EXPIRED") => void,
    private readonly onAccountMissing: (op: string) => void,
    private readonly onAccountUnfinished: (op: string) => void,
    private readonly onAppRefused: (op: string, code: "APP_UPDATE_REQUIRED") => void,
    private readonly onAppAdmitted: () => void,
    private readonly onSessionUnbound: (op: string, code: string) => void,
    private readonly onSessionRestricted?: (op: string) => void,
  ) {}

  async invoke<TIn = Record<string, unknown>, TOut = Record<string, unknown>>(
    op: string,
    payload: TIn,
    opts?: InvokeOptions,
  ): Promise<TOut> {
    try {
      const answer = await this.inner.invoke<TIn, TOut>(op, payload, opts);
      // Taken on any build: it says nothing about whether this one is.
      if (!SENT_ON_ANY_BUILD.has(op)) this.onAppAdmitted();
      return answer;
    } catch (err) {
      // Removed, or lapsed: either way the account no longer takes
      // this device's word, and its own roster review is what says which.
      if (
        err instanceof RpcError &&
        (err.code === "DEVICE_REVOKED" || err.code === "DEVICE_EXPIRED")
      ) {
        this.onRefused(op, err.code);
      }
      if (err instanceof RpcError && err.code === "ACCOUNT_NOT_FOUND") this.onAccountMissing(op);
      if (err instanceof RpcError && err.code === "ACCOUNT_UNFINISHED")
        this.onAccountUnfinished(op);
      if (err instanceof RpcError && err.code === "APP_UPDATE_REQUIRED") {
        this.onAppRefused(op, err.code);
      }
      if (err instanceof RpcError && isSessionBindingRefusal(err.code)) {
        this.onSessionUnbound(op, err.code);
      }
      if (err instanceof RpcError && err.code === DEVICE_PENDING_APPROVAL) {
        this.onSessionRestricted?.(op);
      }
      throw err;
    }
  }

  subscribe: RpcClient["subscribe"] = (topic, handler) => this.inner.subscribe(topic, handler);
  getConnectionState: RpcClient["getConnectionState"] = () => this.inner.getConnectionState();
  onStateChange: RpcClient["onStateChange"] = handler => this.inner.onStateChange(handler);
  onSubscriptionRefused = (handler: (topics: string[]) => void): (() => void) =>
    this.inner.onSubscriptionRefused?.(handler) ?? (() => {});
  onSubscriptionHeld = (handler: (code: string) => void): (() => void) =>
    this.inner.onSubscriptionHeld?.(handler) ?? (() => {});
  retakeHeldSubscriptions = (): void => this.inner.retakeHeldSubscriptions?.();
  start: RpcClient["start"] = () => this.inner.start();
  stop: RpcClient["stop"] = () => this.inner.stop();
  forceReconnect = (): void => this.inner.forceReconnect?.();
  checkLiveness = (hint: LivenessHint): void => this.inner.checkLiveness?.(hint);
  proveAlive = (hint: LivenessHint, maxWaitMs: number): Promise<boolean> =>
    this.inner.proveAlive(hint, maxWaitMs);
  markDeviceRemoved = (): void => this.inner.markDeviceRemoved();
}
