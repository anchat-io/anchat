/**
 * The door sockets: one anonymous socket per door.
 *
 *   wss://<namespace gateway>/v1/functions/rpc-router/ws?cap=<token>
 *
 * A socket opened with a door's capability carries no account and no session
 * (`doors.go`); the router answers four ops on it (`mailbox.deposit`,
 * `door.keys`, `door.profile`, `door.presence`) and refuses every other frame.
 * Frames are the credential socket's: `{kind:"rpc", id, op, payload}` out, an
 * `rpc_result` / `rpc_error` with the same id back.
 *
 * WHY ONE PER DOOR, AND NEVER THE CREDENTIAL SOCKET. A deposit sent on the
 * account's own socket would name its sender to the server — the one fact the
 * delivery plane exists to withhold. So a door socket that is refused or closes
 * is opened again by the next request on it; it is never replaced by the
 * credential socket. (Without a relay, the server can still correlate the two
 * sockets of one phone by address: residual R1.)
 *
 * BOUNDS. At most `maxOpen` open (the least recently used idle one is closed to
 * make room; with all busy, a request waits for one to free), each closed after
 * `idleCloseMs` with nothing in flight, and upgrades paced at
 * `upgradesPerMinute` — under Orama's per-address budget, which every user
 * behind one address shares (a per-capability one is asked of Orama). A
 * request over the pace waits; it is not a failure.
 *
 * A server answer is an `RpcError` with the server's code; anything the socket
 * itself did (it never opened, it closed under the request, the request timed
 * out, the pool stopped) is a `DoorSocketError`: a transport fact, retryable,
 * that never reads as an answer. A deadline that passed while the app was suspended is
 * `interrupted`, not `timeout` (`suspension.ts`): the device's time ran out, not the door's.
 *
 * UPGRADE REFUSALS ARE NAMED. The gateway judges the capability at the upgrade.
 * Its answers the pool can read are application close codes on the socket
 * (`DOOR_CLOSE_CODES`): 4403, the capability is dead — `DOOR_CLOSED`, as a
 * deposit's answer says it, and the door is never upgraded again in this pool;
 * 4429, rate limited — `RATE_LIMITED` with the reason's `retry_after` seconds,
 * and that door is paused until then. A refusal it cannot read (an HTTP status
 * before the socket opened: React Native reports it only as an error event's
 * text, which is never parsed) is a failed upgrade: that door is not upgraded
 * again before its own backoff (`DOOR_SOCKETS.unopenedBackoff*`), each failure
 * said by name with the door and the count, and a call inside the backoff fails
 * at once (`backing_off`) carrying both. Before this, every request re-upgraded
 * a dead door and failed `unopened`, for ever.
 */

import { DOOR_SOCKETS, GROUP_FANOUT } from "@/config/deliveryTiming";
import { logger } from "@/infrastructure/logger";
import { RpcError, type RpcErrorInfo } from "@/infrastructure/sync/types";
import { deadlineHeldBySuspension } from "@/infrastructure/sync/suspension";
import { generateUUID } from "@/shared/uuid";
import type { DoorCaller, DoorOp, HeldDoor, TokenDoorCaller } from "./interfaces";

/** The slice of a WebSocket the pool uses (React Native's and the tests' both). */

/** The pool's bounds: `DOOR_SOCKETS` by default, any of them set for a test. */
type DoorSocketConfig = { [K in keyof typeof DOOR_SOCKETS]: number };
export interface DoorSocketLike {
  send(data: string): void;
  close(): void;
  onopen: (() => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: unknown) => void) | null;
}

export type DoorSocketFailure =
  | "unopened"
  | "open_timeout"
  | "closed"
  | "timeout"
  /** The request's (or the upgrade's) deadline passed while the app was suspended. */
  | "interrupted"
  | "stopped"
  /** The door's upgrade failed and its backoff has not passed: nothing was tried. */
  | "backing_off";

