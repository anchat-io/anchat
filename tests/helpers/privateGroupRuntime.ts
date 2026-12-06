/**
 * A private group's flows for ONE account, on real SQLite: the account holds the
 * group's log as if it had applied every link of a shared world's chain — the log state with
 * the chain's last link as its head, and the projection that head makes. The specs that guard
 * the group admin use cases hold their PUBLIC (server) fixtures and, beside them, the same rule
 * through the private flows: a private group's admin write is ONE change queued on its log
 * (`grp.log-append` and its overlay row), judged by `judgeLink` before it is queued.
 */
import { sha256 } from "@/data/crypto/core";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { groupStateOf } from "@/data/crypto/v2/groupRules";
import type { SignedGroupStateLinkV4 } from "@/data/crypto/v2/groupStateV4";
import type { GroupFlowsRuntime } from "@/core/use-cases/groups/groupFlowsRuntime";
import { GroupFlowsNotWiredError } from "@/core/use-cases/groups/groupFlowsRuntime";
import { GroupLogStore } from "@/infrastructure/grouplog/GroupLogStore";
import { projectPrivateGroupHead } from "@/infrastructure/grouplog/projection";
import { T0, TIER_KEY, party } from "./groupFixtures";
import type { TestDb } from "./sqlite";

export async function heldAs(
  db: TestDb,
  self: string,
  chain: SignedGroupStateLinkV4[],
): Promise<GroupFlowsRuntime> {
  let clock = T0 + 3_600_000;
  const store = new GroupLogStore();
  const head = chain[chain.length - 1];
  await db.runInTransaction(async tx => {
    await store.save(
      {
        conversationId: head.conversationId,
        logId: sha256(new TextEncoder().encode(`log:${head.conversationId}`)),
        tailRev: chain.length - 1,
        tailHash: groupStateOf(head).hash,
        setGen: 0,
        adminGen: 0,
        adminPub: null,
        ownerGen: 0,
        ownerPub: null,
        ownerKemPub: null,
        head: groupStateOf(head),
        headLink: head,
        mode: "prefix",
        anchor: null,
        lastRoot: null,
        lastFull: null,
        fullsToday: null,
        fullOwed: false,
        adminChain: [],
        ownerChain: [],
        state: "live",
        status: null,
        statusRev: null,
        lastCorrectionDay: null,
        adminStaleRev: null,
        unreadDepartureMs: null,
        ownerRotationFrom: null,
      },
      tx as never,
    );
    await projectPrivateGroupHead(head.conversationId, head, null, self, tx as never, {
      atMs: new Map(),
      formerMembers: new Map(),
      nowMs: Date.now(),
      missedSinceMs: null,
    });
  });
  return {
    db: db as never,
    selfUserId: self,
    accountPublicKey: party(self).publicKey,
    store,
    outbox: new OutboxRepository(db as never, self),
    log: async () => {
      throw new GroupFlowsNotWiredError();
    },
    ruleContext: () => ({ tierKey: TIER_KEY.publicKey }),
    accountKeyOf: async u => party(u).publicKey,
    verifiedRosterHead: async () => ({ version: 1, hash: new Uint8Array(32) }),
    certOf: async () => null,
    records: {} as never,
    now: () => (clock += 60_000),
  };
}

/** The changes queued on a private group's log, oldest first (their overlay intents). */
export function queuedChanges(db: TestDb): Array<{ kind: string } & Record<string, unknown>> {
  return (
    db.raw.prepare(`SELECT intent FROM group_log_overlay ORDER BY rowid`).all() as Array<{
      intent: string;
    }>
  ).map(r => JSON.parse(r.intent));
}
