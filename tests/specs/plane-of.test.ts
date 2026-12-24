/**
 * `relationOf`: the ONE decider of where another account is
 * reached — a deposit through a door (this account, a contact), the
 * authenticated account plane (a public group's co-member who is not a
 * contact), or nowhere (no relation: a stranger a lookup found, a closed contact).
 * There is no two-valued `planeOf` any more: it folded "nowhere" into the
 * account plane, which named strangers to the server.
 *
 * The real function over SQLite (the `contacts` projection, local migration
 * 0207), and a scan of the pairwise senders: each asks `relationOf` and says
 * what it does for `none`, and nothing else reads a contact's state to decide.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { allowCoMemberState } from "../helpers/coMemberSchema";
import {
  bindPlaneOf,
  committedReadRelationsOf,
  readRelationOf,
  relatedUserSql,
  relationOf,
  wantRelationOf,
} from "@/infrastructure/delivery/planeOf";
import { StackClosedError } from "@/infrastructure/infraLifetime";

const ME = "me";
let f: LocalDbFixture;
let unbind: () => void;

beforeEach(async () => {
  f = await makeLocalDb();
  allowCoMemberState(f.raw);
  unbind = bindPlaneOf({ selfUserId: ME, db: f.db, closing: () => false });
});
afterEach(async () => {
  unbind();
  await f.close();
});
beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
});

const contact = (peer: string, state: string) =>
  f.raw
    .prepare(
      `INSERT INTO contacts (peer_user_id, conversation_id, generation, state, updated_ms)
       VALUES (?, ?, 1, ?, 0)`,
    )
    .run(peer, `dm-${peer}`, state);

const conversation = (id: string, type: string, cryptoModel = "archive") =>
  f.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at, crypto_model)
       VALUES (?, ?, 'ACTIVE', 'me', 't', 't', ?)`,
    )
    .run(id, type, cryptoModel);
const participant = (conversationId: string, userId: string, leftAt: string | null = null) =>
  f.raw
    .prepare(
      `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, acceptance_status, joined_at, left_at)
       VALUES (?, ?, ?, 'MEMBER', 'ACCEPTED', 't', ?)`,
    )
    .run(`${conversationId}:${userId}`, conversationId, userId, leftAt);

describe("relationOf: delivery, account, or none", () => {
  it("an account with no contact record and no hosted conversation is none", async () => {
    contact("d", "closed");
    // MUTATION: `account` for whoever is not a contact — a looked-up stranger
    // and a closed contact are named to the server by every account-plane read.
    expect(await relationOf("stranger")).toBe("none");
    expect(await relationOf("d")).toBe("none");
  });

  it("a DM's own local rows are no account-plane relation", async () => {
    conversation("dm-x", "DIRECT");
    participant("dm-x", ME);
    participant("dm-x", "x");
    // MUTATION: any participant row counts — a closed DM's leftover rows name
    // the contact to the server, which holds no DM.
    expect(await relationOf("x")).toBe("none");
  });

  it("a participant of a PUBLIC group the server hosts is the account plane, departed included", async () => {
    conversation("g1", "GROUP");
    participant("g1", ME);
    participant("g1", "gus");
    participant("g1", "left", "2026-11-01T00:00:00.000Z");
    expect(await relationOf("gus")).toBe("account");
    expect(await relationOf("left")).toBe("account");
  });

  it("a private group's projected participant rows relate nothing on the account plane", async () => {
    conversation("pg", "GROUP", "sender-keys");
    participant("pg", ME);
    participant("pg", "priv");
    // MUTATION: `crypto_model = 'archive'` dropped from the account branch — the
    // co-member of a private group is named to the server, the pair a private group hides.
    expect(await relationOf("priv")).toBe("none");
  });

  it("a co_member is the delivery plane, and none once its record is closed", async () => {
    contact("co", "co_member");
    // MUTATION: `co_member` out of RELATED_STATES — a private group's member is asked of no one.
    expect(await relationOf("co")).toBe("delivery");
    f.raw.prepare(`UPDATE contacts SET state = 'closed' WHERE peer_user_id = 'co'`).run();
    expect(await relationOf("co")).toBe("none");
  });

  it("a contact who is also a group co-member is the delivery plane (the contact wins)", async () => {
    conversation("g1", "GROUP");
    participant("g1", ME);
    participant("g1", "both");
    contact("both", "active");
    // MUTATION: the group read first — a contact is asked on the account plane,
    // and the server sees this account ask after it far more than a co-member.
    expect(await relationOf("both")).toBe("delivery");
    expect(await relationOf(ME)).toBe("delivery");
  });
});

describe("readRelationOf: where a requested co-member is read", () => {
  it("a requested_out contact who shares a PUBLIC group is read on the account plane; mail still goes by delivery", async () => {
    conversation("g1", "GROUP");
    participant("g1", ME);
    participant("g1", "dana");
    contact("dana", "requested_out");
    // MUTATION: `use === "read"` dropped in planeOf — the read answers delivery, through a door
    //   the requested contact never handed, and its name stays "Group member" for good.
    expect(await readRelationOf("dana")).toBe("account");
    // The request, its grant, unasked grants and notices: still the delivery plane, or the
    // server would learn that this account asked dana to be friends.
    expect(await relationOf("dana")).toBe("delivery");
  });

  it("a requested_out contact with no shared public group is delivery both ways", async () => {
    contact("solo", "requested_out");
    expect(await readRelationOf("solo")).toBe("delivery");
    expect(await relationOf("solo")).toBe("delivery");
    // A private group shared with it relates nothing on the account plane.
    conversation("pg", "GROUP", "sender-keys");
    participant("pg", "solo");
    expect(await readRelationOf("solo")).toBe("delivery");
  });

  it("every other state answers as relationOf does", async () => {
    conversation("g1", "GROUP");
    participant("g1", ME);
    for (const [peer, state] of [
      ["act", "active"],
      ["inc", "requested_in"],
      ["co", "co_member"],
    ] as const) {
      participant("g1", peer);
      contact(peer, state);
      // `requested_in` holds the requester's reply door, a door to read by: delivery.
      expect(await readRelationOf(peer)).toBe("delivery");
    }
    participant("g1", "gus");
    expect(await readRelationOf("gus")).toBe("account");
    expect(await readRelationOf("stranger")).toBe("none");
    contact("gone", "closed");
    expect(await readRelationOf("gone")).toBe("none");
    expect(await readRelationOf(ME)).toBe("delivery");
  });

  it("an active contact holding no door of the peer stays delivery, a shared public group or not", async () => {
    // The acceptor whose accept died with the requester's reply door: active, no door of the
    // requester's held. Decided by the STATE, never by the door: read on the account plane, the
    // divergence would be hidden behind reads that work, and the server would learn the pair.
    conversation("g1", "GROUP");
    participant("g1", ME);
    participant("g1", "ari");
    contact("ari", "active");
    // MUTATION (`asked` extended to an active contact): the read answers account.
    expect(await readRelationOf("ari")).toBe("delivery");
    expect(await relationOf("ari")).toBe("delivery");
  });

  it("read through the transaction it is handed", async () => {
    conversation("g1", "GROUP");
    participant("g1", "dana");
    await f.db.runInTransaction(async tx => {
      await tx.execute(
        `INSERT INTO contacts (peer_user_id, conversation_id, generation, state, updated_ms)
         VALUES ('dana', 'dm-dana', 1, 'requested_out', 0)`,
      );
      expect(await readRelationOf("dana", tx)).toBe("account");
    });
  });
});

/** A message filed under `sender` in `conversationId`, as the snapshot or a sync stores it. */
const authored = (
  conversationId: string,
  sender: string,
  id = `${conversationId}:${sender}`,
  kind: { contentType: string; encryptionVersion: number } = {
    contentType: "TEXT",
    encryptionVersion: 4,
  },
) =>
  f.raw
    .prepare(
      `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content,
         content_type, encryption_version, sent_at)
       VALUES (?, ?, ?, 'sealed', ?, ?, 't')`,
    )
    .run(id, conversationId, sender, kind.contentType, kind.encryptionVersion);

