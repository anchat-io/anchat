/**
 * An acknowledged admission's link becomes the local chain's head at once.
 *
 * Approving a newcomer into a public group, the hand-over
 * that follows found the newcomer missing from the local chain (the admission's
 * link rides inside the admission and was never stored), and read the whole chain
 * from the server again before sealing — about half a second of the admin's
 * tap-to-readable time.
 *
 * RULE FOR THIS FILE: every case traces to that round, or to the table's rule
 * that it holds verified links only (`GroupStateRepository`): the link is kept
 * only as the verified next link of the chain held, and otherwise nothing is
 * written and the reason is named.
 */
import { createHash } from "crypto";
import { deriveAccountIdentity } from "@/data/crypto/v2/accountIdentity";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { parseGroupStateLinkBlob } from "@/data/crypto/v2/groupStateWire";
import { verifyGroupStateChain } from "@/data/crypto/v2/groupState";
import { GroupStateRepository } from "@/data/repositories/GroupStateRepository";
import { buildGroupStateLink } from "@/core/use-cases/groupState/appendGroupStateLink";
import { recordOwnAdmissionLink } from "@/core/use-cases/groupState/recordOwnAdmissionLink";
import { GroupMessageCryptoAdapter } from "@/infrastructure/crypto/GroupMessageCryptoAdapter";
import { admissionSigningRequest } from "@/core/use-cases/groupState/admissionSigning";
import { logger } from "@/infrastructure/logger";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { makeDeps, makeOutbox, makeRow } from "../helpers/outbox";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

runRngHealthCheck();
const ME = "user-me";
const OTHER = "user-other";
const NEWCOMER = "user-new";
const me = deriveAccountIdentity(new Uint8Array(32).fill(1));
const other = deriveAccountIdentity(new Uint8Array(32).fill(2));
const newcomer = deriveAccountIdentity(new Uint8Array(32).fill(3));
const G = "g1";

let db: TestDb;
let repo: GroupStateRepository;
beforeEach(() => {
  db = makeTestDb();
  repo = new GroupStateRepository(db);
});
afterEach(() => db.close());

const peerTrust = {
  findAccountIdentitiesFor: async (ids: readonly string[]) =>
    [
      { peer_user_id: OTHER, account_public_key: toBase64(other.publicKey) },
      { peer_user_id: NEWCOMER, account_public_key: toBase64(newcomer.publicKey) },
    ].filter(a => ids.includes(a.peer_user_id)),
};

const base = [
  { userId: ME, accountPublicKey: me.publicKey, role: "OWNER" as const },
  { userId: OTHER, accountPublicKey: other.publicKey, role: "MEMBER" as const },
];
const admitted = [
  ...base,
  { userId: NEWCOMER, accountPublicKey: newcomer.publicKey, role: "MEMBER" as const },
];

function link(
  seq: number,
  prev: Uint8Array | null,
  opts: { members?: typeof admitted; author?: [string, typeof me] } = {},
) {
  const [authorUserId, identity] = opts.author ?? [ME, me];
  return buildGroupStateLink(
    {
      conversationId: G,
      seq,
      prevStateHash: prev,
      // A genesis names its creator alone, as the owner.
      members: opts.members ?? (seq === 0 ? base.slice(0, 1) : base),
      authorUserId,
      nowIso: `2026-11-27T00:00:0${seq}.000Z`,
    },
    identity,
  );
}

/** Two held links, and this account's admission of the newcomer at seq 2. */
async function heldChainAndAdmission() {
  const l0 = link(0, null);
  const l1 = link(1, l0.stateHash);
  await repo.appendNew(G, [l0.row, l1.row], db.tx() as never);
  return { l0, l1, admission: link(2, l1.stateHash, { members: admitted }) };
}

/** The answer of a server that holds `wire` (`oh.GroupStateLink.HeldAnswer`). */
const ackNaming = (wire: { seq?: unknown; author_sig?: unknown } | null) => ({
  group_state_link: {
    seq: wire?.seq,
    author_sig_sha256: createHash("sha256")
      .update(String(wire?.author_sig ?? ""))
      .digest("hex"),
  },
});

const record = (
  wire: unknown,
  ack: unknown = ackNaming(wire as { seq?: unknown; author_sig?: unknown } | null),
  groupState: Pick<GroupStateRepository, "findChainFresh" | "appendNew"> = repo,
) =>
  recordOwnAdmissionLink(
    { conversationId: G, link: wire, ack, selfUserId: ME, selfAccountPublicKey: me.publicKey },
    { db, groupState, peerTrust: peerTrust as never },
  );

