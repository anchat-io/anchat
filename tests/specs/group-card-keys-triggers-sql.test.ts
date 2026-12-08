/**
 * A MEMBER THAT IS NOT VISIBLE IN A GROUP HAS NO CARD ROW THERE — the triggers of
 * `group_card_keys`, EXECUTED on db/schema.server.sql.
 *
 * A card row lets whoever joins a public group read a member's name and avatar. So
 * it must stop existing in the same commit as the member's place or visibility in
 * that group, whichever function wrote that commit: a removal, a ban, a leave, a
 * group that ends and an account that vanishes all stamp the participant row; Ghost
 * Trail is a settings write; an exception is a flag on the participant row. None of
 * those functions names this table. The schema's triggers do it for all of them,
 * and for the next one written.
 *
 * Each case below runs the statement shape those functions run and holds which
 * rows are gone and — as much the rule — which stay.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  // user-1 is in three groups, other in two; every membership has its card.
  for (const g of ["g-1", "g-2", "g-3"]) member("user-1", g);
  for (const g of ["g-1", "g-2"]) member("other", g);
  for (const g of ["g-1", "g-2", "g-3"]) card("user-1", g);
  for (const g of ["g-1", "g-2"]) card("other", g);
});
afterEach(() => db.close());

function member(u: string, g: string) {
  db.prepare(
    `INSERT INTO conversation_participants
       (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
     VALUES (?, ?, ?, 'MEMBER', 't', 'ACCEPTED')`,
  ).run(`${g}:${u}`, g, u);
}
const card = (u: string, g: string) =>
  db.prepare(`INSERT INTO group_card_keys VALUES (?, ?, 'key', 1, 'sealed')`).run(g, u);
/** The rows that stand, as "group:account". */
const cards = () =>
  (
    db
      .prepare(
        `SELECT conversation_id || ':' || user_id AS at FROM group_card_keys ORDER BY conversation_id, user_id`,
      )
      .all() as { at: string }[]
  ).map(r => r.at);
const EVERY = ["g-1:other", "g-1:user-1", "g-2:other", "g-2:user-1", "g-3:user-1"];
const without = (...gone: string[]) => EVERY.filter(at => !gone.includes(at));
/** Settings as user-settings.update writes them: the row first, flag off, then the change. */
function setGhostTrail(u: string, on: 0 | 1) {
  db.prepare(`INSERT INTO user_settings (user_id) SELECT ? ON CONFLICT(user_id) DO NOTHING`).run(u);
  db.prepare(
    `UPDATE user_settings SET ghost_trail_enabled = ?, updated_at = 't' WHERE user_id = ?`,
  ).run(on, u);
}
const exempt = (u: string, g: string, on: 0 | 1) =>
  db
    .prepare(
      `UPDATE conversation_participants SET ghost_trail_exempt = ? WHERE conversation_id = ? AND user_id = ?`,
    )
    .run(on, g, u);

test("the fixture: five memberships, five cards", () => {
  expect(cards()).toEqual(EVERY);
});

