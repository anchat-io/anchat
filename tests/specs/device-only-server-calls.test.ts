/**
 * Paths inherited from `main` that called the server for a conversation that exists on
 * devices only (seq_domain 'author': a DM, a private group, a room of one), seen on phones.
 * Each rule: the device-only case never reaches the server, the public case still does.
 *
 *   1. the seen cursor: no `participant.seen-cursor` op; a private group's and a DM's go by
 *      the account's `group-seen` record;
 *   2. the room's topic is not subscribed (`sync.subscription_refused`);
 *   3. the group safety indicator reads the log's head on this device, and asks nothing;
 *   4. the legacy sender-key reconcile skips the conversation by name.
 */
import { readFileSync } from "fs";
import { join } from "path";

import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { makeRecords } from "../helpers/accountRecords";
import { makeTestDb, type TestDb } from "../helpers/sqlite";
import { CONV, T0, TIER_KEY, world } from "../helpers/groupFixtures";
import { routeSeenCursor } from "@/core/use-cases/conversations/seenCursor";
import { readPrivateGroupState } from "@/core/use-cases/groupState/readPrivateGroupState";
import { isDeviceOnlyConversation } from "@/infrastructure/sync/deviceOnlyConversation";
import { GroupLogStore } from "@/infrastructure/grouplog/GroupLogStore";
import { groupStateOf } from "@/data/crypto/v2/groupRules";
import { heldAs } from "../helpers/privateGroupRuntime";
import { groupStateIndicator } from "@/data/crypto/v2/safetyNumber";

const ME = "me";
const T = "2026-11-02T10:00:00.000Z";

describe("1. the seen cursor", () => {
  let f: LocalDbFixture;
  beforeEach(async () => {
    f = await makeLocalDb();
  });
  afterEach(async () => {
    await f.close();
  });
  const conv = (id: string, type: string, domain: "server" | "author", model: string | null) =>
    f.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at, seq_domain, crypto_model)
         VALUES (?, ?, 'ACTIVE', 'bob', 't', 't', ?, ?)`,
      )
      .run(id, type, domain, model);
  const outboxOps = () =>
    (f.raw.prepare(`SELECT op FROM outbox`).all() as Array<{ op: string }>).map(r => r.op);
  const route = async (id: string, field: "mention" | "reaction" = "mention") => {
    const h = makeRecords(f, { userId: ME });
    const route = await f.db.runInTransaction(tx =>
      routeSeenCursor(
        tx,
        { outbox: h.outbox, records: h.sync },
        { conversationId: id, userId: ME, field, at: T },
      ),
    );
    return { route, h };
  };

  it("a public group still queues participant.seen-cursor", async () => {
    conv("pub", "GROUP", "server", "archive");
    expect((await route("pub")).route).toBe("server-op");
    // MUTATION: the server branch dropped — a public group's cursor never reaches its other devices.
    expect(outboxOps()).toEqual(["participant.seen-cursor"]);
  });

  it("a conversation the device does not hold yet is the server's", async () => {
    expect((await route("unknown")).route).toBe("server-op");
  });

  it("a DM queues no server op and goes by the account's group-seen record", async () => {
    conv("dm", "DIRECT", "author", "pairwise");
    const { route: r, h } = await route("dm", "reaction");
    // MUTATION: the author test removed — the DM's cursor is queued and refused "not a participant".
    expect(r).toBe("account-record");
    expect(outboxOps().includes("participant.seen-cursor")).toBe(false);
    expect(await h.sync.read("group-seen", "dm")).toEqual({ mention_at: null, reaction_at: T });
  });

  it("a private group and its room go by the account's group-seen record, not the server", async () => {
    conv("pg", "GROUP", "author", "sender-keys");
    conv("room", "CHANNEL", "author", "sender-keys");
    const a = await route("pg", "mention");
    const b = await route("room", "reaction");
    expect([a.route, b.route]).toEqual(["account-record", "account-record"]);
    // MUTATION: the record write dropped — the cursor reaches no other device at all.
    expect(await a.h.sync.read("group-seen", "pg")).toEqual({ mention_at: T, reaction_at: null });
    expect(await b.h.sync.read("group-seen", "room")).toEqual({ mention_at: null, reaction_at: T });
    expect(outboxOps().includes("participant.seen-cursor")).toBe(false);
  });
});

describe("2-4. the callers decide before they call the server", () => {
  const read = (p: string) => readFileSync(join(__dirname, "../..", p), "utf8");
  const before = (src: string, first: string, second: string) => {
    const a = src.indexOf(first);
    const b = src.indexOf(second);
    expect(a).toBeGreaterThan(-1);
    expect(b).toBeGreaterThan(-1);
    expect(a).toBeLessThan(b);
  };

  it("the room's topic is subscribed only after its row says it is the server's", () => {
    const src = read("src/features/chats/hooks/useChatSubscriptions.ts");
    const room = src.slice(src.indexOf("const roomTopic"));
    // MUTATION: the subscribe moved above the domain check (or the check removed).
    before(room, 'seqDomainOf(conv) === "author"', "subscribeTopic(roomTopic");
    expect(room).toContain("if (!roomSubscribed) return;");
  });

  it("the indicator reads the local chain first and asks no server for a device-only group", () => {
    const src = read("src/presentation/hooks/useGroupState.ts");
    // MUTATION: the local branch below refreshGroupState.
    before(src, "isDeviceOnlyConversation(", "refreshGroupState(\n");
    before(src, "readPrivateGroupState(", "refreshGroupState(\n");
  });

  it("no membership record is asked for a device-only group", () => {
    const src = read("src/features/groups/services/recordMembershipChange.ts");
    before(src, "isDeviceOnlyConversation(", "extendAsThisAccount(");
  });

  it("the legacy sender-key reconcile skips a device-only conversation before its gate", () => {
    const src = read("src/infrastructure/CompositionRoot.ts");
    const drain = src.slice(src.indexOf("const reconcileSenderKeysOnSettle"));
    // MUTATION: the skip below the gate, which logs waits_for_server_acceptance for each.
    before(drain, "isDeviceOnlyConversation(", "senderKeyReconcileGate(");
    before(drain, "isDeviceOnlyConversation(", "groupCrypto.reconcile(");
  });

  it("the hooks no longer queue the server op themselves", () => {
    for (const p of [
      "src/presentation/hooks/useUnreadMentions.ts",
      "src/presentation/hooks/useReactions.ts",
    ]) {
      const src = read(p);
      expect(src).toContain("routeSeenCursor(");
      expect(src).not.toMatch(/op:\s*"participant\.seen-cursor"/);
    }
  });
});

describe("3. a private group's indicator is read from its log on this device", () => {
  let db: TestDb;
  beforeEach(() => {
    db = makeTestDb();
  });
  afterEach(() => db.close());
  const deps = () => ({ db, store: new GroupLogStore() });

  it("no log held is unwritten, and nothing is written or asked", async () => {
    expect(await readPrivateGroupState(CONV, deps())).toEqual({
      status: "unwritten",
      digits: null,
      memberCount: 0,
    });
  });

  it("a held log shows its head's digits and its ACCEPTED members", async () => {
    const W = world();
    await heldAs(db, "own", W.chain);
    const view = await readPrivateGroupState(CONV, deps());
    const head = groupStateOf(W.chain[W.chain.length - 1]);
    expect(view.status).toBe("verified");
    expect(view.digits).toBe(groupStateIndicator(head.hash).digits);
    // own, adm, mem, adm2 are accepted; inv is only invited.
    // MUTATION: counting every listed member (5) draws an invitee as a member.
    expect(view.memberCount).toBe(4);
  });
});
