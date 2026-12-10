/**
 * "I asked them": a REQUESTER shows
 * itself to the people it asks — and to nobody else — while the request is pending.
 *
 *   - a DM request carries the requester's `full` grant to the RECIPIENT's devices;
 *   - a join request carries a grant to the group's ADMINS (the ones the server named in its
 *     answer): a `card` for a public group, `full` for a private one;
 *   - it ends when the request is answered or withdrawn: nothing more is sent, the table of who was
 *     asked is pruned;
 *   - the requester gets nothing of the other side from any of this (the audience is outgoing).
 *
 * Real SQLite, the real repositories, audience and distribution; the network and the pairwise
 * crypto are recorders. MUTATION lines say what breaks each rule.
 */
import { MAIL_KIND_PROFILE_WANT, encodeProfileWant } from "@/data/crypto/v2/profileGrant";
import { PROFILE_TIER_CARD, PROFILE_TIER_FULL } from "@/data/crypto/v2/profileKeys";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { readAudience } from "@/infrastructure/profile/profileAudience";
import { settleJoinRequestAdmins } from "@/infrastructure/profile/joinRequestAdmins";
import {
  SELF_DEVICE,
  SELF,
  block,
  conversation,
  makeHarness,
  member,
  type Harness,
} from "../helpers/profileDistributionHarness";

beforeAll(() => runRngHealthCheck());
let h: Harness;
beforeEach(async () => {
  h = await makeHarness();
});
afterEach(() => h.db.close());

const AUTO = [{ automatic: true as const }];
const grants = () =>
  // Queued a few at a time (`JOIN_ADMIN_GRANTS_AT_ONCE`): their order is no fact.
  h
    .mail()
    .map(m => [m.recipientUserId, m.recipientDeviceId, m.profile.tier])
    .sort((a, b) => `${a[0]}/${a[1]}`.localeCompare(`${b[0]}/${b[1]}`));

/** This account's own PENDING join request in `conv`, as `useJoinRequest` writes it. */
function myJoinRequest(conv: string) {
  member(h, conv, SELF, "PENDING");
  h.db.raw
    .prepare(
      `UPDATE conversation_participants SET requested_by = ? WHERE conversation_id = ? AND user_id = ?`,
    )
    .run(SELF, conv, SELF);
}
const ack = (conv: string, admins: unknown) =>
  h.db.runInTransaction(tx =>
    settleJoinRequestAdmins(
      h.keys,
      { row: { outbox_id: "ob-1", conversation_id: conv }, ack: { admin_user_ids: admins } },
      tx,
    ),
  );

describe("a DM request: the requester's FULL profile goes to the recipient's devices", () => {
  it("at the request, to each device of the account it asked, unasked", async () => {
    await h.giveRoot(1);
    // A request is a conversation in PENDING_ACCEPTANCE until it is accepted.
    conversation(h, "d1", "DIRECT", SELF, { status: "PENDING_ACCEPTANCE" });
    member(h, "d1", SELF);
    member(h, "d1", "bob", "PENDING");
    h.setDevices("bob", ["bob-1", "bob-2"]);
    await h.dist.reconcile(AUTO);
    // MUTATION: an audience that skips a PENDING recipient leaves "User" on the request.
    expect(grants()).toEqual([
      ["bob", "bob-1", PROFILE_TIER_FULL],
      ["bob", "bob-2", PROFILE_TIER_FULL],
    ]);
  });

  it("an account that asked THIS one is given nothing until it is accepted (they asked me)", async () => {
    await h.giveRoot(1);
    conversation(h, "d2", "DIRECT", "carol", { status: "PENDING_ACCEPTANCE" });
    member(h, "d2", SELF, "PENDING");
    member(h, "d2", "carol");
    h.setDevices("carol", ["carol-1"]);
    await h.dist.reconcile(AUTO);
    expect(grants()).toEqual([]);
  });
});

