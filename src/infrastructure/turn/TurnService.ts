/**
 * TurnService — TURN credentials for WebRTC relay, minted on TURN caps.
 *
 * Constructor-DI'd via CompositionRoot, used by the call handlers as a pre-flight guard before any
 * call. Failure semantics: ZERO silent fallbacks. `ensureFresh(callId)` returns a discriminated
 * union `TurnResult`; the convenience helpers throw a typed `TurnUnavailableError`. A call with no
 * credential NEVER starts on any other ICE (relay-only: the peer would see this phone's address).
 *
 * WHERE A CREDENTIAL COMES FROM. A `t1` TURN cap's socket (`TurnCapStore`, minted with the call
 * caps by the door pass) sends `turn.credentials {}` and nothing else. The gateway draws a random
 * subject for each credential (`<expiry>:<ns>:<16 hex>`, 24 h) and no function learns which
 * account asked. The account's own socket is never used: the router refuses it there by name
 * (`TURN_NEEDS_CAP_SOCKET`), and there is no second path.
 *
 * THE STOCK. `STOCK_SIZE` unused credentials are held in memory, each with at least
 * `STOCK_MIN_LEFT_MS` of life (a group call is swept at 12 h, and a call keeps the credential it
 * took for its whole life). They are minted while the device serves the account (`start`), again
 * at a random moment 30-90 s after a call took one, and when one ages out of the stock — never at
 * the moment of a call when the stock holds one.
 *
 * ONE CREDENTIAL PER CALL. A call takes one (`ensureFresh(callId)`) and it is bound to that call:
 * every later ask of the same call (its pre-flight, its WebRTC manager, a mesh call's every pair,
 * an SFU reconnect) gets the same one, and it is never handed to another call. Two calls never
 * share a TURN subject, so the TURN node cannot pair them. With nothing in stock (an app started
 * by a ring, a stock that could not be refilled) the call mints its own, said by name
 * (`turn.credentials.minted_for_call`).
 *
 * A CAP'S BUDGET. Each cap mints 16 credentials in its life (24 h, one budget window). Every
 * credential says how many its cap has left (`remaining`); at 0 the cap is marked spent here and
 * passed over, so no socket is ever opened on a cap this device knows is spent. A refusal of the
 * cap passes the mint to the next one, each read by its name (review fix 2, b46):
 *   - `RATE_LIMITED` `turn_cap_budget`: spent, passed over until its `retry_after`;
 *   - `SERVER_ERROR` `turn_cap_refused`: the gateway gave no credential on it (a spent budget the
 *     router could not see on a fresh socket, or a host fault: Orama answers both alike), passed
 *     over for its budget window;
 *   - `DOOR_CLOSED`: the capability itself refused, retired for good.
 * A refusal that is not the cap's ends the mint by its own name: `turn_not_configured`
 * (`namespace_not_configured`), `turn_uncounted` (the gateway did not count the cap: a
 * server-side fault, `endpoint_unavailable`), a socket that refuses the op (`endpoint_unavailable`).
 * When no cap is left the call fails `turn_budget_spent`, said to the person by name (about 120
 * calls a day per device: D6).
 */

import { redactTurnUrls } from "@/shared/redactTurnUrl";
import type { Logger } from "@/infrastructure/logger";
import type { WebRTCConfig } from "@/calling/types/CallTypes";
import { RpcError } from "@/infrastructure/sync/types";
import { TURN_CREDENTIALS_OP } from "@/calling/mesh/groupCallWire";
import { TURN_CAP_BUDGET_WINDOW_MS, type TurnCapStore } from "./TurnCapStore";
import {
  TurnUnavailableError,
  type TurnCredentials,
  type TurnFailureReason,
  type TurnResult,
} from "./types";