describe("a member whose place in the group ends", () => {
  test("a leave or a removal (left_at stamped) deletes that member's row in that group alone", () => {
    db.exec(
      `UPDATE conversation_participants SET left_at = 't2', server_seq = 4
        WHERE conversation_id = 'g-1' AND user_id = 'user-1'`,
    );
    // MUTATION: the trigger dropped — the departed member's card is stored for good and handed to no one.
    // MUTATION: the delete by account alone — leaving one group takes the member's cards down in every group.
    expect(cards()).toEqual(without("g-1:user-1"));
  });

  test.each(["PENDING", "DECLINED", "WITHDRAWN"])(
    "an acceptance moved off ACCEPTED (%s) deletes the row",
    acceptance => {
      db.prepare(
        `UPDATE conversation_participants SET acceptance_status = ? WHERE conversation_id = 'g-2' AND user_id = 'other'`,
      ).run(acceptance);
      // MUTATION: the trigger on left_at alone.
      expect(cards()).toEqual(without("g-2:other"));
    },
  );

  test("a group that ends stamps every member: every row of that group goes, no other", () => {
    db.exec(`UPDATE conversation_participants SET left_at = 't2' WHERE conversation_id = 'g-2'`);
    expect(cards()).toEqual(without("g-2:other", "g-2:user-1"));
  });

  test("a participant row deleted takes its card with it", () => {
    db.exec(
      `DELETE FROM conversation_participants WHERE conversation_id = 'g-3' AND user_id = 'user-1'`,
    );
    // MUTATION: no delete trigger — a row erased outright leaves a card no later update can reach.
    expect(cards()).toEqual(without("g-3:user-1"));
  });

  test("a member coming back, or accepted, deletes nothing", () => {
    db.exec(`UPDATE conversation_participants SET left_at = NULL, acceptance_status = 'ACCEPTED'`);
    db.exec(
      `UPDATE conversation_participants SET acceptance_status = NULL WHERE user_id = 'other'`,
    );
    // MUTATION: the WHEN clause dropped — any write that names the two columns empties the table.
    expect(cards()).toEqual(EVERY);
  });

  test("a participant row changed in any other way keeps its card", () => {
    db.exec(
      `UPDATE conversation_participants
          SET role = 'ADMIN', last_read_seq = 9, notifications_enabled = 0, server_seq = 7`,
    );
    expect(cards()).toEqual(EVERY);
  });
});

describe("an account that vanishes", () => {
  // account.vanish stamps every participant row of the account in one statement.
  // That statement — the one its own vectors hold — is run here as it is committed,
  // and the trigger on `left_at` does the rest. So the vanish commit carries no
  // statement of its own for this table: it stands at the most statements one
  // commit may hold, and a row deleted by the schema cannot be forgotten by it.
  const VANISH = (
    JSON.parse(
      readFileSync(join(ROOT, "tests", "vectors", "account-vanish-peers-ops.json"), "utf8"),
    ) as { sql: string; args: unknown[] }[]
  ).find(op => op.sql.startsWith("UPDATE conversation_participants SET left_at = ?"));

  test("its participant update leaves it no card in any group, and touches no one else's", () => {
    // A vector that stopped holding the statement would pass on nothing.
    expect(VANISH?.args[VANISH.args.length - 1]).toBe("user-1");

    db.prepare(VANISH!.sql).run(...(VANISH!.args as never[]));

    // MUTATION: the trigger narrowed to one conversation per statement, or the vanish update no longer naming left_at.
    expect(cards()).toEqual(["g-1:other", "g-2:other"]);
  });
});

describe("Ghost Trail turned on", () => {
  test("with no exception anywhere: the account's row goes in every group, nobody else's", () => {
    setGhostTrail("user-1", 1);
    // MUTATION: the trigger dropped — a member who hides stays named by its rows until its device next runs.
    expect(cards()).toEqual(["g-1:other", "g-2:other"]);
  });

  test("with an exception for one group: that row stays, the others go", () => {
    exempt("user-1", "g-2", 1);

    setGhostTrail("user-1", 1);

    // MUTATION: the exception not asked — turning Ghost Trail on hides the member in the one group it chose to be seen in.
    expect(cards()).toEqual(without("g-1:user-1", "g-3:user-1"));
  });

  test("another member's exception in the same group saves nobody else's row", () => {
    exempt("other", "g-1", 1);
    setGhostTrail("user-1", 1);
    // MUTATION: the exception read by conversation alone.
    expect(cards()).toEqual(["g-1:other", "g-2:other"]);
  });

  test("on an account whose settings row already existed", () => {
    setGhostTrail("user-1", 0);
    expect(cards()).toEqual(EVERY);
    setGhostTrail("user-1", 1);
    expect(cards()).toEqual(["g-1:other", "g-2:other"]);
  });

  test("turned off deletes nothing", () => {
    exempt("user-1", "g-2", 1);
    setGhostTrail("user-1", 1);
    const hidden = cards();

    setGhostTrail("user-1", 0);

    // MUTATION: the trigger firing on any change of the flag.
    expect(cards()).toEqual(hidden);
  });

  test("any other setting changed deletes nothing", () => {
    setGhostTrail("user-1", 0);
    db.exec(
      `UPDATE user_settings SET theme = 'DARK', voice_mask_enabled = 1, wallet_cloak_enabled = 1`,
    );
    expect(cards()).toEqual(EVERY);
  });

  test("no function creates a settings row with the flag already on: the update is the only way in", () => {
    // The trigger is on UPDATE. A row INSERTed with ghost_trail_enabled = 1 would
    // hide a member without it; this holds that no server code writes one.
    const inserts: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) {
          if (name !== "migrations" && name !== "node_modules") walk(path);
        } else if (name.endsWith(".go") && !name.endsWith("_test.go")) {
          for (const m of readFileSync(path, "utf8").matchAll(
            /INSERT\s+(?:OR\s+\w+\s+)?INTO\s+user_settings\s*\(([^)]*)\)/gi,
          )) {
            inserts.push(m[1]);
          }
        }
      }
    };
    walk(join(ROOT, "serverless"));
    // The scan finds the inserts it must (user-settings.update's and the pair code's).
    expect(inserts.length).toBeGreaterThanOrEqual(2);
    // MUTATION: a new upsert that sets the flag in its INSERT — Ghost Trail turns on and every card stays.
    expect(inserts.filter(cols => /ghost_trail_enabled/.test(cols))).toEqual([]);
  });
});

