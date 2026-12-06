/**
 * Bug-880: the grants a profile owes are DERIVED from rows, and the derivation
 * runs right after the COMMIT of the change that caused it — not at boot or at foreground only. A
 * grant that lives only in memory is the scar; this one is a durable outbox row written by
 * `ProfileDistribution.reconcile`, and what makes it run is an emit AFTER the commit of whatever moved
 * the audience.
 *
 * The emitter has no wildcard, so the chain has two halves and each is held here:
 *   1. every writer of the rows the audience reads says so on a topic the composition root listens to
 *      (real repositories on real SQLite, one case per cause listed below);
 *   2. the composition root listens, and a reconcile it triggers writes outbox rows.
 * The causes: a DM request sent, a DM accepted, a group invitation accepted, a join request sent, a
 * join request approved/answered, a block, a new device of a holder, the join request's own answer.
 */
import fs from "node:fs";
import path from "node:path";

import {
  ConversationParticipantRepository,
  PARTICIPANTS_CHANGED,
  type ParticipantSyncInput,
} from "@/data/repositories/ParticipantRoomRepositories";
import { BlockRepository } from "@/data/repositories/BlockRepository";
import { ConversationRepository } from "@/data/repositories/ConversationRepository";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

let db: TestDb;
let participants: ConversationParticipantRepository;
beforeEach(async () => {
  db = makeTestDb();
  participants = new ConversationParticipantRepository(db as never);
  await new ConversationRepository(db as never).upsertFromSync(
    { conversation_id: "c1", conversation_type: "GROUP", server_seq: 1 } as never,
    db.tx() as never,
  );
});
afterEach(() => db.close());

const topics = () => db.emitted.map(e => e.topic);
const row = (
  over: Partial<ParticipantSyncInput> & { server_seq: number },
): ParticipantSyncInput => ({
  participant_id: "p1",
  conversation_id: "c1",
  user_id: "bob",
  role: "MEMBER",
  acceptance_status: "PENDING",
  joined_at: "t",
  left_at: null,
  invited_by: null,
  requested_by: null,
  last_read_at: null,
  last_read_message_id: null,
  last_read_seq: null,
  join_seq: null,
  last_seen_reaction_at: null,
  last_seen_mention_at: null,
  ghost_trail_exempt: 0,
  ...over,
});

describe("1. every writer of who is in which conversation says so on the topic the root listens to", () => {
  it("a request / join request SENT (insertLocal)", async () => {
    await participants.insertLocal(
      {
        participant_id: "p9",
        conversation_id: "c1",
        user_id: "me",
        role: "MEMBER",
        acceptance_status: "PENDING",
        joined_at: "t",
        left_at: null,
        invited_by: null,
        requested_by: "me",
      },
      db.tx() as never,
    );
    // MUTATION: the per-conversation topic alone (the writers' old behaviour) is not heard by the root.
    expect(topics()).toContain(PARTICIPANTS_CHANGED);
  });

  it("a DM accepted / an invitation accepted / a join request approved, as the server says it (upsertFromSync)", async () => {
    await participants.upsertFromSync(row({ server_seq: 2 }), db.tx() as never);
    db.emitted.length = 0;
    await participants.upsertFromSync(
      row({ server_seq: 3, acceptance_status: "ACCEPTED" }),
      db.tx() as never,
    );
    expect(topics()).toContain(PARTICIPANTS_CHANGED);
  });

  it("an invitation accepted on this phone (updateAcceptanceLocal), a leave or withdrawal (markLeftLocal)", async () => {
    await participants.upsertFromSync(row({ server_seq: 2 }), db.tx() as never);
    db.emitted.length = 0;
    await participants.updateAcceptanceLocal("p1", "ACCEPTED", "t", db.tx() as never);
    expect(topics()).toContain(PARTICIPANTS_CHANGED);
    db.emitted.length = 0;
    await participants.markLeftLocal("c1", "bob", "t", db.tx() as never, 5);
    expect(topics()).toContain(PARTICIPANTS_CHANGED);
  });

  it("a role change that arrives from the server", async () => {
    await participants.upsertFromSync(
      row({ server_seq: 2, acceptance_status: "ACCEPTED" }),
      db.tx() as never,
    );
    db.emitted.length = 0;
    await participants.updateRoleLocal("p1", "ADMIN", db.tx() as never);
    expect(topics()).toContain(PARTICIPANTS_CHANGED);
  });

  it("a block, on both sides of it (blocked_changed:<owner> and :<target>)", async () => {
    const blocks = new BlockRepository(db as never);
    await blocks.addIntent(
      { kind: "USER", owner_user_id: "me", target_id: "bob", at: "t" } as never,
      db.tx() as never,
    );
    // MUTATION: a block that emits nothing leaves the blocked account holding the key until the next boot.
    expect(topics()).toEqual(expect.arrayContaining(["blocked_changed:me", "blocked_changed:bob"]));
  });
});

describe("2. the composition root listens, for the life of the account — not only at boot", () => {
  const root = fs.readFileSync(
    path.join(__dirname, "..", "..", "src/infrastructure/CompositionRoot.ts"),
    "utf8",
  );
  const wiring = root.slice(
    root.indexOf("const profileRelationOffs"),
    root.indexOf("const unwireProfileRelations"),
  );

  it("conversations, participants, the account's blocks, a holder's roster and the pair code each trigger a reconcile", () => {
    // MUTATION: deleting any of these lines leaves that cause waiting for the next boot or foreground.
    expect(wiring).toMatch(
      /emitter\.on\("conversations_changed",[\s\S]*?requestReconcile\("conversations"\)/,
    );
    expect(wiring).toMatch(
      /emitter\.on\(PARTICIPANTS_CHANGED,[\s\S]*?requestReconcile\("participants"\)/,
    );
    expect(wiring).toMatch(
      /emitter\.on\(`blocked_changed:\$\{opts\.currentUserId\}`,[\s\S]*?requestReconcile\("blocks"\)/,
    );
    expect(wiring).toMatch(
      /emitter\.on\(PEER_ROSTER_ADVANCED,[\s\S]*?requestReconcile\("holder-roster"\)/,
    );
    expect(wiring).toContain('emitter.on("profile_pair_code_changed"');
    // And a device that starts acting after the connection came up.
    expect(root).toMatch(
      /membership\.onAdmitted\(\(\) => \{[\s\S]*?requestReconcile\("admitted"\)/,
    );
  });

  it("the reconcile writes DURABLE outbox rows (device-mail.send), never a note in memory", () => {
    const dist = fs.readFileSync(
      path.join(__dirname, "..", "..", "src/infrastructure/profile/ProfileDistribution.ts"),
      "utf8",
    );
    expect(dist).toContain("enqueueProfileMail(");
    // One transaction per grant: the row exists once the call returns.
    const mail = fs.readFileSync(
      path.join(__dirname, "..", "..", "src/infrastructure/profile/profileMail.ts"),
      "utf8",
    );
    expect(mail).toContain('PROFILE_MAIL_OP = "device-mail.send"');
    expect(mail).toMatch(/op: PROFILE_MAIL_OP/);
  });

  it("a roster that moved is announced by the one use case that stores it", () => {
    const src = fs.readFileSync(
      path.join(__dirname, "..", "..", "src/core/use-cases/peerTrust/refreshPeerTrust.ts"),
      "utf8",
    );
    expect(src).toMatch(/if \(landed\) \{[\s\S]*?tx\.emit\(PEER_ROSTER_ADVANCED/);
  });
});
