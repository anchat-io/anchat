/**
 * The relay a device link runs over: `link.relay`, three
 * actions, called with NO session (`authRpcInvoke(…, { withoutSession: true })`,
 * `infrastructure/deviceLink/linkRelayRpc.ts`). The new phone has no session yet
 * and the existing one must not name its account: the rendezvous secret from the
 * QR is the only credential, and `open` is paid with a blind link token.
 *
 * The port speaks in the link's own terms. A refusal the relay gives is either
 * FINAL for the link — thrown as `DeviceLinkError` with its name — or transient
 * (transport, `STORAGE_ERROR`), thrown as `LinkRelayTransientError` and retried
 * by the machines until the step's deadline; past it the link ends
 * `link-relay-unavailable`. A put sent again carries the same bytes, so a retry
 * after a lost answer is the relay's "same bytes" case, never a second writer.
 */

import { DeviceLinkError, type LinkSlot } from "@/data/crypto/v2/deviceLink";

/** A blind link token as `open` carries it (standard base64, the lookup token's shape). */
export interface LinkTokenWire {
  e: number;
  t: string;
  y: string;
}

/**
 * Every call takes the link's `signal`: the owner leaving the screen, or the
 * machine ending the link, ends a call in flight at once with the link's own
 * reason (`linkAbortReason`), never after the call's own time budget.
 */
export interface LinkRelay {
  /** Open the rendezvous; the answer is when it expires (the relay's clock). */
  open(input: {
    rvId: Uint8Array;
    authHash: Uint8Array;
    token: LinkTokenWire;
    signal?: AbortSignal;
  }): Promise<{
    expiresAtMs: number;
  }>;
  /** Write one slot (exactly 4096 bytes). */
  put(input: {
    rvId: Uint8Array;
    auth: Uint8Array;
    slot: LinkSlot;
    blob: Uint8Array;
    signal?: AbortSignal;
  }): Promise<void>;
  /** The slots above `afterSlot`, ascending; erased slots are not returned. */
  get(input: {
    rvId: Uint8Array;
    auth: Uint8Array;
    afterSlot: number;
    signal?: AbortSignal;
  }): Promise<Array<{ slot: LinkSlot; blob: Uint8Array }>>;
}

/** A relay call that failed for a reason that may pass: the transport, the storage. */
export class LinkRelayTransientError extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = "LinkRelayTransientError";
  }
}

/** A clock and a wait the machines run on, so a spec drives them without real time. */
export interface LinkTimer {
  nowMs(): number;
  /** Resolves after `ms`, or rejects with `linkAbortReason(signal)` when it aborts first. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

/** The interval the phones poll a slot they wait for: once a second (the relay's budget is 600 gets). */
export const LINK_POLL_MS = 1_000;

/**
 * Why each link signal was aborted. React Native's AbortSignal is the
 * `abort-controller` package's: `aborted` and the abort event, no `reason` and
 * no `throwIfAborted` (abort-signal-surface.test.ts). So the link
 * keeps the reason itself, keyed by the signal: "the owner left" and "the link
 * ended" stay two facts on a device, not one bare abort.
 */
const linkAbortReasons = new WeakMap<AbortSignal, Error>();

/** Abort `controller` for `why`; the first reason stands. */
export function abortLink(controller: AbortController, why: Error): void {
  if (controller.signal.aborted) return;
  linkAbortReasons.set(controller.signal, why);
  controller.abort();
}

/** The error an aborted link signal ends with: its reason, or a bare abort when none was given. */
export function linkAbortReason(signal: AbortSignal): Error {
  return linkAbortReasons.get(signal) ?? new Error("aborted");
}

/** Throw the signal's abort reason when it is aborted. */
export function throwIfLinkAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw linkAbortReason(signal);
}

/**
 * Run one relay call, retrying a transient failure until `deadlineMs`: then the
 * link ends `link-relay-unavailable`. A final refusal is thrown at once.
 */
export async function withRelayRetry<T>(
  call: () => Promise<T>,
  deadlineMs: number,
  timer: LinkTimer,
  signal?: AbortSignal,
): Promise<T> {
  let wait = 500;
  for (;;) {
    throwIfLinkAborted(signal);
    try {
      return await call();
    } catch (err) {
      if (!(err instanceof LinkRelayTransientError)) throw err;
      if (timer.nowMs() + wait >= deadlineMs) {
        throw new DeviceLinkError("link-relay-unavailable", null, err.message);
      }
      await timer.sleep(wait, signal);
      wait = Math.min(wait * 2, 4_000);
    }
  }
}

/**
 * Poll until slot `slot` exists, or `deadlineMs` passes (`link-expired`: the
 * other side did not write its next slot in time). Returns that slot's blob.
 */
export async function awaitLinkSlot(
  relay: LinkRelay,
  at: { rvId: Uint8Array; auth: Uint8Array },
  slot: LinkSlot,
  deadlineMs: () => number,
  timer: LinkTimer,
  signal?: AbortSignal,
  pollMs: number = LINK_POLL_MS,
): Promise<Uint8Array> {
  for (;;) {
    throwIfLinkAborted(signal);
    const slots = await withRelayRetry(
      () => relay.get({ ...at, afterSlot: slot - 1, signal }),
      deadlineMs(),
      timer,
      signal,
    );
    const found = slots.find(s => s.slot === slot);
    if (found) return found.blob;
    if (timer.nowMs() + pollMs >= deadlineMs()) throw new DeviceLinkError("link-expired");
    await timer.sleep(pollMs, signal);
  }
}
