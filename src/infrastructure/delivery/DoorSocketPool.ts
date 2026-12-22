/**
 * The door sockets: one anonymous socket per door capability.
 *
 *   wss://<namespace gateway>/v1/functions/rpc-router/ws?namespace=<ns>&cap=<token>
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
 * ONE SOCKET PER CAPABILITY. A socket is keyed by the token it is opened with, whoever asks
 * and however they name the door (a held door, or its token alone): a friend code's check and
 * the request sent through the same code share one upgrade. However many requests ask for a
 * door that is not open, it is upgraded once and they all get that upgrade's answer.
 *
 * WHICH UPGRADES NAME THE NAMESPACE. The gateway counts an upgrade that names the namespace
 * against its own capability and a large ceiling per address; one that names none, against the
 * address alone, a small budget every phone behind it shares (`GROUP_FANOUT`). A door one
 * holder alone presents names it: a door handed to this account (a contact's, its own, a
 * group member's) and a friend code's door. An intro door does not: every stranger who found
 * the account presents the same one, and a count kept per capability would be shared between
 * them. Nor do the call and relay capabilities. The host already names the namespace.
 *
 * BOUNDS. At most `maxOpen` open per lane (the least recently used idle one is closed to make
 * room; with all busy, an upgrade waits for one to free), each closed after `idleCloseMs` with
 * nothing in flight, and upgrades drawn from a budget per lane (`upgradeBurst`, refilled at
 * `upgradesPerMinute`), those counted on the address held as well to the 15 in any 60 s the pool
 * always kept (`addressUpgradesPerMinute`). A request over the budget waits; it is not a failure.
 * A gateway that answers an upgrade naming the namespace 4429 is not counting it per capability:
 * every upgrade of this phone is then held to the address's 15 until a minute passes with no
 * other such answer (`addressFallbackMs`), so phones sharing an address do not all pause.
 *
 * A DOOR ASKED FROM BOTH LANES. A request of the person's lane that joins an upgrade waiting in
 * the group lane moves it to its own lane: a message or a call never waits behind a group send's
 * queue or its pause.
 *
 * WHO GOES FIRST. A request says what it is for (`DoorClass`): the person's, what lets
 * received messages show, or what can wait. WHEN an upgrade happens depends only on the
 * budget, the room and whether anyone waits; the class decides only WHICH waiting door it
 * opens: the person's first, but never more than `interactiveRun` in a row while another class
 * waits. Nothing of the class leaves the phone: the address and the frames are the same, and a
 * budget kept in reserve for the person was refused because the server could count it.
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

import type { PlaneCountSink } from "./planeCount";
import { DOOR_SOCKETS, GROUP_FANOUT } from "@/config/deliveryTiming";
import { logger } from "@/infrastructure/logger";
import { RpcError, type RpcErrorInfo } from "@/infrastructure/sync/types";
import { deadlineHeldBySuspension } from "@/infrastructure/sync/suspension";
import type { HeldTurn } from "@/shared/turns";
import { generateUUID } from "@/shared/uuid";
import type {
  DoorAsk,
  DoorCaller,
  DoorClass,
  DoorOp,
  DoorPool,
  HeldDoor,
  TokenAsk,
  TokenDoorCaller,
} from "./interfaces";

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
  /** The namespace the gateway's host names (`ENV.NAMESPACE`), named again by an upgrade that counts on its capability. */
  namespace: string;
  open: (url: string) => DoorSocketLike;
  now?: () => number;
  config?: Partial<DoorSocketConfig>;
  /** The group fan-out lane's bounds (`GROUP_FANOUT`), any of them set for a test. */
  groupConfig?: Partial<GroupConfig>;
  /** What this phone asks of its address, counted (`planeCount.ts`); measurement only. */
  count?: PlaneCountSink;
}

type Lane = "normal" | "group";

type GroupConfig = Pick<
  DoorSocketConfig,
  "maxOpen" | "upgradesPerMinute" | "upgradeBurst" | "idleCloseMs"
>;

/** The classes' rank: a joiner or a raise only ever moves an upgrade up. */
const CLASS_RANK: Record<DoorClass, number> = { background: 0, arrival: 1, interactive: 2 };