const pickedBySweep = (userId: string) => {
  f.raw
    .prepare(
      `INSERT OR IGNORE INTO users (user_id, is_active, status, created_at, updated_at)
       VALUES (?, 1, 'OFFLINE', 't', 't')`,
    )
    .run(userId);
  return (
    f.raw
      .prepare(`SELECT u.user_id AS user_id FROM users u WHERE ${relatedUserSql("u.user_id")}`)
      .all() as Array<{ user_id: string }>
  ).some(r => r.user_id === userId);
};

describe("the author of a public group's message, with no participant row of theirs held", () => {
  // A member who left or was banned before this device was set up from the server's snapshot:
  // the snapshot serves only the members still in, and the events that added this one are
  // pruned. Their messages are here; their row is not.
  it("is read on the account plane, so their key opens what they wrote", async () => {
    conversation("g1", "GROUP");
    participant("g1", ME);
    authored("g1", "former");
    // MUTATION: the author term left out of the decider — `none`, nothing is asked, and every
    //   message they wrote stays a loading skeleton for good.
    expect(await readRelationOf("former")).toBe("account");
    // Only what they wrote is opened on this ground: the sweep that picks profiles to ask for
    // does not pick them, and they show as a group member.
    // MUTATION: the author term added to `relatedUserSql` — a former member is asked for.
    expect(pickedBySweep("former")).toBe(false);
  });

  it("is sent nothing: traffic to a former member goes nowhere new", async () => {
    conversation("g1", "GROUP");
    participant("g1", ME);
    authored("g1", "former");
    // MUTATION: `use === "read"` dropped — mail, grants and notices to them move to the
    //   account plane.
    expect(await relationOf("former")).toBe("none");
  });

  it("in a channel or a room of a public group too", async () => {
    conversation("ch", "CHANNEL");
    authored("ch", "former");
    expect(await readRelationOf("former")).toBe("account");
  });

  it("relates nothing when the message is in a private group or a DM", async () => {
    conversation("pg", "GROUP", "sender-keys");
    authored("pg", "priv");
    conversation("dm", "DIRECT");
    authored("dm", "dmpeer");
    // A DIRECT conversation marked archive is still a DM: the server holds none.
    conversation("dm-odd", "DIRECT", "archive");
    authored("dm-odd", "odd");
    // MUTATION: `crypto_model = 'archive'` dropped — a private group's author is named to the
    //   server, the pair a private group hides.
    expect(await readRelationOf("priv")).toBe("none");
    // MUTATION: `conversation_type != 'DIRECT'` dropped — a DM's peer is named to the server.
    expect(await readRelationOf("dmpeer")).toBe("none");
    expect(await readRelationOf("odd")).toBe("none");
  });

  it("relates nothing once the conversation is deleted from this device", async () => {
    conversation("g1", "GROUP");
    authored("g1", "former");
    f.raw.prepare(`UPDATE conversations SET deleted_at = 't2' WHERE conversation_id = 'g1'`).run();
    // MUTATION: `deleted_at IS NULL` dropped — a group erased here still names its authors.
    expect(await readRelationOf("former")).toBe("none");
  });

  it("a server-written notice under an account relates nobody", async () => {
    conversation("g1", "GROUP");
    authored("g1", "asked", "notice-1", { contentType: "SYSTEM", encryptionVersion: 0 });
    // MUTATION: the notice not excluded — an account a notice names, never a member, is asked
    //   for its keys.
    expect(await readRelationOf("asked")).toBe("none");
  });

  it("a contact who authored one stays a contact", async () => {
    conversation("g1", "GROUP");
    authored("g1", "pal");
    contact("pal", "active");
    expect(await readRelationOf("pal")).toBe("delivery");
    expect(await relationOf("pal")).toBe("delivery");
  });
});

