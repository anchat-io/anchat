/**
 * TURN credential types.
 *
 * Relay-only architecture: we do NOT carry STUN URLs. STUN-only calls succeed
 * in ~30% of real networks (cellular CGNAT, restrictive routers) and leak the
 * device IP. If TURN is unavailable, the call MUST NOT start — see
 * `TurnService.ensureFresh()`.
 */

export interface TurnCredentials {
  /** TURN username (`<expiry>:<ns>:<16 random hex>`: a random subject per credential). */
  username: string;
  /** TURN credential / password. */
  credential: string;
  /** TTL in seconds (86400). */
  ttl: number;
  /** TURN URI list (turn:..., turns:...:5349, turns:...:443 stealth). */
  turnUrls: string[];
}

/**
 * Discriminated-union result of `ensureFresh()`. Callers MUST switch on
 * `ok` + `reason` rather than relying on exceptions to distinguish failure
 * modes — different reasons require different ops responses (operator config
 * change vs. a spent day's budget vs. transient network).
 */
export type TurnResult =
  | { ok: true; credentials: TurnCredentials }
  | { ok: false; reason: TurnFailureReason; cause?: unknown };

export type TurnFailureReason =
  /** The namespace has no `turn_secret`. Operator action. */
  | "namespace_not_configured"
  /** The cap socket refused the op (`TURN_NEEDS_CAP_SOCKET`, `CAP_SOCKET_OP_REFUSED`): a build/server mismatch. */
  | "endpoint_unavailable"
  /**
   * No TURN cap is held: the pool has not been refilled yet (a fresh device, or every
   * cap ran out). The door pass mints them; a call never does.
   */
  | "no_turn_cap"
  /**
   * Every TURN cap held has spent its day's budget (`turn_cap_budget`, 16 credentials per cap per
   * day, about 120 calls a day per device). Said to the person by name.
   */
  | "turn_budget_spent"
  /**
   * The answer was no TURN credential: a field missing, or a URI that is not `turn:` / `turns:`
   * (a `stun:` rung would be a way around the relay). Never used in part.
   */
  | "unreadable_answer"
  /** Transient network failure (DNS, TLS, timeout, a dead cap socket, etc.). */
  | "network_error";

/**
 * Thrown by the convenience helpers `getIceServers()` / `getWebRTCConfig()`
 * when no credential could be had for the call. A call without one never starts
 * on any other ICE: relay-only, or no call.
 */
export class TurnUnavailableError extends Error {
  constructor(
    public readonly reason: TurnFailureReason,
    public readonly cause?: unknown,
  ) {
    super(`TURN credentials unavailable: ${reason}`);
    this.name = "TurnUnavailableError";
  }
}

/** What the person is told when a call cannot have TURN: the day's limit by name, else "unavailable". */
export function turnFailureText(reason: TurnFailureReason): { title: string; body: string } {
  if (reason === "turn_budget_spent") {
    return {
      title: "Call limit reached",
      body: "This device has made as many calls as it can today. Try again tomorrow.",
    };
  }
  return {
    title: "Calling unavailable",
    body: "Calling is unavailable right now. Please try again later.",
  };
}