/** Unused credentials the stock holds. */
export const STOCK_SIZE = 2;
/** A credential with less life left is not handed to a new call (a group call is swept at 12 h). */
export const STOCK_MIN_LEFT_MS = 13 * 3600 * 1000;
/** A refill runs at a random moment this long after a take, an age-out or a failure. */
const REFILL_MIN_MS = 30_000;
const REFILL_SPAN_MS = 60_000;
/** A credential bound to a call is used while it has this much life (the relay outlives setup). */
const BOUND_MARGIN_MS = 60 * 1000;
/** The refusal reasons of `turn.credentials` (rpc-router `answerTurnCredentials`). */
export const TURN_CAP_BUDGET_REASON = "turn_cap_budget";
export const TURN_CAP_REFUSED_REASON = "turn_cap_refused";
export const TURN_UNCOUNTED_REASON = "turn_uncounted";
export const TURN_NOT_CONFIGURED_REASON = "turn_not_configured";

// DEV-ONLY (censorship-resistance proof). Flip to `true`, reload, and
// place a 1:1 call: getIceServers() then advertises ONLY the stealth
// `turns:<cdn-host>:443` rung, forcing the relay over :443 alone — the
// lightweight equivalent of a VPN/firewall that blocks UDP + every non-443 port.
// If the call connects with media, the DPI-resistant :443 path is verified
// end-to-end. MUST be `false` for normal builds (otherwise every call is pinned
// to the slower TCP/TLS:443 path even on open networks).
const DEV_FORCE_STEALTH_443 = false;

interface TurnRpcResponse {
  username: string;
  password: string;
  ttl: number;
  uris: string[];
  /** The credentials the cap may still mint (the gateway's count). */
  remaining: number;
}

interface Held {
  credentials: TurnCredentials;
  /** Unix ms. */
  expiresAt: number;
}

interface TurnServiceConfig {
  /** The device's TURN caps. */
  caps: Pick<TurnCapStore, "next" | "markSpent" | "retire" | "heldCount">;
  /** A cap's own socket (the door pool, keyed by the cap's token): never the account's. */
  socket: {
    callWithToken(token: string, op: string, payload: Record<string, unknown>): Promise<unknown>;
  };
  logger: Logger;
  now?: () => number;
}

export class TurnService {
  private stock: Held[] = [];
  /** The credential each call took (call id → credential). Never handed to another call. */
  private readonly bound = new Map<string, Held>();
  /** A call's take in flight, so two asks of one call bind one credential. */
  private readonly taking = new Map<string, Promise<TurnResult>>();
  private refilling: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** When the next refill is due (ms), or null with none scheduled. */
  private nextRefillAt: number | null = null;
  private scheduled = false;
  private readonly now: () => number;

  constructor(
    private readonly config: TurnServiceConfig,
    private readonly random: () => number = Math.random,
  ) {
    this.now = config.now ?? Date.now;
  }

  /** Begin the schedule (the device serves the account): the stock is filled now. Idempotent. */
  start(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    void this.runRefill();
  }

  /** End the schedule (the account's stack goes). The stock and the bindings go with it. */
  stop(): void {
    this.scheduled = false;
    this.clearTimer();
    this.stock = [];
    this.bound.clear();
  }

  /**
   * The app came back from the background. Its timers did not run there: a
   * refill that fell due meanwhile is done now, at the foreground, not at the next ring.
   */
  foregrounded(): void {
    if (!this.scheduled || this.refilling) return;
    if (this.nextRefillAt !== null && this.now() < this.nextRefillAt) return;
    this.config.logger.info("turn.credentials.refilled_at_foreground", {});
    void this.runRefill();
  }

  /** How many unused credentials the stock holds that a new call could take. */
  stockCount(): number {
    this.pruneStock();
    return this.stock.length;
  }

  /** True when the stock holds a credential a new call could take. */
  hasValidCredentials(): boolean {
    return this.stockCount() > 0;
  }

