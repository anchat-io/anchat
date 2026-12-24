/**
 * Holding a Ghost Trail member's profile key changes nothing about the member
 * list or the mention picker.
 *
 * A public group's members leave their card key for the group, and an admitting
 * member hands its own to the newcomer: so a device now HOLDS the card key of
 * members it used to know only by id. The card carries the member's Ghost Trail
 * flag. Being able to read a member's name must not be what lists them: with the
 * key held and the profile applied, a member under Ghost Trail is still drawn in
 * no ordinary member's list and offered in no mention picker.
 *
 * The path is the real one: the card is published and sealed as an owner's device
 * does, the key is stored where a grant is stored (and, in the second half, by
 * `ProfileDistribution.receiveCardHandover`, then by
 * `ProfileDistribution.receiveMessageCardKey` — the key every message a member
 * writes carries, Ghost Trail or not), the profile is applied to the local
 * `users` row by the real `ProfileSync`, and the member is read back from the
 * `users` and `conversation_participants` rows with the projection the chat's own
 * query uses, then judged by the two pure rules the screens use.
 */
import { relationsBy } from "../helpers/profileFixture";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AVATAR_EXTERNAL_URL } from "@/data/crypto/v2/profileWire";
import { encodeProfileCardHandover } from "@/data/crypto/v2/profileGrant";
import { PROFILE_TIER_CARD, PROFILE_TIER_FULL } from "@/data/crypto/v2/profileKeys";
import { drawnMembers } from "@/features/profile/memberVisibility";
import { ProfileSync } from "@/infrastructure/profile/ProfileSync";
import { isMentionCandidate } from "@/ui/ChatInput/mentionEligibility";
import {
  SELF,
  conversation,
  makeHarness,
  member,
  type Harness,
} from "../helpers/profileDistributionHarness";
import { cardKeyOf, contentOf, makeOwner, publishAs } from "../helpers/profileFixture";

const GROUP = "group-1";
const marta = makeOwner("marta");
const AVATAR = "https://example.invalid/marta.png";

let h: Harness;
let served: Record<string, Record<string, unknown>>;
let jobs: Promise<void>[];

beforeEach(async () => {
  for (const m of ["log", "info", "warn", "error", "debug"] as const) {
    jest.spyOn(console, m).mockImplementation(() => undefined);
  }
  h = await makeHarness();
  served = {};
  jobs = [];
  conversation(h, GROUP, "GROUP", "owner", { isPublic: true, cryptoModel: "archive" });
  for (const id of [SELF, marta.userId]) {
    member(h, GROUP, id);
    // As a participant row leaves it: an id, and the named reason there is no profile.
    h.db.raw
      .prepare(
        `INSERT INTO users (user_id, is_active, status, profile_state, created_at, updated_at)
         VALUES (?, 1, 'OFFLINE', 'profile-grant-missing', 't', 't')`,
      )
      .run(id);
  }
});
afterEach(async () => {
  jest.restoreAllMocks();
  await h.db.close();
});

/** The real reader, over the harness's database and its key store. */
function profileSync(): ProfileSync {
  return new ProfileSync({
    selfUserId: () => SELF,
    acts: () => true,
    readRelationsOf: relationsBy(() => "account"),
    doorProfiles: {
      read: async () => {
        throw new Error("no contact here");
      },
    },
    rpc: {
      invoke: (async (op: string, payload: { user_ids: string[] }) => {
        if (op !== "profile.fetch") throw new Error(`unscripted ${op}`);
        return {
          profiles: payload.user_ids.map(id => ({
            user_id: id,
            ...(served[id] ?? { status: "no_access" }),
          })),
        };
      }) as never,
    },
    db: h.db.db,
    keys: h.keys,
    signerKey: async (_userId, deviceId) =>
      deviceId === marta.deviceId ? marta.device.publicKey : null,
    carriedFields: async () => [],
    queueKeyring: async () => undefined,
    onKeyMissing: () => undefined,
    run: (_label, work, onFailure) => {
      jobs.push(work().catch(onFailure));
    },
    isRunning: () => true,
  });
}

async function readProfiles(ids: readonly string[]): Promise<void> {
  const sync = profileSync();
  sync.start();
  sync.request([...ids], "grant-stored");
  for (let i = 0; i < 5; i++) await Promise.all(jobs.splice(0));
}

/** Marta's device publishes her profile with Ghost Trail on, and the server serves it. */
function publishUnderGhostTrail(epoch: number): void {
  served[marta.userId] = {
    status: "ok",
    ...publishAs(
      marta,
      contentOf({ ghostTrail: true, avatar: { kind: AVATAR_EXTERNAL_URL, ref: AVATAR } }),
      epoch,
      1,
    ),
  };
}

/**
 * The members of a conversation as the open chat reads them: the same columns,
 * joins and exception rule as the chat's own query, mapped as it maps them.
 */
