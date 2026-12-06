/**
 * Two records, checked where they live — in SQLite.
 *
 * `message_open_state`: the screen draws from it instead of guessing
 * from the bytes, and a sender refresh re-tries ONLY the rows waiting on that
 * sender — retrying a refused row can take a healthy session down with it.
 *
 * `sender_key_recipients`: which devices hold which of our epochs,
 * through which session — the record that replaced memory that a restart
 * emptied.
 */
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { MessageOpenStateRepository } from "@/data/repositories/MessageOpenStateRepository";
import { SenderKeyRecipientRepository } from "@/data/repositories/SenderKeyRecipientRepository";
import { OwnRosterRepository } from "@/data/repositories/OwnRosterRepository";
import { acknowledgeNewDevices } from "@/core/use-cases/deviceIdentity/acknowledgeNewDevices";
import { DIRECT_V2_ENCRYPTION_VERSION } from "@/data/crypto/v2/directEnvelope";
import { GROUP_V2_ENCRYPTION_VERSION } from "@/data/crypto/v2/groupEnvelope";
import { SEALED_MESSAGE_PREFIX } from "@/data/crypto/v2/secretStore";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

let db: TestDb;
beforeEach(() => {
  db = makeTestDb();
});
afterEach(() => db.close());

const msg = (id: string, over: Record<string, unknown> = {}) => ({
  message_id: id,
  conversation_id: "c1",
  sender_id: "bob",
  encrypted_content: "unopened-payload",
  content_type: "TEXT",
  encryption_version: DIRECT_V2_ENCRYPTION_VERSION,
  sent_at: `2026-09-24T12:00:0${id.slice(-1)}.000Z`,
  server_seq: Number(id.slice(-1)),
  server_timestamp: 1_758_700_000_000,
  is_forwarded: false,
  is_edited: false,
  ...over,
});

describe("rows waiting on their sender", () => {
  it("travel with the row into the enriched read, so the screen can say which it is", async () => {
    const messages = new MessageRepository(db as never);
    const states = new MessageOpenStateRepository(db as never);
    await messages.upsertFromSync(msg("m1") as never, db.tx() as never);
    await messages.upsertFromSync(msg("m2") as never, db.tx() as never);
    await states.record(
      {
        messageId: "m1",
        versionId: "v1",
        state: "unopenable",
        reason: "replayed",
        detail: "replayed",
      },
      db.tx() as never,
    );

    const list = await messages.listByConversationEnriched("c1", { lo: 0, hi: null });
    const byId = new Map(list.map(r => [r.message_id, r.open_state]));
    expect(byId.get("m1")).toBe("unopenable");
    expect(byId.get("m2")).toBeNull();
    // And the single-row patch answers identically — zero drift.
    expect((await messages.findByIdEnriched("m1"))!.open_state).toBe("unopenable");
  });

  it("are forgotten when the row opens", async () => {
    const states = new MessageOpenStateRepository(db as never);
    await states.record(
      { messageId: "m1", versionId: "v1", state: "awaiting-key", reason: null, detail: null },
      db.tx() as never,
    );
    await states.clear("m1", db.tx() as never);
    expect((await states.statesFor(["m1"])).size).toBe(0);
  });
});

