/**
 * AnChat — AN ACCOUNT-PLANE READ NAMES ONLY AN ACCOUNT THE SERVER ALREADY
 * KNOWS THIS ONE WITH.
 *
 * The server must not learn who a user's DM contacts are, nor whom they look
 * up. Two authenticated calls told it both: `profile.fetch` for the stub a
 * private lookup leaves, and `users.reconcile` for every `users` row at every
 * boot. The rule: such a call names another account only when `relationOf`
 * answers `account` (a participant of a conversation the server hosts). A
 * contact (`delivery`) is asked through its door; an account with neither
 * relation (`none`) is asked nothing.
 *
 * Held twice: the sources are scanned for what they put in the call, and the
 * real ProfileSync and the real reconcile run over real SQLite with the real
 * `relationOf`, one contact, one group co-member and one looked-up stranger.
 */
jest.mock("@react-native-async-storage/async-storage", () => ({}));
const mockAuthInvoke = jest.fn();
jest.mock("@/auth/authRpc", () => ({
  authRpcInvoke: (...a: unknown[]) => mockAuthInvoke(...a),
}));

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ProfileKeyRepository } from "@/data/repositories/ProfileKeyRepository";
import { bindPlaneOf, committedReadRelationsOf } from "@/infrastructure/delivery/planeOf";
import { ProfileSync } from "@/infrastructure/profile/ProfileSync";
import { reconcilePurgedUsers } from "@/infrastructure/sync/reconcilePurgedUsers";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { fakeSealer } from "../helpers/profileFixture";

const SRC = join(__dirname, "..", "..", "src");
/** The code of a source file: comments say what a rule is, the scan reads what the code does. */
const read = (file: string) =>
  readFileSync(join(SRC, file), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n]*/g, "");

