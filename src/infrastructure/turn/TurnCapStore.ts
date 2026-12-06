/**
 * The device's TURN caps (local table `turn_caps`, migration 0315).
 *
 * A TURN credential is minted on a capability socket, never on the account's own: the gateway
 * then draws a random TURN subject per credential, and no function is told which account asked.
 * The caps come with the call caps (`call-cap.mint`: 8 call caps and 4 TURN caps, 24 h), and the
 * pool keeps both stocked from the door pass alone (`CallCapPool`): a mint on the
 * account's socket never happens because of a call.
 *
 * THE RULES, held here:
 *   - A credential is minted on the usable cap that expires FIRST (the one that would be lost
 *     soonest), so the stock is spent oldest first.
 *   - A cap whose budget is spent is passed over until `spent_until`: the next mint takes the next
 *     cap, never the same one again. Spent is what the cap's last credential said (`remaining` 0),
 *     or the router's refusal (`RATE_LIMITED` `turn_cap_budget` until its `retry_after`;
 *     `SERVER_ERROR` `turn_cap_refused`, the gateway giving nothing on it, for its budget window).
 *     16 credentials per cap in its life (`TurnService`).
 *   - A cap the gateway refuses outright (a dead capability) is retired for good.
 *   - A cap with less than a minute left is never taken: the socket must open on it.
 *
 * The token is the capability itself: it leaves this table only on the socket that presents it.
 * Logs carry counts, never a cap, a token or an id.
 */

import type { Tx } from "@/infrastructure/db";
import type { MintedTurnCap } from "@/calling/mesh/groupCallWire";

/** A cap with less life left is not taken: its socket must still open. */
export const TURN_CAP_MIN_LEFT_MS = 60_000;
/**
 * Below this many usable TURN caps the pool mints a batch (`CallCapPool.refill`), even with eight
 * call caps held: the batch is the same either way, so the count says nothing of the calls.
 */
export const TURN_CAP_LOW = 2;
/**
 * A spent cap with no `retry_after` named rests its budget's window (24 h): as long as the cap
 * lives, so in effect it is not presented again.
 */
export const TURN_CAP_BUDGET_WINDOW_MS = 24 * 3600 * 1000;

/** A TURN cap as the socket presents it. */
export interface TurnCap {
  capId: string;
  token: string;
  /** Unix ms. */
  expiresAtMs: number;
}

export interface TurnCapStoreDeps {
  db: {
    runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  };
  now?: () => number;
}

interface CapRow {
  cap_id: string;
  token: string;
  expires_at: number;
}

const USABLE = `spent_until <= ? AND expires_at > ?`;

export class TurnCapStore {
  private readonly now: () => number;

  constructor(private readonly deps: TurnCapStoreDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** The mint's TURN caps, written in the mint's own transaction (`CallCapPool`). */
  async insert(tx: Tx, caps: readonly MintedTurnCap[], mintedAtS: number): Promise<void> {
    for (const c of caps) {
      await tx.execute(
        `INSERT OR IGNORE INTO turn_caps (cap_id, token, expires_at, minted_at) VALUES (?, ?, ?, ?)`,
        [c.capId, c.token, c.expiresAt, mintedAtS],
      );
    }
  }

  /** How many caps a credential could be minted on now (budget left, a minute of life). */
  async usableCount(tx?: Tx): Promise<number> {
    const read = async (t: Tx) => {
      const [nowS, minS] = this.bounds();
      const row = await t.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM turn_caps WHERE ${USABLE}`,
        [nowS, minS],
      );
      return row?.n ?? 0;
    };
    return tx ? read(tx) : this.deps.db.runInTransaction(read);
  }

  /** How many caps are held at all, spent or not (to tell "none held" from "all spent"). */
  async heldCount(): Promise<number> {
    return this.deps.db.runInTransaction(async tx => {
      const row = await tx.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM turn_caps WHERE expires_at > ?`,
        [this.bounds()[1]],
      );
      return row?.n ?? 0;
    });
  }

  /** The cap the next credential is minted on: usable, the soonest to expire. Null with none. */
  async next(): Promise<TurnCap | null> {
    return this.deps.db.runInTransaction(async tx => {
      const [nowS, minS] = this.bounds();
      const row = await tx.get<CapRow>(
        `SELECT cap_id, token, expires_at FROM turn_caps WHERE ${USABLE}
          ORDER BY expires_at ASC LIMIT 1`,
        [nowS, minS],
      );
      return row
        ? { capId: row.cap_id, token: row.token, expiresAtMs: row.expires_at * 1000 }
        : null;
    });
  }

  /** The gateway said this cap's budget is spent: passed over until `untilMs`. */
  async markSpent(capId: string, untilMs: number): Promise<void> {
    await this.deps.db.runInTransaction(async tx => {
      await tx.execute(`UPDATE turn_caps SET spent_until = ? WHERE cap_id = ?`, [
        Math.ceil(untilMs / 1000),
        capId,
      ]);
    });
  }

  /** The gateway refused the cap itself: it is never presented again. */
  async retire(capId: string): Promise<void> {
    await this.deps.db.runInTransaction(async tx => {
      await tx.execute(`UPDATE turn_caps SET expires_at = 0 WHERE cap_id = ?`, [capId]);
    });
  }

  /** Caps that ran out are gone: nothing can be presented on them any more. */
  async prune(tx: Tx): Promise<void> {
    await tx.execute(`DELETE FROM turn_caps WHERE expires_at <= ?`, [
      Math.floor(this.now() / 1000),
    ]);
  }

  /** [now, now + the minimum life] in unix seconds. */
  private bounds(): [number, number] {
    const now = this.now();
    return [Math.floor(now / 1000), Math.floor((now + TURN_CAP_MIN_LEFT_MS) / 1000)];
  }
}
