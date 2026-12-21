/**
 * A public group's chain is held to the group it is read as.
 *
 * A link signed for another group is refused on every read, stored links
 * included: the group a link names is part of what its author signed.
 *
 * RULE FOR THIS FILE: every case is a chain read under a group its links do not
 * name, or the proof that an ordinary read is untouched.
 */
import { createHash } from "crypto";
import { refreshGroupState } from "@/core/use-cases/groupState/refreshGroupState";
import { extendGroupState } from "@/core/use-cases/groupState/extendGroupState";
import { recordOwnAdmissionLink } from "@/core/use-cases/groupState/recordOwnAdmissionLink";
import { buildGroupStateLink } from "@/core/use-cases/groupState/appendGroupStateLink";
import { GroupStateRepository } from "@/data/repositories/GroupStateRepository";
import { GroupMessageCryptoAdapter } from "@/infrastructure/crypto/GroupMessageCryptoAdapter";
import { deriveAccountIdentity } from "@/data/crypto/v2/accountIdentity";
import { logger } from "@/infrastructure/logger";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

const ME = "me";
const me = deriveAccountIdentity(new Uint8Array(32).fill(1));
const OWNER = "owner";
const owner = deriveAccountIdentity(new Uint8Array(32).fill(2));
const OTHER = "other";
const other = deriveAccountIdentity(new Uint8Array(32).fill(3));

type Built = ReturnType<typeof buildGroupStateLink>;

/** A group's real chain: its owner alone, `member` admitted, then re-keys. */
function chainOf(
  conversationId: string,
  member: [string, Uint8Array],
  length = 3,
  by: [string, typeof owner] = [OWNER, owner],
): Built[] {
  const out: Built[] = [];
  let prev: Uint8Array | null = null;
  for (let seq = 0; seq < length; seq++) {
    const built = buildGroupStateLink(
      {
        conversationId,
        seq,
        prevStateHash: prev,
        members: [
          { userId: by[0], accountPublicKey: by[1].publicKey, role: "OWNER" as const },
          ...(seq === 0
            ? []
            : [{ userId: member[0], accountPublicKey: member[1], role: "MEMBER" as const }]),
        ],
        authorUserId: by[0],
        nowIso: `2026-10-04T00:00:0${seq}.000Z`,
      },
      by[1],
    );
    out.push(built);
    prev = built.stateHash;
  }
  return out;
}

/**
 * The group read in each case: a fresh id per test, so a refusal the log names
 * once per group is named again in a retried test.
 */
let GA = "";
let run = 0;
beforeEach(() => {
  GA = `g-a-${++run}`;
});

const A = () => chainOf(GA, [ME, me.publicKey]);
const B = () => chainOf("g-b", [OTHER, other.publicKey]);

const served = (links: Built[]) => ({
  invoke: async () => ({
    links: links.map(l => ({ ...l.wire, author_user_id: OWNER })),
    head_seq: links.length - 1,
    more: false,
    members: [],
  }),
});

let db: TestDb;
let repo: GroupStateRepository;
beforeEach(() => {
  db = makeTestDb();
  repo = new GroupStateRepository(db);
});
afterEach(() => db.close());

const deps = (rpc: { invoke: unknown }) => ({
  db: { runInTransaction: async <T>(fn: (tx: never) => Promise<T>) => fn(db.tx() as never) },
  groupState: repo,
  peerTrust: { findAccountIdentitiesFor: async () => [] } as never,
  rpc: rpc as never,
});
const refresh = (conversationId: string, rpc: { invoke: unknown }) =>
  refreshGroupState(
    { conversationId, selfUserId: ME, selfAccountPublicKey: me.publicKey },
    deps(rpc),
  );

/** Another group's links held under this group's id. */
const holdAs = (conversationId: string, links: Built[]) =>
  repo.appendNew(
    conversationId,
    links.map(l => ({ ...l.row, conversation_id: conversationId })),
    db.tx() as never,
  );

/** What the logger was handed in this test: the suite's setup records every level. */
const logged = () =>
  (["warn", "error"] as const).flatMap(
    level => (logger[level] as unknown as jest.Mock).mock.calls as unknown[][],
  );
const named = () => logged().filter(c => c[0] === "groupState.chain_wrong_group");

const adapterConfig = (parentOf: Record<string, string> = {}) => ({
  rooms: { getParentGroupId: async (id: string) => parentOf[id] ?? null },
  groupState: repo,
  selfUserId: ME,
  selfAccountPublicKey: me.publicKey,
  peerTrust: { findAccountIdentitiesFor: async () => [] },
});
const chainFor = (id: string, config: unknown, opts?: unknown) =>
  (
    new GroupMessageCryptoAdapter(async () => ({}) as never) as unknown as {
      chainFor: (
        id: string,
        c: unknown,
        o?: unknown,
      ) => Promise<{ kind: string; atSeq?: number; members?: Array<{ userId: string }> }>;
    }
  ).chainFor(id, config, opts);

