/**
 * A chain this build cannot read is one group's verdict, never an error that
 * stops a pass over many.
 *
 * Seen on devnet: public groups whose chain an older build wrote (no roles)
 * made the chain read throw, and the throw left the group key pull, then the
 * signed-prekey purge — which pulls every group's keys before it may delete a
 * retired pair — so the purge never proved and retried for ever. A hostile
 * server could do the same on purpose with any malformed link.
 */
import { refreshGroupState } from "@/core/use-cases/groupState/refreshGroupState";
import { buildGroupStateLink } from "@/core/use-cases/groupState/appendGroupStateLink";
import { GroupStateRepository } from "@/data/repositories/GroupStateRepository";
import { GroupMessageCryptoAdapter } from "@/infrastructure/crypto/GroupMessageCryptoAdapter";
import { deriveAccountIdentity } from "@/data/crypto/v2/accountIdentity";
import { logger } from "@/infrastructure/logger";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

const ME = "me";
const me = deriveAccountIdentity(new Uint8Array(32).fill(1));

const genesis = (conversationId: string) =>
  buildGroupStateLink(
    {
      conversationId,
      seq: 0,
      prevStateHash: null,
      members: [{ userId: ME, accountPublicKey: me.publicKey, role: "OWNER" }],
      authorUserId: ME,
      nowIso: "2026-10-04T00:00:00.000Z",
    },
    me,
  );

/** The link as an older build wrote it: no proof key, members without roles. */
function roleLess(conversationId: string) {
  const built = genesis(conversationId);
  const blob = JSON.parse(built.wire.link_blob) as {
    members: Array<Record<string, unknown>>;
    proof?: unknown;
  };
  delete blob.proof;
  for (const m of blob.members) delete m.role;
  return { ...built.wire, link_blob: JSON.stringify(blob), author_user_id: ME };
}

const served = (links: unknown[]) => ({
  invoke: async () => ({ links, head_seq: links.length - 1, more: false, members: [] }),
});

let db: TestDb;
let repo: GroupStateRepository;
beforeEach(() => {
  db = makeTestDb();
  repo = new GroupStateRepository(db);
});
afterEach(() => db.close());

const refreshWith = (
  conversationId: string,
  rpc: { invoke: unknown },
  groupState: GroupStateRepository,
  database: TestDb,
) =>
  refreshGroupState(
    { conversationId, selfUserId: ME, selfAccountPublicKey: me.publicKey },
    {
      db: {
        runInTransaction: async <T>(fn: (tx: never) => Promise<T>) => fn(database.tx() as never),
      },
      groupState,
      peerTrust: { findAccountIdentitiesFor: async () => [] } as never,
      rpc: rpc as never,
    },
  );

describe("a served chain that does not parse", () => {
  it("is the group's unreadable verdict when its link has no roles — stored nowhere, named once", async () => {
    const warn = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    // MUTATION: the chain parsed with a throw — the pass over every group stops here.
    const first = await refreshWith("g-old", served([roleLess("g-old")]), repo, db);
    expect(first.verdict).toMatchObject({ kind: "unreadable", atSeq: 0 });
    expect((first.verdict as { reason: string }).reason).toMatch(/without roles/);
    expect(await repo.findChain("g-old")).toEqual([]);
    // Every pass meets it; the log names it once.
    await refreshWith("g-old", served([roleLess("g-old")]), repo, db);
    const named = warn.mock.calls.filter(c => c[0] === "groupState.chain_unreadable");
    expect(named).toEqual([
      [
        "groupState.chain_unreadable",
        expect.objectContaining({ conversationId: "g-old", atSeq: 0 }),
      ],
    ]);
    warn.mockRestore();
  });

  it("is the group's unreadable verdict for a blob that is not JSON", async () => {
    const junk = { ...genesis("g-junk").wire, link_blob: "{not json", author_user_id: ME };
    const out = await refreshWith("g-junk", served([junk]), repo, db);
    expect(out.verdict).toMatchObject({ kind: "unreadable", atSeq: 0 });
  });

  it("leaves a readable group next to it untouched", async () => {
    await refreshWith("g-old", served([roleLess("g-old")]), repo, db);
    const g = genesis("g-new");
    const out = await refreshWith("g-new", served([{ ...g.wire, author_user_id: ME }]), repo, db);
    expect(out.verdict.kind).toBe("verified");
  });
});

describe("a stored chain that does not parse", () => {
  it("reads as unreadable on the device's own chain read, never a throw", async () => {
    const bad = roleLess("g-old");
    await repo.appendNew(
      "g-old",
      [
        {
          conversation_id: "g-old",
          seq: 0,
          link_blob: bad.link_blob,
          author_user_id: ME,
          author_sig: bad.author_sig,
          created_at: bad.created_at,
        },
      ],
      db.tx() as never,
    );
    const crypto = new GroupMessageCryptoAdapter(async () => ({}) as never);
    const verdict = await (
      crypto as unknown as {
        verifyLocalChain: (id: string, config: unknown) => Promise<{ kind: string }>;
      }
    ).verifyLocalChain("g-old", {
      groupState: repo,
      selfUserId: ME,
      selfAccountPublicKey: me.publicKey,
      peerTrust: { findAccountIdentitiesFor: async () => [] },
    });
    // MUTATION: the stored rows parsed with a throw — every send and key pull of the group throws.
    expect(verdict.kind).toBe("unreadable");
  });
});