  /**
   * The credential of call `callId`: the one it took already, else one from the stock (bound to
   * it now), else one minted for it on a TURN cap (said by name). Never another call's.
   */
  async ensureFresh(callId: string): Promise<TurnResult> {
    this.pruneBound();
    const held = this.bound.get(callId);
    if (held) return { ok: true, credentials: held.credentials };
    const inFlight = this.taking.get(callId);
    if (inFlight) return inFlight;
    const take = this.take(callId).finally(() => this.taking.delete(callId));
    this.taking.set(callId, take);
    return take;
  }

  private async take(callId: string): Promise<TurnResult> {
    this.pruneStock();
    const fromStock = this.stock.shift();
    if (fromStock) {
      this.bound.set(callId, fromStock);
      this.config.logger.info("turn.credentials.taken", { left: this.stock.length });
      // MUTATION: refilled at the take — the mint lands the instant the call starts.
      this.scheduleRefill(REFILL_MIN_MS + REFILL_SPAN_MS * this.random());
      return { ok: true, credentials: fromStock.credentials };
    }
    this.config.logger.info("turn.credentials.minted_for_call", {});
    const minted = await this.mintOne();
    if (!minted.ok) return minted;
    this.bound.set(callId, minted.held);
    if (this.scheduled) this.scheduleRefill(REFILL_MIN_MS + REFILL_SPAN_MS * this.random());
    return { ok: true, credentials: minted.held.credentials };
  }

  /** Throws TurnUnavailableError when call `callId` can have no credential. */
  async getIceServers(callId: string): Promise<RTCIceServer[]> {
    const result = await this.ensureFresh(callId);
    if (!result.ok) throw new TurnUnavailableError(result.reason, result.cause);

    let urls = result.credentials.turnUrls;
    // DEV-ONLY censorship proof: see DEV_FORCE_STEALTH_443.
    if (DEV_FORCE_STEALTH_443) {
      const only443 = urls.filter(u => u.includes(":443"));
      if (only443.length > 0) {
        // Redacted even here: logger.warn writes to the in-memory buffer that survives a
        // release build.
        this.config.logger.warn("turn.dev_force_stealth_443", {
          kept: redactTurnUrls(only443),
          dropped: redactTurnUrls(urls.filter(u => !u.includes(":443"))),
        });
        urls = only443;
      } else {
        this.config.logger.error("turn.dev_force_stealth_443.no_443_rung", {
          urls: redactTurnUrls(urls),
        });
      }
    }

    return [
      {
        urls,
        username: result.credentials.username,
        credential: result.credentials.credential,
      },
    ];
  }

  /**
   * The WebRTC configuration of call `callId`: its TURN credential, relay only. Throws
   * TurnUnavailableError when it can have none: there is no configuration without TURN.
   */
  async getWebRTCConfig(callId: string): Promise<WebRTCConfig> {
    const iceServers = await this.getIceServers(callId);
    return {
      iceServers,
      // FORCE-RELAY (always-relay calls — privacy pillar 3): all 1:1 and mesh
      // media transits the TURN relay so peers NEVER learn each other's IP address. The server
      // advertises the full URI ladder (udp:3478 → tcp:3478 → turns:5349 → stealth
      // turns:<cdn-host>:443). Never "all": that re-leaks IPs.
      iceTransportPolicy: "relay",
      bundlePolicy: "max-bundle",
      rtcpMuxPolicy: "require",
    };
  }

  // ── The stock ─────────────────────────────────────────────────────────────

  private clearTimer(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.nextRefillAt = null;
  }

  /** A refill at `delayMs` from now, unless one is due sooner already. */
  private scheduleRefill(delayMs: number): void {
    if (!this.scheduled) return;
    const at = this.now() + delayMs;
    if (this.nextRefillAt !== null && this.nextRefillAt <= at) return;
    this.clearTimer();
    this.nextRefillAt = at;
    this.timer = setTimeout(() => void this.runRefill(), delayMs);
  }

