/**
 * A DM's or a private group's file whose caps a device cannot use is asked of
 * its AUTHOR (`capsWant.ts`): `attachment.caps-want` to
 * the author (this account's own other devices when the author is this account),
 * accepted only for a message the answering account wrote and from a party of its
 * conversation, answered AFTER the deposit committed with caps minted for the
 * stored file (`attachment.caps`, 4 for the file and 2 for its thumbnail), living
 * as long as the file (no expiry), within 30 answers an hour per peer;
 * the asker keeps them only from the author. The cases: a device that holds none
 * (an own device added after the message), and caps the gateway refused.
 */
import { AttachmentRepository } from "@/data/repositories/AttachmentRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import {
  CAPS_ANSWER_BUDGET_PER_HOUR,
  CAPS_WANTED,
  applyCaps,
  applyCapsWant,
  capsAnswerer,
  FORCED_GROUP_MINT_EVERY_MS,
} from "@/core/use-cases/attachments/capsWant";
import { fetchCapsFor, type FetchCapsDeps } from "@/core/use-cases/attachments/fetchCapsOf";
import { contactRowPlanner } from "@/infrastructure/delivery/contactDelivery";
import {
  encodeRowCaps,
  FetchCapsWantedError,
  FetchCapUnsealableError,
  readServerCaps,
} from "@/data/crypto/v2/fetchCaps";
import type { OpenedControlFields } from "@/infrastructure/delivery/interfaces";
import type { OutboxRow } from "@/infrastructure/sync/types";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const ALICE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"; // the author
const BOB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"; // the recipient
const EVE = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"; // in no conversation of the file
const DM = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const ATT = "11111111-2222-4333-8444-555555555555";
const NOW = Date.UTC(2026, 10, 17, 12);
const FILE = "0123456789abcdef0123456789abcdef";
const THUMB = "fedcba9876543210fedcba9876543210";

let f: LocalDbFixture;
let emitted: Array<{ attachmentId: string; askerUserId: string; refused: boolean }>;