interface Pending {
  op: string;
  resolve: (value: unknown) => void;
  reject: (err: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
  /** When the frame went out, for its deadline (`requestTimeoutMs`). */
  sentAt: number;
}

interface Entry {
  /** The token the socket was opened with: what the pool keys it by. */
  key: string;
  /** The door's id, for a log line alone (`loggedDoorId`). */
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
  /** Whether its address named the namespace. */
  vouched: boolean;
  /**
   * The requests it was opened for that have not sent their frame (or given up) yet: until then
   * it is not idle, so it is never closed to make room under a request re-taking its turn.
   */
  awaited: number;
}

/** The one upgrade a door waits for, whoever asked for it. */
interface Upgrade {
  key: string;
  door: HeldDoor;
  lane: Lane;
  /** Whether it names the namespace; when not, it draws from the address budget as well. */
  vouched: boolean;
  /** The highest class among those who asked. */
  cls: DoorClass;
  /** Its place among the waiters of its class: the oldest goes first. */
  order: number;
  askedAt: number;
  /** How many upgrades of its lane waited ahead of it when it was asked. */
  ahead: number;
  answer: Promise<Entry>;
  resolve: (entry: Entry) => void;
  reject: (err: unknown) => void;
  /** The socket it opened, once granted. */
  granted: Entry | null;
  /** The requests waiting on it, joiners included. */
  askers: number;
}

/** A budget of upgrades: at most `burst`, refilled continuously at `perMinute`. */
interface Budget {
  tokens: number;
  atMs: number;
  burst: number;
  perMinute: number;
}

/**
 * The budget as it stands at `now`: what the time since the last look refilled, never above the
 * burst — a day suspended gives no more than a burst.
 */
function refill(b: Budget, now: number): void {
  if (now > b.atMs)
    b.tokens = Math.min(b.burst, b.tokens + ((now - b.atMs) * b.perMinute) / 60_000);
  b.atMs = Math.max(b.atMs, now);
}

/** How long until the budget holds a whole upgrade again. */
function msToNextUpgrade(b: Budget): number {
  return b.tokens >= 1 ? 0 : Math.ceil(((1 - b.tokens) * 60_000) / b.perMinute);
}

/** Whether a held door names the namespace at its upgrade: every door but an intro door. */
function vouchedHeldDoor(door: HeldDoor): boolean {
  return !door.handshake?.paysIntroToken;
}

export class DoorSocketPool implements DoorPool {
  /** The sockets open or opening, by token. */
  private readonly sockets = new Map<string, Entry>();
  /** The upgrades waiting, by token: one per door, joined by every request for it. */
  private readonly upgrades = new Map<string, Upgrade>();
  /** The same upgrades, per lane, in the order they were asked (`order` within a class). */
  private readonly queues: Record<Lane, Upgrade[]> = { normal: [], group: [] };
  private nextOrder = 0;
  /** Per lane: grants in a row to a higher class while a lower one waited (`pick`). */
  private readonly runs: Record<Lane, { sinceArrival: number; sinceBackground: number }> = {
    normal: { sinceArrival: 0, sinceBackground: 0 },
    group: { sinceArrival: 0, sinceBackground: 0 },
  };
  private readonly budgets: Record<Lane, Budget>;
  /** When each recent upgrade counted against the address was opened, any lane. */
  private addressUpgradesAtMs: number[] = [];
  /** Until this, every upgrade is counted against the address (a 4429 that named the namespace). */
  private countedOnAddressUntilMs = 0;
  /** Per lane: the timer that looks again when the budget refills or a pause ends. */
  private readonly wakes: Record<Lane, ReturnType<typeof setTimeout> | null> = {
    normal: null,
    group: null,
  };
  private pumping = false;
  private pumpAgain = false;
  /** Doors held as the person's (`raise`), by token, with how many hold each. */
  private readonly raised = new Map<string, number>();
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
  private readonly groupCfg: GroupConfig;
  private readonly now: () => number;

  constructor(private readonly deps: DoorSocketPoolDeps) {
    this.cfg = { ...DOOR_SOCKETS, ...deps.config };
    this.groupCfg = {
      maxOpen: GROUP_FANOUT.maxOpen,
      upgradesPerMinute: GROUP_FANOUT.upgradesPerMinute,
      upgradeBurst: GROUP_FANOUT.upgradeBurst,
      idleCloseMs: GROUP_FANOUT.idleCloseMs,
      ...deps.groupConfig,
    };
    this.now = deps.now ?? Date.now;
    const at = this.now();
    const full = (burst: number, perMinute: number): Budget => ({
      tokens: burst,
      atMs: at,
      burst,
      perMinute,
    });
    this.budgets = {
      normal: full(this.cfg.upgradeBurst, this.cfg.upgradesPerMinute),
      group: full(this.groupCfg.upgradeBurst, this.groupCfg.upgradesPerMinute),
    };
  }