const MEMBERS_SQL = `SELECT
          u.user_id,
          u.username,
          u.display_name,
          u.profile_picture_url,
          u.ghost_trail_enabled,
          u.profile_state,
          u.profile_version,
          CASE WHEN COALESCE(cp.ghost_trail_exempt, 0) = 1 OR EXISTS (
            SELECT 1 FROM conversation_privacy_exceptions pe
             WHERE pe.user_id = cp.user_id AND pe.ghost_trail_exempt = 1
               AND pe.conversation_id = COALESCE(
                 (SELECT parent_group_id FROM group_rooms WHERE conversation_id = c.conversation_id),
                 c.conversation_id)
          ) THEN 1 ELSE 0 END as ghost_trail_exempt
        FROM conversations c
        LEFT JOIN conversation_participants cp ON cp.conversation_id = c.conversation_id AND cp.left_at IS NULL
        LEFT JOIN users u ON u.user_id = cp.user_id
        WHERE c.conversation_id = ? AND c.deleted_at IS NULL
        ORDER BY cp.joined_at ASC`;

interface MemberRow {
  user_id: string | null;
  username: string | null;
  display_name: string | null;
  profile_picture_url: string | null;
  ghost_trail_enabled: number | null;
  profile_state: string | null;
  profile_version: number | null;
  ghost_trail_exempt: number | null;
}

function membersOf(conversationId: string) {
  const rows = h.db.raw.prepare(MEMBERS_SQL).all(conversationId) as unknown as MemberRow[];
  return rows
    .filter(row => row.user_id !== null)
    .map(row => ({
      user_id: row.user_id!,
      username: row.username,
      display_name: row.display_name,
      profile_picture_url: row.profile_picture_url || undefined,
      ghost_trail_enabled: row.ghost_trail_enabled === 1,
      profile_state: row.profile_state,
      profile_version: row.profile_version,
      ghost_trail_exempt: row.ghost_trail_exempt === 1,
    }));
}

const ordinary = { currentUserId: SELF, canEdit: false };
const admin = { currentUserId: SELF, canEdit: true };
const martaIn = (list: ReturnType<typeof membersOf>) =>
  list.find(m => m.user_id === marta.userId) ?? null;
const martaRow = () => martaIn(membersOf(GROUP))!;
const listed = (who: typeof ordinary) => drawnMembers(membersOf(GROUP), who).map(m => m.user_id);
const mentionable = () => isMentionCandidate(martaRow(), SELF);

const setException = (on: boolean) =>
  h.db.raw
    .prepare(
      `UPDATE conversation_participants SET ghost_trail_exempt = ? WHERE conversation_id = ? AND user_id = ?`,
    )
    .run(on ? 1 : 0, GROUP, marta.userId);

/** The expectations that hold for a Ghost Trail member whose profile IS held. */
function expectHiddenThoughReadable(): void {
  // The key did its work: the name and the avatar are on the row.
  expect(martaRow()).toMatchObject({
    display_name: "Marta K",
    username: "Marta",
    profile_picture_url: AVATAR,
    profile_state: null,
    ghost_trail_enabled: true,
    ghost_trail_exempt: false,
  });
  expect(typeof martaRow().profile_version).toBe("number");
  // MUTATION: a held profile lists its owner — every newcomer to a public group
  // is shown the members who chose not to be shown.
  expect(listed(ordinary)).toEqual([SELF]);
  expect(mentionable()).toBe(false);
  // Whoever runs the group still sees the row: a member that cannot be seen
  // cannot be removed.
  expect(listed(admin)).toEqual([SELF, marta.userId]);
}

describe("the chat's own member query is the one this file reads with", () => {
  it("the projection, the joins and the mapping are the hook's", () => {
    const hook = readFileSync(
      join(__dirname, "..", "..", "src", "presentation", "hooks", "useConversation.ts"),
      "utf8",
    );
    const flat = (text: string) => text.replace(/\s+/g, " ");
    for (const fragment of [
      "u.ghost_trail_enabled,",
      "u.profile_state,",
      "u.profile_version,",
      MEMBERS_SQL.slice(
        MEMBERS_SQL.indexOf("CASE WHEN"),
        MEMBERS_SQL.indexOf("FROM conversations c"),
      ),
      MEMBERS_SQL.slice(
        MEMBERS_SQL.indexOf("FROM conversations c"),
        MEMBERS_SQL.indexOf("WHERE c.conversation_id"),
      ),
      "ghost_trail_enabled: row.ghost_trail_enabled === 1,",
      "ghost_trail_exempt: row.ghost_trail_exempt === 1,",
      "profile_state: row.profile_state,",
      "profile_version: row.profile_version,",
    ]) {
      expect(flat(hook)).toContain(flat(fragment).trim());
    }
  });
});

