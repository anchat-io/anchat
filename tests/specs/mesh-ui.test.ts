/**
 * A mesh call on screen: Add and its picker,
 * the tiles, the names CallKit and the ring show, the history entry, the store
 * across the escalation, and the wiring that puts them on the call screen.
 *
 * Pure helpers and the REAL call store; the components themselves are held by
 * source scans (this suite renders nothing).
 *
 * MUTATIONS (each fails the named case, on a Jest-mapped copy):
 *   - slotsLeft counts a tile that did not answer                → "takes up to 4: joined and ringing, not who did not answer"
 *   - a refused veto round read as a connection problem           → "says one opaque Can't be added, never why"
 *   - setCurrentCall treats the escalated call as a new call     → "keeps the streams and the timer across the escalation"
 *   - meshHistoryEntry starts an origin party's part at its join   → "one entry per call, from the 1:1 start to the end of this account's part"
 *   - the iOS parser takes a mesh ring for a Space               → "a mesh ring is never a Space on the native surface"
 *   - setLocalStream leaves out the video track's id             → "a camera that joins the same local stream later changes the store"
 *   - the tile keyed on the stream again, not its video track    → "a tile reads its picture from the stream's video track on every draw"
 *   - ownTileAvatar names no picture, or the key without the url → "this phone's own tile shows the account's own avatar"
 *   - toCallEntry draws a group call as a 1:1 entry (callable)   → "a group call's entry calls nobody back, as a Space's"
 *   - the grid placed a fixed distance below the inset again      → "the grid starts just below the header, with or without a top inset"
 *   - the grid's bottom ignoring the controls or the gesture bar  → "the grid ends above the controls when shown, else above the gesture bar"
 *   - a mesh of two drawn as a grid tile again                    → "draws the one other person with the 1:1 call's own view, full-bleed"
 *   - the 1:1 call drawing its peer with a view of its own        → "draws the one other person with the 1:1 call's own view, full-bleed"
 */
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ADD_FAILURE_TEXT,
  CANT_BE_ADDED,
  NOBODY_ADDABLE,
  addFailureOf,
  addInBackground,
  CallCannotTakeError,
  addOutcome,
  pickerRows,
  slotsLeft,
  toggleSelection,
} from "@/calling/mesh/addPicker";
import {
  meshCallTitle,
  meshDisplayName,
  meshRingWith,
  meshTilesOf,
  meshParticipant,
  callTilesOf,
} from "@/calling/mesh/meshParticipants";
import { meshHistoryEntry, ownSeconds } from "@/calling/mesh/meshHistory";
import { AddNeedsPaidTierError, CallAddRefusedError } from "@/calling/mesh/addVeto";
import { EscalationLapsedError } from "@/calling/mesh/addPicker";
import { useCallStore } from "@/calling/state/callStore";
import { MESH_GRID_GAP, meshGridFrame, meshLayout } from "@/calling/mesh/meshLayout";
import { ADDING_TEXT, callScreenView } from "@/calling/mesh/addingLine";
import { CALL_TILE_EVENTS, syncCallTiles } from "@/calling/mesh/callTilesSync";
import { ownTileAvatar } from "@/calling/mesh/meshParticipants";
import { toCallEntry } from "@/features/calls/callEntry";
import { RpcError } from "@/infrastructure/sync/types";
import {
  CallDirection,
  CallState,
  CallType,
  callKind,
  nativeCallIdOf,
  type Call,
} from "@/calling/types/CallTypes";
import type { GroupCallHistoryEntry } from "@/data/repositories/GroupCallRepository";

const src = (f: string) => readFileSync(join(__dirname, "..", "..", "src", f), "utf8");

function call(over: Partial<Call> = {}): Call {
  return {
    callId: "c1",
    conversationId: "dm",
    callType: CallType.VIDEO,
    direction: CallDirection.OUTGOING,
    state: CallState.CONNECTED,
    callerId: "a",
    calleeId: "b",
    isGroupCall: false,
    participants: new Map(),
    startedAt: 0,
    duration: 0,
    isLocalAudioMuted: false,
    isLocalVideoEnabled: true,
    isSpeakerEnabled: true,
    networkQuality: 5,
    ...over,
  };
}