  /** How many sockets are open or opening now. */
  openCount(): number {
    return this.sockets.size;
  }

  /** How many upgrades wait now (one per door, however many requests joined it). */
  waitingCount(): number {
    return this.upgrades.size;
  }

  /**
   * Send `op` on `door`'s socket and answer the server's result. Rejects with
   * an `RpcError` for a server answer, a `DoorSocketError` for the socket's own
   * failure.
   */
  call(
    door: HeldDoor,
    op: DoorOp,
    payload: Record<string, unknown>,
    ask: DoorAsk,
  ): Promise<unknown> {
    return this.request(door, vouchedHeldDoor(door), op, payload, ask);
  }

  /**
   * `call` for a door known by its token alone. It shares the socket of a held door with the
   * same token; the pool never writes a door down.
   */
  callWithToken(
    token: string,
    op: DoorOp,
    payload: Record<string, unknown>,
    ask: TokenAsk,
  ): Promise<unknown> {
    // MUTATION: every token named as vouched — strangers holding one intro door would share
    //   the gateway's count of it.
    const vouched = ask.door === "contact" || ask.door === "qr";
    return this.request(
      { doorId: `token:${token}`, token, expiresMin: 0, handshake: null },
      vouched,
      op,
      payload,
      { cls: ask.cls },
    );
  }

  /**
   * Hold `door` as the person's until the returned release is called (`DoorPool.raise`). Local
   * order alone: the socket it opens is used at once by whoever waited for it.
   */
  raise(door: HeldDoor): () => void {
    const key = door.token;
    this.raised.set(key, (this.raised.get(key) ?? 0) + 1);
    const waiting = this.upgrades.get(key);
    if (waiting) this.promote(waiting, "interactive");
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const n = (this.raised.get(key) ?? 1) - 1;
      if (n > 0) this.raised.set(key, n);
      else this.raised.delete(key);
    };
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

  /** Close every socket and fail what is in flight or waiting; later calls are refused. */
  async stop(): Promise<void> {
    this.stopped = true;
    for (const lane of ["normal", "group"] as const) this.disarmWake(lane);
    for (const entry of [...this.sockets.values()]) {
      this.drop(entry, "stopped", "the pool stopped");
    }
    const waiting = [...this.upgrades.values()];
    this.upgrades.clear();
    this.queues.normal = [];
    this.queues.group = [];
    for (const u of waiting) u.reject(new DoorSocketError("stopped", "the pool is stopped"));
  }

  private async request(
    door: HeldDoor,
    vouched: boolean,
    op: DoorOp,
    payload: Record<string, unknown>,
    ask: DoorAsk,
  ): Promise<unknown> {
    const count = this.deps.count;
    if (!count) return this.requestOnce(door, vouched, op, payload, ask);
    count.door(op, this.raised.has(door.token) ? "interactive" : ask.cls);
    try {
      return await this.requestOnce(door, vouched, op, payload, ask);
    } catch (err) {
      count.failed(err);
      throw err;
    }
  }

