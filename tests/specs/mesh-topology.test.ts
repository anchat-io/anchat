/**
 * Who offers, who restarts, which join a frame belongs to, and what the
 * server's whole-call state asks of this phone (design 1.3;
 * anonymous seats: the state names seats, the roster whose each is).
 *
 * MUTATIONS (each fails the named case, on a Jest-mapped copy):
 *   - restartsIce returns `pairConnectedOnce` for both roles    → "one side of a pair restarts, the 1:1 rule per pair"
 *   - judgeJoinEpoch treats an older join as current            → "drops a frame of an older join by name"
 *   - aggregateState CONNECTED only when every pair is          → "one pair down does not take the call down"
 *   - reconcileMesh skips the join_seq comparison               → "a party that joined again is a new join"
 *   - reconcileMesh ignores this device's own seat              → "this device's seat out of the call ends it here, by its own reason"
 *   - a seat gone SILENT ended instead of taken again           → "this device's seat gone SILENT is taken again, never ended"
 *   - isNewer refuses the same version (a heartbeat's)          → "takes states in version order, a heartbeat's equal one too"
 *   - a seat the roster does not name skipped in silence        → "a seat the roster does not name asks for the rosters"
 */
import {
  aggregateState,
  isPolite,
  judgeJoinEpoch,
  offerTargets,
  restartsIce,
} from "@/calling/mesh/meshTopology";
import { isNewer, reconcileMesh, type RosterEntry } from "@/calling/mesh/meshReconcile";
import type { GroupCallState, SeatState } from "@/calling/mesh/groupCallWire";
import { CallEndReason } from "@/calling/types/CallTypes";

const SEAT = (u: string) => u.repeat(32).slice(0, 32);

function seat(user: string, over: Partial<SeatState> = {}): SeatState {
  return {
    seatId: SEAT(user),
    state: "joined",
    leftReason: null,
    joinSeq: 1,
    removed: false,
    ...over,
  };
}

function state(seats: SeatState[], over: Partial<GroupCallState> = {}): GroupCallState {
  return {
    callId: "f".repeat(32),
    version: 2,
    ended: false,
    endReason: null,
    hostSeatId: null,
    seats,
    ...over,
  };
}

const ringing = (u: string) => seat(u, { state: "ringing", joinSeq: 0 });

const roster = (...users: string[]): Map<string, RosterEntry> =>
  new Map(users.map(u => [SEAT(u), { userId: u, deviceId: null }]));

describe("who offers", () => {
  it("the joiner offers to every party its join answer names, never to itself", () => {
    expect(offerTargets([{ userId: "a" }, { userId: "b" }, { userId: "c" }], "c")).toEqual([
      "a",
      "b",
    ]);
  });

  it("the answerer of a pair is the polite side, as the 1:1 callee", () => {
    expect(isPolite("answerer")).toBe(true);
    expect(isPolite("offerer")).toBe(false);
  });
});

describe("who restarts", () => {
  it("one side of a pair restarts, the 1:1 rule per pair", () => {
    expect(restartsIce("answerer", false)).toBe(true);
    expect(restartsIce("offerer", false)).toBe(false);
    expect(restartsIce("offerer", true)).toBe(true);
    expect(restartsIce("answerer", true)).toBe(false);
  });
});

describe("a frame's join", () => {
  it("drops a frame of an older join by name", () => {
    expect(judgeJoinEpoch(3, 2)).toBe("stale");
  });

  it("tells the same join from a newer one", () => {
    expect(judgeJoinEpoch(2, 2)).toBe("current");
    expect(judgeJoinEpoch(2, 3)).toBe("newer");
    expect(judgeJoinEpoch(null, 1)).toBe("newer");
  });
});

describe("the call's state from its pairs", () => {
  it("one pair down does not take the call down", () => {
    expect(aggregateState(["connected", "reconnecting"])).toBe("connected");
  });

  it("reconnects only while every pair that connected is down", () => {
    expect(aggregateState(["reconnecting", "reconnecting"])).toBe("reconnecting");
    expect(aggregateState(["connecting", "reconnecting"])).toBe("reconnecting");
    expect(aggregateState(["connecting"])).toBe("connecting");
  });

  it("no pair at all says nothing: the call keeps its state", () => {
    // MUTATION: an empty list read as "connecting" — the last party's leave turned a live call
    // CONNECTED -> CONNECTING until the server's end rule ended it.
    expect(aggregateState([])).toBeNull();
  });
});