describe("Add and its picker", () => {
  it("takes up to 4: joined and ringing, not who did not answer", () => {
    expect(slotsLeft([], false)).toBe(2);
    expect(slotsLeft([{ status: "connected" }, { status: "ringing" }], true)).toBe(1);
    expect(slotsLeft([{ status: "connected" }, { status: "no_answer" }], true)).toBe(2);
    expect(
      slotsLeft([{ status: "connected" }, { status: "ringing" }, { status: "connecting" }], true),
    ).toBe(0);
  });

  it("offers the addable contacts, named from this phone, in the list's order", () => {
    const rows = pickerRows(
      ["c", "x", "d"],
      [
        { userId: "d", displayName: "Dee", isUserAvatar: false },
        { userId: "c", displayName: "Cee", isUserAvatar: false },
      ],
    );
    expect(rows.map(r => r.displayName)).toEqual(["Cee", "Dee"]);
    // MUTATION: the older wording — it claims a mutual-friend check the server no longer makes.
    expect(NOBODY_ADDABLE).toBe("None of your friends can be added to this call");
  });

  it("selects no more than the call has room for", () => {
    expect(toggleSelection(["c"], "d", 1)).toEqual(["c"]);
    expect(toggleSelection(["c"], "c", 1)).toEqual([]);
    expect(toggleSelection([], "c", 2)).toEqual(["c"]);
  });

  it("says one opaque Can't be added, never why", () => {
    // An add rings everyone or no one — the veto round decides it as a whole.
    expect(addOutcome({ callId: "g1", rung: ["c", "d"] }, id => id.toUpperCase())).toEqual({
      rung: ["C", "D"],
      notice: null,
    });
    // MUTATION: the veto read as a connection problem, or as a reason.
    expect(addFailureOf(new CallAddRefusedError())).toBe("cant_be_added");
    expect(ADD_FAILURE_TEXT.cant_be_added.title).toBe(CANT_BE_ADDED);
  });

  it("tells a refusal it cannot retry from a connection it can", () => {
    const err = (code: string) =>
      new RpcError({ code: code as never, message: code, retryable: false });
    expect(addFailureOf(new AddNeedsPaidTierError())).toBe("premium");
    expect(addFailureOf(err("GROUP_CALL_FULL"))).toBe("full");
    expect(addFailureOf(err("CONFLICT"))).toBe("refused");
    expect(addFailureOf(err("NOT_CONNECTED"))).toBe("unreachable");
    expect(addFailureOf(new EscalationLapsedError())).toBe("unreachable");
    expect(addFailureOf(new Error("socket"))).toBe("unreachable");
  });

  it("a call this phone cannot add to says why: full, or not able to take them now", () => {
    // MUTATION: one error for both — both said "Check your connection and try again."
    const full = ADD_FAILURE_TEXT[addFailureOf(new CallCannotTakeError("full"))];
    const notNow = ADD_FAILURE_TEXT[addFailureOf(new CallCannotTakeError("not_in_call"))];
    expect(`${full.title}. ${full.body}`).toBe("Call is full. A call holds up to 4 people.");
    expect(`${notNow.title}. ${notNow.body}`).toBe("Couldn't add. This call can't take them now.");
  });
});

describe("an add on its way", () => {
  it("its invitee's tile says Adding…, and takes a place in the call", () => {
    expect(ADDING_TEXT).toBe("Adding…");
    expect(src("calling/components/MeshCallView.tsx")).toContain("adding: ADDING_TEXT,");
    // MUTATION: an adding tile left out of the count — a second add over-fills the call.
    expect(slotsLeft([{ status: "connected" }, { status: "adding" }], true)).toBe(1);
  });

  it("the grid is the screen for a 1:1 call being added to and for any group call; no adding line", () => {
    // MUTATION: the grid from `mesh` alone — nothing is shown at the tap (the owner's symptom).
    expect(callScreenView({ mesh: false, pendingAdd: [{ userId: "c" }] })).toEqual({ grid: true });
    expect(callScreenView({ mesh: true, pendingAdd: null })).toEqual({ grid: true });
    expect(callScreenView({ mesh: true, pendingAdd: [{ userId: "c" }] })).toEqual({ grid: true });
    expect(callScreenView({ mesh: false, pendingAdd: null })).toEqual({ grid: false });
    const screen = src("calling/components/CallScreen.tsx");
    expect(screen).toMatch(
      /const isMesh = callScreenView\(\{ mesh: !!currentCall\?\.mesh, pendingAdd \}\)\.grid;/,
    );
    expect(screen).not.toMatch(/\.addingLine/);
  });

  it("the call screen's Add is off while an add runs, told by the manager", () => {
    const screen = src("calling/components/CallScreen.tsx");
    // MUTATION: Add left on — a second tap starts a second add.
    expect(screen).toMatch(/const addInProgress = pendingAdd !== null;/);
    expect(screen).toMatch(/if \(addInProgress\) return;/);
    expect(screen).toMatch(/"Add people to the call",\s*addInProgress,/);
  });
});