describe("an acknowledged admission's link", () => {
  it("is stored as the head, and the held chain then verifies with the newcomer in it", async () => {
    const { admission } = await heldChainAndAdmission();
    await expect(record(admission.wire)).resolves.toEqual({ kind: "stored", seq: 2 });

    const rows = await repo.findChain(G);
    expect(rows.map(r => r.seq)).toEqual([0, 1, 2]);
    const verdict = verifyGroupStateChain(
      G,
      rows.map(r => parseGroupStateLinkBlob(r.link_blob, r.author_sig)),
      id =>
        ({ [ME]: me.publicKey, [OTHER]: other.publicKey, [NEWCOMER]: newcomer.publicKey })[id] ??
        null,
    );
    expect(verdict.kind).toBe("verified");
    if (verdict.kind === "verified") {
      expect(verdict.members.map(m => m.userId)).toContain(NEWCOMER);
    }
  });

  it("is stored with the time its link signs, not the one sent beside it", async () => {
    const { admission } = await heldChainAndAdmission();
    // MUTATION: the sent time stored — a row that disagrees with its own link.
    await expect(
      record({ ...admission.wire, created_at: "1999-01-01T00:00:00.000Z" }),
    ).resolves.toEqual({ kind: "stored", seq: 2 });
    expect((await repo.findChain(G)).map(r => r.created_at)[2]).toBe(admission.row.created_at);
  });

  it("already held with the same bytes (a fetch stored it first) is held, nothing written", async () => {
    const { admission } = await heldChainAndAdmission();
    await repo.appendNew(G, [admission.row], db.tx() as never);
    await expect(record(admission.wire)).resolves.toEqual({ kind: "held", seq: 2 });
  });

  it("over a gap (the held chain behind the server's) stores nothing", async () => {
    const { l1 } = await heldChainAndAdmission();
    const skipped = link(3, l1.stateHash, { members: admitted });
    await expect(record(skipped.wire)).resolves.toEqual({ kind: "skipped", reason: "not-next" });
    expect((await repo.findChain(G)).length).toBe(2);
  });

  it("where another link is held at its position stores nothing (a fork, for a fetch to name)", async () => {
    const { l1 } = await heldChainAndAdmission();
    await repo.appendNew(G, [link(2, l1.stateHash).row], db.tx() as never);
    const ours = link(2, l1.stateHash, { members: admitted });
    await expect(record(ours.wire)).resolves.toEqual({
      kind: "skipped",
      reason: "position-differs",
    });
  });

  it("that does not extend the held head stores nothing", async () => {
    await heldChainAndAdmission();
    const unlinked = link(2, new Uint8Array(32).fill(9), { members: admitted });
    await expect(record(unlinked.wire)).resolves.toEqual({
      kind: "skipped",
      reason: "unverified",
    });
    expect((await repo.findChain(G)).length).toBe(2);
  });

  it("whose signature does not hold stores nothing", async () => {
    const { l1, admission } = await heldChainAndAdmission();
    const forged = { ...admission.wire, author_sig: link(2, l1.stateHash).wire.author_sig };
    await expect(record(forged)).resolves.toEqual({ kind: "skipped", reason: "unverified" });
    expect((await repo.findChain(G)).length).toBe(2);
  });

  it("signed by another account is not this account's to keep", async () => {
    const { l1 } = await heldChainAndAdmission();
    const theirs = link(2, l1.stateHash, { members: admitted, author: [OTHER, other] });
    await expect(record(theirs.wire)).resolves.toEqual({ kind: "skipped", reason: "not-own" });
  });

  it("is kept only when the answer names it: another link the server holds keeps nothing", async () => {
    // A retry that signed again after its first send committed is answered from
    // that send's record, naming the FIRST link.
    const { l1, admission } = await heldChainAndAdmission();
    const first = link(2, l1.stateHash, { members: [...base].reverse() });
    await expect(record(admission.wire, ackNaming(first.wire))).resolves.toEqual({
      kind: "skipped",
      reason: "ack-names-another-link",
    });
    await expect(
      record(admission.wire, {
        group_state_link: { ...ackNaming(admission.wire).group_state_link, seq: 3 },
      }),
    ).resolves.toEqual({ kind: "skipped", reason: "ack-names-another-link" });
    expect((await repo.findChainFresh(G)).length).toBe(2);
  });

  it("an answer that names no link (an older server) keeps nothing", async () => {
    const { admission } = await heldChainAndAdmission();
    await expect(record(admission.wire, { server_seq: 6 })).resolves.toEqual({
      kind: "skipped",
      reason: "ack-names-no-link",
    });
    await expect(record(admission.wire, null)).resolves.toEqual({
      kind: "skipped",
      reason: "ack-names-no-link",
    });
    expect((await repo.findChainFresh(G)).length).toBe(2);
  });

  it("a chain that moved under the write lock (a fetch stored another link there) keeps nothing", async () => {
    const { l1, admission } = await heldChainAndAdmission();
    const racing = {
      findChainFresh: async (id: string) => {
        const read = await repo.findChainFresh(id);
        // Between the read and the store, a fetch stores another link at the
        // position this one takes.
        await repo.appendNew(G, [link(2, l1.stateHash).row], db.tx() as never);
        return read;
      },
      appendNew: repo.appendNew.bind(repo),
    };
    await expect(record(admission.wire, undefined, racing)).resolves.toEqual({
      kind: "skipped",
      reason: "moved",
    });
  });

  it("for a conversation erased here keeps nothing", async () => {
    const { admission } = await heldChainAndAdmission();
    await db.execute(
      `INSERT INTO conversation_wipes (conversation_id, user_id, reason, member_seq, armed_at)
       VALUES (?, ?, 'left', NULL, '2026-11-27T00:00:00.000Z')`,
      [G, ME],
    );
    await expect(record(admission.wire)).resolves.toEqual({ kind: "skipped", reason: "closed" });
  });

  it("malformed is named, never thrown", async () => {
    await heldChainAndAdmission();
    await expect(record({ seq: 2 })).resolves.toEqual({ kind: "skipped", reason: "malformed" });
    await expect(record(null)).resolves.toEqual({ kind: "skipped", reason: "malformed" });
  });
});