  private async requestOnce(
    door: HeldDoor,
    vouched: boolean,
    op: DoorOp,
    payload: Record<string, unknown>,
    ask: DoorAsk,
  ): Promise<unknown> {
    if (this.stopped) throw new DoorSocketError("stopped", "the pool is stopped");
    const key = door.token;
    this.refuseUnupgradable(key, op);
    const held = this.sockets.get(key);
    const entry =
      held ?? (await this.upgrade(door, ask.lane === "group" ? "group" : "normal", vouched, ask));
    // Opened for this request: not idle until its frame is out or it gave up.
    let awaiting = held === undefined;
    const settle = () => {
      if (!awaiting) return;
      awaiting = false;
      this.unawait(entry);
    };
    try {
      await entry.opened;
      if (this.stopped) throw new DoorSocketError("stopped", "the pool is stopped");
      // Dropped between its open and this request (idle, closed to make room, or closed by the
      // gateway at once: its named answer, 4403 / 4429, is the request's).
      if (this.sockets.get(key) !== entry) {
        this.refuseUnupgradable(key, op);
        throw new DoorSocketError("closed", `${op}: the socket closed before it was sent`);
      }
    } catch (err) {
      settle();
      throw err;
    }
    return new Promise((resolve, reject) => {
      const id = generateUUID();
      const sentAt = this.now();
      const timer = setTimeout(() => {
        entry.pending.delete(id);
        this.armIdle(entry);
        // An idle socket is room an upgrade waiting for it can take.
        this.pump();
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
      settle();
      this.disarmIdle(entry);
      entry.lastUsedMs = sentAt;
      try {
        // MUTATION: the class spread into the frame — the server reads what the person is doing.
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
   * The socket for a door that has none: the upgrade already waiting for it (joined, and moved
   * up to the joiner's class), else a new one queued. The caller's turn is given back while it
   * waits (`HeldTurn.aside`): a turn is never held across the wait for an upgrade.
   */
  private upgrade(door: HeldDoor, lane: Lane, vouched: boolean, ask: DoorAsk): Promise<Entry> {
    const key = door.token;
    const cls: DoorClass = this.raised.has(key) ? "interactive" : ask.cls;
    let u = this.upgrades.get(key);
    if (u) {
      // MUTATION: the joiner opens its own socket — two upgrades for one door.
      u.askers += 1;
      // MUTATION: left in the group lane — a message waits out a group send's pause.
      if (u.lane === "group" && lane === "normal") this.moveToLane(u, "normal");
      this.promote(u, cls);
      this.pump();
    } else {
      let resolve!: (entry: Entry) => void;
      let reject!: (err: unknown) => void;
      const answer = new Promise<Entry>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      u = {
        key,
        door,
        lane,
        vouched,
        cls,
        order: this.nextOrder++,
        askedAt: this.now(),
        ahead: this.queues[lane].length,
        answer,
        resolve,
        reject,
        granted: null,
        askers: 1,
      };
      this.upgrades.set(key, u);
      this.queues[lane].push(u);
      this.pump();
    }
    if (u.granted) return Promise.resolve(u.granted);
    return waitAside(u.answer, ask.turn);
  }

  /** A waiting upgrade asked for from another lane waits in that lane's line instead. */
  private moveToLane(u: Upgrade, lane: Lane): void {
    const from = this.queues[u.lane];
    from.splice(from.indexOf(u), 1);
    u.lane = lane;
    u.ahead = this.queues[lane].length;
    this.queues[lane].push(u);
  }

  /** A request opened `entry` for has sent its frame or given up. */
  private unawait(entry: Entry): void {
    entry.awaited = Math.max(0, entry.awaited - 1);
    if (entry.awaited > 0 || entry.pending.size > 0) return;
    // Nobody sent on it: it is idle now, and room an upgrade waiting for it can take.
    if (this.sockets.get(entry.key) === entry) {
      this.armIdle(entry);
      this.pump();
    }
  }

  /** Whether `u` is counted against the address: no namespace, or the gateway would not vouch. */
  private countsOnAddress(u: Upgrade, now: number): boolean {
    return !u.vouched || now < this.countedOnAddressUntilMs;
  }

  /** Whether the address takes another upgrade now: fewer than its 15 in the last 60 s. */
  private addressRoom(now: number): boolean {
    this.addressUpgradesAtMs = this.addressUpgradesAtMs.filter(at => at > now - 60_000);
    return this.addressUpgradesAtMs.length < this.cfg.addressUpgradesPerMinute;
  }

  /** A waiting upgrade asked for by a higher class goes to the end of that class's line. */
  private promote(u: Upgrade, cls: DoorClass): void {
    if (CLASS_RANK[cls] <= CLASS_RANK[u.cls]) return;
    u.cls = cls;
    u.order = this.nextOrder++;
  }

  /**
   * Open every upgrade the budgets and the room allow now, in `pick`'s order; arm a timer for
   * the next refill or the pause's end. Run on every change that can let one through: an upgrade
   * asked, a socket dropped or idle, a timer. Never re-entered: a drop it causes runs it again.
   */
  private pump(): void {
    if (this.pumping) {
      this.pumpAgain = true;
      return;
    }
    this.pumping = true;
    try {
      do {
        this.pumpAgain = false;
        this.pumpLane("normal");
        this.pumpLane("group");
      } while (this.pumpAgain);
    } finally {
      this.pumping = false;
    }
  }

  private pumpLane(lane: Lane): void {
    this.disarmWake(lane);
    const queue = this.queues[lane];
    while (queue.length > 0 && !this.stopped) {
      const now = this.now();
      if (lane === "group" && this.groupPausedUntilMs > now) {
        this.armWake(lane, this.groupPausedUntilMs - now);
        return;
      }
      const budget = this.budgets[lane];
      refill(budget, now);
      // MUTATION: the budget not asked — every waiter is opened at once.
      if (budget.tokens < 1) {
        this.armWake(lane, msToNextUpgrade(budget));
        return;
      }
      // Full, with nothing idle to close: a socket freed or answered runs this again.
      if (this.laneOpen(lane) >= this.laneMax(lane) && !this.idleIn(lane)) return;
      const fit = this.addressRoom(now) ? queue : queue.filter(u => !this.countsOnAddress(u, now));
      if (fit.length === 0) {
        this.armWake(lane, this.addressUpgradesAtMs[0] + 60_000 - now);
        return;
      }
      this.grant(lane, this.pick(lane, fit), fit);
    }
  }

  /**
   * Which waiting upgrade the next one opens: the oldest of the person's, unless it has had
   * `interactiveRun` in a row while what lets messages show waited (then the oldest of those),
   * or the higher classes had that many in a row while background work waited (then the oldest
   * background one). Only an order: whether an upgrade happens now was decided before.
   */
  private pick(lane: Lane, fit: readonly Upgrade[]): Upgrade {
    const oldest = (cls: DoorClass): Upgrade | null => {
      let best: Upgrade | null = null;
      for (const u of fit) if (u.cls === cls && (!best || u.order < best.order)) best = u;
      return best;
    };
    const i = oldest("interactive");
    const a = oldest("arrival");
    const b = oldest("background");
    const run = this.runs[lane];
    const k = this.cfg.interactiveRun;
    // MUTATION: strict priority (no floor) — background work waits for ever while the person is busy.
    if (b && run.sinceBackground >= k) return b;
    if (i && !(a && run.sinceArrival >= k)) return i;
    return (a ?? i ?? b) as Upgrade;
  }

  private grant(lane: Lane, u: Upgrade, fit: readonly Upgrade[]): void {
    // Room made by the least recently used idle socket of the lane (`pumpLane` saw one).
    if (this.laneOpen(lane) >= this.laneMax(lane)) this.closeLeastRecentIdle(lane);
    const queue = this.queues[lane];
    queue.splice(queue.indexOf(u), 1);
    this.upgrades.delete(u.key);
    this.budgets[lane].tokens -= 1;
    const now = this.now();
    if (this.countsOnAddress(u, now)) this.addressUpgradesAtMs.push(now);
    const run = this.runs[lane];
    const waits = (cls: DoorClass) => fit.some(w => w !== u && w.cls === cls);
    run.sinceBackground =
      u.cls === "background" ? 0 : waits("background") ? run.sinceBackground + 1 : 0;
    if (u.cls === "arrival") run.sinceArrival = 0;
    else if (u.cls === "interactive")
      run.sinceArrival = waits("arrival") ? run.sinceArrival + 1 : 0;
    let entry: Entry;
    try {
      entry = this.openSocket(u.door, lane, u.vouched);
    } catch (err) {
      // The socket could not even be made (a malformed address, the platform refusing): the
      // requests waiting on it fail by name, never wait on an upgrade that is gone.
      // MUTATION: thrown out of the pump — its waiters wait for ever.
      // The error's name alone: its text may carry the address, and with it the capability.
      // MUTATION: the error's text logged — a capability token in a log line.
      const name = err instanceof Error ? err.name : typeof err;
      logger.warn("door_socket.open_failed", { error: name });
      u.reject(new DoorSocketError("unopened", `the socket could not be made (${name})`));
      return;
    }
    entry.awaited = u.askers;
    u.granted = entry;
    const waitMs = this.now() - u.askedAt;
    if (waitMs > 0) {
      // On the phone only, and no door named: how long the person's work or the rest waited.
      logger.info("door_socket.upgrade_waited", {
        lane,
        cls: u.cls,
        wait_ms: waitMs,
        ahead: u.ahead,
      });
    }
    u.resolve(entry);
  }

  private armWake(lane: Lane, ms: number): void {
    this.disarmWake(lane);
    this.wakes[lane] = setTimeout(
      () => {
        this.wakes[lane] = null;
        this.pump();
      },
      Math.max(ms, 1),
    );
  }

  private disarmWake(lane: Lane): void {
    const timer = this.wakes[lane];
    if (timer) clearTimeout(timer);
    this.wakes[lane] = null;
  }

  /**
   * A door the gateway refused is not upgraded again before it may be: dead (`DOOR_CLOSED`),
   * paused by its 429 (`RATE_LIMITED`, the seconds left), or inside its backoff (`backing_off`).
   * A socket already open for it is used as it is.
   */
  private refuseUnupgradable(key: string, op: string): void {
    if (this.sockets.has(key)) return;
    if (this.deadDoors.has(key)) throw doorClosedError("the door's capability is dead");
    const now = this.now();
    const paused = this.doorPausedUntilMs.get(key);
    if (paused !== undefined) {
      if (paused > now) throw rateLimitedError(Math.ceil((paused - now) / 1000));
      this.doorPausedUntilMs.delete(key);
    }
    const failed = this.upgradeFailures.get(key);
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
    entry: Entry,
    failure: DoorSocketFailure,
  ): {
    attempts: number;
    retryAtMs: number;
  } {
    const attempts = (this.upgradeFailures.get(entry.key)?.attempts ?? 0) + 1;
    const backoffMs = Math.min(
      this.cfg.unopenedBackoffBaseMs * 2 ** (attempts - 1),
      this.cfg.unopenedBackoffMaxMs,
    );
    const state = { attempts, retryAtMs: this.now() + backoffMs };
    this.upgradeFailures.set(entry.key, state);
    // MUTATION: not said — a dead door's upgrades fail with nothing naming which door or how often.
    logger.warn("door_socket.upgrade_failed", {
      door_id: loggedDoorId(entry.doorId),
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

  /** The address an upgrade opens: the namespace named only for a door one holder presents. */
  private upgradeUrl(token: string, vouched: boolean): string {
    const cap = `cap=${encodeURIComponent(token)}`;
    // MUTATION: the namespace named for every door — an intro door is counted per capability.
    return vouched
      ? `${this.deps.socketUrl}?namespace=${encodeURIComponent(this.deps.namespace)}&${cap}`
      : `${this.deps.socketUrl}?${cap}`;
  }

  private openSocket(door: HeldDoor, lane: Lane, vouched: boolean): Entry {
    // A door opened in one lane and asked from the other is shared, never opened twice.
    const key = door.token;
    const ws = this.deps.open(this.upgradeUrl(key, vouched));
    let markOpen!: () => void;
    let markUnopened!: (err: unknown) => void;
    const opened = new Promise<void>((resolve, reject) => {
      markOpen = resolve;
      markUnopened = reject;
    });
    // Nothing waits on `opened` when the socket fails before a request awaits it.
    opened.catch(() => {});
    const entry: Entry = {
      key,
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
      vouched,
      awaited: 0,
    };
    this.sockets.set(key, entry);
    // An upgrade the network never answers would hold its caller and its slot
    // for ever: it ends, by name, after the time a request is given.
    const openedAt = this.now();
    entry.openTimer = setTimeout(() => {
      entry.openTimer = null;
      if (this.sockets.get(key) !== entry) return;
      // An upgrade the app's suspension held back says nothing of the door: no backoff.
      if (this.heldBySuspension(openedAt)) {
        const why = "the socket did not open: the app was suspended";
        markUnopened(new DoorSocketError("interrupted", why));
        this.drop(entry, "interrupted", why);
        return;
      }
      const upgrade = this.upgradeFailed(entry, "open_timeout");
      markUnopened(new DoorSocketError("open_timeout", "the socket did not open in time", upgrade));
      this.drop(entry, "open_timeout", "the socket did not open in time", upgrade);
    }, this.cfg.requestTimeoutMs);
    ws.onopen = () => {
      if (entry.openTimer) clearTimeout(entry.openTimer);
      entry.openTimer = null;
      entry.isOpen = true;
      // An upgrade went through: the door's backoff starts again from nothing.
      this.upgradeFailures.delete(key);
      markOpen();
    };
    ws.onmessage = ev => this.onFrame(entry, ev.data);
    let errorDrop: ReturnType<typeof setTimeout> | null = null;
    const fail = (why: string, close?: { code?: unknown; reason?: unknown }) => {
      if (errorDrop) clearTimeout(errorDrop);
      errorDrop = null;
      if (this.sockets.get(key) !== entry) return;
      // The gateway's word on the capability, as an answer (`DOOR_CLOSE_CODES`).
      const answer = closeAnswerOf(close);
      if (answer) {
        if (answer.code === "DOOR_CLOSED") this.deadDoors.add(key);
        else {
          const after = Number(answer.details?.retry_after);
          this.doorPausedUntilMs.set(key, this.now() + after * 1000);
          // Refused though it named the namespace: this gateway counts it against the address.
          // Every upgrade is held to the address's share until a minute passes with no other.
          // MUTATION: not held — four phones on one address keep exceeding its budget together.
          if (entry.vouched) {
            this.countedOnAddressUntilMs = this.now() + this.cfg.addressFallbackMs;
            logger.info("door_socket.counted_on_address", { for_ms: this.cfg.addressFallbackMs });
          }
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
        const upgrade = this.upgradeFailed(entry, "unopened");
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
    // A socket that just answered is idle, and idle is what an upgrade waiting for
    // ROOM can close: look now, not at the idle timer (a group send of 256
    // members waits on room for most of its sockets).
    this.pump();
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
    if (this.sockets.get(entry.key) !== entry) return;
    this.sockets.delete(entry.key);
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
    // The room it held is free: every lane looks again (each has its own bound).
    this.pump();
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

  /** The least recently used socket of the lane with nothing in flight: what room is made of. */
  private leastRecentIdle(lane: Lane): Entry | null {
    let oldest: Entry | null = null;
    for (const entry of this.sockets.values()) {
      // MUTATION: a socket granted to a request still re-taking its turn counted idle — closed
      //   before its first frame.
      if (entry.lane !== lane || entry.pending.size > 0 || entry.awaited > 0 || !entry.isOpen) {
        continue;
      }
      if (!oldest || entry.lastUsedMs < oldest.lastUsedMs) oldest = entry;
    }
    return oldest;
  }

  private idleIn(lane: Lane): boolean {
    return this.leastRecentIdle(lane) !== null;
  }

  /** Make room under `maxOpen`: the least recently used socket with nothing in flight. */
  private closeLeastRecentIdle(lane: Lane): void {
    const oldest = this.leastRecentIdle(lane);
    if (oldest) this.drop(oldest, "closed", "closed to make room");
  }

  private armIdle(entry: Entry): void {
    // Not idle while a request it was opened for has not sent its frame (`awaited`): its last
    // `unawait` arms this again.
    // MUTATION: `awaited` not read — another asker's answer arms the timer and the socket closes
    //   under a request still re-taking its turn.
    if (entry.pending.size > 0 || entry.awaited > 0 || entry.idleTimer) return;
    entry.idleTimer = setTimeout(
      () => {
        entry.idleTimer = null;
        if (entry.pending.size === 0 && entry.awaited === 0) this.drop(entry, "closed", "idle");
      },
      entry.lane === "group" ? this.groupCfg.idleCloseMs : this.cfg.idleCloseMs,
    );
  }

  private disarmIdle(entry: Entry): void {
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }
}

/** Wait for `answer`, the caller's turn given back meanwhile when it holds one. */
function waitAside<T>(answer: Promise<T>, turn: HeldTurn | undefined): Promise<T> {
  // MUTATION: the turn kept across the wait — four rows waiting for upgrades hold every turn.
  return turn ? turn.aside(answer) : answer;
}

/**
 * The pool with the class fixed, for a consumer that serves one class alone: it reaches the
 * pool through this and nothing else, so it cannot reach it unclassified. `door` says what the
 * consumer's tokens name (`TokenDoorKind`).
 */
export function doorCallerFor(
  pool: DoorPool,
  cls: DoorClass,
  door: TokenAsk["door"],
): DoorCaller & TokenDoorCaller {
  return {
    call: (d, op, payload, opts) => pool.call(d, op, payload, { cls, lane: opts?.lane }),
    callWithToken: (token, op, payload) => pool.callWithToken(token, op, payload, { cls, door }),
  };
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