/**
 * The gateway's application close codes on a door socket (Orama `ws_capability.go`): the
 * capability is dead (4403), or its upgrades are rate limited (4429, the reason the
 * `retry_after` seconds as a decimal integer).
 */
export const DOOR_CLOSE_CODES = { capabilityDead: 4403, rateLimited: 4429 } as const;

/** The socket failed the request; the server answered nothing. */
export class DoorSocketError extends Error {
  readonly failure: DoorSocketFailure;
  /**
   * For a failed upgrade (`unopened`, `open_timeout`, `backing_off`): how many upgrades of this
   * door failed in a row, and when the next may be tried.
   */
  readonly upgrade?: { attempts: number; retryAtMs: number };
  constructor(
    failure: DoorSocketFailure,
    message: string,
    upgrade?: { attempts: number; retryAtMs: number },
  ) {
    super(`door socket: ${message} [${failure}]`);
    this.name = "DoorSocketError";
    this.failure = failure;
    if (upgrade) this.upgrade = upgrade;
  }
}

/** A door id fit for a log line: a door known only by its token is never named by it. */
function loggedDoorId(doorId: string): string {
  return doorId.startsWith("token:") ? "(token door)" : doorId;
}

export interface DoorSocketPoolDeps {
  /** The router's socket URL, e.g. `${gateway}/v1/functions/rpc-router/ws`. */
  socketUrl: string;
  open: (url: string) => DoorSocketLike;
  now?: () => number;
  config?: Partial<DoorSocketConfig>;
  /** The group fan-out lane's bounds (`GROUP_FANOUT`), any of them set for a test. */
  groupConfig?: Partial<Pick<DoorSocketConfig, "maxOpen" | "upgradesPerMinute" | "idleCloseMs">>;
}

type Lane = "normal" | "group";

interface Pending {
  op: string;
  resolve: (value: unknown) => void;
  reject: (err: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
  /** When the frame went out, for its deadline (`requestTimeoutMs`). */
  sentAt: number;
}

interface Entry {
  doorId: string;
  ws: DoorSocketLike;
  opened: Promise<void>;
  /**
   * Settles `opened` as failed: every drop of a socket that never opened does it, so a request
   * awaiting the open never waits on a socket the pool let go (a `stop` mid-upgrade held its
   * caller's pairwise turn for ever).
   */
  failOpen: (err: unknown) => void;
  isOpen: boolean;
  pending: Map<string, Pending>;
  idleTimer: ReturnType<typeof setTimeout> | null;
  /** Ends an upgrade that never completes; cleared once the socket opens or is dropped. */
  openTimer: ReturnType<typeof setTimeout> | null;
  lastUsedMs: number;
  lane: Lane;
}

export class DoorSocketPool implements DoorCaller, TokenDoorCaller {
  private readonly sockets = new Map<string, Entry>();
  /** Requests waiting for room under `maxOpen`, in order. A freed slot wakes the first. */
  private readonly roomWaiters: Array<() => void> = [];
  /**
   * Requests waiting for the upgrade pace. Apart from `roomWaiters` on purpose:
   * a freed slot must wake a request waiting for ROOM, never one that only waits
   * out the pace and would put the room waiter's wake to nothing.
   */
  private readonly paceWakers: Array<() => void> = [];
  /** When each recent upgrade was opened, for the pace. */
  private upgradesAtMs: number[] = [];
  /** The same, for the group lane: its own pace, its own bound, never the 15 a minute. */
  private groupUpgradesAtMs: number[] = [];
  /** No group upgrade starts before this (a 429 `Retry-After`, `pauseLane`). */
  private groupPausedUntilMs = 0;
  /** Doors whose upgrade failed unread, in a row: how many, and when the next may be tried. */
  private readonly upgradeFailures = new Map<string, { attempts: number; retryAtMs: number }>();
  /** Doors the gateway closed 4429: no upgrade of the door before this. */
  private readonly doorPausedUntilMs = new Map<string, number>();
  /**
   * Doors the gateway closed 4403 (a dead capability): answered `DOOR_CLOSED` at once from here
   * on, never upgraded again. In memory: a capability never comes back to life.
   */
  private readonly deadDoors = new Set<string>();
  private stopped = false;
  private readonly cfg: DoorSocketConfig;
  private readonly groupCfg: Pick<
    DoorSocketConfig,
    "maxOpen" | "upgradesPerMinute" | "idleCloseMs"
  >;
  private readonly now: () => number;