describe("committedReadRelationsOf: a batch's relations in one statement", () => {
  it("answers every id as readRelationOf does, with one read of the write connection", async () => {
    conversation("g1", "GROUP");
    participant("g1", ME);
    participant("g1", "gus");
    for (const [peer, state] of [
      ["act", "active"],
      ["inc", "requested_in"],
      ["co", "co_member"],
      ["gone", "closed"],
      ["solo", "requested_out"],
    ] as const) {
      contact(peer, state);
    }
    participant("g1", "dana");
    contact("dana", "requested_out");
    // An admin a pending join request of this account asked.
    conversation("g2", "GROUP");
    participant("g2", ME);
    f.raw
      .prepare(
        `UPDATE conversation_participants SET acceptance_status = 'PENDING', requested_by = ?
          WHERE conversation_id = 'g2' AND user_id = ?`,
      )
      .run(ME, ME);
    f.raw
      .prepare(`INSERT INTO profile_join_admins (conversation_id, admin_user_id) VALUES ('g2', ?)`)
      .run("boss");
    // Authors: a former member of a public group, a private group's, a DM's, a notice's.
    authored("g1", "former");
    conversation("pg", "GROUP", "sender-keys");
    authored("pg", "priv");
    conversation("dm", "DIRECT");
    authored("dm", "dmpeer");
    authored("g1", "noticed", "notice-1", { contentType: "SYSTEM", encryptionVersion: 0 });
    // A private group's co-member alone.
    participant("pg", "pgmember");
    const ids = [
      ME,
      "gus",
      "act",
      "inc",
      "co",
      "gone",
      "solo",
      "dana",
      "boss",
      "former",
      "priv",
      "dmpeer",
      "noticed",
      "pgmember",
      "stranger",
    ];
    const freshReads = jest.spyOn(f.db, "getAllFresh");
    const batch = await committedReadRelationsOf(ids);
    expect(freshReads).toHaveBeenCalledTimes(1);
    freshReads.mockRestore();
    // MUTATION: any term of `decide` left out of, or reordered in, the batch — one of these ids
    //   answers otherwise than the decider every other reader asks.
    for (const id of ids) expect([id, batch.get(id)]).toEqual([id, await readRelationOf(id)]);
    expect(batch.get("dana")).toBe("account");
    expect(batch.get("former")).toBe("account");
    expect(batch.get("gone")).toBe("none");
  });
});

