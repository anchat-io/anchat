/**
 * The bounded re-address sends a member who accepted the messages sealed between its invite and
 * its accept, judged on the log rev each message was FIRST sealed at: the row's own position
 * (`messages.log_rev`) and a key this device sealed at it. A device of the account that holds only
 * an edit's key of a message (the message sent from another device, edited here) holds a later
 * head, and re-addressing at it would hand the edited text to a member invited after the original.
 *
 * REAL: the group log world (`groupLogWorld.ts`) for the membership history and the floors, the
 * owner's device's SQLite and outbox, `readdressOwed`. The message rows and their keys are laid as
 * the sealer lays them.
 */
import { readdressOwed } from "@/core/use-cases/groups/readdressOwed";
import { GROUP_V2_ENCRYPTION_VERSION } from "@/data/crypto/v2/groupEnvelope";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { logger } from "@/infrastructure/logger";
import { accountOf, CONV, World, type Device, type User } from "../helpers/groupLogWorld";

const OWN = accountOf("own");

beforeEach(() => {
  jest.spyOn(logger, "info").mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

async function join(w: World, user: User): Promise<void> {
  await w.invite("own", user);
  await w.quiesce();
  await w.deliver(user);
  await w.accept(user);
  await w.quiesce();
}

/** One of this account's messages, sealed first at `logRev`, with the keys this device holds. */
async function ownMessage(
  d: Device,
  id: string,
  logRev: number,
  version: string,
  keys: Array<{ version: string; rev: number; at: string }>,
): Promise<void> {
  await d.db.execute(
    `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, content_type,
       encryption_version, sent_at, version_id, created_seq, server_seq, log_rev, is_edited)
     VALUES (?, ?, ?, 'self:x', 'TEXT', ?, '2026-11-12T10:00:00.000Z', ?, 7, 7, ?, ?)`,
    [id, CONV, OWN, GROUP_V2_ENCRYPTION_VERSION, version, logRev, version === "v0" ? 0 : 1],
  );
  for (const [i, k] of keys.entries()) {
    await d.db.execute(
      `INSERT INTO group_message_keys (message_id, version_id, conversation_id, epoch,
         message_number, sealed_key, signing_public, group_state_hash, created_at, log_rev, log_hash)
       VALUES (?, ?, ?, ?, 0, 'k', 's', 'h', ?, ?, ?)`,
      [id, k.version, CONV, i + 1, k.at, k.rev, "ab".repeat(32)],
    );
  }
}

async function readdressTo(w: World, user: User): Promise<number> {
  const own = w.devices.get("own")!;
  const outbox = new OutboxRepository(own.db as never, own.account);
  return own.db.runInTransaction(tx =>
    readdressOwed(
      { selfUserId: OWN, store: own.store, outbox, now: () => w.clock },
      CONV,
      [accountOf(user)],
      tx,
    ),
  );
}

describe("the re-address judges a message by where it was first sealed", () => {
  it("an edit's key held alone never re-addresses the edited text to a member invited after the original", async () => {
    const w = new World();
    await w.create();
    await join(w, "m1");
    const own = w.devices.get("own")!;
    const sealedAt = await w.tailOf("own");
    await w.invite("own", "m2");
    await w.quiesce();
    await w.deliver("m2");
    const editedAt = await w.tailOf("own");
    expect(editedAt).toBeGreaterThan(sealedAt);
    // Sent from the account's other device before m2's invite; edited here after it: the only
    // key this device holds is the edit's, at a head where m2 was invited.
    await ownMessage(own, "m-1", sealedAt, "v1", [
      { version: "v1", rev: editedAt, at: "2026-11-12T10:05:00.000Z" },
    ]);
    await w.accept("m2");
    await w.quiesce();
    // MUTATION: the oldest key of any version — m2 is sent the edited text of a message said
    //   before it was asked in.
    expect(await readdressTo(w, "m2")).toBe(0);
  });

  it("a message this device sealed between the invite and the accept is re-addressed", async () => {
    const w = new World();
    await w.create();
    await join(w, "m1");
    const own = w.devices.get("own")!;
    await w.invite("own", "m2");
    await w.quiesce();
    await w.deliver("m2");
    const sealedAt = await w.tailOf("own");
    await ownMessage(own, "m-2", sealedAt, "v0", [
      { version: "v0", rev: sealedAt, at: "2026-11-12T10:00:01.000Z" },
    ]);
    await w.accept("m2");
    await w.quiesce();
    expect(await readdressTo(w, "m2")).toBe(1);
  });
});
