/**
 * Who is told that an account's tier changed — `user.tier_changed` (serverless/oramahost/tierchanged.go), EXECUTED.
 *
 * The audience of an announcement is the REVERSE of the relation that gates
 * `user.tiers` (userrelation.go): R is told of S exactly when S is among the ids
 * `RelatedUsers(R, [S])` keeps. The two statements are written apart (one reads
 * the accounts S is related TO, the other the accounts that are related to S),
 * and a drift between them is silent in both directions: a receiver left out
 * keeps its stale badge, one let in is told an event about an account it may
 * not ask about. Both statements are run here, from the vectors the Go tests pin
 * (tests/vectors/related-users-ops.json, tier-changed-feeds.json), on a real
 * SQLite with db/schema.server.sql, over every row state the relation has.
 * It is the group relation alone: a contact is told by a deposit
 * from the subject's own device.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");
const vector = (name: string) =>
  (
    JSON.parse(readFileSync(join(ROOT, "tests", "vectors", name), "utf8")) as Array<{
      sql: string;
    }>
  )[0].sql;
const RELATED = vector("related-users-ops.json");
const FEEDS = vector("tier-changed-feeds.json");

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
});
afterEach(() => db.close());

type Status = "ACCEPTED" | "PENDING" | "DECLINED" | null;

/** Does `receiver` get the announcement of `subject`'s tier change? */
const told = (subject: string, receiver: string): boolean =>
  (db.prepare(FEEDS).all(subject, subject) as Array<{ topic: string }>).some(
    r => r.topic === `user/${receiver}/feed`,
  );

/** Is `subject` among the ids `receiver` is related to — the gate of `user.tiers`? */
const asks = (receiver: string, subject: string): boolean =>
  (
    db.prepare(RELATED).all(JSON.stringify([subject]), receiver, receiver) as Array<{
      user_id: string;
    }>
  ).some(r => r.user_id === subject);