describe("committedReadRelationsOf stops at the first term that holds", () => {
  it("never walks the messages of an account an earlier term already decided", async () => {
    conversation("g1", "GROUP");
    participant("g1", ME);
    participant("g1", "gus");
    contact("act", "active");
    authored("g1", "former");
    // The messages table replaced by one that fails the statement the moment a row of it is
    // looked at: a contact or a co-member must be decided before it is reached.
    f.raw.exec(`ALTER TABLE messages RENAME TO messages_kept`);
    f.raw.exec(
      `CREATE VIEW messages AS
         SELECT json('not json') AS sender_id, 'g1' AS conversation_id,
                'TEXT' AS content_type, 4 AS encryption_version`,
    );
    // MUTATION: every term evaluated for every id (no CASE) — the author term walks the
    //   messages of the contact and of the co-member too, and the trap fails the read.
    const batch = await committedReadRelationsOf(["act", "gus"]);
    expect(batch.get("act")).toBe("delivery");
    expect(batch.get("gus")).toBe("account");
    // An id no earlier term decides reaches the messages: the trap is live.
    await expect(committedReadRelationsOf(["former"])).rejects.toThrow(/JSON/i);
  });
});

describe("wantRelationOf: where a profile.want goes", () => {
  it("an account known only as the author of a public group's message is asked nothing", async () => {
    conversation("g1", "GROUP");
    participant("g1", ME);
    authored("g1", "former");
    // Their messages still open: the read keeps the author term.
    expect(await readRelationOf("former")).toBe("account");
    // MUTATION: wants routed through `readRelationOf` — a want goes to a former member as device
    //   mail; their device refuses it (not in the audience) and learns that this account asked.
    expect(await wantRelationOf("former")).toBe("none");
  });

  it("is the read's answer for a contact, a participant-row co-member and an asked admin", async () => {
    conversation("g1", "GROUP");
    participant("g1", ME);
    participant("g1", "gus");
    authored("g1", "gus");
    contact("pal", "active");
    // A public-group co-member we asked to be friends with, unanswered: read on the account plane.
    participant("g1", "dana");
    contact("dana", "requested_out");
    // A group this account asked to join, and the admins the server named in its answer.
    conversation("g2", "GROUP");
    participant("g2", ME);
    f.raw
      .prepare(
        `UPDATE conversation_participants SET acceptance_status = 'PENDING', requested_by = ?
          WHERE conversation_id = 'g2' AND user_id = ?`,
      )
      .run(ME, ME);
    f.raw
      .prepare(`INSERT INTO profile_join_admins (conversation_id, admin_user_id) VALUES ('g2', ?)`)
      .run("boss");
    const expected: Record<string, string> = {
      pal: "delivery",
      gus: "account",
      dana: "account",
      boss: "account",
    };
    for (const [peer, relation] of Object.entries(expected)) {
      expect(await readRelationOf(peer)).toBe(relation);
      // MUTATION: the want asked of `relationOf` — a requested co-member's want waits for a door
      //   the request never handed.
      expect(await wantRelationOf(peer)).toBe(relation);
    }
    expect(await wantRelationOf(ME)).toBe("delivery");
    expect(await wantRelationOf("stranger")).toBe("none");
  });
});