describe("the sender-key hand-over record", () => {
  const row = (device: string, over: Record<string, unknown> = {}) => ({
    conversation_id: "g-1",
    epoch: 2,
    user_id: "bob",
    device_id: device,
    session_id: "s-1",
    distributed_at: "2026-09-24T12:00:00.000Z",
    refused_at: null,
    from_message_number: 4 as number | null,
    ...over,
  });

  it("keeps the position a device was FIRST handed the epoch at", async () => {
    const repo = new SenderKeyRecipientRepository(db as never);
    await repo.record([row("ios-1", { from_message_number: 4 })], db.tx() as never);
    // A re-hand-over later in the chain, after a replaced session.
    await repo.record(
      [row("ios-1", { session_id: "s-2", from_message_number: 9 })],
      db.tx() as never,
    );
    const held = db.raw
      .prepare(
        `SELECT session_id, from_message_number FROM sender_key_recipients WHERE device_id = 'ios-1'`,
      )
      .get() as { session_id: string; from_message_number: number };
    // MUTATION: raised to 9 — messages 4..8, which it was given the key for,
    // read as never handed, and a retry for them is refused.
    expect(held).toEqual({ session_id: "s-2", from_message_number: 4 });
  });

  it("says through which session each device got the epoch, and when one was refused", async () => {
    const repo = new SenderKeyRecipientRepository(db as never);
    await repo.record(
      [
        row("android-1"),
        row("android-2", { session_id: "", refused_at: "2026-09-24T12:00:00.000Z" }),
      ],
      db.tx() as never,
    );
    const handed = await repo.sessionsFor("g-1", 2, "fresh");
    // Not owed again by a key want (`owedAgainAt`).
    expect(handed.get("bob:android-1")).toEqual({
      sessionId: "s-1",
      refusedAt: null,
      owedAgainAt: null,
    });
    expect(handed.get("bob:android-2")?.refusedAt).toBe("2026-09-24T12:00:00.000Z");
  });

  it("replaces a refusal with the hand-over that finally landed", async () => {
    const repo = new SenderKeyRecipientRepository(db as never);
    await repo.record(
      [row("android-2", { session_id: "", refused_at: "2026-09-24T12:00:00.000Z" })],
      db.tx() as never,
    );
    await repo.record([row("android-2", { session_id: "s-9" })], db.tx() as never);
    expect((await repo.sessionsFor("g-1", 2, "fresh")).get("bob:android-2")).toEqual({
      sessionId: "s-9",
      refusedAt: null,
      owedAgainAt: null,
    });
  });

  it("forgets the epochs a rotation retired", async () => {
    const repo = new SenderKeyRecipientRepository(db as never);
    await repo.record(
      [row("android-1", { epoch: 1 }), row("android-1", { epoch: 2 })],
      db.tx() as never,
    );
    await repo.retireBefore("g-1", 2, db.tx() as never);
    expect((await repo.sessionsFor("g-1", 1, "fresh")).size).toBe(0);
    expect((await repo.sessionsFor("g-1", 2, "fresh")).size).toBe(1);
  });
});

describe("conversations with group rows still to open", () => {
  // What a device's registration goes back for: its key requests made before
  // it were refused.
  it("are those with an unopened row that may still open", async () => {
    const messages = new MessageRepository(db as never);
    const states = new MessageOpenStateRepository(db as never);
    const group = { encryption_version: GROUP_V2_ENCRYPTION_VERSION };
    await messages.upsertFromSync(
      msg("m1", { ...group, conversation_id: "g-wait" }) as never,
      db.tx() as never,
    );
    await messages.upsertFromSync(
      msg("m2", { ...group, conversation_id: "g-never" }) as never,
      db.tx() as never,
    );
    await messages.upsertFromSync(
      msg("m3", {
        ...group,
        conversation_id: "g-open",
        encrypted_content: `${SEALED_MESSAGE_PREFIX}x`,
      }) as never,
      db.tx() as never,
    );
    await messages.upsertFromSync(msg("m4", { conversation_id: "dm" }) as never, db.tx() as never);
    await states.record(
      { messageId: "m1", versionId: "v1", state: "awaiting-key", reason: null, detail: null },
      db.tx() as never,
    );
    await states.record(
      {
        messageId: "m2",
        versionId: "v1",
        state: "unopenable",
        reason: "replayed",
        detail: "replayed",
      },
      db.tx() as never,
    );

    expect(
      await messages.listConversationsAwaitingGroupKey(
        [GROUP_V2_ENCRYPTION_VERSION],
        SEALED_MESSAGE_PREFIX,
      ),
    ).toEqual(["g-wait"]);
  });
});