  constructor(private readonly deps: DoorSocketPoolDeps) {
    this.cfg = { ...DOOR_SOCKETS, ...deps.config };
    this.groupCfg = {
      maxOpen: GROUP_FANOUT.maxOpen,
      upgradesPerMinute: GROUP_FANOUT.upgradesPerMinute,
      idleCloseMs: GROUP_FANOUT.idleCloseMs,
      ...deps.groupConfig,
    };
    this.now = deps.now ?? Date.now;
  }

  /** How many sockets are open or opening now. */
  openCount(): number {
    return this.sockets.size;
  }

  /**
   * Send `op` on `door`'s socket and answer the server's result. Rejects with
   * an `RpcError` for a server answer, a `DoorSocketError` for the socket's own
   * failure.
   */
  async call(
    door: HeldDoor,
    op: DoorOp,
    payload: Record<string, unknown>,
    opts?: { lane?: "group" },
  ): Promise<unknown> {
    if (this.stopped) throw new DoorSocketError("stopped", "the pool is stopped");
    this.refuseUnupgradable(door.doorId, op);
    const entry = await this.socketFor(door, opts?.lane === "group" ? "group" : "normal");
    await entry.opened;
    if (this.stopped) throw new DoorSocketError("stopped", "the pool is stopped");
    // Dropped between its open and this request (idle, closed to make room, or closed by the
    // gateway at once: its named answer, 4403 / 4429, is the request's).
    if (this.sockets.get(door.doorId) !== entry) {
      this.refuseUnupgradable(door.doorId, op);
      throw new DoorSocketError("closed", `${op}: the socket closed before it was sent`);
    }
    return new Promise((resolve, reject) => {
      const id = generateUUID();
      const sentAt = this.now();
      const timer = setTimeout(() => {
        entry.pending.delete(id);
        this.armIdle(entry);
        // A timer that fired far past its due time was held back by the app being
        // suspended (`suspension.ts`): interrupted, not the door's timeout.
        // MUTATION: always `timeout` — a minute in the background reads as a door that never answered.
        reject(
          this.heldBySuspension(sentAt)
            ? new DoorSocketError("interrupted", `${op} had no answer: the app was suspended`)
            : new DoorSocketError("timeout", `${op} had no answer`),
        );
      }, this.cfg.requestTimeoutMs);
      entry.pending.set(id, { op, resolve, reject, timer, sentAt });
      this.disarmIdle(entry);
      entry.lastUsedMs = sentAt;
      try {
        entry.ws.send(JSON.stringify({ kind: "rpc", id, op, payload }));
      } catch (err) {
        clearTimeout(timer);
        entry.pending.delete(id);
        this.drop(entry, "closed", `the frame could not be written: ${String(err)}`);
        reject(new DoorSocketError("closed", `${op} could not be written`));
      }
    });
  }

  /**
   * `call` for a door known by its token alone. Its socket is keyed by the
   * token, in memory only: the pool never writes a door down.
   */
  callWithToken(token: string, op: DoorOp, payload: Record<string, unknown>): Promise<unknown> {
    return this.call(
      { doorId: `token:${token}`, token, expiresMin: 0, handshake: null },
      op,
      payload,
    );
  }

