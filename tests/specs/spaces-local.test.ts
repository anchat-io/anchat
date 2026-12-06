/**
 * A Space's local copy, through the real apply handlers, the real repositories
 * and real SQLite.
 *
 * The LIVE badge, the people in a Space and the raised hands are read from
 * these rows and nowhere else, so what has to hold is exactly what the server
 * said — in whatever order the events and this device's own answers land:
 *
 *   - the same join applied twice (the event, then the device's own answer)
 *     cannot undo a leave between them;
 *   - a removed user is never seated again on this device, by a late event or
 *     by a join answer read before the removal;
 *   - a join answer's list fills in only what is older than it;
 *   - the end closes every seat and the history row, and tells the call.
 */
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { SpaceRepository, isSpaceLive } from "@/data/repositories/SpaceRepository";
import { CallHistoryRepository } from "@/data/repositories/PendingTxCallHistoryRepositories";
import {
  applySpaceStarted,
  applySpaceEnded,
  applySpaceParticipantJoined,
  applySpaceParticipantLeft,
  applySpaceHand,
  applySpaceMuted,
  applySpaceVideoMuted,
  applySpaceKicked,
  applySpaceStage,
  type SpaceIntent,
} from "@/infrastructure/sync/applyHandlers/spaces";
import type { ApplyHandler } from "@/infrastructure/sync/SyncEngine";
import { joinSpace } from "@/core/use-cases/spaces";

const CONV = "group-1";
const SPACE = "sp-1";
const started = {
  space_id: SPACE,
  conversation_id: CONV,
  host_user_id: "alice",
  host_tier: "PREMIUM",
  max_participants: 4,
  started_at: "2026-10-01T10:00:00.000Z",
  ends_at: "2026-10-01T11:00:00.000Z",
  ended_at: null,
};

let f: LocalDbFixture;
let spaces: SpaceRepository;
let intents: SpaceIntent[];
let deps: Parameters<typeof applySpaceStarted>[0];

beforeEach(async () => {
  f = await makeLocalDb();
  spaces = new SpaceRepository(f.db as never);
  intents = [];
  deps = {
    spaceRepo: spaces,
    callHistoryRepo: new CallHistoryRepository(f.db as never),
    selfUserId: () => "carol",
    noteSpaceIntent: i => intents.push(i),
  };
});
afterEach(() => f.close());

// Every space.* event comes from the account's own feed; this device is carol.
const FEED = { topic: "user/carol/feed" } as never;
const apply = (h: ApplyHandler, data: Record<string, unknown>, event = FEED) =>
  f.db.runInTransaction(tx => h(data, tx, event));

const join = (user: string, seat: string, at: string) =>
  apply(applySpaceParticipantJoined(deps), {
    space_id: SPACE,
    conversation_id: CONV,
    user_id: user,
    seat_key: seat,
    joined_at: at,
  });
const leave = (user: string, seat: string, at: string) =>
  apply(applySpaceParticipantLeft(deps), {
    space_id: SPACE,
    conversation_id: CONV,
    user_id: user,
    seat_key: seat,
    left_at: at,
    reason: "LEFT",
  });
const people = async () => (await spaces.listPeople(SPACE)).map(p => p.user_id);

it("a started Space is live, announced after the commit, and in no history but a joiner's", async () => {
  const heard: string[] = [];
  f.emitter.on(`spaces_changed:${CONV}`, () =>
    heard.push(f.executed.includes("COMMIT") ? "after" : "before"),
  );
  await apply(applySpaceStarted(deps), started);

  const row = await spaces.findOpenByConversation(CONV);
  expect(row?.space_id).toBe(SPACE);
  expect(isSpaceLive(row!, "2026-10-01T10:30:00.000Z")).toBe(true);
  // Past its limit it is over, before any `space.ended` arrives.
  expect(isSpaceLive(row!, "2026-10-01T11:00:00.001Z")).toBe(false);
  // The call history is local to the device the call was on, so a
  // Space this device never joined is in none of its history.
  const history = f.raw.prepare("SELECT call_type, status FROM call_history").all();
  expect(history).toEqual([]);
  await new Promise(r => setImmediate(r));
  expect(heard.length).toBeGreaterThan(0);
  expect(heard.every(h => h === "after")).toBe(true);
});