describe("the hand-over that follows the admission", () => {
  // The round's half second: the hand-over is gated on the newcomer being in the
  // verified head, and read the chain from the server when the local copy lacked
  // the admission's link. Kept, the local head answers and nothing is fetched.
  function chainOf(rpcCalls: string[]) {
    const config = {
      selfUserId: ME,
      selfAccountPublicKey: me.publicKey,
      groupState: repo,
      peerTrust,
      db,
      rooms: { getParentGroupId: async () => null },
      rpc: {
        invoke: async (op: string) => {
          rpcCalls.push(op);
          throw new Error(`no network in this spec: ${op}`);
        },
      },
    };
    const crypto = new GroupMessageCryptoAdapter(async () => config as never);
    return () =>
      (
        crypto as unknown as {
          chainFor: (
            id: string,
            c: unknown,
          ) => Promise<{ kind: string; members?: { userId: string }[] }>;
        }
      ).chainFor(G, config);
  }

  it("finds the newcomer in the local head, with no chain read from the server", async () => {
    const { admission } = await heldChainAndAdmission();
    await record(admission.wire);
    const rpcCalls: string[] = [];
    const verdict = await chainOf(rpcCalls)();
    expect(verdict.kind).toBe("verified");
    expect(verdict.members?.map(m => m.userId)).toContain(NEWCOMER);
    expect(rpcCalls).toEqual([]);
  });

  it("without it, the local head does not name the newcomer (what sent the hand-over to the server)", async () => {
    await heldChainAndAdmission();
    const verdict = await chainOf([])();
    expect(verdict.members?.map(m => m.userId)).not.toContain(NEWCOMER);
  });
});

describe("through the outbox, against a real database", () => {
  async function approveThroughOutbox(answer: (sent: Record<string, unknown>) => unknown) {
    const { admission } = await heldChainAndAdmission();
    const row = makeRow({
      outbox_id: "ob-approve",
      op: "join-request.approve",
      conversation_id: G,
      idempotency_key: "idem-approve",
      payload: JSON.stringify({
        conversation_id: G,
        requester_user_id: NEWCOMER,
        participant_id: "p1",
        approved_at: "2026-11-27T10:00:00.000Z",
        ...admissionSigningRequest(),
      }),
    });
    const outbox = makeOutbox([row]);
    const markSynced = outbox.markSynced;
    outbox.markSynced = (...args: unknown[]) => {
      row.status = "SYNCED";
      return markSynced(...args);
    };
    const { deps } = makeDeps(outbox, async (_op, payload) => answer(payload));
    const flusher = OutboxFlusher.create(
      {
        ...deps,
        signAdmission: async () => ({ kind: "signed", link: admission.wire }),
        recordOwnAdmissionLink: (conversationId: string, link: unknown, ack: unknown) =>
          recordOwnAdmissionLink(
            { conversationId, link, ack, selfUserId: ME, selfAccountPublicKey: me.publicKey },
            { db, groupState: repo, peerTrust: peerTrust as never },
          ),
      } as never,
      { maxAttempts: 8, kickDebounceMs: 1 },
    );
    await flusher.start();
    await new Promise(r => setTimeout(r, 60));
    await flusher.stop();
    return (await repo.findChainFresh(G)).map(r => r.seq);
  }

  beforeEach(() => {
    jest.spyOn(logger, "info").mockImplementation(() => {});
    jest.spyOn(logger, "debug").mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  it("an approval whose answer names its link leaves that link the local head", async () => {
    const seqs = await approveThroughOutbox(sent => ({
      server_seq: 6,
      ...ackNaming(sent.group_state_link as { seq: number; author_sig: string }),
    }));
    expect(seqs).toEqual([0, 1, 2]);
  });

  it("an old server's answer, naming no link, leaves the chain as it was", async () => {
    expect(await approveThroughOutbox(() => ({ server_seq: 6 }))).toEqual([0, 1]);
  });
});