describe('answering "was this you?"', () => {
  // An answer covers the devices the owner was shown,
  // and a removal from this device covers the device it removed — nothing
  // clears the list wholesale.
  it("clears only the devices it names", async () => {
    const roster = new OwnRosterRepository(db as never);
    await roster.record(
      {
        user_id: "me",
        roster_version: 5,
        device_ids: "ios-a,ios-b,ios-c",
        seen_at: "2026-09-24T12:00:00.000Z",
        pending_device_ids: "ios-b,ios-c",
        self_revoked_at: null,
        self_displaced_at: null,
        contested_device_ids: "",
        account_vanished_at: null,
        roster_blob: null,
        account_sig: null,
        cosig: null,
        root_hash: null,
      },
      db.tx() as never,
    );
    await acknowledgeNewDevices("me", ["ios-b"], {
      db: { runInTransaction: fn => fn({ ...(db.tx() as object), emit: () => {} } as never) },
      ownRoster: roster,
    });
    expect((await roster.find("me"))?.pending_device_ids).toBe("ios-c");
  });
});

describe("a contested device", () => {
  it("is outstanding, and no answer by id clears it", async () => {
    // Approved here by code, listed under another key: "That was me" would
    // vouch for a key the code never confirmed. Only its removal settles it.
    const roster = new OwnRosterRepository(db as never);
    await roster.record(
      {
        user_id: "me",
        roster_version: 5,
        device_ids: "ios-a,ios-b",
        seen_at: "2026-09-24T12:00:00.000Z",
        pending_device_ids: "",
        self_revoked_at: null,
        self_displaced_at: null,
        contested_device_ids: "",
        account_vanished_at: null,
        roster_blob: null,
        account_sig: null,
        cosig: null,
        root_hash: null,
      },
      db.tx() as never,
    );
    await roster.contestDevice("me", "ios-b", db.tx() as never);
    expect(await roster.find("me")).toMatchObject({
      pending_device_ids: "ios-b",
      contested_device_ids: "ios-b",
    });

    await expect(
      acknowledgeNewDevices("me", ["ios-b"], {
        db: { runInTransaction: fn => fn({ ...(db.tx() as object), emit: () => {} } as never) },
        ownRoster: roster,
      }),
    ).rejects.toThrow(/contested/);
    expect((await roster.find("me"))?.pending_device_ids).toBe("ios-b");
    // Only its removal settles it, once that removal LANDS — reviewOwnRoster.
  });

  it("records a displacement once and never clears it", async () => {
    const roster = new OwnRosterRepository(db as never);
    await roster.markSelfDisplaced("me", "2026-09-28T10:00:00.000Z", db.tx() as never);
    await roster.markSelfDisplaced("me", "2026-09-28T11:00:00.000Z", db.tx() as never);
    expect((await roster.find("me"))?.self_displaced_at).toBe("2026-09-28T10:00:00.000Z");
  });
});

describe("the own-roster record", () => {
  const row = (version: number, root: string | null) => ({
    user_id: "me",
    roster_version: version,
    device_ids: "ios-a",
    seen_at: "2026-09-24T12:00:00.000Z",
    pending_device_ids: "",
    self_revoked_at: null,
    self_displaced_at: null,
    contested_device_ids: "",
    account_vanished_at: null,
    roster_blob: `blob-${version}`,
    account_sig: "sig",
    cosig: "cosig",
    root_hash: root,
  });

  it("pins the chain root once and never replaces it", async () => {
    // H(genesis) is what a later genesis is compared with. A record that let a
    // newer write move it would let a substituted history re-root our own view.
    const roster = new OwnRosterRepository(db as never);
    await roster.record(row(1, "root-A"), db.tx() as never);
    await roster.record(row(2, "root-B"), db.tx() as never);
    expect(await roster.find("me")).toMatchObject({ roster_version: 2, root_hash: "root-A" });
  });

  it("never records an older link over a newer one", async () => {
    const roster = new OwnRosterRepository(db as never);
    await roster.record(row(3, "root-A"), db.tx() as never);
    expect(await roster.record(row(2, "root-A"), db.tx() as never)).toBe(false);
    expect((await roster.find("me"))?.roster_blob).toBe("blob-3");
  });
});