/** The DM, Alice's message with a photo and its thumbnail, as both phones hold it. */
function seed(fetchCaps: string | null): void {
  f.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at)
       VALUES (?, 'DIRECT', 'ACTIVE', ?, 't', 't')`,
    )
    .run(DM, ALICE);
  for (const user of [ALICE, BOB]) {
    f.raw
      .prepare(
        `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, joined_at)
         VALUES (?, ?, ?, 't')`,
      )
      .run(`${DM}:${user}`, DM, user);
  }
  f.raw
    .prepare(
      `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at)
       VALUES ('m-1', ?, ?, 'sealed', '2026-11-01T10:00:00.000Z')`,
    )
    .run(DM, ALICE);
  f.raw
    .prepare(
      `INSERT INTO message_attachments (attachment_id, message_id, attachment_type, encrypted_file_url, thumbnail_url, uploaded_at, fetch_caps)
       VALUES (?, 'm-1', 'IMAGE', ?, ?, 't', ?)`,
    )
    .run(ATT, FILE, THUMB, fetchCaps);
}

const opened = (sender: string, body: Record<string, unknown>): OpenedControlFields =>
  ({
    type: "attachment.caps-want",
    eventId: "0".repeat(32),
    body,
    sender: { userId: sender, deviceId: "dev" },
    depositedMin: 0,
    mailboxSeq: 1,
    depositKind: 1,
  }) as unknown as OpenedControlFields;

const controls = (type: string) =>
  (f.raw.prepare(`SELECT * FROM outbox WHERE op = 'dm.control'`).all() as unknown as OutboxRow[])
    .map(r => ({ ...r, p: JSON.parse(r.payload) }))
    .filter(r => r.p.type === type);

function askerDeps(self: string): FetchCapsDeps {
  return {
    db: f.db,
    attachmentRepo: new AttachmentRepository(f.db as never),
    rpc: {
      invoke: async () => {
        throw new Error("a DM's caps are never asked of the server");
      },
    },
    outbox: new OutboxRepository(f.db as never, self),
    selfUserId: self,
    mintCaps: async ({ fileId, count }) => {
      minted.push({ fileId, count });
      return { caps: Array.from({ length: count }, (_, i) => `${fileId.slice(0, 4)}${i}.own`) };
    },
    now: () => NOW,
  };
}

const minted: Array<{ fileId: string; count: number }> = [];
function answererOf(self: string, now = () => NOW) {
  return capsAnswerer({
    db: f.db,
    outbox: new OutboxRepository(f.db as never, self),
    mintCaps: async ({ fileId, count }) => {
      minted.push({ fileId, count });
      return { caps: Array.from({ length: count }, (_, i) => `${fileId.slice(0, 4)}${i}.fresh`) };
    },
    attachmentRepo: new AttachmentRepository(f.db as never),
    selfUserId: self,
    now,
  });
}

beforeEach(async () => {
  f = await makeLocalDb();
  minted.length = 0;
  emitted = [];
  f.emitter.on(CAPS_WANTED, p => void emitted.push(p as (typeof emitted)[number]));
});
afterEach(async () => {
  await f.close();
});

describe("the asker", () => {
  it("caps held are used whatever their age: they live as long as the file", async () => {
    seed(encodeRowCaps({ caps: ["old0.mac"] }));
    // MUTATION: an age judged on caps that have none — an old file asked for again forever.
    await expect(fetchCapsFor(ATT, "file", askerDeps(BOB))).resolves.toEqual({
      attachmentId: ATT,
      tokens: ["old0.mac"],
    });
    expect(controls("attachment.caps-want")).toHaveLength(0);
  });

  it("a device holding no caps is FETCH_CAPS_WANTED 'absent', and its author is asked once an hour", async () => {
    seed(null);
    const deps = askerDeps(BOB);
    await expect(fetchCapsFor(ATT, "file", deps)).rejects.toMatchObject({
      code: "FETCH_CAPS_WANTED",
      why: "absent",
    });
    // MUTATION: the wanted state only logged — the file never opens.
    const wants = controls("attachment.caps-want");
    expect(wants).toHaveLength(1);
    expect(wants[0].p).toMatchObject({
      peer_user_id: ALICE,
      own_copy: false,
      body: { attachment_id: ATT },
    });
    // The bubble fails on every render: still one want this hour.
    await expect(fetchCapsFor(ATT, "file", deps)).rejects.toBeInstanceOf(FetchCapsWantedError);
    expect(controls("attachment.caps-want")).toHaveLength(1);
  });

  it("the author's own device mints its own file's caps at once, and asks nobody", async () => {
    // A phone that is the account's only device, its own file evicted, the caps gone: a want to
    // itself would go to its OTHER devices (none) and the file would never load again.
    seed(null);
    await expect(fetchCapsFor(ATT, "file", askerDeps(ALICE))).resolves.toEqual({
      attachmentId: ATT,
      tokens: ["01230.own", "01231.own", "01232.own", "01233.own"],
    });
    // MUTATION: queued as a want to itself — no device answers it.
    expect(controls("attachment.caps-want")).toHaveLength(0);
    expect(minted).toEqual([
      { fileId: FILE, count: 4 },
      { fileId: THUMB, count: 2 },
    ]);
    // Kept on the row: the thumbnail reads them, with no second mint.
    await expect(fetchCapsFor(ATT, "thumbnail", askerDeps(ALICE))).resolves.toEqual({
      attachmentId: ATT,
      tokens: ["fedc0.own", "fedc1.own"],
    });
    expect(minted).toHaveLength(2);
  });

  it("a control to this account is planned to its OTHER devices alone", async () => {
    seed(null);
    await f.db.runInTransaction(tx =>
      new OutboxRepository(f.db as never, ALICE).enqueue(tx, {
        op: "dm.control",
        idempotency_key: "own-want",
        payload: {
          type: "attachment.caps-want",
          peer_user_id: ALICE,
          event_id: "1".repeat(32),
          own_copy: false,
          body: { attachment_id: ATT },
        },
      } as never),
    );
    const [want] = controls("attachment.caps-want");
    // MUTATION: planned to `peers: [self]` — refused "no-device".
    const plan = await f.db.runInTransaction(tx =>
      contactRowPlanner({
        selfUserId: ALICE,
        codec: { encode: () => new Uint8Array([1]) },
      } as never).plan(want as unknown as OutboxRow, tx),
    );
    expect(plan).toMatchObject({ peers: [], ownCopy: true });
  });
});

describe("the author", () => {
  it("accepts a want from a party of the message's conversation, and answers after the commit", async () => {
    seed(null);
    const outcome = await f.db.runInTransaction(tx =>
      applyCapsWant(opened(BOB, { attachment_id: ATT }), tx, { selfUserId: ALICE }),
    );
    expect(outcome).toBe("wanted");
    // Raised after the commit: the mint is a network call, never inside the deposit's turn.
    expect(emitted).toEqual([{ attachmentId: ATT, askerUserId: BOB, refused: false }]);
    expect(await answererOf(ALICE)(emitted[0])).toBe("answered");
    expect(minted).toEqual([
      { fileId: FILE, count: 4 },
      { fileId: THUMB, count: 2 },
    ]);
    const [answer] = controls("attachment.caps");
    expect(answer.p.peer_user_id).toBe(BOB);
    expect(answer.p.body).toMatchObject({ attachment_id: ATT });
    // MUTATION: an expiry answered for caps that have none.
    expect(answer.p.body).not.toHaveProperty("caps_expire_min");
    expect(answer.p.body.caps).toHaveLength(4);
    expect(answer.p.body.thumb_caps).toHaveLength(2);
  });

  it("refuses a want for a message it did not write, or from outside the conversation", async () => {
    seed(null);
    // MUTATION: the author not checked — any holder of a door has any CID's caps minted.
    expect(
      await f.db.runInTransaction(tx =>
        applyCapsWant(opened(ALICE, { attachment_id: ATT }), tx, { selfUserId: BOB }),
      ),
    ).toBe("not-ours");
    // MUTATION: the asker not checked — a contact outside the DM gets the file's caps.
    expect(
      await f.db.runInTransaction(tx =>
        applyCapsWant(opened(EVE, { attachment_id: ATT }), tx, { selfUserId: ALICE }),
      ),
    ).toBe("not-a-party");
    expect(
      await f.db.runInTransaction(tx =>
        applyCapsWant(opened(BOB, { attachment_id: "x'; --" }), tx, { selfUserId: ALICE }),
      ),
    ).toBe("malformed");
    expect(emitted).toEqual([]);
  });

  it("answers one peer at most 30 times an hour", async () => {
    seed(null);
    const answer = answererOf(ALICE);
    for (let i = 0; i < CAPS_ANSWER_BUDGET_PER_HOUR; i++) {
      expect(await answer({ attachmentId: ATT, askerUserId: BOB })).toBe("answered");
    }
    // MUTATION: no budget — a peer drives this phone's mints without end.
    expect(await answer({ attachmentId: ATT, askerUserId: BOB })).toBe("over-budget");
    expect(minted).toHaveLength(2 * CAPS_ANSWER_BUDGET_PER_HOUR);
    // Another peer's budget is its own.
    expect(await answer({ attachmentId: ATT, askerUserId: ALICE })).toBe("answered");
  });
});

describe("a private group's file", () => {
  const GROUP = "99999999-9999-4999-8999-999999999999";
  const CAROL = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

  /** Alice's photo in a private group of Alice, Bob and Carol (and Eve, who left). */
  function seedGroup(): void {
    f.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at)
         VALUES (?, 'GROUP', 'ACTIVE', ?, 't', 't')`,
      )
      .run(GROUP, ALICE);
    for (const user of [ALICE, BOB, CAROL, EVE]) {
      f.raw
        .prepare(
          `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, joined_at, left_at)
           VALUES (?, ?, ?, 't', ?)`,
        )
        .run(`${GROUP}:${user}`, GROUP, user, user === EVE ? "t" : null);
    }
    f.raw
      .prepare(
        `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at)
         VALUES ('g-1', ?, ?, 'sealed', '2026-11-01T10:00:00.000Z')`,
      )
      .run(GROUP, ALICE);
    f.raw
      .prepare(
        `INSERT INTO message_attachments (attachment_id, message_id, attachment_type, encrypted_file_url, thumbnail_url, uploaded_at)
         VALUES (?, 'g-1', 'IMAGE', ?, ?, 't')`,
      )
      .run(ATT, FILE, THUMB);
  }

  it("the first want is minted once and answered to every current member; the next is the same caps, no mint", async () => {
    seedGroup();
    let now = NOW;
    const answer = answererOf(ALICE, () => now);
    expect(await answer({ attachmentId: ATT, askerUserId: BOB })).toBe("answered-group");
    expect(minted).toHaveLength(2);
    const first = controls("attachment.caps");
    // MUTATION: answered to the asker alone — every other member asks, one mint each.
    expect(first.map(c => c.p.peer_user_id).sort()).toEqual([BOB, CAROL].sort());
    expect(new Set(first.map(c => JSON.stringify(c.p.body.caps))).size).toBe(1);

    // Carol's new phone asks anyway: the same caps, to her alone, nothing minted.
    expect(await answer({ attachmentId: ATT, askerUserId: CAROL })).toBe("answered-again");
    expect(minted).toHaveLength(2);
    // The rows queued since (the statement has no order to slice by: told apart by id).
    const firstIds = new Set(first.map(c => c.outbox_id));
    const again = controls("attachment.caps").filter(c => !firstIds.has(c.outbox_id));
    expect(again.map(c => c.p.peer_user_id)).toEqual([CAROL]);
    expect(again[0].p.body.caps).toEqual(first[0].p.body.caps);

    // A restart forgets nothing: the caps are the author's own row's, not memory.
    // MUTATION: kept in memory — after a restart every want fans out to the whole group.
    expect(await answererOf(ALICE, () => now)({ attachmentId: ATT, askerUserId: BOB })).toBe(
      "answered-again",
    );
    expect(minted).toHaveLength(2);

    // A year later they are the same caps still: they live as long as the file.
    // MUTATION: an age judged — a group's old file fans out a fresh mint to every member.
    now = NOW + 365 * 86_400_000;
    expect(await answer({ attachmentId: ATT, askerUserId: BOB })).toBe("answered-again");
    expect(minted).toHaveLength(2);
  });

  it("caps the gateway refused are never handed again: minted afresh, to the group", async () => {
    seedGroup();
    f.raw.prepare(`UPDATE message_attachments SET fetch_caps = ? WHERE attachment_id = ?`).run(
      encodeRowCaps({
        caps: ["revoked0.mac"],
        thumbCaps: ["revoked1.mac"],
      }),
      ATT,
    );
    // MUTATION: `refused` ignored — the caps revoked go back to the asker, and the file never
    // opens for it again.
    expect(await answererOf(ALICE)({ attachmentId: ATT, askerUserId: BOB, refused: true })).toBe(
      "answered-group",
    );
    expect(minted).toHaveLength(2);
  });

  it("a forced re-mint fans out to the group at most once every 6 h per file; within that, the asker alone", async () => {
    seedGroup();
    let now = NOW;
    const answer = answererOf(ALICE, () => now);
    expect(await answer({ attachmentId: ATT, askerUserId: BOB, refused: true })).toBe(
      "answered-group",
    );
    expect(minted).toHaveLength(2);
    const fanned = controls("attachment.caps");
    const forcedCaps = fanned[0].p.body.caps;
    // Carol says the same an hour later (and after a restart: the bound is the row's).
    now = NOW + 3_600_000;
    // MUTATION: no bound — a second mint and a second fan-out to every member.
    expect(
      await answererOf(ALICE, () => now)({ attachmentId: ATT, askerUserId: CAROL, refused: true }),
    ).toBe("answered-again");
    expect(minted).toHaveLength(2);
    const seen = new Set(fanned.map(c => c.outbox_id));
    const toCarol = controls("attachment.caps").filter(c => !seen.has(c.outbox_id));
    expect(toCarol.map(c => c.p.peer_user_id)).toEqual([CAROL]);
    expect(toCarol[0].p.body.caps).toEqual(forcedCaps);

    // Within the bound with nothing usable held: a fresh mint, to the asker only.
    f.raw
      .prepare(`UPDATE message_attachments SET fetch_caps = NULL WHERE attachment_id = ?`)
      .run(ATT);
    expect(await answer({ attachmentId: ATT, askerUserId: BOB, refused: true })).toBe("answered");
    expect(minted).toHaveLength(4);
    const latest = controls("attachment.caps").filter(
      c => !seen.has(c.outbox_id) && c.outbox_id !== toCarol[0].outbox_id,
    );
    expect(latest.map(c => c.p.peer_user_id)).toEqual([BOB]);

    // Past the 6 h, a refusal may fan out again.
    now = NOW + FORCED_GROUP_MINT_EVERY_MS;
    expect(await answer({ attachmentId: ATT, askerUserId: CAROL, refused: true })).toBe(
      "answered-group",
    );
  });

  it("caps the upload kept on the author's row answer the asker alone, with no mint", async () => {
    seedGroup();
    const held = {
      caps: ["up0.mac", "up1.mac", "up2.mac", "up3.mac"],
      thumbCaps: ["ut0.mac", "ut1.mac"],
    };
    f.raw
      .prepare(`UPDATE message_attachments SET fetch_caps = ? WHERE attachment_id = ?`)
      .run(encodeRowCaps(held), ATT);
    expect(await answererOf(ALICE)({ attachmentId: ATT, askerUserId: BOB })).toBe("answered-again");
    expect(minted).toHaveLength(0);
    const sent = controls("attachment.caps");
    expect(sent.map(c => c.p.peer_user_id)).toEqual([BOB]);
    expect(sent[0].p.body).toMatchObject({ caps: held.caps, thumb_caps: held.thumbCaps });
  });

  it("a DM's want is still answered to the asker alone", async () => {
    seed(null);
    expect(await answererOf(ALICE)({ attachmentId: ATT, askerUserId: BOB })).toBe("answered");
    expect(controls("attachment.caps").map(c => c.p.peer_user_id)).toEqual([BOB]);
  });
});

