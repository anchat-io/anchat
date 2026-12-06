/**
 * A peer's retired sender-key epoch is deleted once nothing can still need it — on real SQLite, with the real
 * repositories and the real migration.
 *
 * Before: `pruneRetiredPeerEpochs` had no caller, so every chain a device was
 * ever handed stayed on disk. Now four facts decide it, each pinned here:
 * retired (a later epoch of the same sender device held, `retired_at`), past
 * `SKIP_TTL` since the later of the retirement and its last open,
 * a full sync and an owed drain that each began after that window ended, and
 * no stored unopened row whose verdict the chain could still change.
 *
 * An extension of the first fact, not of the rule: two chains never get a later
 * epoch — the last chain of a member whose membership ENDED (the server's word,
 * at the row's seq; a tap, a re-join and a stale replay are not an end) and the
 * last chain of a device the sender's roster REVOKES. Both are dated by when
 * this device first applied the fact, and then wait out the same window, the
 * same catch-up barrier and the same unopened-row check.
 */
import { SenderKeyRepository, type SenderKeyRow } from "@/data/repositories/SenderKeyRepository";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { MessageOpenStateRepository } from "@/data/repositories/MessageOpenStateRepository";
import { RetryBarrierRepository, SELF } from "@/data/repositories/MessageRetryRepository";
import { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import { GroupDepartureOwedRepository } from "@/data/repositories/GroupDepartureOwedRepository";
import { RosterRevokedIdRepository } from "@/data/repositories/RosterRevokedIdRepository";
import { purgeUserLocally } from "@/infrastructure/sync/applyHandlers/account";
import {
  applyParticipantRemoved,
  applyParticipantsAdded,
} from "@/infrastructure/sync/applyHandlers/groupsRooms";
import {
  PEER_EPOCH_KEEP_MS,
  epochsNeededBy,
  prunePeerEpochs,
  verdictWithoutChain,
  type PrunePeerEpochsDeps,
} from "@/core/use-cases/groups/prunePeerEpochs";
import { GROUP_V2_ENCRYPTION_VERSION, encodeGroupPayload } from "@/data/crypto/v2/groupEnvelope";
import { SEALED_MESSAGE_PREFIX } from "@/data/crypto/v2/secretStore";
import { SKIP_TTL_MS } from "@/data/crypto/v2/skippedKeys";
import { count, makeTestDb, type TestDb } from "../helpers/sqlite";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";

const DAY = 24 * 60 * 60 * 1000;
const ME = { userId: "me", deviceId: "me-phone" };
const G = "g-1";
const RETIRED_AT = "2026-09-01T00:00:00.000Z";
const RETIRED_MS = Date.parse(RETIRED_AT);
/** The instant the window of a chain retired at RETIRED_AT (and quiet since) ends. */
const WINDOW_END_MS = RETIRED_MS + PEER_EPOCH_KEEP_MS;
const iso = (ms: number) => new Date(ms).toISOString();

let db: TestDb;
let keys: SenderKeyRepository;
let barrier: RetryBarrierRepository;
beforeEach(() => {
  db = makeTestDb();
  keys = new SenderKeyRepository(db as never);
  barrier = new RetryBarrierRepository(db as never);
});
afterEach(() => db.close());

const chain = (
  epoch: number,
  updatedAt: string,
  over: Partial<SenderKeyRow> = {},
): Omit<SenderKeyRow, "row_version"> => ({
  conversation_id: G,
  sender_user_id: "bob",
  sender_device_id: "bob-phone",
  epoch,
  sealed_state: `sealed-${epoch}`,
  updated_at: updatedAt,
  ...over,
});

const save = (row: Omit<SenderKeyRow, "row_version">) => keys.save(row, db.tx() as never);

const stamps = (sender = "bob", device = "bob-phone", conversation = G) =>
  db.raw
    .prepare(
      `SELECT epoch, retired_at, updated_at FROM sender_keys
        WHERE conversation_id = ? AND sender_user_id = ? AND sender_device_id = ?
        ORDER BY epoch`,
    )
    .all(conversation, sender, device) as Array<{
    epoch: number;
    retired_at: string | null;
    updated_at: string;
  }>;

const epochsHeld = (sender = "bob", device = "bob-phone", conversation = G) =>
  stamps(sender, device, conversation).map(r => r.epoch);

/** Bob's epoch 1 retired at RETIRED_AT by epoch 2. */
async function retiredPair() {
  await save(chain(1, "2026-08-25T00:00:00.000Z"));
  await save(chain(2, RETIRED_AT));
}

async function passesBegan(syncedMs: number, owedMs: number = syncedMs) {
  await barrier.note(SELF, "synced", iso(syncedMs));
  await barrier.note(SELF, "mailbox-drained", iso(owedMs));
}

function deps(over: Partial<PrunePeerEpochsDeps> = {}): PrunePeerEpochsDeps {
  return {
    db: db as never,
    senderKeys: keys,
    messages: new MessageRepository(db as never),
    barrier,
    clock: { nowMs: () => WINDOW_END_MS + DAY, measuredWithin: () => true },
    self: async () => ME,
    ...over,
  };
}

const groupPayload = (epoch: number, over: Partial<{ group: string; device: string }> = {}) =>
  encodeGroupPayload({
    context: {
      suite: CURRENT_SUITE.id,
      groupId: over.group ?? G,
      epoch,
      senderUserId: "bob",
      senderDeviceId: over.device ?? "bob-phone",
      messageNumber: 3,
    },
    ciphertext: new Uint8Array([1, 2, 3]),
    signature: new Uint8Array([4, 5, 6]),
  });

let msgSeq = 0;
async function unopened(content: string, verdict: { state: string; reason: string | null } | null) {
  msgSeq += 1;
  const messageId = `m-${msgSeq}`;
  await new MessageRepository(db as never).upsertFromSync(
    {
      message_id: messageId,
      conversation_id: G,
      sender_id: "bob",
      encrypted_content: content,
      content_type: "TEXT",
      encryption_version: GROUP_V2_ENCRYPTION_VERSION,
      sent_at: "2026-08-30T00:00:00.000Z",
      server_seq: msgSeq,
      server_timestamp: Date.parse("2026-08-30T00:00:00.000Z"),
      is_forwarded: false,
      is_edited: false,
    } as never,
    db.tx() as never,
  );
  if (verdict) {
    await new MessageOpenStateRepository(db as never).record(
      {
        messageId,
        versionId: "v1",
        state: verdict.state as never,
        reason: verdict.reason,
        detail: verdict.reason,
      },
      db.tx() as never,
    );
  }
}

describe("the window is SKIP_TTL, not a number of its own", () => {
  it("is SKIP_TTL", () => {
    // MUTATION: any other number here is a window nobody decided.
    expect(PEER_EPOCH_KEEP_MS).toBe(SKIP_TTL_MS);
  });
});

describe("retired here (migration 0160)", () => {
  it("is stamped on the epochs below a successor, by the write that lands it", async () => {
    await save(chain(1, "2026-08-25T00:00:00.000Z"));
    expect(stamps()[0].retired_at).toBeNull();
    // MUTATION: without the stamp in `save`, nothing is ever retired.
    await save(chain(2, RETIRED_AT));
    expect(stamps()).toEqual([
      { epoch: 1, retired_at: RETIRED_AT, updated_at: "2026-08-25T00:00:00.000Z" },
      { epoch: 2, retired_at: null, updated_at: RETIRED_AT },
    ]);
  });

  it("is set once: a straggler opened later moves updated_at, never the stamp", async () => {
    await retiredPair();
    await save(chain(1, "2026-09-10T00:00:00.000Z"));
    expect(stamps()[0]).toEqual({
      epoch: 1,
      retired_at: RETIRED_AT,
      updated_at: "2026-09-10T00:00:00.000Z",
    });
  });

  it("stamps an older epoch that lands after its successor (a pull bringing both)", async () => {
    await save(chain(3, "2026-09-01T00:00:00.000Z"));
    await save(chain(2, "2026-09-02T00:00:00.000Z"));
    expect(stamps()).toEqual([
      { epoch: 2, retired_at: "2026-09-02T00:00:00.000Z", updated_at: "2026-09-02T00:00:00.000Z" },
      { epoch: 3, retired_at: null, updated_at: "2026-09-01T00:00:00.000Z" },
    ]);
  });

  it("is per sender device: another device's newer epoch retires nothing of this one", async () => {
    await save(chain(1, "2026-08-25T00:00:00.000Z"));
    await save(chain(5, RETIRED_AT, { sender_device_id: "bob-tablet" }));
    await save(chain(5, RETIRED_AT, { sender_user_id: "carol", sender_device_id: "c-1" }));
    await save(chain(5, RETIRED_AT, { conversation_id: "g-2" }));
    expect(stamps()[0].retired_at).toBeNull();
  });

  it("never stamps our own chains, which rotation deletes instead", async () => {
    await keys.save(
      chain(1, "2026-08-25T00:00:00.000Z", {
        sender_user_id: ME.userId,
        sender_device_id: ME.deviceId,
      }),
      db.tx() as never,
      "absent",
    );
    await keys.save(
      chain(2, RETIRED_AT, { sender_user_id: ME.userId, sender_device_id: ME.deviceId }),
      db.tx() as never,
      "absent",
    );
    expect(stamps(ME.userId, ME.deviceId).map(r => r.retired_at)).toEqual([null, null]);
  });
});

describe("the delete holds again every fact it was judged on", () => {
  const cutoff = iso(WINDOW_END_MS - PEER_EPOCH_KEEP_MS);
  const judged = async () =>
    (await keys.listRetiredPeerChains(ME.userId, ME.deviceId, cutoff, db.tx() as never))[0];

  it("goes when it is as judged", async () => {
    await retiredPair();
    const c = await judged();
    expect(await keys.deleteRetiredPeerChain(c, ME, cutoff, db.tx() as never)).toBe(true);
    expect(epochsHeld()).toEqual([2]);
  });

  it("is not listed once it opened a message since the cutoff", async () => {
    await retiredPair();
    await save(chain(1, iso(RETIRED_MS + DAY)));
    // MUTATION: drop `updated_at <= ?` from the list.
    expect(
      await keys.listRetiredPeerChains(ME.userId, ME.deviceId, cutoff, db.tx() as never),
    ).toEqual([]);
  });

  it("not when a straggler stepped it between the judgement and the delete", async () => {
    await retiredPair();
    const c = await judged();
    await save(chain(1, "2026-08-26T00:00:00.000Z"));
    // MUTATION: without the row_version guard the chain that just opened goes.
    expect(await keys.deleteRetiredPeerChain(c, ME, cutoff, db.tx() as never)).toBe(false);
    expect(epochsHeld()).toEqual([1, 2]);
  });

  it("not when the chain opened a message since the cutoff", async () => {
    await retiredPair();
    const c = await judged();
    db.raw.prepare(`UPDATE sender_keys SET updated_at = ? WHERE epoch = 1`).run(iso(WINDOW_END_MS));
    // MUTATION: drop `updated_at <= ?` from the delete (the version guard is held apart).
    expect(await keys.deleteRetiredPeerChain(c, ME, cutoff, db.tx() as never)).toBe(false);
    expect(epochsHeld()).toEqual([1, 2]);
  });

  it("never a sender device's newest chain, whatever its stamp says", async () => {
    await save(chain(2, "2026-08-25T00:00:00.000Z"));
    db.raw.prepare(`UPDATE sender_keys SET retired_at = ?`).run(RETIRED_AT);
    const c = await judged();
    expect(c?.epoch).toBe(2);
    // MUTATION: without `EXISTS (later epoch)` the only chain of the sender goes.
    expect(await keys.deleteRetiredPeerChain(c, ME, cutoff, db.tx() as never)).toBe(false);
    expect(epochsHeld()).toEqual([2]);
  });

  it("never one of our own", async () => {
    const own = { sender_user_id: ME.userId, sender_device_id: ME.deviceId };
    await keys.save(chain(1, "2026-08-25T00:00:00.000Z", own), db.tx() as never, "absent");
    await keys.save(chain(2, RETIRED_AT, own), db.tx() as never, "absent");
    db.raw.prepare(`UPDATE sender_keys SET retired_at = ? WHERE epoch = 1`).run(RETIRED_AT);
    expect(
      await keys.listRetiredPeerChains(ME.userId, ME.deviceId, cutoff, db.tx() as never),
    ).toEqual([]);
    const forced = {
      conversation_id: G,
      epoch: 1,
      row_version: 0,
      ended_by: "superseded" as const,
      ...own,
    };
    // MUTATION: without the self exclusion in the delete, our own key goes by
    // a path that is not rotation.
    expect(await keys.deleteRetiredPeerChain(forced, ME, cutoff, db.tx() as never)).toBe(false);
    expect(epochsHeld(ME.userId, ME.deviceId)).toEqual([1, 2]);
  });
});

describe("prunePeerEpochs — when the facts hold", () => {
  it("deletes the retired epoch and keeps the newest", async () => {
    await retiredPair();
    await passesBegan(WINDOW_END_MS);
    const outcome = await prunePeerEpochs(deps());
    expect(outcome).toEqual({
      kind: "pruned",
      cutoffIso: RETIRED_AT,
      deleted: 1,
      deletedBy: { superseded: 1, "member-left": 0, "device-revoked": 0 },
      kept: [],
    });
    expect(epochsHeld()).toEqual([2]);
  });

  it("keeps an epoch still inside its window", async () => {
    await retiredPair();
    await passesBegan(WINDOW_END_MS - 1);
    // MUTATION: a window of 0 (or one counted from anything earlier) deletes it.
    await prunePeerEpochs(
      deps({ clock: { nowMs: () => WINDOW_END_MS - 1, measuredWithin: () => true } }),
    );
    expect(epochsHeld()).toEqual([1, 2]);
  });

  it("counts the window from its last open, when a straggler opened after the retirement", async () => {
    await retiredPair();
    await save(chain(1, iso(RETIRED_MS + 10 * DAY)));
    await passesBegan(WINDOW_END_MS + DAY);
    await prunePeerEpochs(deps());
    expect(epochsHeld()).toEqual([1, 2]);
    await passesBegan(WINDOW_END_MS + 10 * DAY);
    await prunePeerEpochs(
      deps({ clock: { nowMs: () => WINDOW_END_MS + 11 * DAY, measuredWithin: () => true } }),
    );
    expect(epochsHeld()).toEqual([2]);
  });

  it("waits for a full sync that began after the window ended", async () => {
    await retiredPair();
    await passesBegan(WINDOW_END_MS - 1, WINDOW_END_MS);
    // MUTATION: leave the sync's start out of the cutoff.
    await prunePeerEpochs(deps());
    expect(epochsHeld()).toEqual([1, 2]);
    await passesBegan(WINDOW_END_MS);
    await prunePeerEpochs(deps());
    expect(epochsHeld()).toEqual([2]);
  });

  it("waits for an owed drain that began after the window ended", async () => {
    await retiredPair();
    await passesBegan(WINDOW_END_MS, WINDOW_END_MS - 1);
    // MUTATION: leave the owed drain's start out of the cutoff.
    await prunePeerEpochs(deps());
    expect(epochsHeld()).toEqual([1, 2]);
  });

  it("is judged on the server's clock, never past it", async () => {
    await retiredPair();
    await passesBegan(WINDOW_END_MS + 5 * DAY);
    // The barrier facts are stamped on the phone's clock, which may run ahead.
    // MUTATION: leave the server's now out of the cutoff.
    await prunePeerEpochs(
      deps({ clock: { nowMs: () => WINDOW_END_MS - 1, measuredWithin: () => true } }),
    );
    expect(epochsHeld()).toEqual([1, 2]);
  });
});

describe("prunePeerEpochs — when it defers, it deletes nothing and says why", () => {
  beforeEach(retiredPair);

  it("without a fresh server time", async () => {
    await passesBegan(WINDOW_END_MS);
    // MUTATION: drop the freshness check.
    const outcome = await prunePeerEpochs(
      deps({ clock: { nowMs: () => WINDOW_END_MS + DAY, measuredWithin: () => false } }),
    );
    expect(outcome).toEqual({ kind: "deferred", why: "no-fresh-server-time" });
    expect(epochsHeld()).toEqual([1, 2]);
  });

  it("before any full sync finished — absent is not zero", async () => {
    await barrier.note(SELF, "mailbox-drained", iso(WINDOW_END_MS));
    expect(await prunePeerEpochs(deps())).toEqual({ kind: "deferred", why: "never-synced" });
    expect(epochsHeld()).toEqual([1, 2]);
  });

  it("before any owed drain finished", async () => {
    await barrier.note(SELF, "synced", iso(WINDOW_END_MS));
    expect(await prunePeerEpochs(deps())).toEqual({ kind: "deferred", why: "owed-never-drained" });
    expect(epochsHeld()).toEqual([1, 2]);
  });

  it("before the device is provisioned", async () => {
    await passesBegan(WINDOW_END_MS);
    expect(await prunePeerEpochs(deps({ self: async () => null }))).toEqual({
      kind: "not-provisioned",
    });
    expect(epochsHeld()).toEqual([1, 2]);
  });
});

describe("prunePeerEpochs — a stored unopened row keeps what it may still need", () => {
  beforeEach(async () => {
    await retiredPair();
    await passesBegan(WINDOW_END_MS);
  });

  it.each([
    ["no verdict yet", null],
    ["awaiting its key", { state: "awaiting-key", reason: "awaiting-key" }],
    ["awaiting its key, recorded with no reason", { state: "awaiting-key", reason: null }],
    ["judged retired before the epoch landed", { state: "unopenable", reason: "retired-epoch" }],
  ])("keeps the epoch a row names with %s", async (_label, verdict) => {
    await unopened(groupPayload(1), verdict);
    const outcome = await prunePeerEpochs(deps());
    expect(outcome).toMatchObject({
      kind: "pruned",
      deleted: 0,
      kept: [{ conversationId: G, chains: 1, why: "named-by-unopened" }],
    });
    expect(epochsHeld()).toEqual([1, 2]);
  });

  it.each([
    [
      "refused by the chain itself (a key handed past it)",
      { state: "unopenable", reason: "refused" },
    ],
    ["refused as tamper", { state: "refused", reason: "refused" }],
    ["malformed", { state: "refused", reason: "malformed" }],
  ])("deletes it when the only row naming it was %s", async (_label, verdict) => {
    await unopened(groupPayload(1), verdict);
    await prunePeerEpochs(deps());
    expect(epochsHeld()).toEqual([2]);
  });

  it("deletes it when the row names another epoch, another device or another group", async () => {
    await unopened(groupPayload(2), null);
    await unopened(groupPayload(1, { device: "bob-tablet" }), null);
    // MUTATION: drop the group check — a row delivered under another group's
    // name would pin a chain of this one.
    await unopened(groupPayload(1, { group: "g-other" }), null);
    await prunePeerEpochs(deps());
    expect(epochsHeld()).toEqual([2]);
  });

  it("deletes it beside a row whose body the server blanked", async () => {
    // MUTATION: without the blank-body skip, "" fails to parse and pins the group.
    // No verdict recorded: the one case a blank body reaches the parser.
    await unopened("", null);
    await prunePeerEpochs(deps());
    expect(epochsHeld()).toEqual([2]);
  });

  it("keeps every retired epoch of a conversation holding a row this build cannot read", async () => {
    await save(chain(1, "2026-08-25T00:00:00.000Z", { conversation_id: "g-2" }));
    await save(chain(2, RETIRED_AT, { conversation_id: "g-2" }));
    await unopened("{not a group payload", null);
    const outcome = await prunePeerEpochs(deps());
    // MUTATION: treating it as naming nothing deletes what it may name.
    expect(outcome).toMatchObject({
      deleted: 1,
      kept: [{ conversationId: G, chains: 1, why: "unreadable-unopened" }],
    });
    expect(epochsHeld()).toEqual([1, 2]);
    expect(epochsHeld("bob", "bob-phone", "g-2")).toEqual([2]);
  });

  it("deletes it once the row it named was opened", async () => {
    await unopened(groupPayload(1), { state: "awaiting-key", reason: "awaiting-key" });
    await prunePeerEpochs(deps());
    expect(epochsHeld()).toEqual([1, 2]);
    db.raw
      .prepare(`UPDATE messages SET encrypted_content = ? WHERE message_id = ?`)
      .run(`${SEALED_MESSAGE_PREFIX}opened`, `m-${msgSeq}`);
    await prunePeerEpochs(deps());
    expect(epochsHeld()).toEqual([2]);
    expect(count(db, "sender_keys")).toBe(1);
  });
});

describe("verdictWithoutChain / epochsNeededBy", () => {
  it("names only the verdicts a held chain can change", () => {
    expect(verdictWithoutChain({ state: null, reason: null })).toBe(true);
    expect(verdictWithoutChain({ state: "awaiting-key", reason: null })).toBe(true);
    expect(verdictWithoutChain({ state: "unopenable", reason: "retired-epoch" })).toBe(true);
    expect(verdictWithoutChain({ state: "unopenable", reason: "refused" })).toBe(false);
    expect(verdictWithoutChain({ state: "unopenable", reason: "unversioned" })).toBe(false);
    expect(
      verdictWithoutChain({ state: "sent-here-not-kept", reason: "sent-by-this-device" }),
    ).toBe(false);
  });

  it("reads the sender device and epoch a row names", () => {
    const needed = epochsNeededBy(
      [{ message_id: "a", encrypted_content: groupPayload(4), state: null, reason: null }],
      G,
    );
    expect(needed).toEqual(new Set(["bob|bob-phone|4"]));
  });
});

// ---------------------------------------------------------------------------
// The two chains that never get a later epoch
// ---------------------------------------------------------------------------

/** The time a removal STATES (the actor's claim): never where the window starts. */
const CLAIMED = "2020-01-01T00:00:00.000Z";
const participants = () => new ConversationParticipantRepository(db as never);
const revokedIds = () => new RosterRevokedIdRepository(db as never);

const seedMember = (user: string, seq: number | null, conversation = G) =>
  db.raw
    .prepare(
      `INSERT INTO conversation_participants
         (participant_id, conversation_id, user_id, role, acceptance_status, joined_at, server_seq)
       VALUES (?, ?, ?, 'MEMBER', 'ACCEPTED', 't', ?)`,
    )
    .run(`${conversation}:${user}`, conversation, user, seq);

/** A departure as the server announces it (participant.removed). */
const removal = (user: string, seq: number, conversation = G) =>
  db.runInTransaction(tx =>
    applyParticipantRemoved({
      participantRepo: participants(),
      departureOwed: new GroupDepartureOwedRepository(db as never),
      selfUserId: () => ME.userId,
    } as never)(
      { conversation_id: conversation, user_id: user, left_at: CLAIMED, server_seq: seq },
      tx as never,
      { seq, topic: `conversation/${conversation}` } as never,
    ),
  );

/** The return as participant-add announces it: the row as the commit wrote it. */
const readmission = (user: string, seq: number, conversation = G) =>
  db.runInTransaction(tx =>
    applyParticipantsAdded({
      participantRepo: participants(),
      userRepo: { upsertFromSync: async () => undefined },
      enqueueKeyReconcile: () => undefined,
    } as never)(
      {
        conversation_id: conversation,
        participants: [
          {
            participant_id: `${conversation}:${user}`,
            conversation_id: conversation,
            user_id: user,
            role: "MEMBER",
            acceptance_status: "ACCEPTED",
            joined_at: "t",
            left_at: null,
            invited_by: "owner",
            server_seq: seq,
          },
        ],
      },
      tx as never,
      { seq, topic: `conversation/${conversation}` } as never,
    ),
  );

/** A participant row as a snapshot delivers it. */
const syncRow = (user: string, over: Record<string, unknown> = {}) =>
  ({
    participant_id: `${G}:${user}`,
    conversation_id: G,
    user_id: user,
    role: "MEMBER",
    acceptance_status: "ACCEPTED",
    joined_at: "t",
    left_at: null,
    invited_by: null,
    requested_by: null,
    last_read_at: null,
    last_read_message_id: null,
    last_read_seq: null,
    last_seen_reaction_at: null,
    last_seen_mention_at: null,
    server_seq: null,
    join_seq: null,
    ghost_trail_exempt: null,
    ...over,
  }) as never;

const endFacts = (user: string, conversation = G) =>
  db.raw
    .prepare(
      `SELECT left_at, left_seq, left_seen_at, server_seq FROM conversation_participants
        WHERE conversation_id = ? AND user_id = ?`,
    )
    .get(conversation, user) as {
    left_at: string | null;
    left_seq: number | null;
    left_seen_at: string | null;
    server_seq: number | null;
  };

/** Date the end a member stands on as if this device had applied it at `ms`. */
const dateEnd = (ms: number, user = "bob", conversation = G) =>
  db.raw
    .prepare(
      `UPDATE conversation_participants SET left_seen_at = ?
        WHERE conversation_id = ? AND user_id = ? AND left_seq IS NOT NULL`,
    )
    .run(iso(ms), conversation, user);

const revoke = (user: string, ids: string[], atMs: number) =>
  db.runInTransaction(tx => revokedIds().addAll(user, ids, tx as never, iso(atMs)));

const cutoffOfWindowEnd = iso(WINDOW_END_MS - PEER_EPOCH_KEEP_MS);
const listed = () =>
  db.runInTransaction(tx =>
    new SenderKeyRepository(db as never).listRetiredPeerChains(
      ME.userId,
      ME.deviceId,
      cutoffOfWindowEnd,
      tx as never,
    ),
  );

describe("the end of a membership is the server's word, at the row's seq (migration 0162)", () => {
  it("is written by a removal the server announced, first seen now — not at the time it states", async () => {
    seedMember("bob", 3);
    const before = Date.now();
    await removal("bob", 10);
    const end = endFacts("bob");
    expect(end).toMatchObject({ left_at: CLAIMED, left_seq: 10, server_seq: 10 });
    expect(Date.parse(end.left_seen_at as string)).toBeGreaterThanOrEqual(before - 1000);
  });

  it("is not written by a tap, which writes left_at and no seq", async () => {
    seedMember("bob", 3);
    await db.runInTransaction(tx => participants().markLeftLocal(G, "bob", CLAIMED, tx as never));
    // MUTATION: stamp left_seq / left_seen_at whatever the seq.
    expect(endFacts("bob")).toEqual({
      left_at: CLAIMED,
      left_seq: null,
      left_seen_at: null,
      server_seq: 3,
    });
  });

  it("is not written by a replay older than the row", async () => {
    seedMember("bob", 12);
    await removal("bob", 10);
    expect(endFacts("bob")).toEqual({
      left_at: null,
      left_seq: null,
      left_seen_at: null,
      server_seq: 12,
    });
  });

  it("is cleared by a re-join: the row's last word is no longer an end", async () => {
    seedMember("bob", 3);
    await removal("bob", 10);
    await readmission("bob", 12);
    // MUTATION: leave left_seq / left_seen_at alone on a newer open state.
    expect(endFacts("bob")).toEqual({
      left_at: null,
      left_seq: null,
      left_seen_at: null,
      server_seq: 12,
    });
  });

  it("keeps the time it was first applied across copies of the same end, and takes a new one for a newer end", async () => {
    seedMember("bob", 3);
    await removal("bob", 10);
    dateEnd(RETIRED_MS);
    // The same end again, from a snapshot and from a second delivery.
    await removal("bob", 10);
    await db.runInTransaction(tx =>
      participants().upsertFromSync(
        syncRow("bob", { left_at: CLAIMED, server_seq: 10 }),
        tx as never,
      ),
    );
    // MUTATION: re-stamp on an equal seq.
    expect(endFacts("bob").left_seen_at).toBe(RETIRED_AT);
    // A later end (a return, then another departure) is a new end.
    await db.runInTransaction(tx =>
      participants().upsertFromSync(
        syncRow("bob", { left_at: CLAIMED, server_seq: 15 }),
        tx as never,
      ),
    );
    const end = endFacts("bob");
    expect(end.left_seq).toBe(15);
    expect(end.left_seen_at).not.toBe(RETIRED_AT);
  });

  it("is written by a snapshot row that is an end, and by none that carries no seq", async () => {
    await db.runInTransaction(async tx => {
      await participants().upsertFromSync(
        syncRow("bob", { left_at: CLAIMED, server_seq: 7 }),
        tx as never,
      );
      await participants().upsertFromSync(
        syncRow("carol", { left_at: CLAIMED, server_seq: null }),
        tx as never,
      );
    });
    expect(endFacts("bob")).toMatchObject({ left_seq: 7, server_seq: 7 });
    expect(endFacts("bob").left_seen_at).not.toBeNull();
    // MUTATION: a seq-less copy states an end.
    expect(endFacts("carol")).toMatchObject({
      left_at: CLAIMED,
      left_seq: null,
      left_seen_at: null,
    });
  });

  it("is copied from the server's row by the compensation for a refused request, and cleared by one that is not an end", async () => {
    const server = (over: Record<string, unknown>) => ({
      participant_id: `${G}:bob`,
      conversation_id: G,
      user_id: "bob",
      role: "MEMBER" as const,
      acceptance_status: "ACCEPTED" as const,
      joined_at: "t",
      left_at: null,
      invited_by: null,
      requested_by: null,
      ghost_trail_exempt: 0,
      server_seq: 9,
      ...over,
    });
    const reconcile = (row: ReturnType<typeof server>) =>
      db.runInTransaction(tx => participants().reconcileFromServer(row, tx as never));
    await reconcile(server({ left_at: CLAIMED }));
    expect(endFacts("bob")).toMatchObject({ left_seq: 9, server_seq: 9 });
    dateEnd(RETIRED_MS);
    await reconcile(server({ left_at: CLAIMED }));
    expect(endFacts("bob").left_seen_at).toBe(RETIRED_AT);
    // The tap this device made was refused: the server's row has him in.
    await reconcile(server({ left_at: null }));
    // MUTATION: leave the end on a row the server says is open.
    expect(endFacts("bob")).toEqual({
      left_at: null,
      left_seq: null,
      left_seen_at: null,
      server_seq: 9,
    });
  });

  it("is dropped by a local write over the row (a re-add)", async () => {
    seedMember("bob", 3);
    await removal("bob", 10);
    await db.runInTransaction(tx =>
      participants().insertLocal(
        {
          participant_id: `${G}:bob`,
          conversation_id: G,
          user_id: "bob",
          role: "MEMBER",
          acceptance_status: "ACCEPTED",
          joined_at: "t",
          left_at: null,
          invited_by: "me",
          requested_by: null,
        },
        tx as never,
      ),
    );
    // MUTATION: leave the end when a local write reopens the row.
    expect(endFacts("bob")).toEqual({
      left_at: null,
      left_seq: null,
      left_seen_at: null,
      server_seq: 10,
    });
  });
});

describe("prunePeerEpochs — the last chain of a member who left", () => {
  /** Bob's one chain; his removal announced and first applied here at RETIRED_AT. */
  async function bobLeft(caughtUp = true) {
    await save(chain(1, "2026-08-25T00:00:00.000Z"));
    seedMember("bob", 3);
    await removal("bob", 10);
    dateEnd(RETIRED_MS);
    if (caughtUp) await passesBegan(WINDOW_END_MS);
  }

  it("deletes the chain no later epoch will ever retire — every device of his, in that group only", async () => {
    await bobLeft();
    await save(chain(1, "2026-08-25T00:00:00.000Z", { sender_device_id: "bob-tablet" }));
    await save(chain(1, "2026-08-25T00:00:00.000Z", { sender_user_id: "carol" }));
    seedMember("carol", 3);
    await save(chain(1, "2026-08-25T00:00:00.000Z", { conversation_id: "g-2" }));
    seedMember("bob", 3, "g-2");
    const outcome = await prunePeerEpochs(deps());
    expect(outcome).toEqual({
      kind: "pruned",
      cutoffIso: RETIRED_AT,
      deleted: 2,
      deletedBy: { superseded: 0, "member-left": 2, "device-revoked": 0 },
      kept: [],
    });
    expect(epochsHeld()).toEqual([]);
    expect(epochsHeld("bob", "bob-tablet")).toEqual([]);
    // MUTATION: judge the member by user alone, across conversations.
    expect(epochsHeld("bob", "bob-phone", "g-2")).toEqual([1]);
    expect(epochsHeld("carol", "bob-phone")).toEqual([1]);
  });

  it("deletes the newest epoch too — an earlier one of his is deleted by the first rule", async () => {
    await bobLeft();
    await save(chain(2, "2026-08-26T00:00:00.000Z"));
    db.raw.prepare(`UPDATE sender_keys SET retired_at = ? WHERE epoch = 1`).run(RETIRED_AT);
    expect(await prunePeerEpochs(deps())).toMatchObject({
      deleted: 2,
      deletedBy: { superseded: 1, "member-left": 1, "device-revoked": 0 },
    });
    expect(epochsHeld()).toEqual([]);
  });

  it("counts the window from when this device applied the end, not from the time the removal states", async () => {
    await save(chain(1, "2026-08-25T00:00:00.000Z"));
    seedMember("bob", 3);
    await removal("bob", 10);
    await passesBegan(WINDOW_END_MS);
    // Applied just now; the removal's own time is years back. MUTATION: count
    // from `left_at` (the actor's claim) and it goes at once.
    await prunePeerEpochs(deps());
    expect(epochsHeld()).toEqual([1]);
    dateEnd(RETIRED_MS + 1);
    await prunePeerEpochs(deps());
    expect(epochsHeld()).toEqual([1]);
    dateEnd(RETIRED_MS);
    await prunePeerEpochs(deps());
    expect(epochsHeld()).toEqual([]);
  });

  it("counts the window from the chain's last open when that is later", async () => {
    await bobLeft();
    await save(chain(1, iso(RETIRED_MS + 10 * DAY)));
    await prunePeerEpochs(deps());
    expect(epochsHeld()).toEqual([1]);
  });

  it("waits for a full sync that began after the window ended", async () => {
    await bobLeft(false);
    await passesBegan(WINDOW_END_MS - 1, WINDOW_END_MS);
    // MUTATION: the member-left candidates ignore the sync's start.
    await prunePeerEpochs(deps());
    expect(epochsHeld()).toEqual([1]);
    await barrier.note(SELF, "synced", iso(WINDOW_END_MS));
    await prunePeerEpochs(deps());
    expect(epochsHeld()).toEqual([]);
  });

  it("waits for an owed drain that began after the window ended", async () => {
    await bobLeft(false);
    await passesBegan(WINDOW_END_MS, WINDOW_END_MS - 1);
    // MUTATION: the member-left candidates ignore the owed drain's start.
    await prunePeerEpochs(deps());
    expect(epochsHeld()).toEqual([1]);
    await barrier.note(SELF, "mailbox-drained", iso(WINDOW_END_MS));
    await prunePeerEpochs(deps());
    expect(epochsHeld()).toEqual([]);
  });

  it("is judged on the server's clock, never past it", async () => {
    await bobLeft(false);
    await passesBegan(WINDOW_END_MS + 5 * DAY);
    await prunePeerEpochs(
      deps({ clock: { nowMs: () => WINDOW_END_MS - 1, measuredWithin: () => true } }),
    );
    expect(epochsHeld()).toEqual([1]);
  });

  it("keeps it when the end was only a tap — whatever time left_at holds", async () => {
    await save(chain(1, "2026-08-25T00:00:00.000Z"));
    seedMember("bob", 3);
    await db.runInTransaction(tx => participants().markLeftLocal(G, "bob", CLAIMED, tx as never));
    await passesBegan(WINDOW_END_MS + 30 * DAY);
    await prunePeerEpochs(
      deps({ clock: { nowMs: () => WINDOW_END_MS + 60 * DAY, measuredWithin: () => true } }),
    );
    expect(epochsHeld()).toEqual([1]);
  });

  it("keeps it after a re-join; the epoch the return brings retires it by the first rule", async () => {
    await bobLeft();
    await readmission("bob", 12);
    await prunePeerEpochs(deps());
    // MUTATION: a standing end is read without checking the row is still closed.
    expect(epochsHeld()).toEqual([1]);
    // The return rotated his chain: epoch 2 lands two days into the window.
    await save(chain(2, iso(RETIRED_MS + 2 * DAY)));
    await prunePeerEpochs(deps());
    expect(epochsHeld()).toEqual([1, 2]);
    await passesBegan(WINDOW_END_MS + 2 * DAY);
    const outcome = await prunePeerEpochs(
      deps({ clock: { nowMs: () => WINDOW_END_MS + 3 * DAY, measuredWithin: () => true } }),
    );
    expect(outcome).toMatchObject({
      deleted: 1,
      deletedBy: { superseded: 1, "member-left": 0, "device-revoked": 0 },
    });
    expect(epochsHeld()).toEqual([2]);
  });

  it("is not made an end again by a replay of the removal after the return", async () => {
    await bobLeft();
    await readmission("bob", 12);
    await removal("bob", 10);
    await prunePeerEpochs(deps());
    expect(endFacts("bob").left_at).toBeNull();
    expect(epochsHeld()).toEqual([1]);
  });

  it("is not made an end by a local re-add and a tap over a standing old end", async () => {
    await bobLeft();
    await db.runInTransaction(async tx => {
      await participants().insertLocal(
        {
          participant_id: `${G}:bob`,
          conversation_id: G,
          user_id: "bob",
          role: "MEMBER",
          acceptance_status: "ACCEPTED",
          joined_at: "t",
          left_at: null,
          invited_by: "me",
          requested_by: null,
        },
        tx as never,
      );
      await participants().markLeftLocal(G, "bob", CLAIMED, tx as never);
    });
    // The row reads closed at the seq the OLD end stood on. MUTATION: do not
    // drop the end when a local write reopens the row.
    expect(endFacts("bob")).toMatchObject({ left_seq: null, server_seq: 10 });
    await prunePeerEpochs(deps());
    expect(epochsHeld()).toEqual([1]);
  });

  it("is not an end once the row has moved past it, though it still reads closed", async () => {
    await bobLeft();
    await db.runInTransaction(tx =>
      participants().updateRoleFromSync(G, "bob", "ADMIN", 12, true, tx as never),
    );
    expect(endFacts("bob")).toMatchObject({ left_seq: 10, server_seq: 12 });
    expect(endFacts("bob").left_at).not.toBeNull();
    // MUTATION: drop `left_seq = server_seq` from the end.
    await prunePeerEpochs(deps());
    expect(epochsHeld()).toEqual([1]);
  });

  it("is not an end when a writer reopened the row and left the fact behind", async () => {
    await bobLeft();
    db.raw
      .prepare(`UPDATE conversation_participants SET left_at = NULL WHERE user_id = 'bob'`)
      .run();
    expect(endFacts("bob")).toMatchObject({ left_at: null, left_seq: 10, server_seq: 10 });
    // MUTATION: drop `left_at IS NOT NULL` from the end.
    await prunePeerEpochs(deps());
    expect(epochsHeld()).toEqual([1]);
  });

  it("is never our own user's: our membership is the erase's, our other devices the roster's", async () => {
    await save(
      chain(1, "2026-08-25T00:00:00.000Z", {
        sender_user_id: ME.userId,
        sender_device_id: "me-tablet",
      }),
    );
    seedMember(ME.userId, 3);
    await db.runInTransaction(tx =>
      participants().markLeftLocal(G, ME.userId, CLAIMED, tx as never, 10),
    );
    dateEnd(RETIRED_MS, ME.userId);
    await passesBegan(WINDOW_END_MS);
    // MUTATION: drop the exclusion of our own user.
    await prunePeerEpochs(deps());
    expect(epochsHeld(ME.userId, "me-tablet")).toEqual([1]);
  });

  it("keeps it while a stored unopened row names it, and says so", async () => {
    await bobLeft();
    await unopened(groupPayload(1), { state: "awaiting-key", reason: "awaiting-key" });
    const outcome = await prunePeerEpochs(deps());
    expect(outcome).toMatchObject({
      deleted: 0,
      kept: [{ conversationId: G, chains: 1, why: "named-by-unopened" }],
    });
    expect(epochsHeld()).toEqual([1]);
  });

  it("deletes nothing before the device is provisioned or has caught up, and says why", async () => {
    await save(chain(1, "2026-08-25T00:00:00.000Z"));
    seedMember("bob", 3);
    await removal("bob", 10);
    dateEnd(RETIRED_MS);
    expect(await prunePeerEpochs(deps())).toEqual({ kind: "deferred", why: "never-synced" });
    await barrier.note(SELF, "synced", iso(WINDOW_END_MS));
    expect(await prunePeerEpochs(deps())).toEqual({ kind: "deferred", why: "owed-never-drained" });
    expect(epochsHeld()).toEqual([1]);
  });

  it("holds the end again at the delete: a return between the judgement and the delete keeps the chain", async () => {
    await bobLeft();
    const [c] = await listed();
    expect(c).toMatchObject({ epoch: 1, ended_by: "member-left" });
    await readmission("bob", 12);
    // MUTATION: the delete does not hold the end again.
    expect(
      await new SenderKeyRepository(db as never).deleteRetiredPeerChain(
        c,
        ME,
        cutoffOfWindowEnd,
        db.tx() as never,
      ),
    ).toBe(false);
    expect(epochsHeld()).toEqual([1]);
  });
});

describe("prunePeerEpochs — the last chain of a device the sender's roster revokes", () => {
  beforeEach(async () => {
    await save(chain(1, "2026-08-25T00:00:00.000Z"));
    await passesBegan(WINDOW_END_MS);
  });

  it("deletes that device's chain, and no other device's, and no other user's of the same device id", async () => {
    await save(chain(1, "2026-08-25T00:00:00.000Z", { sender_device_id: "bob-tablet" }));
    await save(chain(1, "2026-08-25T00:00:00.000Z", { sender_user_id: "carol" }));
    await revoke("bob", ["bob-phone"], RETIRED_MS);
    const outcome = await prunePeerEpochs(deps());
    expect(outcome).toEqual({
      kind: "pruned",
      cutoffIso: RETIRED_AT,
      deleted: 1,
      deletedBy: { superseded: 0, "member-left": 0, "device-revoked": 1 },
      kept: [],
    });
    expect(epochsHeld()).toEqual([]);
    // MUTATION: match the revoked id on the device alone.
    expect(epochsHeld("carol", "bob-phone")).toEqual([1]);
    expect(epochsHeld("bob", "bob-tablet")).toEqual([1]);
  });

  it("keeps a device the roster does not revoke", async () => {
    await prunePeerEpochs(deps());
    expect(epochsHeld()).toEqual([1]);
  });

  it("counts the window from when the revocation was first accepted here, which is set once", async () => {
    await revoke("bob", ["bob-phone"], RETIRED_MS + 1);
    await prunePeerEpochs(deps());
    expect(epochsHeld()).toEqual([1]);
    await revoke("bob", ["bob-phone"], RETIRED_MS);
    // The earlier time is a later LOOK at the same fact, not an earlier one.
    await prunePeerEpochs(deps());
    expect(epochsHeld()).toEqual([1]);
    db.raw.prepare(`UPDATE roster_revoked_ids SET revoked_seen_at = ?`).run(RETIRED_AT);
    await revoke("bob", ["bob-phone"], RETIRED_MS + 20 * DAY);
    // MUTATION: re-stamp on every accepted link.
    await prunePeerEpochs(deps());
    expect(epochsHeld()).toEqual([]);
  });

  it("keeps a revoked id this device has no time for, until a link dates it", async () => {
    await db.runInTransaction(tx =>
      revokedIds().recordDepartures(
        "bob",
        [{ deviceId: "bob-phone", kind: "removed", keysHash: new Uint8Array(32).fill(1) }],
        tx as never,
      ),
    );
    // MUTATION: read an undated id as long ago.
    await prunePeerEpochs(deps());
    expect(epochsHeld()).toEqual([1]);
    await revoke("bob", ["bob-phone"], RETIRED_MS);
    await prunePeerEpochs(deps());
    expect(epochsHeld()).toEqual([]);
  });

  it("waits for the window, the sync and the drain", async () => {
    await revoke("bob", ["bob-phone"], RETIRED_MS + 1);
    await prunePeerEpochs(deps());
    expect(epochsHeld()).toEqual([1]);
    await revoke("bob", ["bob-tablet"], RETIRED_MS);
    await passesBegan(WINDOW_END_MS - 1);
    await prunePeerEpochs(deps());
    expect(epochsHeld()).toEqual([1]);
  });

  it("takes one of our other devices the roster revoked, never this device", async () => {
    await save(
      chain(1, "2026-08-25T00:00:00.000Z", {
        sender_user_id: ME.userId,
        sender_device_id: "me-tablet",
      }),
    );
    await keys.save(
      chain(1, "2026-08-25T00:00:00.000Z", {
        sender_user_id: ME.userId,
        sender_device_id: ME.deviceId,
      }),
      db.tx() as never,
      "absent",
    );
    await revoke(ME.userId, ["me-tablet", ME.deviceId], RETIRED_MS);
    await prunePeerEpochs(deps());
    expect(epochsHeld(ME.userId, "me-tablet")).toEqual([]);
    // MUTATION: drop the exclusion of our own device.
    expect(epochsHeld(ME.userId, ME.deviceId)).toEqual([1]);
  });

  it("keeps it while a stored unopened row names it", async () => {
    await revoke("bob", ["bob-phone"], RETIRED_MS);
    await unopened(groupPayload(1), null);
    const outcome = await prunePeerEpochs(deps());
    expect(outcome).toMatchObject({
      deleted: 0,
      kept: [{ conversationId: G, chains: 1, why: "named-by-unopened" }],
    });
    expect(epochsHeld()).toEqual([1]);
  });

  it("holds the revocation again at the delete", async () => {
    // Not revoked, judged by hand: the statement must not take a chain on the
    // strength of the judgement alone. MUTATION: drop the revoked clause.
    const forced = {
      conversation_id: G,
      sender_user_id: "bob",
      sender_device_id: "bob-phone",
      epoch: 1,
      row_version: 0,
      ended_by: "device-revoked" as const,
    };
    expect(
      await new SenderKeyRepository(db as never).deleteRetiredPeerChain(
        forced,
        ME,
        cutoffOfWindowEnd,
        db.tx() as never,
      ),
    ).toBe(false);
    expect(epochsHeld()).toEqual([1]);
  });
});

describe("prunePeerEpochs — one prune for the three ends", () => {
  it("counts each chain by the fact that listed it", async () => {
    // A: a superseded epoch.  B: a member who left.  C: a revoked device.
    await save(chain(1, "2026-08-25T00:00:00.000Z"));
    await save(chain(2, RETIRED_AT));
    await save(chain(1, "2026-08-25T00:00:00.000Z", { sender_user_id: "dave" }));
    seedMember("dave", 3);
    await removal("dave", 10);
    dateEnd(RETIRED_MS, "dave");
    await save(
      chain(1, "2026-08-25T00:00:00.000Z", { sender_user_id: "erin", sender_device_id: "e-1" }),
    );
    seedMember("erin", 3);
    await revoke("erin", ["e-1"], RETIRED_MS);
    await passesBegan(WINDOW_END_MS);
    const outcome = await prunePeerEpochs(deps());
    expect(outcome).toMatchObject({
      deleted: 3,
      deletedBy: { superseded: 1, "member-left": 1, "device-revoked": 1 },
    });
    expect(epochsHeld()).toEqual([2]);
    expect(count(db, "sender_keys")).toBe(1);
  });
});

describe("a vanished account's chains go with it, at once", () => {
  const purgeBob = () =>
    db.runInTransaction(tx =>
      purgeUserLocally("bob", "2026-10-31T00:00:00.000Z", tx as never, ME.userId),
    );

  it("deletes every chain of the account — every epoch, device and conversation — and nobody else's", async () => {
    await save(chain(1, "2026-10-30T00:00:00.000Z"));
    await save(chain(2, "2026-10-30T00:00:00.000Z"));
    await save(chain(1, "2026-10-30T00:00:00.000Z", { sender_device_id: "bob-tablet" }));
    await save(chain(1, "2026-10-30T00:00:00.000Z", { conversation_id: "g-2" }));
    await save(chain(1, "2026-10-30T00:00:00.000Z", { sender_user_id: "carol" }));
    await purgeBob();
    // MUTATION: leave `DELETE FROM sender_keys` out of the purge. No window, no
    // barrier: inside the window of a chain that merely went quiet.
    expect(epochsHeld()).toEqual([]);
    expect(epochsHeld("bob", "bob-tablet")).toEqual([]);
    expect(epochsHeld("bob", "bob-phone", "g-2")).toEqual([]);
    expect(epochsHeld("carol", "bob-phone")).toEqual([1]);
  });

  it("is idempotent: the boot replay of the same purge finds nothing and fails nothing", async () => {
    await save(chain(1, "2026-10-30T00:00:00.000Z"));
    await purgeBob();
    await purgeBob();
    expect(epochsHeld()).toEqual([]);
  });

  it("is not undone by a chain handed over after it — the tombstone stops the writer", async () => {
    await purgeBob();
    // A distribution still in the mailbox, accepted after the purge.
    // MUTATION: drop the tombstone check from `SenderKeyRepository.save`.
    await save(chain(1, "2026-10-31T01:00:00.000Z"));
    expect(epochsHeld()).toEqual([]);
    await save(chain(1, "2026-10-31T01:00:00.000Z", { sender_user_id: "carol" }));
    expect(epochsHeld("carol", "bob-phone")).toEqual([1]);
  });
});