describe("the call's tiles, with the add this phone is running", () => {
  const peer = (over: Partial<Call> = {}) =>
    call({
      state: CallState.CONNECTED,
      participants: new Map([
        [
          "b",
          {
            userId: "b",
            displayName: "Bob",
            avatarUrl: "bob.png",
            isAudioMuted: true,
            isVideoEnabled: true,
          } as never,
        ],
        ["a", { userId: "a", displayName: "Me" } as never],
      ]),
      ...over,
    });
  const pending = [{ userId: "c", displayName: "Cy" }];

  it("a 1:1 call with a pending add: the peer's tile, its status from the call, then the invitee adding", () => {
    // MUTATION: the peer left out — a grid of the invitee alone.
    expect(callTilesOf(peer(), "a", pending)).toEqual([
      {
        userId: "b",
        displayName: "Bob",
        avatarUrl: "bob.png",
        avatarEncryptionKey: undefined,
        isUserAvatar: undefined,
        isAudioMuted: true,
        isVideoEnabled: true,
        status: "connected",
      },
      {
        userId: "c",
        displayName: "Cy",
        avatarUrl: undefined,
        avatarEncryptionKey: undefined,
        isUserAvatar: undefined,
        isAudioMuted: false,
        isVideoEnabled: false,
        status: "adding",
      },
    ]);
    // MUTATION: the status fixed to "connected" — a dropped 1:1 connection drawn as live.
    expect(callTilesOf(peer({ state: CallState.RECONNECTING }), "a", pending)[0]!.status).toBe(
      "reconnecting",
    );
    expect(callTilesOf(peer({ state: CallState.CONNECTING }), "a", pending)[0]!.status).toBe(
      "connecting",
    );
  });

  it("a 1:1 call with no pending add has no tiles", () => {
    // MUTATION: tiles kept after the add ended — the grid outlives the add.
    expect(callTilesOf(peer(), "a", null)).toEqual([]);
  });

  it("a pending invitee who is already a party is one tile, the party's", () => {
    const group = call({
      mesh: { originCallId: "c1", ringConversationId: null, ringId: null },
      participants: new Map([
        ["b", meshParticipant("b", { displayName: "Bob" }, "connected", 0)],
        ["c", meshParticipant("c", { displayName: "Cy" }, "ringing", 0)],
      ]),
    });
    const tiles = callTilesOf(group, "a", pending);
    // MUTATION: two tiles for one person, or "adding" winning over "ringing".
    expect(tiles.map(t => [t.userId, t.status])).toEqual([
      ["b", "connected"],
      ["c", "ringing"],
    ]);
  });

  it("a group call with a pending add appends only the invitees not yet parties, in the add's order", () => {
    const group = call({
      mesh: { originCallId: "c1", ringConversationId: null, ringId: null },
      participants: new Map([["b", meshParticipant("b", { displayName: "Bob" }, "connected", 0)]]),
    });
    const tiles = callTilesOf(group, "a", [{ userId: "d" }, { userId: "b" }, { userId: "c" }]);
    // MUTATION: the pending add ignored once `mesh` is set — no tile between the adoption and
    // the server's answer.
    expect(tiles.map(t => [t.userId, t.status])).toEqual([
      ["b", "connected"],
      ["d", "adding"],
      ["c", "adding"],
    ]);
  });

  it("the tiles' people and order are the same just before and just after the adoption", () => {
    const before = callTilesOf(peer(), "a", pending);
    // Adopted: the same call object becomes the group call, the peer a party on the same entry.
    const after = callTilesOf(
      call({
        callId: "g1",
        state: CallState.CONNECTED,
        mesh: { originCallId: "c1", ringConversationId: null, ringId: null },
        participants: new Map([
          ["b", meshParticipant("b", { displayName: "Bob" }, "connected", 0)],
          ["a", { userId: "a" } as never],
        ]),
      }),
      "a",
      pending,
    );
    // MUTATION: the peer's tile re-keyed — its picture redrawn at the adoption.
    expect(after.map(t => t.userId)).toEqual(before.map(t => t.userId));
    expect(after.map(t => t.status)).toEqual(["connected", "adding"]);
  });

  it("the store follows the add alone: its progress draws the grid, its end on a 1:1 call empties it", () => {
    const live = peer();
    let pendingNow: { userId: string; displayName?: string }[] | null = pending;
    const source = { getCurrentCall: () => live, pendingAdd: () => pendingNow };
    useCallStore.getState().setMeshTiles([]);
    // `call:add_progress` alone: no participant event.
    // MUTATION: the sync left on `call?.mesh` only — the tap draws nothing on a 1:1 call.
    syncCallTiles(source, "a", { running: true } as never);
    expect(useCallStore.getState().meshTiles.map(t => t.userId)).toEqual(["b", "c"]);
    expect(useCallStore.getState().pendingAdd).toEqual(pending);
    pendingNow = null;
    syncCallTiles(source, "a", { running: false } as never);
    expect(useCallStore.getState().meshTiles).toEqual([]);
    expect(useCallStore.getState().pendingAdd).toBeNull();
    // The overlay follows the four events with this one sync.
    expect(CALL_TILE_EVENTS).toEqual([
      "call:participant_joined",
      "call:participant_left",
      "call:state_changed",
      "call:add_progress",
    ]);
    const overlay = src("calling/components/GlobalCallOverlay.tsx");
    expect(overlay).toMatch(
      /for \(const event of CALL_TILE_EVENTS\) wire\(\)\.on\(manager, event, syncTiles\);/,
    );
  });
});