it("counts people, not devices, in the order they came in", async () => {
  await apply(applySpaceStarted(deps), started);
  await join("bob", "b1", "2026-10-01T10:01:00.000Z");
  await join("alice", "a1", "2026-10-01T10:00:30.000Z");
  await join("bob", "b2", "2026-10-01T10:02:00.000Z");
  expect(await people()).toEqual(["alice", "bob"]);
});

it("the same join applied twice cannot undo a leave between them", async () => {
  await join("bob", "b1", "2026-10-01T10:01:00.000Z");
  await leave("bob", "b1", "2026-10-01T10:05:00.000Z");
  // The join answer for the same join lands late.
  await join("bob", "b1", "2026-10-01T10:01:00.000Z");
  expect(await people()).toEqual([]);
  // A newer join takes the seat back.
  await join("bob", "b1", "2026-10-01T10:06:00.000Z");
  expect(await people()).toEqual(["bob"]);
});

it("a removed user is never seated again here — not by a late event, not by a stale list", async () => {
  await join("dan", "d1", "2026-10-01T10:01:00.000Z");
  await apply(applySpaceKicked(deps), {
    space_id: SPACE,
    conversation_id: CONV,
    target_user_id: "dan",
    by_user_id: "alice",
    kicked_at: "2026-10-01T10:03:00.000Z",
  });
  expect(await people()).toEqual([]);
  expect(await spaces.wasKicked(SPACE, "dan")).toBe(true);

  await join("dan", "d2", "2026-10-01T10:04:00.000Z");
  await f.db.runInTransaction(tx =>
    spaces.replaceHeldSeats(
      CONV,
      SPACE,
      [
        {
          seat_key: "d1",
          user_id: "dan",
          joined_at: "2026-10-01T10:01:00.000Z",
          hand_raised_at: null,
          hand_changed_at: null,
          on_stage_at: null,
          stage_changed_at: null,
        },
      ],
      "2026-10-01T10:02:00.000Z",
      tx,
    ),
  );
  expect(await people()).toEqual([]);
  // Someone else's removal is not this device's call to act on.
  expect(intents).toEqual([]);
});

it("a join answer fills in only what is older than it", async () => {
  await join("bob", "b1", "2026-10-01T10:01:00.000Z");
  await leave("bob", "b1", "2026-10-01T10:04:00.000Z"); // left after the list was read
  await join("erin", "e1", "2026-10-01T10:05:00.000Z"); // joined after it
  await join("zed", "z1", "2026-10-01T10:00:10.000Z"); // left before it, missed here

  await f.db.runInTransaction(tx =>
    spaces.replaceHeldSeats(
      CONV,
      SPACE,
      [
        {
          seat_key: "b1",
          user_id: "bob",
          joined_at: "2026-10-01T10:01:00.000Z",
          hand_raised_at: null,
          hand_changed_at: null,
          on_stage_at: null,
          stage_changed_at: null,
        },
        {
          seat_key: "c1",
          user_id: "carol",
          joined_at: "2026-10-01T10:02:00.000Z",
          hand_raised_at: "2026-10-01T10:02:30.000Z",
          hand_changed_at: "2026-10-01T10:02:30.000Z",
          on_stage_at: null,
          stage_changed_at: null,
        },
      ],
      "2026-10-01T10:03:00.000Z",
      tx,
    ),
  );
  expect(await people()).toEqual(["carol", "erin"]);
  const [carol] = (await spaces.listPeople(SPACE)).filter(p => p.user_id === "carol");
  expect(carol.hand_raised_at).toBe("2026-10-01T10:02:30.000Z");
});