describe("the audience of a tier announcement", () => {
  it("names no DM and no person's block", () => {
    // MUTATION: the DIRECT term or the blocker term brought back.
    expect(FEEDS).not.toMatch(/DIRECT|user_blocks|conversation_type/);
  });

  it("is the subject itself and its co-participants — and nobody else", () => {
    const part = db.prepare(
      `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, acceptance_status, joined_at)
       VALUES (?, ?, ?, 'ACCEPTED', 't')`,
    );
    db.prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
       VALUES ('g-1', 'GROUP', 'S', 't', 't'), ('g-9', 'GROUP', 'X', 't', 't')`,
    ).run();
    part.run("g-1:S", "g-1", "S");
    part.run("g-1:F", "g-1", "F");
    part.run("g-9:X", "g-9", "X");
    part.run("g-9:Y", "g-9", "Y");
    const topics = (db.prepare(FEEDS).all("S", "S") as Array<{ topic: string }>)
      .map(r => r.topic)
      .sort();
    // MUTATION: dropping the self term leaves the subject's other devices unaware.
    expect(topics).toEqual(["user/F/feed", "user/S/feed"]);
  });

  it("is told once per account, however many relations it has", () => {
    db.prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
       VALUES ('g1', 'GROUP', 'S', 't', 't'), ('g2', 'GROUP', 'S', 't', 't')`,
    ).run();
    const part = db.prepare(
      `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, acceptance_status, joined_at)
       VALUES (?, ?, ?, 'ACCEPTED', 't')`,
    );
    for (const c of ["g1", "g2"]) for (const u of ["S", "M"]) part.run(`${c}:${u}`, c, u);
    const rows = db.prepare(FEEDS).all("S", "S") as Array<{ topic: string }>;
    // MUTATION: UNION ALL — two groups would owe one feed two copies
    // (the owed table keeps one per topic; the commit would fail on its key).
    expect(rows.filter(r => r.topic === "user/M/feed")).toHaveLength(1);
  });

  // The participant term is relatedUsersSQL's with the two sides swapped, over
  // every row state.
  it("tells an account exactly when that account may ask about the subject", () => {
    const statuses: Status[] = ["ACCEPTED", "PENDING", "DECLINED", null];
    const cases: Array<[Status, boolean, Status, boolean, number, boolean, string]> = [];
    for (const meStatus of statuses)
      for (const meLeft of [false, true])
        for (const themStatus of statuses)
          for (const themLeft of [false, true])
            for (const themEver of [0, 1])
              // THEM asked to join (or not), and ME's role.
              for (const themAsked of [false, true])
                for (const meRole of ["MEMBER", "ADMIN", "OWNER"])
                  cases.push([meStatus, meLeft, themStatus, themLeft, themEver, themAsked, meRole]);
    let told_ = 0;
    let silent = 0;
    for (const [meStatus, meLeft, themStatus, themLeft, themEver, themAsked, meRole] of cases) {
      db.exec("DELETE FROM conversation_participants; DELETE FROM conversations;");
      db.prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
         VALUES ('c', 'GROUP', 'ME', 't', 't')`,
      ).run();
      const ins = db.prepare(
        `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, acceptance_status, joined_at, left_at, ever_member, requested_by)
         VALUES (?, 'c', ?, ?, ?, 't', ?, ?, ?)`,
      );
      ins.run("c:ME", "ME", meRole, meStatus, meLeft ? "t" : null, 0, null);
      ins.run(
        "c:THEM",
        "THEM",
        "MEMBER",
        themStatus,
        themLeft ? "t" : null,
        themEver,
        themAsked ? "THEM" : null,
      );
      const gate = asks("ME", "THEM");
      const audience = told("THEM", "ME");
      const state = { meStatus, meLeft, themStatus, themLeft, themEver, themAsked, meRole };
      // MUTATION: any condition of the participant term changed on one side only
      // makes these differ.
      expect({ ...state, told: audience }).toEqual({ ...state, told: gate });
      if (audience) told_++;
      else silent++;
    }
    // The grid reaches both answers; a vacuous loop proves nothing.
    expect(told_).toBeGreaterThan(50);
    expect(silent).toBeGreaterThan(50);
  });

  // A requester is no member. Its change of
  // tier is told to the admins deciding on it (the requests screen draws its
  // badge and refreshes on this event), never to a plain member; a requester is
  // told of no member's change.
  it("tells a requester's change to the group's admins alone, and a requester nothing of the members", () => {
    db.prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
       VALUES ('g', 'GROUP', 'owner', 't', 't')`,
    ).run();
    const part = db.prepare(
      `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, acceptance_status, joined_at, requested_by)
       VALUES (?, 'g', ?, ?, ?, 't', ?)`,
    );
    part.run("g:owner", "owner", "OWNER", "ACCEPTED", null);
    part.run("g:admin", "admin", "ADMIN", "ACCEPTED", null);
    part.run("g:member", "member", "MEMBER", "ACCEPTED", null);
    part.run("g:inv", "inv", "MEMBER", "PENDING", null);
    part.run("g:R", "R", "MEMBER", "PENDING", "R");
    const topics = (db.prepare(FEEDS).all("R", "R") as Array<{ topic: string }>)
      .map(r => r.topic)
      .sort();
    // MUTATION: RequestSeenOnlyByAdminsSQL dropped — every member's feed is told of R.
    expect(topics).toEqual(["user/R/feed", "user/admin/feed", "user/owner/feed"]);
    for (const subject of ["owner", "admin", "member", "inv"]) {
      expect([subject, told(subject, "R")]).toEqual([subject, false]);
    }
  });

  it("agrees with the gate on a stranger, and on the subject itself", () => {
    expect([asks("Z", "S"), told("S", "Z")]).toEqual([false, false]);
    expect([asks("S", "S"), told("S", "S")]).toEqual([true, true]);
  });
});