describe("the answer, back on the asker", () => {
  it("keeps the author's caps, and the file loads with them", async () => {
    seed(null);
    const body = {
      attachment_id: ATT,
      caps: ["f0.fresh", "f1.fresh", "f2.fresh", "f3.fresh"],
      thumb_caps: ["t0.fresh", "t1.fresh"],
    };
    const repo = new AttachmentRepository(f.db as never);
    // MUTATION: the sender not checked against the author — anyone replaces a file's caps.
    expect(
      await f.db.runInTransaction(tx => applyCaps(opened(EVE, body), tx, { attachmentRepo: repo })),
    ).toBe("not-the-author");
    expect(
      await f.db.runInTransaction(tx =>
        applyCaps(opened(ALICE, body), tx, { attachmentRepo: repo }),
      ),
    ).toBe("stored");
    await expect(fetchCapsFor(ATT, "file", askerDeps(BOB))).resolves.toEqual({
      attachmentId: ATT,
      tokens: body.caps,
    });
    await expect(fetchCapsFor(ATT, "thumbnail", askerDeps(BOB))).resolves.toEqual({
      attachmentId: ATT,
      tokens: body.thumb_caps,
    });
  });

  it("refuses caps past their bounds by name", async () => {
    seed(null);
    const repo = new AttachmentRepository(f.db as never);
    const tooMany = {
      attachment_id: ATT,
      caps: ["a.b", "c.d", "e.f", "g.h", "i.j"],
    };
    expect(
      await f.db.runInTransaction(tx =>
        applyCaps(opened(ALICE, tooMany), tx, { attachmentRepo: repo }),
      ),
    ).toBe("malformed");
  });
});