describe("names", () => {
  it("calls the escalated call by the people in it, never by this account", () => {
    const c = call({
      mesh: { originCallId: "c1", ringConversationId: null, ringId: null },
      participants: new Map([
        ["a", meshParticipant("a", { displayName: "Ann" }, "connected", 0)],
        ["b", meshParticipant("b", { displayName: "Bob" }, "connected", 0)],
        ["c", meshParticipant("c", { displayName: "Cy" }, "connected", 0)],
        ["d", meshParticipant("d", { displayName: "Di" }, "no_answer", 0)],
      ]),
    });
    expect(meshCallTitle(c, "a", "?")).toBe("Bob and Cy");
    expect(meshDisplayName(["A", "B", "C"], "?")).toBe("A, B and C");
  });

  it("rings an added person as the one who added them, with the others", () => {
    const c = call({
      direction: CallDirection.INCOMING,
      state: CallState.RINGING,
      callerId: "a",
      mesh: { originCallId: null, ringConversationId: "dm", ringId: "2026-11-08T14:03:21.517Z" },
      participants: new Map([
        ["a", meshParticipant("a", { displayName: "Ann" }, "connecting", 0)],
        ["b", meshParticipant("b", { displayName: "Bob" }, "connecting", 0)],
        ["d", meshParticipant("d", { displayName: "Di" }, "ringing", 0)],
      ]),
    });
    expect(meshCallTitle(c, "c", "?")).toBe("Ann · with Bob +1");
    expect(meshRingWith(c, "?")).toBe("with Bob +1");
  });

  it("the escalated call keeps the 1:1's id on the native surface", () => {
    expect(
      nativeCallIdOf({
        callId: "g1",
        mesh: { originCallId: "c1", ringConversationId: null, ringId: null },
      }),
    ).toBe("c1");
    expect(
      nativeCallIdOf({
        callId: "g1",
        mesh: { originCallId: null, ringConversationId: "dm", ringId: "2026-11-08T14:03:21.517Z" },
      }),
    ).toBe("g1");
    expect(nativeCallIdOf({ callId: "c1" })).toBe("c1");
    expect(
      callKind({
        isGroupCall: false,
        mesh: { originCallId: null, ringConversationId: null, ringId: null },
      }),
    ).toBe("mesh");
    expect(callKind({ isGroupCall: true })).toBe("space");
    expect(callKind({ isGroupCall: false })).toBe("direct");
  });
});

describe("the call store across the escalation", () => {
  it("keeps the streams and the timer across the escalation", () => {
    const store = useCallStore.getState();
    store.setCurrentCall(call());
    store.addRemoteStream("b", { id: "s" } as never);
    useCallStore.getState().setCurrentCall(
      call({
        callId: "g1",
        mesh: { originCallId: "c1", ringConversationId: null, ringId: null },
      }),
    );
    expect(useCallStore.getState().remoteStreams.has("b")).toBe(true);
    useCallStore.getState().setCurrentCall(call({ callId: "other" }));
    expect(useCallStore.getState().remoteStreams.size).toBe(0);
    useCallStore.getState().resetCallState();
  });

  it("a tile per other party, as the store snapshot holds it", () => {
    const c = call({
      participants: new Map([
        ["a", { userId: "a" } as never],
        ["b", meshParticipant("b", { displayName: "Bob" }, "reconnecting", 0)],
      ]),
    });
    expect(meshTilesOf(c, "a")).toEqual([
      expect.objectContaining({ userId: "b", status: "reconnecting", isVideoEnabled: false }),
    ]);
  });
});

