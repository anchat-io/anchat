/**
 * The host removes someone from a group call (up to 4): the wire's new fields, the removed
 * phone's end and its text, the remove control offered on the host's phone alone, and the
 * tile's action then its confirmation.
 *
 * Pure: the wire parser, the reconcile and the dialog flow. The host's op and the wakes run
 * on the REAL MeshCalls in mesh-calls.test.ts.
 */
import { parseGroupCallState } from "@/calling/mesh/groupCallWire";
import { reconcileMesh } from "@/calling/mesh/meshReconcile";
import {
  REMOVE_FROM_CALL_ACTION,
  offerRemoveFromCall,
  pressMeshTile,
  removeConfirmTitle,
} from "@/calling/mesh/removeFromCall";
import { callEndedText } from "@/calling/callEndedText";
import { CallEndReason } from "@/calling/types/CallTypes";

const CALL = "9".repeat(32);
const A = "a".repeat(32);
const B = "b".repeat(32);

describe("the wire", () => {
  it("a state with a host seat and a removed seat parses; one without them, as none", () => {
    const st = parseGroupCallState(
      {
        call_id: CALL,
        version: 4,
        ended: false,
        host_seat_id: A,
        seats: [
          { seat_id: A, state: "joined", join_seq: 1 },
          { seat_id: B, state: "gone", left_reason: "LEFT", join_seq: 2, removed: true },
        ],
      },
      "x",
    );
    expect(st.hostSeatId).toBe(A);
    expect(st.seats.map(s => s.removed)).toEqual([false, true]);
    // A server before it, or a call created with no host: nobody may remove, nobody was.
    // MUTATION: the fields required — every answer of an old server refused.
    const old = parseGroupCallState(
      {
        call_id: CALL,
        version: 1,
        ended: false,
        seats: [{ seat_id: A, state: "joined", join_seq: 1 }],
      },
      "x",
    );
    expect(old.hostSeatId).toBeNull();
    expect(old.seats[0]!.removed).toBe(false);
  });

  it("a seat removed is gone LEFT, or the answer is refused", () => {
    expect(() =>
      parseGroupCallState(
        {
          call_id: CALL,
          version: 1,
          ended: false,
          seats: [{ seat_id: A, state: "joined", join_seq: 1, removed: true }],
        },
        "x",
      ),
    ).toThrow(/removed/);
  });
});

describe("the removed phone", () => {
  const seat = (seatId: string, over: Record<string, unknown> = {}) => ({
    seatId,
    state: "joined" as const,
    leftReason: null,
    joinSeq: 1,
    removed: false,
    ...over,
  });
  const end = (own: Record<string, unknown>) =>
    reconcileMesh({
      selfSeatId: B,
      roster: new Map(),
      held: new Map(),
      state: {
        callId: CALL,
        version: 3,
        ended: false,
        endReason: null,
        hostSeatId: A,
        seats: [seat(A), seat(B, own)],
      },
    }).actions;

  it("its own seat removed ends its part by that name, and reads as any other end", () => {
    // MUTATION: read as a plain leave — the removal is lost from the end's reason.
    expect(end({ state: "gone", leftReason: "LEFT", removed: true })).toEqual([
      { kind: "end", reason: CallEndReason.REMOVED_FROM_CALL },
    ]);
    expect(end({ state: "gone", leftReason: "LEFT" })).toEqual([
      { kind: "end", reason: CallEndReason.LOCAL_HANGUP },
    ]);
    // The text is the plain one: the removed person is not told how it ended.
    expect(callEndedText(false, CallEndReason.REMOVED_FROM_CALL)).toBe("Call Ended");
  });
});

describe("the tile's action", () => {
  function dialogs() {
    const seen: string[] = [];
    let choose: (() => void) | null = null;
    let confirm: (() => void) | null = null;
    return {
      seen,
      pick: () => choose?.(),
      confirm: () => confirm?.(),
      d: {
        sheet: (action: string, cancel: string, onChoose: () => void) => {
          seen.push(`sheet:${action}|${cancel}`);
          choose = onChoose;
        },
        confirm: (title: string, ok: string, cancel: string, onConfirm: () => void) => {
          seen.push(`confirm:${title}|${ok}|${cancel}`);
          confirm = onConfirm;
        },
      },
    };
  }

  it("offers Remove from call, confirms by name, then removes", () => {
    const t = dialogs();
    const removed: string[] = [];
    offerRemoveFromCall({
      userId: "c",
      name: "Cleo",
      canRemove: () => true,
      remove: u => removed.push(u),
      dialogs: t.d,
    });
    expect(t.seen).toEqual(["sheet:Remove from call|Cancel"]);
    t.pick();
    expect(t.seen[1]).toBe("confirm:Remove Cleo from the call?|Remove|Cancel");
    expect(removed).toEqual([]);
    t.confirm();
    expect(removed).toEqual(["c"]);
    expect(REMOVE_FROM_CALL_ACTION).toBe("Remove from call");
    expect(removeConfirmTitle("Cleo")).toBe("Remove Cleo from the call?");
  });

  it("offers nothing for someone this phone may not remove, and removes nobody who left meanwhile", () => {
    const t = dialogs();
    const removed: string[] = [];
    // MUTATION: offered to every tile — a non-host's phone shows a control the server refuses.
    offerRemoveFromCall({
      userId: "c",
      name: "Cleo",
      canRemove: () => false,
      remove: u => removed.push(u),
      dialogs: t.d,
    });
    expect(t.seen).toEqual([]);
    let may = true;
    offerRemoveFromCall({
      userId: "c",
      name: "Cleo",
      canRemove: () => may,
      remove: u => removed.push(u),
      dialogs: t.d,
    });
    t.pick();
    may = false;
    t.confirm();
    expect(removed).toEqual([]);
  });
});

describe("a tap on a tile", () => {
  // The host's phone may remove c; another party's phone may remove nobody.
  function tap(tile: Parameters<typeof pressMeshTile>[0], host: boolean) {
    const seen: string[] = [];
    pressMeshTile(tile, {
      canRemove: id => host && id === "c",
      offer: (id, name) => seen.push(`remove:${id}:${name}`),
      screenTap: () => seen.push("screen"),
    });
    return seen;
  }

  it("reaches Remove on the host's phone, and only the screen's tap on anyone else's", () => {
    const cleo = { userId: "c", displayName: "Cleo" };
    expect(tap(cleo, true)).toEqual(["remove:c:Cleo"]);
    expect(tap(cleo, false)).toEqual(["screen"]);
  });

  it("an own tile or an unnamed tile is the screen's tap, even on the host's phone", () => {
    expect(tap({ userId: "c", displayName: "You", isLocal: true }, true)).toEqual(["screen"]);
    expect(tap({ userId: "c", displayName: "", unnamed: true }, true)).toEqual(["screen"]);
  });
});