describe("a public group's caps, as the server answers them", () => {
  it("an empty thumbnail list is no thumbnail caps for a file with no thumbnail", () => {
    // The server's own answer for such a file: `thumb_caps: []` (attachment-fetch-caps).
    // MUTATION: [] read as a list of caps — rejected, the file's refresh throws for ever.
    expect(readServerCaps({ caps: ["a.b", "c.d"], thumb_caps: [] }, false)).toEqual({
      caps: ["a.b", "c.d"],
    });
  });
  it("and only then: a file that has a thumbnail must get its caps", () => {
    for (const wire of [{ caps: ["a.b"], thumb_caps: [] }, { caps: ["a.b"] }]) {
      expect(() => readServerCaps(wire, true)).toThrow(FetchCapUnsealableError);
    }
    expect(readServerCaps({ caps: ["a.b"], thumb_caps: ["t.u"] }, true)).toEqual({
      caps: ["a.b"],
      thumbCaps: ["t.u"],
    });
    expect(() => readServerCaps({ caps: ["a.b"], thumb_caps: ["t.u"] }, false)).toThrow(
      FetchCapUnsealableError,
    );
  });
  it("an answer of the old kind (content-id caps, with an expiry) is no answer", () => {
    // MUTATION: an older server's caps kept — a stored file tried with a content id's caps.
    expect(() =>
      readServerCaps({ caps: ["a.b"], thumb_caps: [], caps_expire_min: 29_500_000 }, false),
    ).toThrow(FetchCapUnsealableError);
  });
});