describe("the history entry", () => {
  const row = (over: Partial<GroupCallHistoryEntry> = {}): GroupCallHistoryEntry => ({
    call_id: "g1",
    media: "VIDEO",
    conversation_id: "dm-ab",
    // An origin party's part starts when the 1:1 call did.
    started_at: "2026-11-07T10:00:00.000Z",
    ended_at: "2026-11-07T10:20:00.000Z",
    added_by: null,
    joined_at: "2026-11-07T10:05:00.000Z",
    ever_joined: 1,
    left_at: "2026-11-07T10:15:00.000Z",
    left_reason: "LEFT",
    ...over,
  });
  const parties = [
    { call_id: "g1", user_id: "a", ever_joined: 1 },
    { call_id: "g1", user_id: "b", ever_joined: 1 },
    { call_id: "g1", user_id: "c", ever_joined: 1 },
    { call_id: "g1", user_id: "d", ever_joined: 0 },
  ];
  const personOf = (id: string) => ({
    name: id.toUpperCase(),
    avatar: null,
    avatarEncryptionKey: null,
  });

  it("one entry per call, from the 1:1 start to the end of this account's part", () => {
    expect(ownSeconds(row())).toBe(900);
    const entry = meshHistoryEntry(row(), parties, "a", personOf);
    expect(entry).toMatchObject({
      callId: "g1",
      conversationId: "dm-ab",
      startedAt: "2026-11-07T10:00:00.000Z",
      duration: 900,
      isGroupCall: true,
      participantCount: 3,
      otherName: "B and C",
    });
    expect(toCallEntry(entry)).toMatchObject({
      isGroup: true,
      groupName: "B and C",
      callType: "video",
    });
  });

  it("an added person's entry hangs on its DM with the adder, from its join", () => {
    const added = row({
      added_by: "a",
      conversation_id: "dm-ac",
      started_at: "2026-11-07T10:09:50.000Z",
      joined_at: "2026-11-07T10:10:00.000Z",
    });
    const entry = meshHistoryEntry(added, parties, "c", personOf);
    expect(entry).toMatchObject({
      conversationId: "dm-ac",
      duration: 300,
      direction: "INCOMING",
      otherUserId: "a",
    });
  });

  it("a ring never answered is missed, a refused one declined, and lasted nothing", () => {
    const missed = row({ added_by: "a", joined_at: null, ever_joined: 0, left_reason: "MISSED" });
    expect(meshHistoryEntry(missed, parties, "d", personOf)).toMatchObject({
      wasMissed: true,
      wasDeclined: false,
      duration: 0,
    });
    const declined = row({
      added_by: "a",
      joined_at: null,
      ever_joined: 0,
      left_reason: "DECLINED",
    });
    expect(meshHistoryEntry(declined, parties, "d", personOf)).toMatchObject({ wasDeclined: true });
  });
});