  /**
   * The server answered 429 with a `Retry-After`: the group lane starts no
   * upgrade before `untilMs`. A request waits for it; it is not a failure. The
   * pause only ever moves later.
   */
  pauseLane(lane: "group", untilMs: number): void {
    if (lane === "group") this.groupPausedUntilMs = Math.max(this.groupPausedUntilMs, untilMs);
  }

  /**
   * The network is back (the account socket connected again): every door's count of failed
   * upgrades and its backoff are forgotten — failures during an outage say nothing of the door.
   * A dead capability (4403) and a gateway's pause (4429) are the gateway's word and stay.
   */
  networkBack(): void {
    this.upgradeFailures.clear();
  }

  /** Close every socket and fail what is in flight; later calls are refused. */
  async stop(): Promise<void> {
    this.stopped = true;
    for (const entry of [...this.sockets.values()]) {
      this.drop(entry, "stopped", "the pool stopped");
    }
    for (const wake of this.roomWaiters.splice(0)) wake();
    for (const wake of this.paceWakers.splice(0)) wake();
  }

  /**
   * A door the gateway refused is not upgraded again before it may be: dead (`DOOR_CLOSED`),
   * paused by its 429 (`RATE_LIMITED`, the seconds left), or inside its backoff (`backing_off`).
   * A socket already open for it is used as it is.
   */
  private refuseUnupgradable(doorId: string, op: string): void {
    if (this.sockets.has(doorId)) return;
    if (this.deadDoors.has(doorId)) throw doorClosedError("the door's capability is dead");
    const now = this.now();
    const paused = this.doorPausedUntilMs.get(doorId);
    if (paused !== undefined) {
      if (paused > now) throw rateLimitedError(Math.ceil((paused - now) / 1000));
      this.doorPausedUntilMs.delete(doorId);
    }
    const failed = this.upgradeFailures.get(doorId);
    if (failed && failed.retryAtMs > now) {
      throw new DoorSocketError(
        "backing_off",
        `${op}: the door's upgrade failed ${failed.attempts} time(s); next try in ${failed.retryAtMs - now} ms`,
        { ...failed },
      );
    }
  }

  /** An upgrade that failed with nothing the pool can read: the door's backoff moves on. */
  private upgradeFailed(
    doorId: string,
    failure: DoorSocketFailure,
  ): {
    attempts: number;
    retryAtMs: number;
  } {
    const attempts = (this.upgradeFailures.get(doorId)?.attempts ?? 0) + 1;
    const backoffMs = Math.min(
      this.cfg.unopenedBackoffBaseMs * 2 ** (attempts - 1),
      this.cfg.unopenedBackoffMaxMs,
    );
    const state = { attempts, retryAtMs: this.now() + backoffMs };
    this.upgradeFailures.set(doorId, state);
    // MUTATION: not said — a dead door's upgrades fail with nothing naming which door or how often.
    logger.warn("door_socket.upgrade_failed", {
      door_id: loggedDoorId(doorId),
      failure,
      attempts,
      backoff_ms: backoffMs,
    });
    return state;
  }

  private laneOpen(lane: Lane): number {
    let n = 0;
    for (const e of this.sockets.values()) if (e.lane === lane) n++;
    return n;
  }

  private laneMax(lane: Lane): number {
    return lane === "group" ? this.groupCfg.maxOpen : this.cfg.maxOpen;
  }

  private async socketFor(door: HeldDoor, lane: Lane): Promise<Entry> {
    for (;;) {
      const held = this.sockets.get(door.doorId);
      if (held) return held;
      if (this.laneOpen(lane) >= this.laneMax(lane) && !this.closeLeastRecentIdle(lane)) {
        await new Promise<void>(resolve => this.roomWaiters.push(resolve));
        if (this.stopped) throw new DoorSocketError("stopped", "the pool is stopped");
        continue;
      }
      await this.paceUpgrade(lane);
      if (this.stopped) throw new DoorSocketError("stopped", "the pool is stopped");
      // Another request may have opened this door's socket while this one waited.
      const opened = this.sockets.get(door.doorId);
      if (opened) return opened;
      if (this.laneOpen(lane) >= this.laneMax(lane)) continue;
      return this.openSocket(door, lane);
    }
  }