describe("which plane a file's caps are asked on", () => {
  const PARENT = "77777777-7777-4777-8777-777777777777";
  const ROOM = "88888888-8888-4888-8888-888888888888";

  /** Alice's photo in a room of a group of the given model; the room's own row not landed. */
  function seedRoom(model: "archive" | "sender-keys"): void {
    f.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at, crypto_model)
         VALUES (?, 'GROUP', 'ACTIVE', ?, 't', 't', ?)`,
      )
      .run(PARENT, ALICE, model);
    f.raw
      .prepare(
        `INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at)
         VALUES ('r-1', ?, ?, 'general', ?, 't')`,
      )
      .run(ROOM, PARENT, ALICE);
    f.raw
      .prepare(
        `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at)
         VALUES ('r-m-1', ?, ?, 'sealed', '2026-11-01T10:00:00.000Z')`,
      )
      .run(ROOM, ALICE);
    f.raw
      .prepare(
        `INSERT INTO message_attachments (attachment_id, message_id, attachment_type, encrypted_file_url, uploaded_at)
         VALUES (?, 'r-m-1', 'IMAGE', ?, 't')`,
      )
      .run(ATT, FILE);
  }

  function withServer(deps: FetchCapsDeps, asked: unknown[]): FetchCapsDeps {
    return {
      ...deps,
      rpc: {
        invoke: async <Req, Res>(op: string, payload: Req) => {
          asked.push({ op, payload });
          return { caps: ["srv0.mac", "srv1.mac"], thumb_caps: [] } as Res;
        },
      },
    };
  }

  it("a public group's room whose own row has not landed asks the server, never its author", async () => {
    seedRoom("archive");
    const asked: unknown[] = [];
    // MUTATION: judged on the room's own row alone — no row reads as no public group, the
    //   author is asked over a door a stranger may not have, and the file waits for ever.
    await expect(fetchCapsFor(ATT, "file", withServer(askerDeps(BOB), asked))).resolves.toEqual({
      attachmentId: ATT,
      tokens: ["srv0.mac", "srv1.mac"],
    });
    expect(asked).toEqual([
      { op: "attachment.fetch-caps", payload: { conversation_id: ROOM, attachment_id: ATT } },
    ]);
    expect(controls("attachment.caps-want")).toHaveLength(0);
  });

  it("a private group's room asks the author, never the server", async () => {
    seedRoom("sender-keys");
    const asked: unknown[] = [];
    await expect(
      fetchCapsFor(ATT, "file", withServer(askerDeps(BOB), asked)),
    ).rejects.toMatchObject({ code: "FETCH_CAPS_WANTED", why: "absent" });
    expect(asked).toEqual([]);
    expect(controls("attachment.caps-want")).toHaveLength(1);
  });

  it("a private group asks the author, never the server", async () => {
    f.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at, crypto_model)
         VALUES (?, 'GROUP', 'ACTIVE', ?, 't', 't', 'sender-keys')`,
      )
      .run(PARENT, ALICE);
    f.raw
      .prepare(
        `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at)
         VALUES ('p-m-1', ?, ?, 'sealed', '2026-11-01T10:00:00.000Z')`,
      )
      .run(PARENT, ALICE);
    f.raw
      .prepare(
        `INSERT INTO message_attachments (attachment_id, message_id, attachment_type, encrypted_file_url, uploaded_at)
         VALUES (?, 'p-m-1', 'IMAGE', ?, 't')`,
      )
      .run(ATT, FILE);
    const asked: unknown[] = [];
    await expect(
      fetchCapsFor(ATT, "file", withServer(askerDeps(BOB), asked)),
    ).rejects.toMatchObject({ code: "FETCH_CAPS_WANTED", why: "absent" });
    expect(asked).toEqual([]);
    const wants = controls("attachment.caps-want");
    expect(wants).toHaveLength(1);
    expect(wants[0].p).toMatchObject({ peer_user_id: ALICE, body: { attachment_id: ATT } });
  });
});