/** A message placed by the server: `deleted` stamps it deleted, `seq` null leaves it unplaced. */
function message(
  id: string,
  conv: string,
  sender = "user-1",
  over: { seq?: number | null; deleted?: string | null } = {},
) {
  db.prepare(
    `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at, server_seq, deleted_at)
     VALUES (?, ?, ?, 'x', 't', ?, ?)`,
  ).run(id, conv, sender, over.seq === undefined ? 1 : over.seq, over.deleted ?? null);
}
const react = (messageId: string, user = "user-1") =>
  db
    .prepare(
      `INSERT INTO message_reactions (reaction_id, message_id, user_id, emoji, created_at, server_seq)
       VALUES (?, ?, ?, 'x', 't', 2)`,
    )
    .run(`r-${messageId}-${user}`, messageId, user);
const deleteMessage = (id: string) =>
  db.prepare(`UPDATE messages SET deleted_at = 't3' WHERE message_id = ?`).run(id);
const unreact = (messageId: string, user = "user-1") =>
  db
    .prepare(
      `UPDATE message_reactions SET removed = 1, emoji = '' WHERE message_id = ? AND user_id = ?`,
    )
    .run(messageId, user);
function room(conv: string, parent: string) {
  db.prepare(
    `INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at)
     VALUES (?, ?, ?, 'room', 'owner', 't')`,
  ).run(`room:${conv}`, conv, parent);
}

describe("a hidden member that showed itself keeps its row", () => {
  test("Ghost Trail on keeps the row where the member wrote, and drops the others", () => {
    message("m-1", "g-2");
    setGhostTrail("user-1", 1);
    // MUTATION: the 0341 trigger kept — an author's card goes and a newcomer draws no name.
    expect(cards()).toEqual(["g-1:other", "g-2:other", "g-2:user-1"]);
  });

  test("a reaction alone keeps the row; a message in a room keeps the group's", () => {
    message("m-other", "g-1", "other");
    react("m-other");
    room("room-3", "g-3");
    message("m-room", "room-3");
    setGhostTrail("user-1", 1);
    // MUTATION: the room clause dropped from the trigger — g-3's row goes.
    expect(cards()).toEqual(["g-1:other", "g-1:user-1", "g-2:other", "g-3:user-1"]);
  });

  test("a deleted, unplaced or removed write keeps nothing", () => {
    message("m-del", "g-1", "user-1", { deleted: "t2" });
    message("m-unplaced", "g-2", "user-1", { seq: null });
    message("m-other", "g-3", "other");
    react("m-other");
    unreact("m-other");
    setGhostTrail("user-1", 1);
    expect(cards()).toEqual(["g-1:other", "g-2:other"]);
  });

  test("an exception taken back keeps the row where the member wrote", () => {
    exempt("user-1", "g-1", 1);
    exempt("user-1", "g-2", 1);
    message("m-1", "g-2");
    setGhostTrail("user-1", 1);
    exempt("user-1", "g-1", 0);
    exempt("user-1", "g-2", 0);
    // MUTATION: the exception trigger of 0341 kept — the author's row in g-2 goes.
    expect(cards()).toEqual(["g-1:other", "g-2:other", "g-2:user-1"]);
  });
});

