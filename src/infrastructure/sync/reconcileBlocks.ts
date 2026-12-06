/**
 * Blocks reconcile — this device's blocks settled against the server's, on
 * every connect (tickets 3173, 3179).
 *
 * Events alone cannot keep the blocks right: one is missed past the events
 * log's retention, a device offline across a change never had it, a block a
 * peer's vanish deleted leaves no event for the person it named, and a block
 * this device made that the server refused as stale leaves the pair as the
 * other device decided it. So `blocks.reconcile` hands back the blocks STANDING
 * on the server and this applies them — the one authoritative writer of blocks
 * (the backfill no longer carries them). It runs on each (re)connect, beside the
 * conversation reconcile, and after a block op the server refused.
 *
 * Standing rows arrive through the same applyActive the live events use, so
 * the two cannot disagree. What the server does NOT list is judged against
 * what this device held when it ASKED: every row it held then was committed on
 * the server before the server read, so one the server no longer lists no
 * longer stands — unblocked or deleted. Only this device's own blocks still on
 * their way (server_seq NULL, carried by their op) are spared. A row learned
 * after the question (a different seq than it had then) is not this answer's to
 * judge, which is what keeps a live event racing the reconcile safe:
 *
 *   - held then, the server's, not listed now → it no longer stands, so it goes;
 *   - held then, an own block not answered (NULL) → stays while its own op
 *     carries it; once nothing does, it was refused and goes.
 *
 * A pair the server lists that this device has unblocked and not yet told the
 * server is left unblocked here (applyActive): the unblock's own answer settles
 * it. A failed read reconciles nothing — "could not tell" is never "no blocks".
 */

