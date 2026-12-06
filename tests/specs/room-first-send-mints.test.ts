/**
 * A room's first message mints its key; the creator's own unsent row is not
 * proof that one exists.
 *
 * A room of a public group gets its archive key from the first message written
 * there. A device with no key of a conversation that has one waits to be handed
 * it, and "has one" was read as "a message of the archive format is
 * stored". The room's creator queued its first message — a row of that format,
 * sealed only for itself — and that row told it a key existed: the message
 * waited, for ever, for a key nobody had made, while the group's General (whose
 * key is minted with the group) sent at once.
 */

import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { MessageRepository } from "@/data/repositories/MessageRepository";

const ROOM = "room-conv-1";
const ARCHIVE = 5;

let f: LocalDbFixture;
beforeEach(async () => {
  f = await makeLocalDb();
});
afterEach(() => f.close());

const insert = (id: string, serverSeq: number | null) =>
  f.raw
    .prepare(
      `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at,
                             encryption_version, server_seq)
       VALUES (?, ?, 'me', 'sealed-for-self', '2026-11-03T13:30:00.000Z', ?, ?)`,
    )
    .run(id, ROOM, ARCHIVE, serverSeq);

describe("a room key exists once the server holds a message written with it", () => {
  it("this device's own unsent first message is not one", async () => {
    insert("m-own-pending", null);
    const repo = new MessageRepository(f.db as never);
    // MUTATION: dropping `server_seq IS NOT NULL` makes this true, and the
    // creator's first room message waits for a key that was never made.
    expect(await repo.hasMessageOfVersion(ROOM, ARCHIVE)).toBe(false);
  });

  it("a message the server placed is one", async () => {
    insert("m-placed", 3);
    const repo = new MessageRepository(f.db as never);
    expect(await repo.hasMessageOfVersion(ROOM, ARCHIVE)).toBe(true);
  });

  it("another format is not", async () => {
    insert("m-placed", 3);
    const repo = new MessageRepository(f.db as never);
    expect(await repo.hasMessageOfVersion(ROOM, 4)).toBe(false);
  });
});