it("hands and mutes land on the right seat, and a mute of this user tells the call", async () => {
  await join("carol", "c1", "2026-10-01T10:01:00.000Z");
  await apply(applySpaceHand(deps), {
    space_id: SPACE,
    conversation_id: CONV,
    user_id: "carol",
    seat_key: "c1",
    hand_raised_at: "2026-10-01T10:02:00.000Z",
    hand_changed_at: "2026-10-01T10:02:00.000Z",
  });
  expect((await spaces.listPeople(SPACE))[0].hand_raised_at).toBe("2026-10-01T10:02:00.000Z");
  await apply(applySpaceHand(deps), {
    space_id: SPACE,
    conversation_id: CONV,
    user_id: "carol",
    seat_key: "c1",
    hand_raised_at: null,
    hand_changed_at: "2026-10-01T10:02:10.000Z",
  });
  expect((await spaces.listPeople(SPACE))[0].hand_raised_at).toBeNull();

  // A join answer read before that lowering lands after it: the hand stays down.
  await f.db.runInTransaction(tx =>
    spaces.replaceHeldSeats(
      CONV,
      SPACE,
      [
        {
          seat_key: "c1",
          user_id: "carol",
          joined_at: "2026-10-01T10:01:00.000Z",
          hand_raised_at: "2026-10-01T10:02:00.000Z",
          hand_changed_at: "2026-10-01T10:02:00.000Z",
          on_stage_at: null,
          stage_changed_at: null,
        },
      ],
      "2026-10-01T10:02:05.000Z",
      tx,
    ),
  );
  expect((await spaces.listPeople(SPACE))[0].hand_raised_at).toBeNull();

  const mute = (muted: boolean, changedAt: string) =>
    apply(applySpaceMuted(deps), {
      space_id: SPACE,
      conversation_id: CONV,
      target_user_id: "carol",
      by_user_id: "alice",
      muted,
      changed_at: changedAt,
    });
  await mute(true, "2026-10-01T10:03:00.000Z");
  expect(await spaces.listMuted(SPACE)).toEqual(["carol"]);
  expect(intents).toEqual([{ kind: "muted", spaceId: SPACE, byUserId: "alice" }]);

  // Heard again, nothing new: no second notice, no second close.
  await mute(true, "2026-10-01T10:03:00.000Z");
  // An older decision landing after — the unmute that came first.
  await mute(false, "2026-10-01T10:02:30.000Z");
  // MUTATION: last writer wins by arrival — the replayed older unmute lifts a
  // mute a moderator made after it.
  expect(await spaces.listMuted(SPACE)).toEqual(["carol"]);
  expect(intents).toHaveLength(1);

  await mute(false, "2026-10-01T10:04:00.000Z");
  expect(await spaces.listMuted(SPACE)).toEqual([]);
  expect(intents[1]).toEqual({ kind: "unmuted", spaceId: SPACE, byUserId: "alice" });
});

it("a mute holds across leaving and joining again, until a moderator lifts it", async () => {
  await apply(applySpaceStarted(deps), started);
  await join("carol", "c1", "2026-10-01T10:01:00.000Z");
  await apply(applySpaceMuted(deps), {
    space_id: SPACE,
    conversation_id: CONV,
    target_user_id: "carol",
    by_user_id: "alice",
    muted: true,
    changed_at: "2026-10-01T10:02:00.000Z",
  });
  await apply(applySpaceParticipantLeft(deps), {
    space_id: SPACE,
    conversation_id: CONV,
    user_id: "carol",
    seat_key: "c1",
    left_at: "2026-10-01T10:03:00.000Z",
  });
  await join("carol", "c2", "2026-10-01T10:04:00.000Z");
  // MUTATION: the mute held on the seat again — leaving and coming back
  // shows a muted person free to talk (the SFU still does not forward them).
  expect(await spaces.listMuted(SPACE)).toEqual(["carol"]);
});

it("the end closes every seat and this device's own history row, and tells the call", async () => {
  await apply(applySpaceStarted(deps), started);
  // This device's own row, written by its join (the use case), from 10:00.
  f.raw
    .prepare(
      `INSERT INTO call_history (call_id, conversation_id, call_type, initiator_user_id,
         participants, started_at, status)
       VALUES (?, ?, 'SPACE', 'alice', '["alice"]', '2026-10-01T10:00:00.000Z', 'ACTIVE')`,
    )
    .run(SPACE, CONV);
  await join("alice", "a1", "2026-10-01T10:00:30.000Z");
  await join("bob", "b1", "2026-10-01T10:01:00.000Z");
  await apply(applySpaceEnded(deps), {
    ...started,
    ended_at: "2026-10-01T11:00:00.000Z",
    end_reason: "TIME_LIMIT",
  });

  expect(await spaces.findOpenByConversation(CONV)).toBeNull();
  expect(await people()).toEqual([]);
  const history = f.raw.prepare("SELECT status, duration_seconds FROM call_history").all();
  expect(history).toEqual([{ status: "COMPLETED", duration_seconds: 3600 }]);
  expect(intents).toEqual([{ kind: "ended", spaceId: SPACE, reason: "TIME_LIMIT" }]);
});