describe("the wiring", () => {
  it("over a mesh call the screen's tap layer lets touches through to the tiles", () => {
    const screen = src("calling/components/CallScreen.tsx");
    // The layer the header and controls sit on is drawn above the grid: over a mesh call it
    // takes no touch itself, nor do its full-screen children, so a tile's tap reaches it.
    expect(screen).toMatch(
      /if \(isMesh\) \{\s*return \(\s*<View style=\{style\} pointerEvents="box-none"/,
    );
    expect(screen).toMatch(
      /styles\.safeArea[^>]*\}\]\}\s*pointerEvents=\{isMesh \? "box-none" : "auto"\}/,
    );
    expect(screen).toMatch(/styles\.centerContent\} pointerEvents=\{isMesh \? "none" : "auto"\}/);
    expect(screen).toMatch(/<ScreenTapLayer isMesh=\{isMesh\}/);
    // The tile's tap is routed to Remove where this phone may remove.
    expect(screen).toMatch(/onTilePress=\{onMeshTilePress\}/);
    expect(screen).toMatch(
      /pressMeshTile\(tile, \{\s*canRemove: id => !!manager && manager\.canRemoveFromCall\(id\)/,
    );
    const view = src("calling/components/MeshCallView.tsx");
    expect(view).toContain("onParticipantPress={onTilePress}");
    // The gaps between tiles let the tap through to the screen's tap beneath.
    expect(view).toMatch(/styles\.grid[\s\S]{0,80}pointerEvents="box-none"/);
  });

  it("draws a mesh call on its grid, with Add on any live 1:1 or mesh call but a Space", () => {
    const screen = src("calling/components/CallScreen.tsx");
    expect(screen).toMatch(/isMesh \? \(\s*<MeshCallView/);
    expect(screen).toMatch(/const canOfferAdd = !isGroupCall && call\.callState === "CONNECTED"/);
    expect(screen).toMatch(/!canAddToCall\(tier\)[\s\S]*ADD_FAILURE_TEXT\.premium/);
    const sheet = src("calling/components/AddToCallSheet.tsx");
    expect(sheet).toContain("manager.listAddable()");
    expect(sheet).toContain("add: ids => manager.addToCall(ids)");
    expect(sheet).not.toMatch(/\bTextInput\b/);
  });

  it("the native surface, the audio owner and the overlay know the escalated call by its 1:1 id", () => {
    expect(src("calling/audio/CallAudioController.ts")).toContain("callId: nativeCallIdOf(call)");
    expect(src("calling/components/GlobalCallOverlay.tsx")).toContain(
      "nativeCallIdOf(current) !== callId",
    );
  });

  it("a mesh ring is never a Space on the native surface", () => {
    for (const f of [
      "calling/native/CallKeepService.ios.ts",
      "calling/native/CallKeepService.android.ts",
    ]) {
      expect(src(f)).toMatch(/const mesh = data\.callKind === "mesh";/);
      // A mesh ring carries its invitation: its CallKit UUID and its decline.
      expect(src(f)).toMatch(
        /callKind: "mesh" as const, (ringId: |\.\.\.\(ringId \? \{ ringId \})/,
      );
    }
    // A 1:1 ring says callKind "p2p", never a conversation type.
    expect(src("calling/native/CallKeepService.ios.ts")).toContain(
      'if (data.callKind !== "p2p" && data.callKind !== "mesh") {',
    );
    expect(src("calling/native/CallKeepService.android.ts")).toContain(
      'const knownKind = data.callKind === "p2p" || data.callKind === "mesh";',
    );
    expect(src("calling/managers/CallManager.ts")).toMatch(
      /if \(payload\.callKind === "mesh"\) \{[\s\S]*?this\.mesh\.ringFromPush\(payload\)/,
    );
  });

  it("a mesh call writes no 1:1 history row and sends no call.end", () => {
    expect(src("calling/services/CallHistoryService.ts")).toMatch(/if \(call\.mesh\) return;/);
    const manager = src("calling/managers/CallManager.ts");
    expect(manager).toMatch(/const endSignals = call\.mesh\s*\? this\.mesh\.ended\(call, opts\)/);
    // No 1:1 call.end exists any more; a mesh call's end is its own (above).
    expect(manager).not.toMatch(/invoke\(\s*"call\.end"/);
  });
});

describe("the call screen of a mesh call", () => {
  it("draws one other person like a 1:1 call and two or three as the grid", () => {
    // MUTATION: the grid for two — two tall strips side by side on a phone.
    expect(meshLayout(1)).toBe("one-to-one");
    expect(meshLayout(0)).toBe("one-to-one");
    expect(meshLayout(2)).toBe("grid");
    expect(meshLayout(3)).toBe("grid");
  });

  it("shows the call's title and time, and this phone's own window when one other remains", () => {
    const screen = src("calling/components/CallScreen.tsx");
    // MUTATION: the overlay kept for 1:1 calls only — the time is gone once the call grows.
    expect(screen).toMatch(/\(\(isVideoCall && hasRemoteStreams\) \|\| isMesh\) &&/);
    expect(screen).toContain("meshCallTitle(currentCall, userId,");
    // MUTATION: no own window in the 1:1 look — this phone sees only the other person.
    expect(screen).toContain("{isVideoCall && (!isMesh || meshOneToOne) && renderLocalVideo()}");
    const view = src("calling/components/MeshCallView.tsx");
    expect(view).toMatch(/meshLayout\(tiles\.length\) === "one-to-one"/);
  });
});

describe("where the grid sits (Pixel 10: a band under the header, the last row under the gesture bar)", () => {
  it("the grid starts just below the header, with or without a top inset", () => {
    expect(MESH_GRID_GAP).toBe(8);
    // No top inset: the header's own bottom decides.
    expect(
      meshGridFrame({
        screenHeight: 800,
        topInset: 0,
        bottomInset: 0,
        headerBottom: 122,
        controlsTop: null,
      }).top,
    ).toBe(130);
    // A status bar / notch the header ends below: still the header.
    expect(
      meshGridFrame({
        screenHeight: 900,
        topInset: 48,
        bottomInset: 24,
        headerBottom: 122,
        controlsTop: null,
      }).top,
    ).toBe(130);
    // An inset taller than where the header ends: never under the status bar.
    expect(
      meshGridFrame({
        screenHeight: 900,
        topInset: 140,
        bottomInset: 24,
        headerBottom: 122,
        controlsTop: null,
      }).top,
    ).toBe(148);
  });

  it("the grid ends above the controls when shown, else above the gesture bar", () => {
    const base = { screenHeight: 900, topInset: 48, bottomInset: 24, headerBottom: 122 };
    // Controls hidden: down to the gesture bar, a gap above it.
    expect(meshGridFrame({ ...base, controlsTop: null })).toEqual({
      top: 130,
      height: 900 - 24 - 8 - 130,
    });
    // Controls shown: down to them.
    expect(meshGridFrame({ ...base, controlsTop: 760 })).toEqual({
      top: 130,
      height: 760 - 8 - 130,
    });
    // Controls that would start below the gesture bar never pull the grid under it.
    expect(meshGridFrame({ ...base, controlsTop: 890 }).height).toBe(900 - 24 - 8 - 130);
    // Nothing left: zero height, never negative.
    expect(meshGridFrame({ ...base, controlsTop: 100 }).height).toBe(0);
  });

  it("the grid's tiles are sized from that frame, not from the window", () => {
    const view = src("calling/components/MeshCallView.tsx");
    expect(view).toContain("containerHeight={gridFrame.height}");
    expect(view).not.toContain("MESH_GRID_TOP_GAP");
    const screen = src("calling/components/CallScreen.tsx");
    expect(screen).toMatch(/^\s*controlsTop,$/m);
    expect(screen).toContain(
      "setHeaderBottom(e.nativeEvent.layout.y + e.nativeEvent.layout.height)",
    );
  });
});

describe("a mesh call of two is a 1:1 call on screen (owner)", () => {
  it("draws the one other person with the 1:1 call's own view, full-bleed", () => {
    const view = src("calling/components/MeshCallView.tsx");
    const oneToOne = view.slice(
      view.indexOf('if (meshLayout(tiles.length) === "one-to-one") {'),
      view.indexOf("if (!gridFrame) return screenTap;"),
    );
    // MUTATION: a VideoGrid of one — a smaller, rounded tile where the 1:1
    // call fills the screen (back to two after a ring).
    expect(oneToOne).toContain("<RemoteFullScreen");
    expect(oneToOne).not.toContain("<VideoGrid");
    // Its iOS picture-in-picture is the call screen's to stop at unmount, as a 1:1's.
    expect(oneToOne).toContain("rtcRef={remoteRtcRef}");
    // The tile's own facts: its stream, its camera, its name and avatar.
    expect(view).toContain("videoOn: tile.isVideoEnabled,");
    const screen = src("calling/components/CallScreen.tsx");
    const remote = screen.slice(
      screen.indexOf("const renderRemoteVideo = () => {"),
      screen.indexOf("// Render quality indicator"),
    );
    // MUTATION: the 1:1 path back on an RTCView of its own — the two drift apart.
    expect(remote).toContain("<RemoteFullScreen");
    expect(remote).not.toContain("<RTCView");
    expect(screen).toContain("remoteRtcRef={remoteRtcRef}");
  });
});

describe("the Add sheet's avatars", () => {
  it("reads each friend's avatar the one shared way and says when it is their own upload", () => {
    const sheet = src("calling/components/AddToCallSheet.tsx");
    // MUTATION: the key alone, no isUserAvatar — an encrypted upload never opens.
    expect(sheet).toContain("resolveUserAvatarInfo(f)");
    expect(sheet).toContain("isUserAvatar={item.isUserAvatar}");
  });
});

describe("a picture that comes after the stream", () => {
  // The fourth party answered in the background: its camera came later, added
  // to the SAME local stream, and its own tile never showed it; a remote camera
  // that arrives after the audio is added to the same remote stream the same way.
  const track = (id: string, kind: string) => ({
    id,
    kind,
    enabled: true,
    readyState: "live",
    getSettings: () => ({ facingMode: "user" }),
  });

  it("a camera that joins the same local stream later changes the store", () => {
    const tracks: Array<ReturnType<typeof track>> = [track("mic", "audio")];
    const stream = {
      getTracks: () => tracks,
      getVideoTracks: () => tracks.filter(t => t.kind === "video"),
      getAudioTracks: () => tracks.filter(t => t.kind === "audio"),
    };
    useCallStore.getState().setLocalStream(stream as never);
    expect(useCallStore.getState().localVideoTrackId).toBeNull();
    tracks.push(track("cam", "video"));
    useCallStore.getState().setLocalStream(stream as never);
    expect(useCallStore.getState().localStream).toBe(stream);
    expect(useCallStore.getState().localVideoTrackId).toBe("cam");
  });

  it("a tile reads its picture from the stream's video track on every draw", () => {
    const grid = src("calling/components/VideoGrid.tsx");
    expect(grid).toMatch(/const track = videoTrackOf\(participant\.stream\);/);
    expect(grid).toMatch(/\}, \[track\]\);/);
    expect(grid).not.toMatch(/\}, \[participant\.stream\]\);/);
    expect(grid).toMatch(/key=\{track\.id\}/);
    expect(src("calling/components/MeshCallView.tsx")).toMatch(/s\.localVideoTrackId/);
  });
});