describe("what showed a hidden member ends", () => {
  beforeEach(() => {
    message("m-1", "g-1");
    message("m-2", "g-1");
    setGhostTrail("user-1", 1);
    expect(cards()).toEqual(["g-1:other", "g-1:user-1", "g-2:other"]);
  });

  test("the last message deleted drops the row; one deleted while another stands does not", () => {
    deleteMessage("m-1");
    expect(cards()).toEqual(["g-1:other", "g-1:user-1", "g-2:other"]);
    deleteMessage("m-2");
    // MUTATION: no trigger on `deleted_at` — the card outlives the last message.
    expect(cards()).toEqual(["g-1:other", "g-2:other"]);
  });

  test("a standing reaction keeps the row when the last message goes", () => {
    message("m-other", "g-1", "other");
    react("m-other");
    deleteMessage("m-1");
    deleteMessage("m-2");
    expect(cards()).toContain("g-1:user-1");
    // The last reaction removed, with no message left: the row goes.
    unreact("m-other");
    // MUTATION: no trigger on `removed` — a member who took back its reaction stays named.
    expect(cards()).toEqual(["g-1:other", "g-2:other"]);
  });

  test("the message a hidden member reacted to deleted by its author drops the reactor's row", () => {
    message("m-other", "g-1", "other");
    react("m-other");
    deleteMessage("m-1");
    deleteMessage("m-2");
    deleteMessage("m-other");
    // MUTATION: the reactors left out of the message trigger — the reactor stays named.
    expect(cards()).toEqual(["g-1:other", "g-2:other"]);
  });

  test("a reaction removed in a room drops the group's row once nothing stands", () => {
    room("room-1", "g-1");
    message("m-room", "room-1", "other");
    react("m-room");
    deleteMessage("m-1");
    deleteMessage("m-2");
    expect(cards()).toContain("g-1:user-1");
    unreact("m-room");
    expect(cards()).not.toContain("g-1:user-1");
  });

  test("the room that held its only writes deleted drops the row; a room it never wrote in does not", () => {
    room("room-1", "g-1");
    room("room-2", "g-1");
    message("m-room", "room-1");
    deleteMessage("m-1");
    deleteMessage("m-2");
    expect(cards()).toContain("g-1:user-1");
    db.exec(`DELETE FROM group_rooms WHERE room_id = 'room:room-2'`);
    expect(cards()).toContain("g-1:user-1");
    // As room-delete commits it: the room's row goes.
    db.exec(`DELETE FROM group_rooms WHERE room_id = 'room:room-1'`);
    // MUTATION: no trigger on a room's deletion — the row stands, served to nobody.
    expect(cards()).toEqual(["g-1:other", "g-2:other"]);
  });

  test("a room deleted leaves a row shown by a message in the group itself", () => {
    room("room-1", "g-1");
    message("m-room", "room-1");
    db.exec(`DELETE FROM group_rooms WHERE room_id = 'room:room-1'`);
    expect(cards()).toContain("g-1:user-1");
  });

  test("a visible member's row is never touched by a delete", () => {
    message("m-o", "g-1", "other");
    deleteMessage("m-o");
    // MUTATION: the hidden test dropped from the trigger — any author's last delete takes its card down.
    expect(cards()).toContain("g-1:other");
  });

  test("an exempt member's row stays when its last write goes", () => {
    exempt("user-1", "g-1", 1);
    deleteMessage("m-1");
    deleteMessage("m-2");
    expect(cards()).toContain("g-1:user-1");
  });
});

