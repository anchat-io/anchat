/**
 * The account's RPC client, gated by its "ended" latch (`accountEnded.ts`).
 *
 * Outermost: every request of this account passes here. Once the account has ended on this
 * device (its vanish acked, or verified from a sibling) a request fails here as
 * `AccountEndedError` before it is sent, and one that was in flight when the latch was set
 * rejects as `AccountEndedError` too — whatever the server said ("no account exists for this
 * wallet", AUTH_REQUIRED) is the same fact, already known, and never reaches a caller as a
 * failure to log.
 */

import {
  assertAccountNotEnded,
  accountEndedReason,
  AccountEndedError,
} from "@/infrastructure/account/accountEnded";
import type { InvokeOptions, LivenessHint, RpcClient } from "./types";

export class AccountEndedGate implements RpcClient {
  constructor(
    private readonly inner: RpcClient,
    private readonly userId: () => string | null,
  ) {}

  async invoke<TIn = Record<string, unknown>, TOut = Record<string, unknown>>(
    op: string,
    payload: TIn,
    opts?: InvokeOptions,
  ): Promise<TOut> {
    const userId = this.userId();
    // MUTATION: sent all the same — the server answers "no account exists", logged as ERROR.
    assertAccountNotEnded(userId, op);
    try {
      return await this.inner.invoke<TIn, TOut>(op, payload, opts);
    } catch (err) {
      const reason = accountEndedReason(userId);
      if (reason && userId) throw new AccountEndedError(userId, reason, op);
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