describe("another group's chain served as this group's", () => {
  it("is refused by name and nothing of it is stored, on a device that holds no copy", async () => {
    // MUTATION: the group not compared — the other group's chain is verified and
    // stored as this group's.
    const out = await refresh(GA, served(B()));
    expect(out.verdict).toEqual({ kind: "wrong-group", atSeq: 0 });
    expect(await repo.findChain(GA)).toEqual([]);
    // Every pass meets it; the log names it once, and never the group it was.
    await refresh(GA, served(B()));
    expect(named()).toEqual([
      [
        "groupState.chain_wrong_group",
        undefined,
        { conversationId: GA, atSeq: 0, where: "served" },
      ],
    ]);
    expect(JSON.stringify(logged())).not.toContain("g-b");
  });

  it("leaves the group next to it readable as itself", async () => {
    await refresh(GA, served(B()));
    expect((await refresh("g-b", served(B()))).verdict.kind).toBe("verified");
    expect((await repo.findChain("g-b")).map(r => r.seq)).toEqual([0, 1, 2]);
  });

  it("is not a fork of a chain this device holds: its own copy stands, untouched", async () => {
    const a = A();
    await repo.appendNew(
      GA,
      a.map(l => l.row),
      db.tx() as never,
    );
    // MUTATION: the group not compared — the other group's chain verifies, differs at
    // a held position, and this group is frozen as forked.
    const out = await refresh(GA, served(B()));
    expect(out.verdict).toEqual({ kind: "wrong-group", atSeq: 0 });
    expect((await repo.findChain(GA)).map(r => r.link_blob)).toEqual(a.map(l => l.row.link_blob));
  });

  it("does not freeze a send: the read falls back to the copy this device verified", async () => {
    const a = A();
    await repo.appendNew(
      GA,
      a.map(l => l.row),
      db.tx() as never,
    );
    const config = { ...adapterConfig(), ...deps(served(B())) };
    const verdict = await chainFor(GA, config, { refresh: true });
    expect(verdict.kind).toBe("verified");
    expect(verdict.members?.map(m => m.userId)).toEqual([OWNER, ME]);
  });
});

describe("another group's chain already held as this group's", () => {
  it("is refused on the device's own read, signatures unchecked or not", async () => {
    await holdAs(GA, B());
    // MUTATION: compared only when a signature is checked — the held chain of
    // another group keeps reading as verified on every send.
    const verdict = await chainFor(GA, adapterConfig(), { localOnly: true }).catch(e => e);
    // A read that may not fetch refuses the send rather than seal on it.
    expect((verdict as Error).name).toBe("SealNeedsNetworkError");
    const local = await (
      new GroupMessageCryptoAdapter(async () => ({}) as never) as unknown as {
        verifyLocalChain: (id: string, c: unknown) => Promise<{ kind: string; atSeq?: number }>;
      }
    ).verifyLocalChain(GA, adapterConfig());
    expect(local).toEqual({ kind: "wrong-group", atSeq: 0 });
    expect(named()).toEqual([
      ["groupState.chain_wrong_group", undefined, { conversationId: GA, atSeq: 0, where: "held" }],
    ]);
  });

  it("is named as held when the server serves the same links again", async () => {
    await holdAs(GA, B());
    // MUTATION: every refusal on a fetch named as served — a copy this device holds
    // reads as one the server just sent.
    expect((await refresh(GA, served(B()))).verdict).toEqual({ kind: "wrong-group", atSeq: 0 });
    expect(named()).toEqual([
      ["groupState.chain_wrong_group", undefined, { conversationId: GA, atSeq: 0, where: "held" }],
    ]);
  });

  /** A re-key of `GA` over what this device holds, the server answering `rpc`. */
  const rekey = (rpc: { invoke: unknown }, enqueued: unknown[]) =>
    extendGroupState(
      {
        conversationId: GA,
        selfUserId: ME,
        selfAccountPublicKey: me.publicKey,
        rekey: true,
        nowIso: "2026-10-04T01:00:00.000Z",
      },
      {
        ...deps(rpc),
        peerTrust: {
          findAccountIdentitiesFor: async () => [],
          findAccountIdentity: async () => null,
        } as never,
        sessions: {} as never,
        revokedIds: {} as never,
        clock: {} as never,
        outbox: { enqueue: async (_tx: unknown, row: unknown) => void enqueued.push(row) } as never,
        accountIdentity: me,
      },
    );

  it("signs nothing on it", async () => {
    // A chain of another group this account is in.
    const mine = chainOf("g-b", [ME, me.publicKey]);
    await holdAs(GA, mine);
    const enqueued: unknown[] = [];
    // MUTATION: the group not compared — a link is signed and queued on another
    // group's head.
    expect(await rekey(served(mine), enqueued)).toEqual({
      kind: "unverifiable",
      reason: "served-chain-wrong-group",
    });
    expect(enqueued).toEqual([]);
  });

  it("signs nothing on it when the server holds no chain for the group", async () => {
    await holdAs(GA, chainOf("g-b", [ME, me.publicKey]));
    const enqueued: unknown[] = [];
    const none = { invoke: async () => ({ links: [], head_seq: -1, more: false, members: [] }) };
    // MUTATION: the held chain read under the group its first link names — a link is
    // signed and queued on another group's head.
    expect(await rekey(none, enqueued)).toEqual({ kind: "unverifiable", reason: "wrong-group" });
    expect(enqueued).toEqual([]);
  });

  it("keeps none of this account's own acknowledged links on it", async () => {
    // A chain of another group this account owns, and a link of this group on its head.
    const held = chainOf("g-b", [OTHER, other.publicKey], 3, [ME, me]);
    await holdAs(GA, held);
    const own = buildGroupStateLink(
      {
        conversationId: GA,
        seq: 3,
        prevStateHash: held[2].stateHash,
        members: [
          { userId: ME, accountPublicKey: me.publicKey, role: "OWNER" as const },
          { userId: OTHER, accountPublicKey: other.publicKey, role: "MEMBER" as const },
          { userId: OWNER, accountPublicKey: owner.publicKey, role: "MEMBER" as const },
        ],
        authorUserId: ME,
        nowIso: "2026-10-04T00:00:09.000Z",
      },
      me,
    );
    const out = await recordOwnAdmissionLink(
      {
        conversationId: GA,
        link: own.wire,
        ack: {
          group_state_link: {
            seq: own.wire.seq,
            author_sig_sha256: createHash("sha256").update(own.wire.author_sig).digest("hex"),
          },
        },
        selfUserId: ME,
        selfAccountPublicKey: me.publicKey,
      },
      { db, groupState: repo, peerTrust: { findAccountIdentitiesFor: async () => [] } as never },
    );
    // MUTATION: the group not compared — the link is stored as this group's head.
    expect(out).toEqual({ kind: "skipped", reason: "unverified" });
    expect((await repo.findChain(GA)).map(r => r.seq)).toEqual([0, 1, 2]);
  });

  it("stays a finding when the server then serves the group's own chain", async () => {
    await holdAs(GA, B());
    // The held rows are never replaced: a real chain at held positions is a second
    // history, named, and nothing is written.
    const out = await refresh(GA, served(A()));
    expect(out.verdict).toEqual({ kind: "forked", atSeq: 0 });
  });
});