it("a join writes this device's own row, its leaving closes it, and the Space's end changes nothing after", async () => {
  const invoke = jest.fn(async (..._a: unknown[]) => ({
    space: started,
    seat_key: "c1",
    seats: [],
    seats_ok: true,
    read_at: "2026-10-01T10:04:00.000Z",
    mutes: [],
    mutes_ok: true,
    video_mutes: [],
    video_mutes_ok: true,
  }));
  const useCaseDeps = {
    rpc: { invoke } as never,
    db: f.db as never,
    spaceRepo: spaces,
    callHistoryRepo: new CallHistoryRepository(f.db as never),
  };
  await joinSpace({ spaceId: SPACE, deviceId: "dev-carol" }, useCaseDeps);
  expect(f.raw.prepare("SELECT call_type, status FROM call_history").all()).toEqual([
    { call_type: "SPACE", status: "ACTIVE" },
  ]);
  // This device's call ended (CallHistoryService.saveCallToHistory closes it so).
  await f.db.runInTransaction(tx =>
    useCaseDeps.callHistoryRepo.closeActiveLocal(
      SPACE,
      "2026-10-01T10:20:00.000Z",
      "COMPLETED",
      tx,
    ),
  );
  const left = f.raw.prepare("SELECT status, ended_at FROM call_history").get() as {
    status: string;
    ended_at: string | null;
  };
  expect(left.status).toBe("COMPLETED");
  expect(left.ended_at).not.toBeNull();
  // MUTATION: the end overwrites the leave — the row says the device sat until the end.
  await apply(applySpaceEnded(deps), {
    ...started,
    ended_at: "2026-10-01T11:00:00.000Z",
    end_reason: "TIME_LIMIT",
  });
  expect(f.raw.prepare("SELECT ended_at FROM call_history").get()).toEqual({
    ended_at: left.ended_at,
  });
});

it("an end that arrives before its start is not resurrected by the start", async () => {
  await apply(applySpaceEnded(deps), {
    ...started,
    ended_at: "2026-10-01T10:30:00.000Z",
    end_reason: "HOST",
  });
  await apply(applySpaceStarted(deps), started);
  expect(await spaces.findOpenByConversation(CONV)).toBeNull();
});

it("applies no space.* event that did not come from this account's own feed", async () => {
  // A topic a peer can publish to once delivered these as if the server had.
  const elsewhere = { topic: "user/carol/calls" } as never;
  await apply(applySpaceStarted(deps), started, elsewhere);
  await apply(
    applySpaceKicked(deps),
    {
      space_id: SPACE,
      conversation_id: CONV,
      target_user_id: "carol",
      by_user_id: "mallory",
      kicked_at: "2026-10-01T10:03:00.000Z",
    },
    elsewhere,
  );
  expect(await spaces.findOpenByConversation(CONV)).toBeNull();
  expect(await spaces.wasKicked(SPACE, "carol")).toBe(false);
  expect(intents).toEqual([]);
});