describe("a join request: the group's admins, and only them", () => {
  it("a public group: each admin device gets the CARD, the request itself being the act", async () => {
    await h.giveRoot(1);
    conversation(h, "pub", "GROUP", "owner1", { isPublic: true });
    myJoinRequest("pub");
    await ack("pub", ["owner1", "admin2"]);
    h.setDevices("owner1", ["o-1"]);
    h.setDevices("admin2", ["a-1", "a-2"]);
    h.setDevices("bystander", ["b-1"]);
    await h.dist.reconcile(AUTO);
    // MUTATION: granting the full profile, or granting every member the group has, or nobody.
    expect(grants()).toEqual([
      ["admin2", "a-1", PROFILE_TIER_CARD],
      ["admin2", "a-2", PROFILE_TIER_CARD],
      ["owner1", "o-1", PROFILE_TIER_CARD],
    ]);
  });

  it("a private group: the FULL profile (the rule is the group's flag, not a constant)", async () => {
    await h.giveRoot(1);
    conversation(h, "priv", "GROUP", "owner1", { isPublic: false });
    myJoinRequest("priv");
    await ack("priv", ["owner1"]);
    h.setDevices("owner1", ["o-1"]);
    await h.dist.reconcile(AUTO);
    expect(grants()).toEqual([["owner1", "o-1", PROFILE_TIER_FULL]]);
  });

  it("an admin the requester blocked is given nothing; an admin who is also a DM contact keeps FULL", async () => {
    await h.giveRoot(1);
    conversation(h, "pub", "GROUP", "owner1", { isPublic: true });
    myJoinRequest("pub");
    await ack("pub", ["owner1", "friend", "blocked-admin"]);
    conversation(h, "dm", "DIRECT", SELF);
    member(h, "dm", SELF);
    member(h, "dm", "friend");
    block(h, SELF, "blocked-admin");
    for (const u of ["owner1", "friend", "blocked-admin"]) h.setDevices(u, [`${u}-1`]);
    await h.dist.reconcile(AUTO);
    expect(Object.fromEntries(grants().map(([u, , t]) => [u, t]))).toEqual({
      owner1: PROFILE_TIER_CARD,
      friend: PROFILE_TIER_FULL,
    });
  });

  it("an admin's want is answered with what the table gives it (card), not what it asked", async () => {
    await h.giveRoot(1);
    conversation(h, "pub", "GROUP", "owner1", { isPublic: true });
    myJoinRequest("pub");
    await ack("pub", ["owner1"]);
    h.setDevices("owner1", ["o-1"]);
    const bytes = encodeProfileWant({
      requesterUserId: "owner1",
      requesterDeviceId: "o-1",
      ownerUserId: SELF,
      tierWanted: PROFILE_TIER_FULL,
      epochHeld: 0,
    });
    const out = await h.db.runInTransaction(tx =>
      h.dist.receive({
        selfDeviceId: SELF_DEVICE,
        kind: MAIL_KIND_PROFILE_WANT,
        bytes,
        session: { userId: "owner1", deviceId: "o-1" },
        tx,
      }),
    );
    out.after();
    await h.settle();
    expect(grants()).toEqual([["owner1", "o-1", PROFILE_TIER_CARD]]);
  });

  it("an account that is NOT named by the server asks for nothing and gets nothing", async () => {
    await h.giveRoot(1);
    conversation(h, "pub", "GROUP", "owner1", { isPublic: true });
    myJoinRequest("pub");
    await ack("pub", ["owner1"]);
    h.setDevices("impostor", ["i-1"]);
    const bytes = encodeProfileWant({
      requesterUserId: "impostor",
      requesterDeviceId: "i-1",
      ownerUserId: SELF,
      tierWanted: PROFILE_TIER_CARD,
      epochHeld: 0,
    });
    const out = await h.db.runInTransaction(tx =>
      h.dist.receive({
        selfDeviceId: SELF_DEVICE,
        kind: MAIL_KIND_PROFILE_WANT,
        bytes,
        session: { userId: "impostor", deviceId: "i-1" },
        tx,
      }),
    );
    out.after();
    await h.settle();
    expect(grants()).toEqual([]);
  });
});

describe("it ends with the request", () => {
  async function pendingAndGranted() {
    await h.giveRoot(1);
    conversation(h, "pub", "GROUP", "owner1", { isPublic: true });
    myJoinRequest("pub");
    await ack("pub", ["owner1"]);
    h.setDevices("owner1", ["o-1"]);
    await h.dist.reconcile(AUTO);
    expect(grants()).toHaveLength(1);
    h.db.raw.prepare(`DELETE FROM outbox`).run();
  }
  const adminRows = () =>
    h.db.raw.prepare(`SELECT COUNT(*) AS n FROM profile_join_admins`).get() as { n: number };

  it.each([
    [
      "rejected",
      `UPDATE conversation_participants SET acceptance_status = 'DECLINED' WHERE user_id = 'me'`,
    ],
    ["withdrawn", `DELETE FROM conversation_participants WHERE user_id = 'me'`],
    ["left", `UPDATE conversation_participants SET left_at = 't' WHERE user_id = 'me'`],
  ])(
    "%s: the admins are no longer in the audience, the table is pruned, nothing is sent",
    async (_why, sql) => {
      await pendingAndGranted();
      h.db.raw.prepare(sql).run();
      h.setDevices("owner1", ["o-1", "o-2"]); // even a new device of an admin is owed nothing
      expect([...(await readAudience(h.db, SELF)).keys()]).toEqual([]);
      await h.dist.reconcile(AUTO);
      // MUTATION: an audience that reads the admins table without the PENDING self-request keeps
      // handing the card to people who rejected (or never saw) the request.
      expect(grants()).toEqual([]);
      expect(adminRows().n).toBe(0);
    },
  );

  it("approved: the admins become co-members of a public group, still the card, nothing re-sent", async () => {
    await pendingAndGranted();
    h.db.raw
      .prepare(
        `UPDATE conversation_participants SET acceptance_status = 'ACCEPTED' WHERE user_id = 'me'`,
      )
      .run();
    member(h, "pub", "owner1");
    await h.dist.reconcile(AUTO);
    expect(grants()).toEqual([]);
    expect(adminRows().n).toBe(0);
    const entry = (await readAudience(h.db, SELF)).get("owner1");
    expect(entry?.tier).toBe(PROFILE_TIER_CARD);
  });
});