describe("this phone's own tile and the history entry", () => {
  it("this phone's own tile shows the account's own avatar", () => {
    expect(
      ownTileAvatar({ profile_picture_url: "QmOwn", avatar_encryption_key: "k".repeat(64) }),
    ).toEqual({ avatarUrl: "QmOwn", encryptionKey: "k".repeat(64), isUserAvatar: true });
    expect(
      ownTileAvatar({ profile_picture_url: "https://nft/x.png", avatar_encryption_key: null }),
    ).toEqual({ avatarUrl: "https://nft/x.png", encryptionKey: undefined, isUserAvatar: false });
    expect(ownTileAvatar(null)).toEqual({});
    const view = src("calling/components/MeshCallView.tsx");
    expect(view).toMatch(/useProfile\(\{ userId \}\)/);
    expect(view).toMatch(/\.\.\.ownTileAvatar\(own\)/);
  });

  it("a group call's entry calls nobody back, as a Space's", () => {
    const entry = toCallEntry({
      logId: "g1",
      callId: "g1",
      conversationId: "dm-ab",
      callType: "VIDEO",
      direction: "OUTGOING",
      isGroupCall: true,
      isMesh: true,
      participantCount: 3,
      startedAt: "2026-11-07T10:00:00.000Z",
      duration: 900,
      wasAnswered: true,
      wasMissed: false,
      wasDeclined: false,
      otherUserId: "b",
      otherName: "B and C",
      otherAvatar: "QmB",
      otherAvatarEncryptionKey: "kb",
      otherIsUserAvatar: true,
    });
    expect(entry).toMatchObject({
      callable: false,
      groupName: "B and C",
      callType: "video",
      type: "outgoing",
      user: { id: "", displayName: "B and C", avatarUrl: "QmB" },
    });
    expect(toCallEntry({ isSpace: true, logId: "s1", startedAt: 0 }).callable).toBe(false);
    expect(
      toCallEntry({ logId: "c1", otherUserId: "b", startedAt: 0, direction: "INCOMING" }).callable,
    ).toBe(true);
    // The list draws the call button and the Audio/Video actions from `callable` alone.
    const screen = src("features/calls/screens/CallsScreen.tsx");
    expect(screen).toMatch(/\{call\.callable && \(\s*<TouchableOpacity/);
    expect(screen).toMatch(/if \(!call\.callable\) return;/);
    expect(screen).toMatch(/if \(!call\.callable\) \{/);
  });
});

describe("the Add sheet", () => {
  it("closes at once and adds behind it; a refusal is said when the add is over", async () => {
    const steps: string[] = [];
    let finish!: (a: { callId: string; rung: string[] }) => void;
    const running = addInBackground({
      invitees: ["c"],
      add: () => {
        steps.push("add");
        return new Promise(r => (finish = r));
      },
      nameOf: id => id,
      close: () => steps.push("close"),
      notify: () => steps.push("tell"),
      failed: () => steps.push("failed"),
    });
    // MUTATION: closed after the add — the screen stays dark until every ring went out.
    expect(steps).toEqual(["close", "add"]);
    finish({ callId: "g1", rung: ["c"] });
    await running;
    expect(steps).toEqual(["close", "add"]);

    const told: string[] = [];
    await addInBackground({
      invitees: ["c"],
      add: async () => {
        throw new CallCannotTakeError("full");
      },
      nameOf: id => id,
      close: () => told.push("close"),
      notify: (title, body) => told.push(`${title}. ${body}`),
      failed: () => undefined,
    });
    expect(told).toEqual(["close", "Call is full. A call holds up to 4 people."]);
  });

  it("the sheet closes through it, with no spinner held over the call", () => {
    const sheet = readFileSync(
      join(__dirname, "..", "..", "src", "calling", "components", "AddToCallSheet.tsx"),
      "utf8",
    );
    expect(sheet).toContain("addInBackground({");
    expect(sheet).toContain("close: onClose,");
    expect(sheet).not.toContain("await manager.addToCall");
  });
});

describe("the call screen's controls", () => {
  it("stay on screen for the whole call: no timer or tap hides them", () => {
    const screen = require("fs").readFileSync(
      require("path").join(__dirname, "../../src/calling/components/CallScreen.tsx"),
      "utf8",
    );
    // MUTATION (auto-hide back): a timeout fades the controls out after a few seconds.
    expect(screen).not.toMatch(/CONTROLS_FADE_TIMEOUT|setShowControls|controlsOpacity/);
  });
});