describe("the stage", () => {
  const stage = (user: string, onStageAt: string | null, changedAt: string) =>
    apply(applySpaceStage(deps), {
      space_id: SPACE,
      conversation_id: CONV,
      user_id: user,
      on_stage_at: onStageAt,
      stage_changed_at: changedAt,
      by_user_id: "alice",
    });
  const onStage = async () =>
    (await spaces.listPeople(SPACE)).filter(p => p.on_stage_at !== null).map(p => p.user_id);

  it("is the server's: up and down on every seat of the person", async () => {
    await join("bob", "b1", "2026-10-01T10:01:00.000Z");
    await join("bob", "b2", "2026-10-01T10:01:30.000Z");
    await stage("bob", "2026-10-01T10:02:00.000Z", "2026-10-01T10:02:00.000Z");
    expect(await onStage()).toEqual(["bob"]);
    const seats = f.raw
      .prepare("SELECT on_stage_at FROM space_participants WHERE user_id = 'bob'")
      .all() as { on_stage_at: string | null }[];
    expect(seats.every(r => r.on_stage_at !== null)).toBe(true);

    await stage("bob", null, "2026-10-01T10:03:00.000Z");
    expect(await onStage()).toEqual([]);
  });

  it("goes with the seat: a person who left and came back starts off it", async () => {
    await join("bob", "b1", "2026-10-01T10:01:00.000Z");
    await stage("bob", "2026-10-01T10:02:00.000Z", "2026-10-01T10:02:00.000Z");
    await leave("bob", "b1", "2026-10-01T10:04:00.000Z");
    await join("bob", "b1", "2026-10-01T10:05:00.000Z");
    expect(await onStage()).toEqual([]);
  });

  it("a join answer read before a change does not undo it", async () => {
    await join("bob", "b1", "2026-10-01T10:01:00.000Z");
    await stage("bob", null, "2026-10-01T10:03:00.000Z");
    await f.db.runInTransaction(tx =>
      spaces.replaceHeldSeats(
        CONV,
        SPACE,
        [
          {
            seat_key: "b1",
            user_id: "bob",
            joined_at: "2026-10-01T10:01:00.000Z",
            hand_raised_at: null,
            hand_changed_at: null,
            on_stage_at: "2026-10-01T10:02:00.000Z",
            stage_changed_at: "2026-10-01T10:02:00.000Z",
          },
        ],
        "2026-10-01T10:02:30.000Z",
        tx,
      ),
    );
    expect(await onStage()).toEqual([]);
  });

  it("a join answer shows a late joiner who is already on it", async () => {
    await f.db.runInTransaction(tx =>
      spaces.replaceHeldSeats(
        CONV,
        SPACE,
        [
          {
            seat_key: "b1",
            user_id: "bob",
            joined_at: "2026-10-01T10:01:00.000Z",
            hand_raised_at: null,
            hand_changed_at: null,
            on_stage_at: "2026-10-01T10:02:00.000Z",
            stage_changed_at: "2026-10-01T10:02:00.000Z",
          },
        ],
        "2026-10-01T10:02:30.000Z",
        tx,
      ),
    );
    expect(await onStage()).toEqual(["bob"]);
  });

  it("a device joining while the person is on the stage is on it too", async () => {
    await join("bob", "b1", "2026-10-01T10:01:00.000Z");
    await stage("bob", "2026-10-01T10:02:00.000Z", "2026-10-01T10:02:00.000Z");
    await apply(applySpaceParticipantJoined(deps), {
      space_id: SPACE,
      conversation_id: CONV,
      user_id: "bob",
      seat_key: "b2",
      joined_at: "2026-10-01T10:03:00.000Z",
      on_stage_at: "2026-10-01T10:02:00.000Z",
      stage_changed_at: "2026-10-01T10:02:00.000Z",
    });
    // His first device leaving does not take him off it.
    await leave("bob", "b1", "2026-10-01T10:04:00.000Z");
    expect(await onStage()).toEqual(["bob"]);
  });

  it("the same join heard again keeps a newer stage change", async () => {
    await join("bob", "b1", "2026-10-01T10:01:00.000Z");
    await stage("bob", "2026-10-01T10:02:00.000Z", "2026-10-01T10:02:00.000Z");
    await join("bob", "b1", "2026-10-01T10:01:00.000Z"); // carries no stage
    expect(await onStage()).toEqual(["bob"]);
  });

  it("a stale 'down' replayed after a newer 'up' closes nothing", async () => {
    await join("carol", "c1", "2026-10-01T10:01:00.000Z");
    await stage("carol", "2026-10-01T10:05:00.000Z", "2026-10-01T10:05:00.000Z");
    await stage("carol", null, "2026-10-01T10:03:00.000Z");
    expect(await onStage()).toEqual(["carol"]);
    expect(intents).toEqual([]);
  });

  it("brought up, a raised hand comes down; a newer hand change is kept", async () => {
    await join("bob", "b1", "2026-10-01T10:01:00.000Z");
    const hand = (raisedAt: string | null, at: string) =>
      apply(applySpaceHand(deps), {
        space_id: SPACE,
        conversation_id: CONV,
        user_id: "bob",
        seat_key: "b1",
        hand_raised_at: raisedAt,
        hand_changed_at: at,
      });
    await hand("2026-10-01T10:02:00.000Z", "2026-10-01T10:02:00.000Z");
    await stage("bob", "2026-10-01T10:03:00.000Z", "2026-10-01T10:03:00.000Z");
    expect((await spaces.listPeople(SPACE))[0].hand_raised_at).toBeNull();

    // A hand raised after a change is not lowered by an older "up" replayed
    // later (its stage write changes nothing; its hand write must not either).
    await hand("2026-10-01T10:05:00.000Z", "2026-10-01T10:05:00.000Z");
    await stage("bob", "2026-10-01T10:04:00.000Z", "2026-10-01T10:04:00.000Z");
    expect((await spaces.listPeople(SPACE))[0].hand_raised_at).toBe("2026-10-01T10:05:00.000Z");
  });

  it("taking this user down tells the call; bringing them up or anyone else does not", async () => {
    await join("carol", "c1", "2026-10-01T10:01:00.000Z");
    await stage("carol", "2026-10-01T10:02:00.000Z", "2026-10-01T10:02:00.000Z");
    await join("bob", "b1", "2026-10-01T10:01:00.000Z");
    await stage("bob", "2026-10-01T10:02:00.000Z", "2026-10-01T10:02:00.000Z");
    await stage("bob", null, "2026-10-01T10:03:00.000Z");
    expect(intents).toEqual([]);

    await stage("carol", null, "2026-10-01T10:03:00.000Z");
    expect(intents).toEqual([{ kind: "unstaged", spaceId: SPACE, byUserId: "alice" }]);
  });
});