describe("the ack: strict, and it makes the distribution look again", () => {
  it("keeps the named admins, replaces the set of a re-request, and says conversations_changed", async () => {
    conversation(h, "pub", "GROUP", "owner1", { isPublic: true });
    await ack("pub", ["a", "b"]);
    await ack("pub", ["c"]);
    expect(
      (
        h.db.raw.prepare(`SELECT admin_user_id FROM profile_join_admins`).all() as Array<{
          admin_user_id: string;
        }>
      ).map(r => r.admin_user_id),
    ).toEqual(["c"]);
    // MUTATION: no emit leaves the card unsent until the next unrelated change.
    expect(h.db.emitted.filter(e => e.topic === "conversations_changed")).toHaveLength(2);
  });

  it("an answer without the list throws (the row stays in flight), an empty list is a real answer", async () => {
    await expect(ack("pub", undefined)).rejects.toThrow("carries no admin_user_ids");
    await expect(ack("pub", ["ok", 7])).rejects.toThrow("carries no admin_user_ids");
    await ack("pub", []);
  });
});

describe("through the real flusher: the join request's answer is settled with SYNCED", () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { makeLocalDb } = require("../helpers/localDb") as typeof import("../helpers/localDb");
  const { OutboxRepository } =
    require("@/data/repositories/OutboxRepository") as typeof import("@/data/repositories/OutboxRepository");
  const { OutboxFlusher } =
    require("@/infrastructure/sync/OutboxFlusher") as typeof import("@/infrastructure/sync/OutboxFlusher");
  const { makeDeps, makeOutbox } =
    require("../helpers/outbox") as typeof import("../helpers/outbox");
  const { ProfileKeyRepository } =
    require("@/data/repositories/ProfileKeyRepository") as typeof import("@/data/repositories/ProfileKeyRepository");
  const { fakeSealer } =
    require("../helpers/profileFixture") as typeof import("../helpers/profileFixture");

  async function run(answer: unknown) {
    const f = await makeLocalDb();
    const outbox = new OutboxRepository(f.db as never, SELF);
    const keys = new ProfileKeyRepository(f.db as never, fakeSealer);
    await f.db.runInTransaction(tx =>
      outbox.enqueue(tx, {
        op: "join-request.create",
        idempotency_key: "k",
        conversation_id: "pub",
        payload: { conversation_id: "pub", user_id: SELF, participant_id: "p", requested_at: "t" },
      }),
    );
    const base = makeDeps(makeOutbox([]), async () => ({})).deps;
    const heard: string[] = [];
    f.emitter.on("conversations_changed", () => heard.push("conversations_changed"));
    const flusher = OutboxFlusher.create(
      {
        ...base,
        outbox,
        db: f.db,
        emitter: f.emitter,
        sentCallCount: () => 0,
        recordJoinRequestAdmins: (input: never, tx: never) =>
          settleJoinRequestAdmins(keys, input, tx),
        rpc: {
          invoke: async () => answer,
          subscribe: () => () => {},
          onStateChange: () => () => {},
          getConnectionState: () => "connected",
        },
      } as never,
      { maxAttempts: 8, kickDebounceMs: 1 },
    );
    await flusher.start();
    // Waited for the try's end (landed, closed, or backed off after it), then the lane's own end
    // (`stop` waits for it): never a fixed time, which a loaded run outlasted mid-settle.
    const read = () =>
      f.raw.prepare(`SELECT status, attempts FROM outbox`).get() as {
        status: string;
        attempts: number;
      };
    const ended = () => {
      const r = read();
      return (
        r.status === "SYNCED" || r.status === "FAILED" || (r.status === "PENDING" && r.attempts > 0)
      );
    };
    const deadline = Date.now() + 3_000;
    while (!ended() && Date.now() < deadline) await new Promise(r => setTimeout(r, 5));
    await flusher.stop();
    const { status } = read();
    const admins = (
      f.raw.prepare(`SELECT admin_user_id FROM profile_join_admins`).all() as Array<{
        admin_user_id: string;
      }>
    ).map(r => r.admin_user_id);
    await f.close();
    return { status, admins, heard };
  }

  beforeAll(() => {
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
    jest.spyOn(console, "error").mockImplementation(() => undefined);
  });

  it("the answer names the admins: SYNCED, kept, and the distribution is told", async () => {
    const r = await run({ ok: true, admin_user_ids: ["owner1"] });
    expect(r).toMatchObject({ status: "SYNCED", admins: ["owner1"] });
    expect(r.heard).toContain("conversations_changed");
  });

  it("an answer without the list does NOT mark it done", async () => {
    const r = await run({ ok: true });
    // MUTATION: swallowing the missing list marks the request done with the requester never shown.
    expect(r.status).not.toBe("SYNCED");
    expect(r.admins).toEqual([]);
  });
});