describe("relationOf, as the pairwise senders ask it", () => {
  it("this account and every related contact state are reached through a door", async () => {
    contact("a", "active");
    contact("b", "requested_in");
    contact("c", "requested_out");
    expect(await relationOf(ME)).toBe("delivery");
    for (const peer of ["a", "b", "c"]) expect(await relationOf(peer)).toBe("delivery");
  });

  it("a closed contact and a stranger are no relation: neither plane", async () => {
    contact("d", "closed");
    // MUTATION: `closed` among the related states — a payload to someone who
    // deleted the chat is deposited through a door they revoked.
    // MUTATION: `none` folded into `account` — device mail, a key read or a
    // tier read names an account the server does not hold this one with.
    expect(await relationOf("d")).toBe("none");
    expect(await relationOf("stranger")).toBe("none");
  });

  it("reads through the transaction it is called under", async () => {
    await f.db.runInTransaction(async tx => {
      await tx.execute(
        `INSERT INTO contacts (peer_user_id, conversation_id, generation, state, updated_ms)
         VALUES ('e2', 'dm-e2', 1, 'active', 0)`,
      );
      // The read connection cannot see this row yet; the transaction can.
      expect(await relationOf("e2", tx)).toBe("delivery");
    });
  });

  it("answers nobody once its stack is gone: a stop of that stack, not a seam never built", async () => {
    unbind();
    // MUTATION: a default answer when unbound — every payload silently takes one.
    // MUTATION: `NotWiredError` — the job of a torn-down stack is an ERROR.
    await expect(relationOf("a")).rejects.toBeInstanceOf(StackClosedError);
    unbind = bindPlaneOf({ selfUserId: ME, db: f.db, closing: () => false });
  });

  it("answers nobody once its stack begins closing, before the delivery plane unbinds it", async () => {
    contact("a", "active");
    let closing = false;
    unbind();
    unbind = bindPlaneOf({ selfUserId: ME, db: f.db, closing: () => closing });
    expect(await relationOf("a")).toBe("delivery");
    closing = true;
    // MUTATION: `closing` not asked — a closing stack's job is answered and queues its mail.
    await expect(relationOf("a")).rejects.toBeInstanceOf(StackClosedError);
  });

  it("is not wired when no stack ever bound it", async () => {
    // A process in which no stack bound the decider: its own module instance.
    await jest.isolateModulesAsync(async () => {
      const fresh = await import("@/infrastructure/delivery/planeOf");
      const seams = await import("@/infrastructure/delivery/interfaces");
      await expect(fresh.relationOf("a")).rejects.toBeInstanceOf(seams.NotWiredError);
    });
  });

  it("there is no two-valued decider left to fold `none` into", () => {
    const source = readFileSync(join(SRC, "infrastructure/delivery/planeOf.ts"), "utf8");
    // MUTATION: `planeOf` back, mapping `none` to `account` — a leak once seen.
    expect(source).not.toMatch(/export (async )?function planeOf\b/);
    expect(source).not.toMatch(/export type PlaneOf\b/);
  });
});

const SRC = resolve(__dirname, "../../src");
function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return filesUnder(path);
    return /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

describe("relationOf is the only decider", () => {
  // The pairwise senders: each says where its payload goes by asking.
  const PAIRWISE_SENDERS = [
    "infrastructure/profile/profileMail.ts",
    "core/use-cases/session/sessionConfirm.ts",
    "infrastructure/sync/retryRequests.ts",
    // Not senders that choose: an answer to a retry, and the landing of one,
    // travel back on the plane the request came by (a contact's request is a
    // deposit, answered by deposit; `answerRetryDeposit` is reached only from
    // the delivery plane's applier), which its sender chose by asking. And
    // `deviceMail.ts` only receives.
  ];

  it.each(PAIRWISE_SENDERS)("%s asks relationOf", file => {
    const source = readFileSync(join(SRC, file), "utf8");
    // MUTATION: a sender that decides by itself (a contact lookup, a
    // conversation type) — the scan names it.
    expect(source).toMatch(/\brelationOf\(/);
    // And says what it does for the third answer.
    // MUTATION: a sender with two branches — `none` takes whichever is the else.
    expect(source).toMatch(/=== "none"/);
  });

  it("nothing but relationOf reads a contact's state to decide", () => {
    const readers = filesUnder(SRC)
      .filter(path => /SELECT[\s\S]{0,200}?FROM\s+contacts\b/.test(readFileSync(path, "utf8")))
      .map(path => relative(SRC, path))
      // The records' own module projects and reads its records.
      .filter(path => !path.startsWith("infrastructure/records/"));
    // planeOf decides where a payload goes. DepositWaitingRepository asks a different question
    // of the same table: whether an account is on record here AT ALL (any contact state, a
    // conversation, a roster), so a held wait naming an unknown account may be released
    // (`accountOnRecord`). It decides no plane.
    // MUTATION: a third reader — a sender deciding its plane from `contacts` — fails here.
    expect(readers).toEqual([
      "data/repositories/DepositWaitingRepository.ts",
      "infrastructure/delivery/planeOf.ts",
    ]);
  });
});