  private runRefill(): Promise<void> {
    this.refilling ??= this.refillOnce().finally(() => {
      this.refilling = null;
    });
    return this.refilling;
  }

  /** Fill the stock to `STOCK_SIZE`, then schedule the next refill: when the oldest ages out. */
  private async refillOnce(): Promise<void> {
    this.clearTimer();
    if (!this.scheduled) return;
    this.pruneStock();
    let failed = false;
    while (this.scheduled && this.stock.length < STOCK_SIZE) {
      let minted: Awaited<ReturnType<TurnService["mintOne"]>>;
      try {
        minted = await this.mintOne();
      } catch (err) {
        // The cap table could not be read or written: said, and tried again at the next refill.
        this.config.logger.error(
          "turn.credentials.refill_failed",
          err instanceof Error ? err : new Error(String(err)),
        );
        failed = true;
        break;
      }
      if (!minted.ok) {
        failed = true;
        break;
      }
      this.stock.push(minted.held);
    }
    if (!this.scheduled) return;
    const jitter = REFILL_MIN_MS + REFILL_SPAN_MS * this.random();
    if (failed) {
      this.scheduleRefill(jitter);
      return;
    }
    const oldest = Math.min(...this.stock.map(h => h.expiresAt));
    this.scheduleRefill(Math.max(1_000, oldest - STOCK_MIN_LEFT_MS - this.now() + jitter));
  }

  private pruneStock(): void {
    const min = this.now() + STOCK_MIN_LEFT_MS;
    this.stock = this.stock.filter(h => h.expiresAt > min);
  }

  private pruneBound(): void {
    const min = this.now() + BOUND_MARGIN_MS;
    for (const [callId, h] of this.bound) if (h.expiresAt <= min) this.bound.delete(callId);
  }

  // ── The mint ──────────────────────────────────────────────────────────────

  /**
   * One credential, on the usable cap that expires first. A cap whose budget is spent passes the
   * mint to the next; a cap the gateway refuses outright is retired and the next is tried.
   */
  private async mintOne(): Promise<{ ok: true; held: Held } | Extract<TurnResult, { ok: false }>> {
    let budgetSpent = false;
    for (;;) {
      const cap = await this.config.caps.next();
      if (!cap) {
        // Two facts, two names: every cap held spent its day, or no cap is held at all.
        // MUTATION: one name for both — "no cap" is said for a spent day, and the person is never
        // told the limit.
        if (budgetSpent || (await this.config.caps.heldCount()) > 0) {
          return this.fail("turn_budget_spent");
        }
        return this.fail("no_turn_cap");
      }
      let answer: unknown;
      try {
        answer = await this.config.socket.callWithToken(cap.token, TURN_CREDENTIALS_OP, {});
      } catch (err) {
        const refusal = refusalOf(err);
        if (refusal === TURN_CAP_BUDGET_REASON || refusal === TURN_CAP_REFUSED_REASON) {
          // MUTATION (review fix 2): `turn_cap_refused` read as a network error — the cap is never
          // passed over, `next()` hands it back on every call, and calling is "unavailable" for up
          // to a day while the other caps hold budget.
          budgetSpent = true;
          const wait =
            (refusal === TURN_CAP_BUDGET_REASON ? retryAfterMsOf(err as RpcError) : null) ??
            TURN_CAP_BUDGET_WINDOW_MS;
          await this.config.caps.markSpent(cap.capId, this.now() + wait);
          this.config.logger.info("turn.cap.passed_over", { reason: refusal, wait_ms: wait });
          continue;
        }
        if (isDeadCap(err)) {
          await this.config.caps.retire(cap.capId);
          this.config.logger.warn("turn.cap.refused", {
            code: err instanceof RpcError ? err.code : "unknown",
          });
          continue;
        }
        return this.fail(this.errorToReason(err), err);
      }
      const parsed = parseCredentials(answer);
      // MUTATION: the answer used as it came — a STUN rung offers a path around the relay.
      if (!parsed) return this.fail("unreadable_answer");
      if (parsed.remaining === 0) {
        // MUTATION (review fix 2): `remaining` ignored — the next mint opens a fresh socket on a
        // spent cap, which the router can only answer `turn_cap_refused`.
        await this.config.caps.markSpent(cap.capId, this.now() + TURN_CAP_BUDGET_WINDOW_MS);
        this.config.logger.info("turn.cap.passed_over", {
          reason: "remaining_0",
          wait_ms: TURN_CAP_BUDGET_WINDOW_MS,
        });
      }
      const held = {
        credentials: parsed.credentials,
        expiresAt: this.now() + parsed.credentials.ttl * 1000,
      };
      this.config.logger.info("turn.credentials.minted", {
        turn_uris: parsed.credentials.turnUrls.length,
        ttl_s: parsed.credentials.ttl,
        remaining: parsed.remaining,
      });
      return { ok: true, held };
    }
  }