  /** Waits until another upgrade fits the lane's pace (and its pause); records it. */
  private async paceUpgrade(lane: Lane): Promise<void> {
    const perMinute =
      lane === "group" ? this.groupCfg.upgradesPerMinute : this.cfg.upgradesPerMinute;
    for (;;) {
      const now = this.now();
      const recent = (lane === "group" ? this.groupUpgradesAtMs : this.upgradesAtMs).filter(
        at => at > now - 60_000,
      );
      if (lane === "group") this.groupUpgradesAtMs = recent;
      else this.upgradesAtMs = recent;
      const paused = lane === "group" ? Math.max(0, this.groupPausedUntilMs - now) : 0;
      if (paused === 0 && recent.length < perMinute) {
        recent.push(now);
        return;
      }
      const waitMs = Math.max(paused, paused === 0 ? recent[0] + 60_000 - now : 0);
      logger.info("door_socket.upgrade_paced", { wait_ms: waitMs, lane });
      // Ended early by `stop`.
      await new Promise<void>(resolve => {
        const timer = setTimeout(wake, waitMs);
        const waiters = this.paceWakers;
        function wake() {
          clearTimeout(timer);
          const at = waiters.indexOf(wake);
          if (at >= 0) waiters.splice(at, 1);
          resolve();
        }
        waiters.push(wake);
      });
      if (this.stopped) return;
    }
  }

  private openSocket(door: HeldDoor, lane: Lane): Entry {
    const url = `${this.deps.socketUrl}?cap=${encodeURIComponent(door.token)}`;
    const ws = this.deps.open(url);
    let markOpen!: () => void;
    let markUnopened!: (err: unknown) => void;
    const opened = new Promise<void>((resolve, reject) => {
      markOpen = resolve;
      markUnopened = reject;
    });
    // Nothing waits on `opened` when the socket fails before a request awaits it.
    opened.catch(() => {});
    const entry: Entry = {
      doorId: door.doorId,
      ws,
      opened,
      failOpen: err => markUnopened(err),
      isOpen: false,
      pending: new Map(),
      idleTimer: null,
      openTimer: null,
      lastUsedMs: this.now(),
      lane,
    };
    this.sockets.set(door.doorId, entry);
    // An upgrade the network never answers would hold its caller and its slot
    // for ever: it ends, by name, after the time a request is given.
    const openedAt = this.now();
    entry.openTimer = setTimeout(() => {
      entry.openTimer = null;
      if (this.sockets.get(door.doorId) !== entry) return;
      // An upgrade the app's suspension held back says nothing of the door: no backoff.
      if (this.heldBySuspension(openedAt)) {
        const why = "the socket did not open: the app was suspended";
        markUnopened(new DoorSocketError("interrupted", why));
        this.drop(entry, "interrupted", why);
        return;
      }
      const upgrade = this.upgradeFailed(door.doorId, "open_timeout");
      markUnopened(new DoorSocketError("open_timeout", "the socket did not open in time", upgrade));
      this.drop(entry, "open_timeout", "the socket did not open in time", upgrade);
    }, this.cfg.requestTimeoutMs);
    ws.onopen = () => {
      if (entry.openTimer) clearTimeout(entry.openTimer);
      entry.openTimer = null;
      entry.isOpen = true;
      // An upgrade went through: the door's backoff starts again from nothing.
      this.upgradeFailures.delete(door.doorId);
      markOpen();
    };
    ws.onmessage = ev => this.onFrame(entry, ev.data);
    let errorDrop: ReturnType<typeof setTimeout> | null = null;
    const fail = (why: string, close?: { code?: unknown; reason?: unknown }) => {
      if (errorDrop) clearTimeout(errorDrop);
      errorDrop = null;
      if (this.sockets.get(door.doorId) !== entry) return;
      // The gateway's word on the capability, as an answer (`DOOR_CLOSE_CODES`).
      const answer = closeAnswerOf(close);
      if (answer) {
        if (answer.code === "DOOR_CLOSED") this.deadDoors.add(door.doorId);
        else {
          const after = Number(answer.details?.retry_after);
          this.doorPausedUntilMs.set(door.doorId, this.now() + after * 1000);
        }
        logger.info("door_socket.refused", {
          door_id: loggedDoorId(door.doorId),
          code: answer.code,
          ...(answer.details ? { retry_after: answer.details.retry_after } : {}),
        });
        if (!entry.isOpen) markUnopened(answer);
        this.dropWith(entry, answer);
        return;
      }
      if (!entry.isOpen) {
        const upgrade = this.upgradeFailed(door.doorId, "unopened");
        markUnopened(new DoorSocketError("unopened", why, upgrade));
        this.drop(entry, "unopened", why, upgrade);
        return;
      }
      this.drop(entry, "closed", why);
    };
    // An error event carries no code, and on React Native the close with the code follows it in
    // the same turn: the close decides; the error alone drops the socket only if none follows.
    // MUTATION: dropped at the error — the close's 4403 is never read and the door fails
    //   `unopened` for ever.
    ws.onerror = () => {
      if (errorDrop) return;
      errorDrop = setTimeout(() => fail("the socket failed"), 0);
    };
    ws.onclose = ev => {
      const e = (ev ?? {}) as { code?: unknown; reason?: unknown };
      fail("the socket closed", { code: e.code, reason: e.reason });
    };
    return entry;
  }

