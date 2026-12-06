/**
 * `conversations.crypto_model` — which bargain a conversation was born under.
 *
 * The column decides whether a member who joins later can read what was said
 * before they arrived, so the invariants that matter are about WHEN it can
 * change: once at creation, never afterwards.
 *
 * RULE FOR THIS FILE: every assertion traces to migration 0050 or to the
 * comments on `ConversationRepository.insertLocal` / `upsertFromSync`.
 */
import { ConversationRepository } from "@/data/repositories/ConversationRepository";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

let db: TestDb;
let repo: ConversationRepository;
beforeEach(() => {
  db = makeTestDb();
  repo = new ConversationRepository(db);
});
afterEach(() => db.close());

const model = (id: string) =>
  (
    db.raw.prepare(`SELECT crypto_model FROM conversations WHERE conversation_id = ?`).get(id) as
      { crypto_model: string } | undefined
  )?.crypto_model;

const base = (id: string, isPublic: number) => ({
  conversation_id: id,
  conversation_type: "GROUP" as const,
  name: "G",
  description: null,
  public_description: null,
  avatar_url: null,
  avatar_encryption_key: null,
  public_avatar_cid: null,
  is_public: isPublic,
  slug: null,
  join_allowed_tiers: "",
  status: "ACTIVE" as const,
  created_by: "alice",
  created_at: "2026-09-23T10:00:00.000Z",
  updated_at: "2026-09-23T10:00:00.000Z",
  last_message_at: null,
});

describe("the creator's own device", () => {
  it("writes an archive model for a public group before the server answers", async () => {
    // Without this the creator is the ONE device writing the wrong format into
    // its own group: its optimistic row exists before the server's create, and
    // the guarded update below refuses to change a confirmed row.
    await repo.insertLocal(base("pub", 1), db.tx() as never);
    expect(model("pub")).toBe("archive");
  });

  it("writes forward secrecy for a private group", async () => {
    await repo.insertLocal(base("priv", 0), db.tx() as never);
    expect(model("priv")).toBe("sender-keys");
  });
});

describe("what the server may and may not change", () => {
  it("corrects the local guess while the row is still pending", async () => {
    // The one moment the server's value must win: the optimistic row was a
    // guess, and the server is the authority on what it actually created.
    await repo.insertLocal(base("c1", 0), db.tx() as never);
    expect(model("c1")).toBe("sender-keys");

    await repo.upsertFromSync(
      { conversation_id: "c1", crypto_model: "archive", server_seq: 5 } as never,
      db.tx() as never,
    );
    expect(model("c1")).toBe("archive");
  });

  it("refuses to change it once the row is confirmed", async () => {
    // THE ONE THAT MATTERS. A server able to flip this column could turn a
    // private group's past into a public archive on every device that synced —
    // which is the whole reason the model is not read off `is_public`, a field
    // that CAN move.
    await repo.upsertFromSync(
      { conversation_id: "c2", crypto_model: "sender-keys", server_seq: 1 } as never,
      db.tx() as never,
    );
    expect(model("c2")).toBe("sender-keys");

    await repo.upsertFromSync(
      { conversation_id: "c2", crypto_model: "archive", server_seq: 9 } as never,
      db.tx() as never,
    );
    expect(model("c2")).toBe("sender-keys");
  });

  it("leaves the creator's archive alone when the event does not mention the model", async () => {
    // THE ONE THAT COST A DEVICE TEST. `conversation.create-group` did not carry
    // the column, the upsert turned that absence into the default, and it
    // overwrote the creator's correct 'archive' — so the one device that made a
    // public group was the one device writing private-group ciphertext into it.
    //
    // An event that does not MENTION a field is not an event that sets it.
    await repo.insertLocal(base("c4", 1), db.tx() as never);
    expect(model("c4")).toBe("archive");

    await repo.upsertFromSync(
      { conversation_id: "c4", name: "renamed", server_seq: 5 } as never,
      db.tx() as never,
    );
    expect(model("c4")).toBe("archive");
  });

  it("records that it does not know, when the server names no model", async () => {
    // THE INVERSE OF WHAT THIS ASSERTED, and the reversal is the second bug in
    // this file's history.
    //
    // It used to write the concealing model, on the argument that a wrong
    // default hiding history beats one exposing it. That argument is right
    // about a MIGRATED row and wrong about a brand-new one: a device added to
    // a public group inserts its row from the event that admitted it, and if
    // that event is silent the row is born 'sender-keys' and frozen SYNCED the
    // same instant. The member is then permanently convinced it is in a private
    // group — asking for sender keys nobody sends, with readable messages on
    // the device and no line in any log saying why.
    //
    // "Conceals its past" and "nobody has told us" are two facts. A third value
    // keeps them apart and costs nothing.
    await repo.upsertFromSync({ conversation_id: "c3", server_seq: 1 } as never, db.tx() as never);
    expect(model("c3")).toBe("unknown");
  });

  it("corrects an unknown model whenever the server finally says", async () => {
    // What makes the repair possible at all. The row is SYNCED, so the
    // pending-only rule above would have frozen the mistake forever; 'unknown'
    // is the one value a confirmed row may still move off.
    await repo.upsertFromSync({ conversation_id: "c5", server_seq: 1 } as never, db.tx() as never);
    expect(model("c5")).toBe("unknown");

    await repo.upsertFromSync(
      { conversation_id: "c5", crypto_model: "archive", server_seq: 2 } as never,
      db.tx() as never,
    );
    expect(model("c5")).toBe("archive");
  });

  it("still refuses to move between two real models after a correction", async () => {
    // The correction is one-way, out of ignorance only. Letting it run between
    // two known models would hand the server back the power to turn a private
    // group's past into a public archive.
    await repo.upsertFromSync({ conversation_id: "c6", server_seq: 1 } as never, db.tx() as never);
    await repo.upsertFromSync(
      { conversation_id: "c6", crypto_model: "sender-keys", server_seq: 2 } as never,
      db.tx() as never,
    );
    await repo.upsertFromSync(
      { conversation_id: "c6", crypto_model: "archive", server_seq: 3 } as never,
      db.tx() as never,
    );
    expect(model("c6")).toBe("sender-keys");
  });
});

describe("a room", () => {
  const room = (id: string, cryptoModel?: string) => ({
    ...base(id, 0),
    conversation_type: "CHANNEL" as const,
    ...(cryptoModel ? { crypto_model: cryptoModel } : {}),
  });

  it("takes the parent group's model rather than deriving one", async () => {
    // A room of a public group is an archive room. Its own `is_public` is 0 and
    // means nothing — it is not a public room, it is a room OF a group — so
    // deriving from it created every such room as 'sender-keys' locally while
    // `room-create` wrote 'archive' server-side. The creator then sealed v5
    // ciphertext into a conversation everyone else read as an archive: messages
    // nobody could open, from a device that thought it had sent them fine.
    await repo.insertLocal(room("r1", "archive"), db.tx() as never);
    expect(model("r1")).toBe("archive");
  });

  it("refuses to be created without one", async () => {
    // Throwing beats guessing. A guess here is discovered days later, on
    // someone else's device, as messages that will never open.
    await expect(repo.insertLocal(room("r2"), db.tx() as never)).rejects.toThrow(/crypto_model/);
  });
});