import { logger } from "@/infrastructure/logger";
import type { JobScope } from "@/infrastructure/infraLifetime";
import type { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import type { Tx } from "@/infrastructure/db";
import type { BlockKind, BlockPair, HeldBlock } from "@/data/repositories/BlockRepository";

type Infra = ReturnType<typeof getLocalFirstInfra>;
type Row = Record<string, unknown>;

/** The blocks standing on the server for this user. */
interface BlocksSnapshot {
  active: BlockPair[];
  /** A standing group block's group name, as the server recorded it when the
   *  block was made — keyed by the group; absent when it has none. */
  groupNames: Map<string, string>;
}

const OWNER: Record<BlockKind, string> = {
  USER: "blocker_user_id",
  GROUP: "user_id",
};
const TARGET: Record<BlockKind, string> = {
  USER: "blocked_user_id",
  GROUP: "conversation_id",
};

/** One row of the answer, or null when it is malformed. Another's block of
 *  this user carries no seq (the blocker's counter is not this user's to
 *  watch); this user's own rows always do. */
function pair(
  selfId: string,
  kind: unknown,
  r: Row,
  owner: unknown,
  target: unknown,
  at: unknown,
): BlockPair | null {
  if (kind !== "USER" && kind !== "GROUP") return null;
  const { server_seq: seq } = r;
  if (typeof owner !== "string" || typeof target !== "string") return null;
  if (typeof at !== "string") return null;
  if (owner === selfId ? typeof seq !== "number" : seq !== undefined) return null;
  return {
    kind,
    owner_user_id: owner,
    target_id: target,
    at,
    server_seq: owner === selfId ? (seq as number) : null,
  };
}

/** The server's answer, or null when it is not one — said, never guessed. */
export function parseBlocksSnapshot(raw: unknown, selfId: string): BlocksSnapshot | null {
  const s = raw as Record<string, unknown> | null | undefined;
  if (!s) return null;
  // A person block is no server row, nor a person's calls:
  // the account's own records are their truth, and the server
  // answers group blocks only.
  const sets: Array<[BlockKind, unknown]> = [["GROUP", s.group_blocks]];
  if (!sets.every(([, rows]) => Array.isArray(rows))) return null;
  const active: BlockPair[] = [];
  const groupNames = new Map<string, string>();
  for (const [kind, rows] of sets) {
    for (const r of rows as Row[]) {
      const b = pair(selfId, kind, r, r[OWNER[kind]], r[TARGET[kind]], r.blocked_at);
      if (!b) return null;
      active.push(b);
      if (kind === "GROUP" && typeof r.name === "string" && r.name !== "") {
        groupNames.set(b.target_id, r.name);
      }
    }
  }
  return { active, groupNames };
}

const rowKey = (r: Pick<HeldBlock, "kind" | "owner" | "target">) =>
  `${r.kind} ${r.owner} ${r.target}`;

/** What this device holds, read before it asks the server. */
export async function heldBeforeAsking(
  selfId: string,
  infra: Pick<Infra, "db" | "blockRepo">,
): Promise<Map<string, HeldBlock>> {
  const rows = await infra.db.runInTransaction(tx => infra.blockRepo.held(selfId, tx));
  return new Map(rows.map(r => [rowKey(r), r]));
}

/** Whether a row the server does not list leaves this device. */
async function goes(
  row: HeldBlock,
  before: Map<string, HeldBlock>,
  selfId: string,
  infra: Pick<Infra, "blockRepo">,
  tx: Tx,
): Promise<boolean> {
  const then = before.get(rowKey(row));
  // Learned after the question, or replaced since (a block made after an
  // unblock): not this answer's to judge.
  if (!then || then.server_seq !== row.server_seq) return false;
  if (row.server_seq !== null || row.owner !== selfId) return true;
  // A person block is the account's record: never weighed here.
  if (row.kind === "USER") throw new Error("a person block is a record, never reconciled");
  return !(await infra.blockRepo.carriesSet(row.kind, row.owner, row.target, tx));
}

/** Apply a snapshot inside one transaction. Exported for its spec. */
export async function applyBlocksSnapshot(
  snap: BlocksSnapshot,
  before: Map<string, HeldBlock>,
  selfId: string,
  infra: Pick<Infra, "blockRepo">,
  tx: Tx,
): Promise<void> {
  const standing = new Set(
    snap.active.map(b => rowKey({ kind: b.kind, owner: b.owner_user_id, target: b.target_id })),
  );
  for (const row of await infra.blockRepo.held(selfId, tx)) {
    // A person block is projected from the account's records, never judged by
    // this answer (it names none).
    if (row.kind === "USER") continue;
    if (standing.has(rowKey(row))) continue;
    if (await goes(row, before, selfId, infra, tx)) await infra.blockRepo.forget(row, tx);
  }
  for (const b of snap.active) {
    await infra.blockRepo.applyActive(b, tx);
    const name = snap.groupNames.get(b.target_id);
    if (name) await infra.blockRepo.keepGroupName(b, tx, name);
  }
  tx.emit(`blocked_changed:${selfId}`);
}

/** Read what is held, ask, apply. A failure is logged by the caller; the next
 *  connect runs it again. */
export async function reconcileBlocks(infra: Infra, selfId: string): Promise<void> {
  const before = await heldBeforeAsking(selfId, infra);
  const raw = await infra.rpc.invoke<Record<string, never>, unknown>("blocks.reconcile", {});
  const snap = parseBlocksSnapshot(raw, selfId);
  if (!snap) {
    logger.error("blocks.reconcile_unreadable", new Error("blocks.reconcile answered no snapshot"));
    return;
  }
  await infra.db.runInTransaction(tx => applyBlocksSnapshot(snap, before, selfId, infra, tx));
  logger.info("blocks.reconciled", { active: snap.active.length });
}

interface RpcLifecycle {
  getConnectionState(): string;
  onStateChange(listener: (state: string) => void): () => void;
}

/**
 * Run the blocks reconcile on every entry into "connected", throttled as the
 * conversation reconcile is (a flapping connection must not send it on every
 * reconnect), and when this device is admitted while connected. A device that
 * is not a device of its account is served nothing.
 */
export function wireBlocksReconcile(
  rpc: RpcLifecycle,
  getInfra: () => Infra,
  selfId: string,
  isMember: () => boolean,
  onAdmitted: (listener: () => void) => () => void,
  /** The stack's jobs: shutdown waits for these before it closes the database. */
  jobs: JobScope,
): () => void {
  const THROTTLE_MS = 30_000;
  let last = rpc.getConnectionState();
  let lastRunAt = 0;
  const run = () => {
    if (!isMember()) return;
    const now = Date.now();
    if (now - lastRunAt < THROTTLE_MS) return;
    lastRunAt = now;
    let infra: Infra;
    try {
      infra = getInfra();
    } catch {
      return; // infra not ready yet — the next connect retries
    }
    jobs.run(
      "blocks.reconcile",
      () => reconcileBlocks(infra, selfId),
      err => {
        logger.warn("blocks.reconcile_failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      },
    );
  };
  if (last === "connected") run();
  const offAdmitted = onAdmitted(() => {
    if (last === "connected") run();
  });
  const offState = rpc.onStateChange(state => {
    const entered = state === "connected" && last !== "connected";
    last = state;
    if (entered) run();
  });
  return () => {
    offAdmitted();
    offState();
  };
}