  private onFrame(entry: Entry, data: unknown): void {
    let frame: Record<string, unknown>;
    try {
      frame =
        typeof data === "string"
          ? (JSON.parse(data) as Record<string, unknown>)
          : (data as Record<string, unknown>);
    } catch {
      logger.warn("door_socket.frame_unreadable", {});
      return;
    }
    const kind = frame.kind;
    if (kind === "pong") return;
    if (kind !== "rpc_result" && kind !== "rpc_error") {
      logger.warn("door_socket.frame_unexpected", { kind: String(kind) });
      return;
    }
    const id = String(frame.id ?? "");
    const pending = entry.pending.get(id);
    if (!pending) return;
    clearTimeout(pending.timer);
    entry.pending.delete(id);
    entry.lastUsedMs = this.now();
    this.armIdle(entry);
    // A socket that just answered is idle, and idle is what a request waiting for
    // ROOM can close: wake them now, not at the idle timer (a group send of 256
    // members waits on room for most of its sockets).
    for (const wake of this.roomWaiters.splice(0)) wake();
    if (kind === "rpc_result") {
      pending.resolve(frame.result ?? null);
      return;
    }
    const info = frame.error as RpcErrorInfo | undefined;
    pending.reject(
      new RpcError(
        info && typeof info.code === "string"
          ? info
          : { code: "SERVER_ERROR", message: "an error frame with no error", retryable: false },
      ),
    );
  }

  /** The socket is gone: what it carried fails, by the socket's own name. */
  private drop(
    entry: Entry,
    failure: DoorSocketFailure,
    why: string,
    upgrade?: { attempts: number; retryAtMs: number },
  ): void {
    this.dropWith(entry, op => new DoorSocketError(failure, `${op}: ${why}`, upgrade));
  }