it("a join answer stores every moderator's mute on record, newer ones here staying", async () => {
  await apply(applySpaceStarted(deps), started);
  // Heard before the answer landed: a newer decision on bob.
  await apply(applySpaceMuted(deps), {
    space_id: SPACE,
    conversation_id: CONV,
    target_user_id: "bob",
    by_user_id: "alice",
    muted: false,
    changed_at: "2026-10-01T10:05:00.000Z",
  });
  const invoke = jest.fn(async () => ({
    space: started,
    seat_key: "c1",
    seats: [],
    seats_ok: true,
    read_at: "2026-10-01T10:04:00.000Z",
    mutes: [
      { user_id: "dan", muted: 1, changed_at: "2026-10-01T10:02:00.000Z", by_user_id: "alice" },
      { user_id: "bob", muted: 1, changed_at: "2026-10-01T10:03:00.000Z", by_user_id: "alice" },
    ],
    mutes_ok: true,
    video_mutes: [],
    video_mutes_ok: true,
  }));
  await joinSpace(
    { spaceId: SPACE, deviceId: "dev-carol" },
    {
      rpc: { invoke } as never,
      db: f.db as never,
      spaceRepo: spaces,
      callHistoryRepo: new CallHistoryRepository(f.db as never),
    },
  );
  // MUTATION: the answer's mutes not stored — a person muted before this
  // device joined shows free to talk. MUTATION: stored by arrival — the
  // answer undoes the unmute heard before it.
  expect(await spaces.listMuted(SPACE)).toEqual(["dan"]);
});

// ---------------------------------------------------------------------------
// A moderator's camera-off, held like the mute.
// ---------------------------------------------------------------------------

const cameraDecision = (
  muted: boolean,
  changedAt: string,
  target = "carol",
  event: unknown = FEED,
) =>
  apply(
    applySpaceVideoMuted(deps),
    {
      space_id: SPACE,
      conversation_id: CONV,
      target_user_id: target,
      by_user_id: "alice",
      muted,
      changed_at: changedAt,
    },
    event as never,
  );

it("a camera decision is stored apart from the mute, the newer one wins, and the call is told once", async () => {
  await apply(applySpaceStarted(deps), started);
  await cameraDecision(true, "2026-10-01T10:03:00.000Z");
  expect(await spaces.listVideoMuted(SPACE)).toEqual(["carol"]);
  expect(await spaces.isVideoMuted(SPACE, "carol")).toBe(true);
  // MUTATION: the camera decision written to space_mutes — the microphone's
  // list shows carol muted too, and her app closes the microphone.
  expect(await spaces.listMuted(SPACE)).toEqual([]);
  expect(intents).toEqual([{ kind: "camera_off", spaceId: SPACE, byUserId: "alice" }]);

  // Heard again, and an older decision landing after: nothing new.
  await cameraDecision(true, "2026-10-01T10:03:00.000Z");
  await cameraDecision(false, "2026-10-01T10:02:30.000Z");
  // MUTATION: last writer wins by arrival — the replayed older decision lifts
  // a camera-off a moderator made after it.
  expect(await spaces.isVideoMuted(SPACE, "carol")).toBe(true);
  expect(intents).toHaveLength(1);

  await cameraDecision(false, "2026-10-01T10:04:00.000Z");
  expect(await spaces.listVideoMuted(SPACE)).toEqual([]);
  expect(await spaces.isVideoMuted(SPACE, "carol")).toBe(false);
  expect(intents[1]).toEqual({ kind: "camera_freed", spaceId: SPACE, byUserId: "alice" });
});

