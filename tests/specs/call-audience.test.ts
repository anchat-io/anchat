/**
 * Nobody in a call is hidden from a phone: a seat it cannot name, or a person it refused,
 * is drawn as a tile with no name and no picture ("Not connected to you", an alert), never
 * paired, and never counted as a name; in a Space, a member's own "I left" removes nobody
 * (the SFU and the server decide who is shown).
 *
 * Pure helpers, the REAL MeshScreen, and the REAL SignalingHandler over a stub manager.
 */
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock("@/infrastructure/CompositionRoot", () => ({ tryGetLocalFirstInfra: () => null }));
jest.mock("@/core/use-cases/calls", () => ({ recordCallDeclined: jest.fn() }));
jest.mock("@/calling/managers/CallSignaling", () => ({ sendBestEffort: () => undefined }));

import { MeshScreen } from "@/calling/mesh/meshScreen";
import { meshCallTitle, meshParticipant, meshTilesOf } from "@/calling/mesh/meshParticipants";
import { UNNAMED_TILE_TEXT } from "@/calling/mesh/unnamedTile";
import { SignalingHandler } from "@/calling/managers/handlers/SignalingHandler";
import {
  CallDirection,
  CallState,
  CallType,
  type Call,
  type CallParticipant,
} from "@/calling/types/CallTypes";

function call(over: Partial<Call> = {}): Call {
  return {
    callId: "g1",
    conversationId: "dm",
    callType: CallType.AUDIO,
    direction: CallDirection.OUTGOING,
    state: CallState.CONNECTED,
    callerId: "a",
    calleeId: "b",
    isGroupCall: false,
    participants: new Map(),
    startedAt: 0,
    duration: 0,
    isLocalAudioMuted: false,
    isLocalVideoEnabled: false,
    isSpeakerEnabled: false,
    networkQuality: 5,
    ...over,
  };
}

it("the unnamed tile's line is the approved one", () => {
  expect(UNNAMED_TILE_TEXT).toBe("Not connected to you");
});

describe("the tile with no name", () => {
  function screen(c: Call) {
    const emitted: string[] = [];
    const s = new MeshScreen(
      {
        emit: (e: string) => {
          emitted.push(e);
          return true;
        },
        updateCallState: () => undefined,
        resolveUserProfile: async () => ({ displayName: "Somebody" }),
      },
      () => c,
      () => undefined,
      () => true,
    );
    return { s, emitted };
  }

  it("is born for each seat nobody is shown on, and goes when the seat is named or gone", () => {
    const c = call();
    const { s } = screen(c);
    s.setUnnamed(["s1", "s2"]);
    expect([...c.participants.keys()].sort()).toEqual(["unnamed:s1", "unnamed:s2"]);
    expect(c.participants.get("unnamed:s1")).toMatchObject({
      meshStatus: "unnamed",
      displayName: undefined,
      avatarUrl: undefined,
    });
    s.setUnnamed(["s2"]);
    expect([...c.participants.keys()]).toEqual(["unnamed:s2"]);
    s.setUnnamed([]);
    expect(c.participants.size).toBe(0);
  });

  it("never names the call, and is a tile like any other on the grid", () => {
    const c = call({
      participants: new Map<string, CallParticipant>([
        ["b", meshParticipant("b", { displayName: "Bea" }, "connected", 0)],
        ["unnamed:s1", meshParticipant("unnamed:s1", {}, "unnamed", 0)],
      ]),
    });
    // MUTATION: counted as a name — CallKit says "Bea and Friend".
    expect(meshCallTitle(c, "a", "Friend")).toBe("Bea");
    expect(meshTilesOf(c, "a").map(t => t.status)).toEqual(["connected", "unnamed"]);
  });

  it("a party's tile exists before anything of it: born at once, named when the read ends", async () => {
    const c = call();
    const { s } = screen(c);
    s.setStatus("d", "connecting");
    // MUTATION: the tile born after the read — a pair with no tile meanwhile.
    expect(c.participants.get("d")).toMatchObject({ meshStatus: "connecting" });
    await new Promise(r => setImmediate(r));
    expect(c.participants.get("d")?.displayName).toBe("Somebody");
  });
});

describe("a Space", () => {
  function handler(c: Call) {
    const emitted: string[] = [];
    const manager = {
      getCurrentCall: () => c,
      getUserId: () => "a",
      emit: (e: string) => {
        emitted.push(e);
        return true;
      },
    };
    const h = new SignalingHandler(manager as never);
    const leave = (userId: string) =>
      (
        h as unknown as { handleParticipantLeave(p: { callId: string; userId: string }): void }
      ).handleParticipantLeave({ callId: c.callId, userId });
    return { leave, emitted };
  }

  it("a member's own leave frame removes nobody: the SFU and the server decide", () => {
    const c = call({
      isGroupCall: true,
      participants: new Map([["m", { userId: "m" } as CallParticipant]]),
    });
    const { leave, emitted } = handler(c);
    leave("m");
    // MUTATION: deleted as before — a seated member hides from every screen and listens on.
    expect(c.participants.has("m")).toBe(true);
    expect(emitted).toEqual([]);
  });

  it("outside a Space the frame still takes its sender out", () => {
    const c = call({ participants: new Map([["m", { userId: "m" } as CallParticipant]]) });
    const { leave } = handler(c);
    leave("m");
    expect(c.participants.has("m")).toBe(false);
  });
});