describe("the sources: what an account-plane read is allowed to name", () => {
  const profileSync = read("infrastructure/profile/ProfileSync.ts");
  const reconcile = read("infrastructure/sync/reconcilePurgedUsers.ts");

  it("ProfileSync puts only the account plane's ids, or this account, in profile.fetch", () => {
    const named = [
      ...profileSync.matchAll(/invoke\("profile\.fetch",\s*\{\s*user_ids:\s*([^,}]+)/g),
    ]
      .map(m => m[1].trim())
      .sort();
    // MUTATION: `user_ids: ids` — the whole batch, contacts and strangers with it.
    expect(named).toEqual(["[self]", "viaAccount"]);
    // The account plane's list is filled in one place, from the relation.
    const fills = [...profileSync.matchAll(/[^\n]*viaAccount[^\n]*\.push\([^\n]*/g)].map(m =>
      m[0].trim(),
    );
    expect(fills).toEqual(['(relation === "delivery" ? viaDoor : viaAccount).push(id);']);
    // MUTATION: the unrelated branch gone — `none` falls through to `viaAccount`.
    expect(profileSync).toMatch(
      /relation === "none" \|\| relation === undefined\) \{[\s\S]*?continue;/,
    );
    // The two-answer decider cannot tell a stranger from a co-member.
    expect(profileSync).not.toMatch(/\bplaneOf\(/);
  });

  it("reconcilePurgedUsers names only ids readRelationOf calls the account plane", () => {
    const calls = [...reconcile.matchAll(/"users\.reconcile",\s*\{\s*user_ids:\s*(\w+)/g)].map(
      m => m[1],
    );
    expect(calls).toEqual(["chunk"]);
    expect(reconcile).toMatch(/const chunk = ids\.slice\(/);
    const fills = [...reconcile.matchAll(/[^\n]*\bids\.push\([^\n]*/g)].map(m => m[0].trim());
    // MUTATION: `ids` filled from the rows as they come — every `users` row is named.
    expect(fills).toEqual([
      'if (user_id && (await readRelationOf(user_id)) === "account") ids.push(user_id);',
    ]);
    expect(reconcile).not.toMatch(/\bids\s*=\s*rows/);
  });
});

describe("one contact, one group co-member, one looked-up stranger", () => {
  const ME = "me";
  let f: LocalDbFixture;
  let unbind: () => void;
  let accountCalls: Array<{ op: string; userIds: string[] }>;
  let doorReads: string[];
  let jobs: Promise<void>[];

  beforeAll(() => {
    jest.spyOn(console, "log").mockImplementation(() => {});
  });

  beforeEach(async () => {
    f = await makeLocalDb();
    unbind = bindPlaneOf({ selfUserId: ME, db: f.db, closing: () => false });
    accountCalls = [];
    doorReads = [];
    jobs = [];
    mockAuthInvoke.mockReset();
    const user = f.raw.prepare(
      `INSERT INTO users (user_id, is_active, status, created_at, updated_at)
       VALUES (?, 1, 'OFFLINE', 't', 't')`,
    );
    for (const id of [ME, "carol", "gus", "priv", "stranger", "dana"]) user.run(id);
    // carol: a contact, with the DM rows this device projects for her.
    f.raw
      .prepare(
        `INSERT INTO contacts (peer_user_id, conversation_id, generation, state, updated_ms)
         VALUES ('carol', 'dm-carol', 1, 'requested_out', 0)`,
      )
      .run();
    const conversation = f.raw.prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at, crypto_model)
       VALUES (?, ?, 'ACTIVE', 'me', 't', 't', ?)`,
    );
    const participant = f.raw.prepare(
      `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, acceptance_status, joined_at)
       VALUES (?, ?, ?, 'MEMBER', 'ACCEPTED', 't')`,
    );
    conversation.run("dm-carol", "DIRECT", "sender-keys");
    participant.run("dm-carol:me", "dm-carol", ME);
    participant.run("dm-carol:carol", "dm-carol", "carol");
    // gus: a member of a PUBLIC group the server hosts.
    conversation.run("g1", "GROUP", "archive");
    participant.run("g1:me", "g1", ME);
    participant.run("g1:gus", "g1", "gus");
    // dana: a member of the same PUBLIC group whom this account asked to be friends with, not
    // answered yet (`requested_out`): the request's door is the only one held, and no read may go
    // through it. Read as the group's member it is ("Group member" for good).
    participant.run("g1:dana", "g1", "dana");
    f.raw
      .prepare(
        `INSERT INTO contacts (peer_user_id, conversation_id, generation, state, updated_ms)
         VALUES ('dana', 'dm-dana', 1, 'requested_out', 0)`,
      )
      .run();
    // priv: a co-member of a PRIVATE group: a `co_member` record, reached through a
    // door; the server never saw the pair, so it is never named to it.
    conversation.run("gp", "GROUP", "sender-keys");
    participant.run("gp:me", "gp", ME);
    participant.run("gp:priv", "gp", "priv");
    f.raw
      .prepare(
        `INSERT INTO contacts (peer_user_id, conversation_id, generation, state, updated_ms, via_groups)
         VALUES ('priv', '', 0, 'co_member', 0, '["gp"]')`,
      )
      .run();
    // stranger: the stub a private lookup left, and nothing else.
  });

  afterEach(async () => {
    unbind();
    await f.close();
  });

  it("the profile sync asks profile.fetch for a public group's member, a door for a contact and a private co-member, nobody for the stranger", async () => {
    const sync = new ProfileSync({
      selfUserId: () => ME,
      acts: () => true,
      readRelationsOf: committedReadRelationsOf,
      doorProfiles: {
        read: async id => {
          doorReads.push(id);
          return { kind: "no-door" };
        },
      },
      rpc: {
        invoke: (async (op: string, payload: { user_ids: string[] }) => {
          accountCalls.push({ op, userIds: payload.user_ids });
          return {
            profiles: payload.user_ids.map(id => ({ user_id: id, status: "not_published" })),
          };
        }) as never,
      },
      db: f.db,
      keys: new ProfileKeyRepository(f.db as never, fakeSealer),
      signerKey: async () => null,
      carriedFields: async () => [],
      queueKeyring: async () => undefined,
      run: (_label, work, onFailure) => {
        jobs.push(work().catch(onFailure));
      },
      isRunning: () => true,
    });
    sync.start();
    sync.request(["carol", "gus", "priv", "stranger", "dana"], "profile-screen");
    for (let i = 0; i < 5; i++) await Promise.all(jobs.splice(0));
    sync.stop();

    expect(accountCalls.every(c => c.op === "profile.fetch")).toBe(true);
    const named = new Set(accountCalls.flatMap(c => c.userIds));
    // MUTATION: `none` or `delivery` sent with the account plane — the server
    // learns whom this account looked up, who its contacts are, or who shares a private group.
    // MUTATION: ProfileSync asking `relationOf` — dana is read through a door she never handed,
    //   nothing is known, and she shows "Group member" for good.
    expect([...named].sort()).toEqual(["dana", "gus", ME]);
    expect(doorReads.sort()).toEqual(["carol", "priv"]);
  });

  it("the boot reconcile names the public group's members alone", async () => {
    mockAuthInvoke.mockResolvedValue({ purged: [], dropped: 0 });
    await reconcilePurgedUsers({ db: f.db, emitter: { emit: () => undefined } } as never, ME);
    const named = mockAuthInvoke.mock.calls.map(c => ({
      op: c[0] as string,
      userIds: (c[1] as { user_ids: string[] }).user_ids,
    }));
    // MUTATION: every `users` row named — contacts, private co-members and looked-up accounts, at every boot.
    expect(named).toEqual([{ op: "users.reconcile", userIds: ["dana", "gus"] }]);
  });
});