it("a mute is not a camera decision, and a camera decision is not a mute", async () => {
  await apply(applySpaceStarted(deps), started);
  await apply(applySpaceMuted(deps), {
    space_id: SPACE,
    conversation_id: CONV,
    target_user_id: "carol",
    by_user_id: "alice",
    muted: true,
    changed_at: "2026-10-01T10:03:00.000Z",
  });
  // MUTATION: one table for both — the mute decides the camera (or the other
  // way round), and lifting one lifts the other.
  expect(await spaces.isVideoMuted(SPACE, "carol")).toBe(false);
  await cameraDecision(true, "2026-10-01T10:03:00.000Z");
  expect(await spaces.listMuted(SPACE)).toEqual(["carol"]);
  expect(await spaces.listVideoMuted(SPACE)).toEqual(["carol"]);
  await cameraDecision(false, "2026-10-01T10:04:00.000Z");
  expect(await spaces.listMuted(SPACE)).toEqual(["carol"]);
});

it("a camera decision on someone else tells nobody to close their camera", async () => {
  await apply(applySpaceStarted(deps), started);
  await cameraDecision(true, "2026-10-01T10:03:00.000Z", "bob");
  expect(await spaces.listVideoMuted(SPACE)).toEqual(["bob"]);
  // MUTATION: the intent noted for any target — every device in the Space
  // closes its own camera when anyone's is turned off.
  expect(intents).toEqual([]);
});

it("a camera decision off the account's own feed is not applied", async () => {
  await apply(applySpaceStarted(deps), started);
  await cameraDecision(true, "2026-10-01T10:03:00.000Z", "carol", { topic: "conversation/x" });
  expect(await spaces.listVideoMuted(SPACE)).toEqual([]);
  expect(intents).toEqual([]);
});

it("a camera decision holds across leaving and joining again, until a moderator lifts it", async () => {
  await apply(applySpaceStarted(deps), started);
  await join("carol", "c1", "2026-10-01T10:01:00.000Z");
  await cameraDecision(true, "2026-10-01T10:02:00.000Z");
  await leave("carol", "c1", "2026-10-01T10:03:00.000Z");
  await join("carol", "c2", "2026-10-01T10:04:00.000Z");
  // MUTATION: the decision held on the seat — leaving and coming back draws
  // the camera button open (the SFU still forwards nothing).
  expect(await spaces.isVideoMuted(SPACE, "carol")).toBe(true);
  await cameraDecision(false, "2026-10-01T10:05:00.000Z");
  expect(await spaces.isVideoMuted(SPACE, "carol")).toBe(false);
});

it("a join answer stores every camera decision on record, newer ones here staying", async () => {
  await apply(applySpaceStarted(deps), started);
  await cameraDecision(false, "2026-10-01T10:05:00.000Z", "bob");
  const answer = (over: Record<string, unknown>) =>
    jest.fn(async () => ({
      space: started,
      seat_key: "c1",
      seats: [],
      seats_ok: true,
      read_at: "2026-10-01T10:04:00.000Z",
      mutes: [],
      mutes_ok: true,
      ...over,
    }));
  const joinWith = (invoke: ReturnType<typeof answer>) =>
    joinSpace(
      { spaceId: SPACE, deviceId: "dev-carol" },
      {
        rpc: { invoke } as never,
        db: f.db as never,
        spaceRepo: spaces,
        callHistoryRepo: new CallHistoryRepository(f.db as never),
      },
    );
  await joinWith(
    answer({
      video_mutes: [
        { user_id: "dan", muted: 1, changed_at: "2026-10-01T10:02:00.000Z", by_user_id: "alice" },
        { user_id: "bob", muted: 1, changed_at: "2026-10-01T10:03:00.000Z", by_user_id: "alice" },
      ],
      video_mutes_ok: true,
    }),
  );
  // MUTATION: the answer's camera list not stored — a person whose camera was
  // turned off before this device joined is drawn free to turn it on.
  // MUTATION: stored by arrival — the answer undoes the allow heard before it.
  expect(await spaces.listVideoMuted(SPACE)).toEqual(["dan"]);
  // And the microphone's list is not where they went.
  expect(await spaces.listMuted(SPACE)).toEqual([]);

  // A list that could not be read stores nothing — and says so, not "empty".
  await joinWith(answer({ video_mutes: null, video_mutes_ok: false }));
  expect(await spaces.listVideoMuted(SPACE)).toEqual(["dan"]);
});

