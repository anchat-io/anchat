/**
 * Another account's keys are read on the road `readRelationOf` names (`keysByRelation.ts`).
 *
 * A public group's co-member whom this account asked to be friends with, unanswered
 * (`requested_out`), holds no door a read may go through: its roster and its bundles are read
 * on the account plane, as the group's member it is (its roster was never
 * read, and archive hand-overs and trust badges failed on "no open door"). A requested contact
 * who shares no public group stays on the door road. Real SQLite, the real deciders.
 */
import { bindPlaneOf, readRelationOf } from "@/infrastructure/delivery/planeOf";
import {
  prekeyBundleByRelation,
  rosterRefreshByRelation,
  servedSignedPrekeyByRelation,
} from "@/infrastructure/delivery/keysByRelation";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const ME = "me";
let f: LocalDbFixture;
let unbind: () => void;

beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
});
beforeEach(async () => {
  f = await makeLocalDb();
  unbind = bindPlaneOf({ selfUserId: ME, db: f.db, closing: () => false });
  f.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at, crypto_model)
       VALUES ('g1', 'GROUP', 'ACTIVE', 'me', 't', 't', 'archive')`,
    )
    .run();
  f.raw
    .prepare(
      `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, acceptance_status, joined_at)
       VALUES ('g1:dana', 'g1', 'dana', 'MEMBER', 'ACCEPTED', 't')`,
    )
    .run();
  const contact = f.raw.prepare(
    `INSERT INTO contacts (peer_user_id, conversation_id, generation, state, updated_ms)
     VALUES (?, ?, 1, 'requested_out', 0)`,
  );
  contact.run("dana", "dm-dana");
  contact.run("solo", "dm-solo");
});
afterEach(async () => {
  unbind();
  await f.close();
});

describe("keys of a requested contact", () => {
  it("a requested co-member of a public group: every key read takes the account road", async () => {
    const roads: string[] = [];
    const verdict = { anchor: "matched", roster: "unchanged", rosterVersion: 1 } as const;
    const roster = rosterRefreshByRelation({
      selfUserId: ME,
      readRelationOf,
      account: async id => (roads.push(`account:roster:${id}`), verdict),
      door: async id => (roads.push(`door:roster:${id}`), verdict),
    });
    const bundle = prekeyBundleByRelation({
      selfUserId: ME,
      readRelationOf,
      account: async id => (
        roads.push(`account:bundle:${id}`),
        { ok: false, reason: "unreadable" }
      ),
      door: async id => (roads.push(`door:bundle:${id}`), { ok: false, reason: "unreadable" }),
    });
    const served = servedSignedPrekeyByRelation({
      selfUserId: ME,
      readRelationOf,
      account: async id => (roads.push(`account:spk:${id}`), { kind: "expired" }),
      door: async id => (roads.push(`door:spk:${id}`), { kind: "expired" }),
    });
    await roster("dana");
    await bundle("dana", "d1", "msg");
    await served("dana", "d1");
    // MUTATION: `relationOf` asked in keysByRelation.roadOf — dana's keys are read through a door
    //   the request never had, and fail "no open door" until she answers.
    expect(roads).toEqual(["account:roster:dana", "account:bundle:dana", "account:spk:dana"]);
  });

  it("a requested contact who shares no public group stays on the door road", async () => {
    const roads: string[] = [];
    const verdict = { anchor: "matched", roster: "unchanged", rosterVersion: 1 } as const;
    const roster = rosterRefreshByRelation({
      selfUserId: ME,
      readRelationOf,
      account: async id => (roads.push(`account:${id}`), verdict),
      door: async id => (roads.push(`door:${id}`), verdict),
    });
    await roster("solo");
    expect(roads).toEqual(["door:solo"]);
  });
});