describe("the server's state against what this phone holds", () => {
  const held = (entries: Array<[string, string | null, number | null]>) =>
    new Map(entries.map(([u, d, s]) => [u, { deviceId: d, joinSeq: s }]));
  const run = (input: {
    held: ReturnType<typeof held>;
    state: GroupCallState;
    roster?: Map<string, RosterEntry>;
  }) =>
    reconcileMesh({
      selfSeatId: SEAT("a"),
      roster: input.roster ?? roster("a", "b", "c", "d", "e"),
      held: input.held,
      state: input.state,
    }).actions;

  it("takes states in version order, a heartbeat's equal one too", () => {
    expect(isNewer(undefined, { version: 1 })).toBe(true);
    expect(isNewer(2, { version: 3 })).toBe(true);
    expect(isNewer(2, { version: 2 })).toBe(true);
    expect(isNewer(3, { version: 2 })).toBe(false);
  });

  it("a party joined that this phone holds as rung is a join, its device to name itself", () => {
    const actions = run({
      held: held([
        ["b", "b-dev", 1],
        ["c", null, null],
      ]),
      state: state([seat("a"), seat("b"), seat("c", { joinSeq: 2 })]),
    });
    expect(actions).toEqual([{ kind: "joined", userId: "c", joinSeq: 2, seatId: SEAT("c") }]);
  });

  it("a party that joined again is a new join", () => {
    const actions = run({
      held: held([["b", "b-dev", 1]]),
      state: state([seat("a"), seat("b", { joinSeq: 3 })]),
    });
    expect(actions).toEqual([{ kind: "joined", userId: "b", joinSeq: 3, seatId: SEAT("b") }]);
  });

  it("a party rung is rung once, and one gone is left with whether they ever answered", () => {
    const actions = run({
      held: held([
        ["b", "b-dev", 1],
        ["d", null, null],
        ["c", "c-dev", 1],
      ]),
      state: state([
        seat("a"),
        seat("b", { state: "gone", leftReason: "LEFT" }),
        ringing("d"),
        ringing("e"),
        seat("c", { state: "gone", leftReason: "MISSED", joinSeq: 0 }),
      ]),
    });
    expect(actions).toEqual([
      { kind: "left", userId: "b", answered: true, reason: "LEFT" },
      { kind: "rung", userId: "e", seatId: SEAT("e") },
      { kind: "left", userId: "c", answered: false, reason: "MISSED" },
    ]);
  });

  describe("per person, never per seat", () => {
    const B1 = "1".repeat(32);
    const B2 = "2".repeat(32);
    const twoSeats = new Map<string, RosterEntry>([
      [SEAT("a"), { userId: "a", deviceId: null }],
      [B1, { userId: "b", deviceId: null }],
      [B2, { userId: "b", deviceId: null }],
    ]);
    const go = (
      seats: SeatState[],
      held: Map<string, { deviceId: string | null; joinSeq: number | null }>,
      showing?: Map<string, string>,
    ) =>
      reconcileMesh({
        selfSeatId: SEAT("a"),
        roster: twoSeats,
        held,
        state: state(seats),
        showing,
      });

    it("a person with one gone and one joined seat is joined, whatever the seats' order", () => {
      const held = new Map([["b", { deviceId: "b-dev", joinSeq: 4 }]]);
      const gone = {
        seatId: B1,
        state: "gone" as const,
        leftReason: "LEFT" as const,
        joinSeq: 2,
        removed: false,
      };
      const joined = {
        seatId: B2,
        state: "joined" as const,
        leftReason: null,
        joinSeq: 4,
        removed: false,
      };
      // MUTATION: the last seat seen taken for the person — the gone one takes b out.
      for (const order of [
        [seat("a"), gone, joined],
        [seat("a"), joined, gone],
      ]) {
        const r = go(order, held, new Map([["b", B2]]));
        expect(r.actions).toEqual([]);
        expect(r.showing.get("b")).toBe(B2);
      }
    });

    it("a person shown on a seat now gone, with a new seat ringing: left, then rung", () => {
      const held = new Map([["b", { deviceId: "b-dev", joinSeq: 2 }]]);
      const r = go(
        [
          seat("a"),
          { seatId: B1, state: "gone", leftReason: "LEFT", joinSeq: 2, removed: false },
          { seatId: B2, state: "ringing", leftReason: null, joinSeq: 0, removed: false },
        ],
        held,
        new Map([["b", B1]]),
      );
      // MUTATION: `rung` alone — the first stay's sessions meet the new stay's frames.
      expect(r.actions).toEqual([
        { kind: "left", userId: "b", answered: true, reason: "LEFT" },
        { kind: "rung", userId: "b", seatId: B2 },
      ]);
      expect(r.showing.get("b")).toBe(B2);
    });

    it("a new seat ringing while the old one still shows joined: left first, the same way", () => {
      const held = new Map([["b", { deviceId: "b-dev", joinSeq: 2 }]]);
      const r = go(
        [seat("a"), { seatId: B2, state: "ringing", leftReason: null, joinSeq: 0, removed: false }],
        held,
      );
      expect(r.actions.map(a => a.kind)).toEqual(["left", "rung"]);
    });

    it("a stale roster's gone seat never takes a ringing one out", () => {
      // b rang on B2 here; a stale roster names B1 (gone) for b as well.
      const held = new Map([["b", { deviceId: null, joinSeq: null }]]);
      const r = go(
        [
          seat("a"),
          { seatId: B1, state: "gone", leftReason: "LEFT", joinSeq: 2, removed: false },
          { seatId: B2, state: "ringing", leftReason: null, joinSeq: 0, removed: false },
        ],
        held,
        new Map([["b", B2]]),
      );
      expect(r.actions).toEqual([]);
    });
  });

  it("a party that said it left under its join is out; under a newer join it is joined", () => {
    const said = (joinSeq: number) =>
      reconcileMesh({
        selfSeatId: SEAT("a"),
        roster: roster("a", "b", "c"),
        held: held([
          ["b", "b-dev", 1],
          ["c", null, null],
        ]),
        state: state([seat("a"), seat("b", { joinSeq }), ringing("c")]),
        saidLeft: new Map([["b", { joinSeq: 1, readAfter: false, overdue: false }]]),
      }).actions;
    // MUTATION: the frame a wake only — b stays held on a join it said it left.
    expect(said(1)).toEqual([{ kind: "left", userId: "b", answered: true, reason: "LEFT" }]);
    expect(said(4)).toEqual([{ kind: "joined", userId: "b", joinSeq: 4, seatId: SEAT("b") }]);
  });

  it("left alone by a party's own word, with nobody ringing, this phone ends its part", () => {
    const actions = reconcileMesh({
      selfSeatId: SEAT("a"),
      roster: roster("a", "b"),
      held: held([["b", "b-dev", 1]]),
      state: state([seat("a"), seat("b")]),
      saidLeft: new Map([["b", { joinSeq: 1, readAfter: true, overdue: false }]]),
    }).actions;
    expect(actions).toEqual([
      { kind: "left", userId: "b", answered: true, reason: "LEFT" },
      { kind: "end", reason: CallEndReason.REMOTE_HANGUP, local: true },
    ]);
  });

  const word = (readAfter = true) => ({ joinSeq: 1, readAfter, overdue: false });
  const LEFT_B = { kind: "left", userId: "b", answered: true, reason: "LEFT" };
  const END = { kind: "end", reason: CallEndReason.REMOTE_HANGUP, local: true };

  it("a word the call was not read after takes the party out and ends nothing", () => {
    const actions = reconcileMesh({
      selfSeatId: SEAT("a"),
      roster: roster("a", "b"),
      held: held([["b", "b-dev", 1]]),
      state: state([seat("a"), seat("b")]),
      saidLeft: new Map([["b", word(false)]]),
    }).actions;
    // MUTATION: the end not waiting for a read after the word — it ends on a state from before
    // an added person joined.
    expect(actions).toEqual([LEFT_B]);
  });

  it("the last of two by the other's word ends its part though someone rings", () => {
    const actions = reconcileMesh({
      selfSeatId: SEAT("a"),
      roster: roster("a", "b", "c"),
      held: held([
        ["b", "b-dev", 1],
        ["c", null, null],
      ]),
      state: state([seat("a"), seat("b"), ringing("c")]),
      saidLeft: new Map([["b", word()]]),
    }).actions;
    // MUTATION: the last-of-two rule dropped — this phone waits for a ring its sender stopped.
    expect(actions).toEqual([LEFT_B, END]);
  });

  it("with another one joined, a party's word ends nothing", () => {
    const actions = reconcileMesh({
      selfSeatId: SEAT("a"),
      roster: roster("a", "b", "c", "d"),
      held: held([
        ["b", "b-dev", 1],
        ["c", "c-dev", 1],
        ["d", null, null],
      ]),
      state: state([seat("a"), seat("b"), seat("c"), ringing("d")]),
      saidLeft: new Map([["b", word()]]),
    }).actions;
    expect(actions).toEqual([LEFT_B]);
  });

  it("two words that leave this phone the only one joined end it", () => {
    const actions = reconcileMesh({
      selfSeatId: SEAT("a"),
      roster: roster("a", "b", "c", "d"),
      held: held([
        ["b", "b-dev", 1],
        ["c", "c-dev", 1],
        ["d", null, null],
      ]),
      state: state([seat("a"), seat("b"), seat("c"), ringing("d")]),
      saidLeft: new Map([
        ["b", word()],
        ["c", word()],
      ]),
    }).actions;
    expect(actions).toEqual([
      LEFT_B,
      { kind: "left", userId: "c", answered: true, reason: "LEFT" },
      END,
    ]);
  });

  it("a joined seat this phone cannot name still counts", () => {
    const actions = reconcileMesh({
      selfSeatId: SEAT("a"),
      roster: roster("a", "b", "d"),
      held: held([
        ["b", "b-dev", 1],
        ["d", null, null],
      ]),
      state: state([seat("a"), seat("b"), seat("x"), ringing("d")]),
      saidLeft: new Map([["b", word()]]),
    }).actions;
    expect(actions).toEqual([LEFT_B, { kind: "unnamed", seatId: SEAT("x"), phase: "joined" }]);
  });

  it("this device's seat out of the call ends it here, by its own reason", () => {
    const out = (leftReason: SeatState["leftReason"]) =>
      run({ held: held([]), state: state([seat("a", { state: "gone", leftReason }), seat("b")]) });
    expect(out("LEFT")).toEqual([{ kind: "end", reason: CallEndReason.LOCAL_HANGUP }]);
    expect(out("ENDED")).toEqual([{ kind: "end", reason: CallEndReason.ENDED_BY_REMOTE }]);
    expect(out("DECLINED")).toEqual([{ kind: "end", reason: CallEndReason.DECLINED }]);
  });

  it("this device's seat gone SILENT is taken again, never ended", () => {
    expect(
      run({
        held: held([["b", "b-dev", 1]]),
        state: state([seat("a", { state: "gone", leftReason: "SILENT" }), seat("b")]),
      }),
    ).toEqual([{ kind: "rebind" }]);
  });

  it("the call ended ends it here", () => {
    expect(
      run({
        held: held([]),
        state: state([seat("a", { state: "gone", leftReason: "ENDED" }), seat("b")], {
          ended: true,
          endReason: "EMPTY",
        }),
      }),
    ).toEqual([{ kind: "end", reason: CallEndReason.REMOTE_HANGUP }]);
  });

  it("a seat the roster does not name asks for the rosters; one gone it no longer names is nobody's", () => {
    expect(
      run({
        held: held([["b", "b-dev", 1]]),
        roster: roster("a", "b"),
        state: state([
          seat("a"),
          seat("b"),
          ringing("x"),
          seat("y", { state: "gone", leftReason: "LEFT" }),
        ]),
      }),
    ).toEqual([{ kind: "unnamed", seatId: SEAT("x"), phase: "ringing" }]);
    expect(
      run({
        held: held([["b", "b-dev", 1]]),
        roster: roster("a", "b"),
        state: state([seat("a"), seat("b"), seat("y", { state: "gone", leftReason: "LEFT" })]),
      }),
    ).toEqual([]);
  });
});