describe("a link a manager signed for another group", () => {
  // A link of another group is refused at any position, the next one included.
  const strayAdmission = (head: Built) =>
    buildGroupStateLink(
      {
        conversationId: "g-elsewhere",
        seq: 3,
        prevStateHash: head.stateHash,
        members: [
          { userId: OWNER, accountPublicKey: owner.publicKey, role: "OWNER" as const },
          { userId: ME, accountPublicKey: me.publicKey, role: "MEMBER" as const },
          { userId: OTHER, accountPublicKey: other.publicKey, role: "MEMBER" as const },
        ],
        authorUserId: OWNER,
        nowIso: "2026-10-04T00:00:09.000Z",
      },
      owner,
    );

  it("is not an admission into this group: refused, nothing stored, nobody added", async () => {
    const a = A();
    await repo.appendNew(
      GA,
      a.map(l => l.row),
      db.tx() as never,
    );
    const stray = strayAdmission(a[2]);
    const rpc = {
      invoke: async (_op: string, req: { after_seq: number }) => ({
        links: [...a, stray]
          .map(l => ({ ...l.wire, author_user_id: OWNER }))
          .filter(l => l.seq > req.after_seq),
        head_seq: 3,
        more: false,
        members: [],
      }),
    };
    // MUTATION: only the genesis compared — a later link of another group is accepted.
    const out = await refresh(GA, rpc);
    expect(out.verdict).toEqual({ kind: "wrong-group", atSeq: 3 });
    expect((await repo.findChain(GA)).map(r => r.seq)).toEqual([0, 1, 2]);
    const verdict = await chainFor(GA, { ...adapterConfig(), ...deps(rpc) }, { refresh: true });
    expect(verdict.kind).toBe("verified");
    expect(verdict.members?.map(m => m.userId)).toEqual([OWNER, ME]);
  });
});

describe("a room reads its group's chain", () => {
  it("verifies under the group's id, which is the one its links name", async () => {
    await repo.appendNew(
      GA,
      A().map(l => l.row),
      db.tx() as never,
    );
    // MUTATION: the room's own id handed down — a room has no chain, and every
    // send into every room of a public group is refused.
    const verdict = await chainFor("room-1", adapterConfig({ "room-1": GA }));
    expect(verdict.kind).toBe("verified");
    expect(verdict.members?.map(m => m.userId)).toEqual([OWNER, ME]);
  });
});