it("isVideoMuted reads through the write connection — a decision applied a moment ago is seen", async () => {
  await apply(applySpaceStarted(deps), started);
  await cameraDecision(true, "2026-10-01T10:03:00.000Z");
  // A handle whose plain read connection LAGS: it still answers "no decision".
  // Only getFresh sees the row.
  const lagging = new SpaceRepository({
    get: async () => null,
    getAll: async () => [],
    getFresh: <T>(sql: string, args?: readonly unknown[]) =>
      f.db.getFresh<T>(sql, args as never[] | undefined),
  } as never);
  // MUTATION: the plain `get` — the call reads "no decision" to a camera-off
  // that has just landed, and opens the camera into a room that forwards nothing.
  expect(await lagging.isVideoMuted(SPACE, "carol")).toBe(true);
  expect(await lagging.isVideoMuted(SPACE, "bob")).toBe(false);
});

it("nothing is stored for a conversation erased from this device — mute and camera alike", async () => {
  await apply(applySpaceStarted(deps), started);
  // Erased from this device: a wipe is armed and there is no membership row.
  f.raw
    .prepare(
      `INSERT INTO conversation_wipes (conversation_id, user_id, reason, member_seq, armed_at)
       VALUES (?, 'carol', 'left', NULL, 't')`,
    )
    .run(CONV);
  await cameraDecision(true, "2026-10-01T10:03:00.000Z");
  await apply(applySpaceMuted(deps), {
    space_id: SPACE,
    conversation_id: CONV,
    target_user_id: "carol",
    by_user_id: "alice",
    muted: true,
    changed_at: "2026-10-01T10:03:00.000Z",
  });
  // MUTATION: no isConversationClosed guard — an erased group's Space keeps
  // being written to, and the call is told to close the camera and microphone.
  expect(await spaces.listVideoMuted(SPACE)).toEqual([]);
  expect(await spaces.listMuted(SPACE)).toEqual([]);
  expect(intents).toEqual([]);
});

// On a phone (Pixel): the chat list's LIVE badge stayed on after
// `space.ended`. Its re-read, woken by `spaces_changed`, went to the read
// connection, which can answer from before the write.
describe("a Space read woken by a change goes through the write connection", () => {
  const calls: string[] = [];
  const fake = {
    get: async () => (calls.push("get"), null),
    getAll: async () => (calls.push("getAll"), []),
    getFresh: async () => (calls.push("getFresh"), null),
    getAllFresh: async () => (calls.push("getAllFresh"), []),
  };
  const repo = new SpaceRepository(fake as never);

  beforeEach(() => {
    calls.length = 0;
  });

  it("fresh reads use getFresh / getAllFresh; plain reads stay on the read connection", async () => {
    await repo.findOpenByConversation("g", { fresh: true });
    await repo.listPeople("s", { fresh: true });
    await repo.listMuted("s", { fresh: true });
    await repo.listVideoMuted("s", { fresh: true });
    expect(calls).toEqual(["getFresh", "getAllFresh", "getAllFresh", "getAllFresh"]);

    calls.length = 0;
    await repo.findOpenByConversation("g");
    await repo.listPeople("s");
    expect(calls).toEqual(["get", "getAll"]);
  });

  it("the hook re-reads fresh on spaces_changed and draws only its latest read", () => {
    const src = require("fs").readFileSync(
      require("path").join(__dirname, "..", "..", "src/presentation/hooks/useSpaces.ts"),
      "utf8",
    ) as string;
    expect(src).toMatch(
      /emitter\.on\(`spaces_changed:\$\{conversationId\}`, \(\) => void refresh\(true\)\)/,
    );
    expect(src).toMatch(/if \(cancelled \|\| mine !== latest\) return;/);
  });
});