describe("a Ghost Trail member whose card key this device holds", () => {
  it("with no profile held it is not listed and not offered: an unknown flag never reads as off", () => {
    expect(martaRow()).toMatchObject({ profile_state: "profile-grant-missing" });
    expect(martaRow().ghost_trail_enabled).toBe(false);
    // MUTATION: an absent profile read as "not under Ghost Trail" — a fresh device
    // lists every hidden member until their profile arrives.
    expect(listed(ordinary)).toEqual([SELF]);
    expect(mentionable()).toBe(false);
    expect(listed(admin)).toEqual([SELF, marta.userId]);
  });

  it("key held and profile applied: still absent from an ordinary member's list and from the mention picker", async () => {
    publishUnderGhostTrail(1);
    await h.db.runInTransaction(tx =>
      h.keys.storeInbound(
        { ownerUserId: marta.userId, tier: PROFILE_TIER_CARD, epoch: 1, key: cardKeyOf(marta, 1) },
        "t",
        tx,
      ),
    );
    await readProfiles([marta.userId]);
    expectHiddenThoughReadable();
  });

  it("with the member's own exception for this group it is listed and can be mentioned", async () => {
    publishUnderGhostTrail(1);
    await h.db.runInTransaction(tx =>
      h.keys.storeInbound(
        { ownerUserId: marta.userId, tier: PROFILE_TIER_CARD, epoch: 1, key: cardKeyOf(marta, 1) },
        "t",
        tx,
      ),
    );
    await readProfiles([marta.userId]);
    setException(true);
    expect(martaRow()).toMatchObject({ ghost_trail_enabled: true, ghost_trail_exempt: true });
    expect(listed(ordinary)).toEqual([SELF, marta.userId]);
    expect(mentionable()).toBe(true);
    // The exception is about this group: taken back, the member is hidden again.
    setException(false);
    expect(listed(ordinary)).toEqual([SELF]);
    expect(mentionable()).toBe(false);
  });

  it("the exception stands without a profile, and lists a placeholder", () => {
    setException(true);
    expect(listed(ordinary)).toEqual([SELF, marta.userId]);
    expect(mentionable()).toBe(true);
  });

  it("the same when the key arrived with an admission's hand-over: stored, the profile applied, still hidden", async () => {
    await h.giveRoot(1, 1);
    publishUnderGhostTrail(3);
    const stored = await h.db.runInTransaction(tx =>
      h.dist.receiveCardHandover(
        encodeProfileCardHandover({
          ownerUserId: marta.userId,
          ownerDeviceId: marta.deviceId,
          epoch: 3,
          key: cardKeyOf(marta, 3),
          versionHint: 1,
        }),
        { userId: marta.userId, deviceId: marta.deviceId },
        tx,
      ),
    );
    // The key is where a grant is: the card tier, and no more than the card.
    const held = await h.keys.getInboundFresh(marta.userId, PROFILE_TIER_CARD);
    expect(held?.epoch).toBe(3);
    expect(await h.keys.getInboundFresh(marta.userId, PROFILE_TIER_FULL)).toBeNull();
    // The hand-over asks for the profile once its transaction committed; that
    // read, run by the real reader, is what puts the name on the row.
    stored.after();
    expect(h.profileReads).toEqual([{ ids: [marta.userId], reason: "grant-stored" }]);
    await readProfiles(h.profileReads[0].ids);
    expectHiddenThoughReadable();
  });

  it("the same when the key arrived IN A MESSAGE the member wrote: its name is on what it said, and it is still hidden", async () => {
    await h.giveRoot(1, 1);
    publishUnderGhostTrail(3);
    // Marta, under Ghost Trail with no exception for this group, wrote a message:
    // it carried her card key, and the device that stored the message stores it.
    const stored = await h.db.runInTransaction(async tx => {
      await tx.execute(
        `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content,
           encryption_version, sent_at, version_id, server_seq)
         VALUES ('m-1', ?, ?, 'anc3:hello', 7, 't', ?, 1)`,
        [GROUP, marta.userId, "0".repeat(32)],
      );
      return h.dist.receiveMessageCardKey(marta.userId, { epoch: 3, key: cardKeyOf(marta, 3) }, tx);
    });
    expect(stored.stored).toBe(true);
    // The card tier and no more than the card, as for a hand-over.
    expect((await h.keys.getInboundFresh(marta.userId, PROFILE_TIER_CARD))?.epoch).toBe(3);
    expect(await h.keys.getInboundFresh(marta.userId, PROFILE_TIER_FULL)).toBeNull();
    stored.after();
    expect(h.profileReads).toEqual([{ ids: [marta.userId], reason: "grant-stored" }]);
    await readProfiles(h.profileReads[0].ids);

    // The name is on the message: its bubble is drawn from the sender's row.
    const drawn = h.db.raw
      .prepare(
        `SELECT u.display_name AS display_name, u.username AS username,
                u.profile_picture_url AS avatar
           FROM messages m JOIN users u ON u.user_id = m.sender_id
          WHERE m.message_id = 'm-1'`,
      )
      .get();
    // MUTATION: a Ghost Trail member's message carries no key — the bubble stays
    // on a placeholder until one of her phones answers.
    expect(drawn).toEqual({ display_name: "Marta K", username: "Marta", avatar: AVATAR });

    // And writing did not list her: the key puts a name on what she said, nothing more.
    // MUTATION: a member whose key arrived in a message is listed or offered — to
    // write in a group under Ghost Trail would be to leave it.
    expectHiddenThoughReadable();
  });
});