  /** A refusal that is not the cap's: by its reason's name first, then by its code. */
  private errorToReason(err: unknown): TurnFailureReason {
    if (err instanceof RpcError) {
      switch (refusalOf(err)) {
        case TURN_NOT_CONFIGURED_REASON:
          return "namespace_not_configured";
        case TURN_UNCOUNTED_REASON:
          // The gateway did not treat the cap socket as a capability's: a server-side fault, never
          // a credential (it would carry a fixed subject). Not the network's, not the cap's.
          return "endpoint_unavailable";
      }
      switch (err.code as string) {
        case "SERVICE_UNAVAILABLE":
          return "namespace_not_configured";
        case "TURN_NEEDS_CAP_SOCKET":
        case "CAP_SOCKET_OP_REFUSED":
        case "NOT_FOUND":
          return "endpoint_unavailable";
        default:
          return "network_error";
      }
    }
    return "network_error";
  }

  private fail(reason: TurnFailureReason, cause?: unknown): Extract<TurnResult, { ok: false }> {
    this.config.logger.warn("turn.credentials.failed", { reason });
    return { ok: false, reason, cause };
  }
}

/** The credential and its cap's count, or null when the answer is not the contract's. */
function parseCredentials(
  value: unknown,
): { credentials: TurnCredentials; remaining: number } | null {
  if (typeof value !== "object" || value === null) return null;
  const r = value as Partial<TurnRpcResponse>;
  if (
    typeof r.username !== "string" ||
    r.username === "" ||
    typeof r.password !== "string" ||
    r.password === "" ||
    typeof r.ttl !== "number" ||
    !(r.ttl > 0) ||
    !Array.isArray(r.uris) ||
    r.uris.length === 0 ||
    !r.uris.every(u => typeof u === "string" && /^turns?:/.test(u)) ||
    // The router never hands out an uncounted credential (`turn_uncounted`): one with no count
    // is not its answer.
    !Number.isSafeInteger(r.remaining) ||
    (r.remaining as number) < 0
  ) {
    return null;
  }
  return {
    credentials: { username: r.username, credential: r.password, ttl: r.ttl, turnUrls: r.uris },
    remaining: r.remaining as number,
  };
}

/** The `reason` a refusal of `turn.credentials` names, or null. */
function refusalOf(err: unknown): string | null {
  if (!(err instanceof RpcError)) return null;
  const reason = err.details?.reason;
  return typeof reason === "string" ? reason : null;
}

/** The gateway refused the capability itself (4403 / its error frame): it will never mint. */
function isDeadCap(err: unknown): boolean {
  return err instanceof RpcError && (err.code as string) === "DOOR_CLOSED";
}

function retryAfterMsOf(err: RpcError): number | null {
  const s = err.details?.retry_after;
  return typeof s === "number" && Number.isFinite(s) && s > 0 ? Math.ceil(s * 1000) : null;
}