  /** The socket is gone: what it carried fails with `err` (the gateway's answer, or the socket's). */
  private dropWith(entry: Entry, err: RpcError | ((op: string) => DoorSocketError)): void {
    if (this.sockets.get(entry.doorId) !== entry) return;
    this.sockets.delete(entry.doorId);
    this.disarmIdle(entry);
    if (entry.openTimer) clearTimeout(entry.openTimer);
    entry.openTimer = null;
    entry.ws.onopen = null;
    entry.ws.onmessage = null;
    entry.ws.onerror = null;
    entry.ws.onclose = null;
    entry.ws.close();
    // MUTATION: `opened` left unsettled — a request awaiting the upgrade hangs after a stop.
    if (!entry.isOpen) entry.failOpen(err instanceof RpcError ? err : err("the upgrade"));
    for (const p of entry.pending.values()) {
      clearTimeout(p.timer);
      p.reject(err instanceof RpcError ? err : this.ownFailure(p, err(p.op)));
    }
    entry.pending.clear();
    // Every waiter looks again: each lane has its own bound, so the first in line may be the wrong lane.
    for (const wake of this.roomWaiters.splice(0)) wake();
  }

  /**
   * Whether a deadline of `requestTimeoutMs` counted from `startedAt` passed while the app
   * was suspended (`suspension.ts`).
   */
  private heldBySuspension(startedAt: number): boolean {
    return deadlineHeldBySuspension(startedAt, this.cfg.requestTimeoutMs, this.now());
  }

  /**
   * A request's failure when its socket is dropped: `interrupted` when its deadline passed
   * while the app was suspended and the close only beat the overdue timer, as the timer says.
   */
  private ownFailure(p: Pending, failed: DoorSocketError): DoorSocketError {
    if (failed.failure === "stopped" || !this.heldBySuspension(p.sentAt)) return failed;
    return new DoorSocketError(
      "interrupted",
      `${p.op}: the socket closed while the app was suspended`,
    );
  }

  /** Make room under `maxOpen`: the least recently used socket with nothing in flight. */
  private closeLeastRecentIdle(lane: Lane): boolean {
    let oldest: Entry | null = null;
    for (const entry of this.sockets.values()) {
      if (entry.lane !== lane || entry.pending.size > 0 || !entry.isOpen) continue;
      if (!oldest || entry.lastUsedMs < oldest.lastUsedMs) oldest = entry;
    }
    if (!oldest) return false;
    this.drop(oldest, "closed", "closed to make room");
    return true;
  }

  private armIdle(entry: Entry): void {
    if (entry.pending.size > 0 || entry.idleTimer) return;
    entry.idleTimer = setTimeout(
      () => {
        entry.idleTimer = null;
        if (entry.pending.size === 0) this.drop(entry, "closed", "idle");
      },
      entry.lane === "group" ? this.groupCfg.idleCloseMs : this.cfg.idleCloseMs,
    );
  }

  private disarmIdle(entry: Entry): void {
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }
}

function doorClosedError(message: string): RpcError {
  return new RpcError({ code: "DOOR_CLOSED", message, retryable: false });
}

function rateLimitedError(retryAfterS: number): RpcError {
  return new RpcError({
    code: "RATE_LIMITED",
    message: "the door's upgrades are rate limited",
    retryable: true,
    details: { retry_after: retryAfterS },
  });
}

/**
 * A close the gateway named (`DOOR_CLOSE_CODES`), as the answer it is; null for any other close.
 * 4429's reason is its `retry_after` seconds; a reason that is not a positive integer is read as
 * one second (the pause is the gateway's to set, and an unreadable one must still pause).
 */
function closeAnswerOf(close?: { code?: unknown; reason?: unknown }): RpcError | null {
  if (!close) return null;
  if (close.code === DOOR_CLOSE_CODES.capabilityDead) {
    return doorClosedError("the gateway closed the door's capability (4403)");
  }
  if (close.code === DOOR_CLOSE_CODES.rateLimited) {
    const s = typeof close.reason === "string" ? Number(close.reason.trim()) : NaN;
    return rateLimitedError(Number.isInteger(s) && s > 0 ? s : 1);
  }
  return null;
}