describe("an exception for one group taken back", () => {
  test("while Ghost Trail is on: the row in that group goes, the rest stay", () => {
    exempt("user-1", "g-2", 1);
    exempt("user-1", "g-3", 1);
    setGhostTrail("user-1", 1);
    expect(cards()).toEqual(without("g-1:user-1"));

    exempt("user-1", "g-2", 0);

    // MUTATION: the trigger dropped — the member is hidden in the group again and its card still names it.
    expect(cards()).toEqual(without("g-1:user-1", "g-2:user-1"));
  });

  test("while Ghost Trail is off: the exception decides nothing and the row stays", () => {
    exempt("user-1", "g-2", 1);
    setGhostTrail("user-1", 0);

    exempt("user-1", "g-2", 0);

    // MUTATION: Ghost Trail not asked — taking back an exception that hid nothing takes a visible member's card down.
    expect(cards()).toEqual(EVERY);
  });

  test("with no settings row at all (Ghost Trail never touched): the row stays", () => {
    exempt("user-1", "g-2", 1);
    exempt("user-1", "g-2", 0);
    expect(cards()).toEqual(EVERY);
  });

  test("an exception GRANTED deletes nothing", () => {
    setGhostTrail("other", 1);
    card("other", "g-1");
    exempt("other", "g-1", 1);
    // (Only a writer the guard let through plants a card for a hidden member; here it stands to show the grant leaves it.)
    expect(cards()).toEqual(["g-1:other", "g-1:user-1", "g-2:user-1", "g-3:user-1"]);
  });

  test("another member's Ghost Trail does not take this member's row", () => {
    exempt("user-1", "g-2", 1);
    setGhostTrail("other", 1);
    exempt("user-1", "g-2", 0);
    // MUTATION: the setting read without the account.
    expect(cards()).toEqual(["g-1:user-1", "g-2:user-1", "g-3:user-1"]);
  });
});

describe("what a trigger costs: the rows it reaches by key", () => {
  /** The plan of a trigger's statement, NEW and OLD bound as parameters. */
  function planOf(trigger: string): string[] {
    const row = db
      .prepare(`SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?`)
      .get(trigger) as { sql: string } | undefined;
    const body = /BEGIN\s*([\s\S]*?);\s*END/.exec(row?.sql ?? "")?.[1];
    if (!body) throw new Error(`no trigger ${trigger}`);
    const sql = body.replace(/\b(NEW|OLD)\.(\w+)/g, ":$1_$2");
    return (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all({}) as { detail: string }[]).map(
      r => r.detail,
    );
  }

  test("a message deleted reaches its author's and its reactors' rows by key, never the whole group", () => {
    // An account that vanishes deletes all its messages in one commit: each delete
    // must touch only the rows of whoever it may concern.
    // MUTATION: `user_id = NEW.sender_id OR user_id IN (...)` — the plan searches by
    //   the group alone and reads every card row of it on every delete.
    expect(planOf("group_card_keys_message_deleted")[0]).toMatch(
      /^SEARCH group_card_keys USING (COVERING )?INDEX \S+ \(conversation_id=\? AND user_id=\?\)$/,
    );
  });

  test("a reaction removed and an exception taken back reach one row by key", () => {
    for (const t of ["group_card_keys_reaction_removed", "group_card_keys_exception_ended"]) {
      expect([t, planOf(t)[0]]).toEqual([
        t,
        expect.stringMatching(/\(conversation_id=\? AND user_id=\?\)$/),
      ]);
    }
  });

  test("what a member showed is read through its own standing rows, never a scan", () => {
    for (const t of [
      "group_card_keys_hidden",
      "group_card_keys_exception_ended",
      "group_card_keys_message_deleted",
      "group_card_keys_reaction_removed",
      "group_card_keys_room_deleted",
    ]) {
      const plan = planOf(t);
      // MUTATION: a partial index dropped — the rule scans messages or reactions.
      expect([
        t,
        plan.filter(d => /^SCAN (sm|sr|srm|messages|message_reactions)\b/.test(d)),
      ]).toEqual([t, []]);
      expect(plan).toContain(
        "SEARCH sm USING INDEX idx_messages_sender_standing (sender_id=? AND conversation_id=?)",
      );
      expect(plan).toContain("SEARCH sr USING INDEX idx_reactions_user_standing (user_id=?)");
    }
  });
});
