/**
 * A vanished user's purge is done once, and its replay tells the lists only what it changed.
 *
 * `reconcilePurgedUsers` replayed `purgeUserLocally` for every tombstone at every network sync,
 * and the purge told every list to re-read whatever it found: on a phone that had nothing left to
 * erase, the Chats list re-read once per vanished user, about one a second, after each reconnect,
 * and the replay held the write lane meanwhile. A purge now tells the lists only when it wrote a
 * row, stamps the tombstone when it finished (`swept_version`), and the replay passes over a
 * stamped one; a peer whose contact is still open is only hidden, stays unstamped, and is
 * finished by a later replay.
 */
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { PURGE_SWEEP_VERSION, purgeUserLocally } from "@/infrastructure/sync/applyHandlers/account";
import {
  PURGE_REPLAY_ORIGIN,
  reconcilePurgedUsers,
} from "@/infrastructure/sync/reconcilePurgedUsers";

const ME = "11111111-1111-4111-8111-111111111111";
const GONE = "22222222-2222-4222-8222-222222222222";
const OTHER = "33333333-3333-4333-8333-333333333333";
const GROUP = "group-1";
const TS = "2026-12-12T12:00:00.000Z";
const LIST_TOPICS = [
  "users_changed",
  "conversations_changed",
  "messages_changed_global",
  "reactions_changed_global",
  "receipts_changed_global",
];

let f: LocalDbFixture;
let heard: string[];

beforeEach(async () => {
  f = await makeLocalDb();
  heard = [];
  for (const t of LIST_TOPICS) f.emitter.on(t, () => void heard.push(t));
  f.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at) VALUES (?, 'GROUP', 'ACTIVE', ?, 't', 't')`,
    )
    .run(GROUP, ME);
  member(GONE);
});
afterEach(() => f.close());

function member(user: string) {
  f.raw
    .prepare(
      `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status) VALUES (?, ?, ?, 'MEMBER', 't', 'ACCEPTED')`,
    )
    .run(`${GROUP}:${user}`, GROUP, user);
}
const purge = (uid = GONE) => f.db.runInTransaction(tx => purgeUserLocally(uid, TS, tx, ME));
const swept = (uid = GONE) =>
  (
    f.raw.prepare(`SELECT swept_version FROM purged_users WHERE user_id = ?`).get(uid) as
      { swept_version: number | null } | undefined
  )?.swept_version ?? null;
const settle = () => new Promise(r => setImmediate(r));
/** GONE is still an open contact of this account: the purge only hides them. */
function openContact() {
  f.raw
    .prepare(
      `INSERT INTO account_records_local (record_id, kind, key, epoch, version, set_at, body, deleted) VALUES ('c1', 'contact', ?, 1, 1, 1, ?, 0)`,
    )
    .run(
      GONE,
      JSON.stringify({
        conversation_id: "dm-gone",
        generation: 1,
        state: "active",
        state_at: 1,
        doors_from_peer: [],
        doors_to_peer: [],
        exempt: { ghost_trail: false, wallet_cloak: false, voice_mask: false, set_at: 1 },
      }),
    );
}

describe("a purge tells the lists what it changed", () => {
  it("the first purge tells all five and stamps the tombstone", async () => {
    await purge();
    await settle();
    // MUTATION (never told): the vanished user stays on the list.
    expect(heard.sort()).toEqual([...LIST_TOPICS].sort());
    expect(swept()).toBe(PURGE_SWEEP_VERSION);
  });

  it("a replay of a swept tombstone tells no list", async () => {
    await purge();
    await settle();
    heard = [];
    await purge();
    await settle();
    // MUTATION (told unconditionally): a list re-read per vanished user at every sync.
    expect(heard).toEqual([]);
  });

  it("a replay that sweeps a leftover row tells", async () => {
    await purge();
    await settle();
    heard = [];
    member(GONE);
    await purge();
    await settle();
    // MUTATION (counted before the deletes only): the leftover row is erased in silence.
    expect(heard).toContain("conversations_changed");
  });

  it("a peer whose contact is still open is hidden, not stamped", async () => {
    openContact();
    await purge();
    // MUTATION (stamped while hidden): the replay never finishes the vanished friend.
    expect(swept()).toBeNull();
  });

  it("a hidden peer's replay after the avatar debt drained tells no list", async () => {
    openContact();
    await purge();
    await settle();
    // The drain spends the debt; the next sync's replay owes it again.
    f.raw.prepare(`DELETE FROM avatar_erase_owed`).run();
    heard = [];
    await purge();
    await settle();
    // MUTATION (the debt counted as a change): a vanished friend still open re-reads every list
    //   at every sync.
    expect(heard).toEqual([]);
    expect(f.raw.prepare(`SELECT COUNT(*) AS n FROM avatar_erase_owed`).get()).toEqual({ n: 1 });
  });
});

describe("the replay passes over what is swept", () => {
  it("over swept tombstones it runs nothing and tells no list; an unswept one it finishes", async () => {
    await purge();
    member(OTHER);
    await f.db.runInTransaction(tx => purgeUserLocally(OTHER, TS, tx, ME));
    // OTHER's stamp from an older purge: replayed once under this version.
    f.raw.prepare(`UPDATE purged_users SET swept_version = 0 WHERE user_id = ?`).run(OTHER);
    member(OTHER);
    await settle();
    heard = [];
    // The replay's own transactions, by origin.
    let replays = 0;
    const db = {
      getAll: f.db.getAll.bind(f.db),
      runInTransaction: (fn: never, opts?: { origin?: string }) => {
        if (opts?.origin === PURGE_REPLAY_ORIGIN) replays += 1;
        return f.db.runInTransaction(fn, opts as never);
      },
    };
    const infra = { db, emitter: f.emitter } as never;
    await reconcilePurgedUsers(infra, ME);
    // MUTATION (every tombstone replayed): GONE's purge runs again, 46 statements for nothing.
    expect(replays).toBe(1);
    await settle();
    expect(swept(OTHER)).toBe(PURGE_SWEEP_VERSION);
    expect(
      f.raw
        .prepare(`SELECT COUNT(*) AS n FROM conversation_participants WHERE user_id = ?`)
        .get(OTHER),
    ).toEqual({ n: 0 });
    // Only OTHER's leftover row was news.
    expect(heard).toContain("conversations_changed");
    heard = [];
    await reconcilePurgedUsers(infra, ME);
    await settle();
    expect(heard).toEqual([]);
    expect(replays).toBe(1);
  });
});
