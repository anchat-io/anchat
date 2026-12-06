/**
 * A batch of opens sees its own steps, keyed by the
 * SESSION it stepped (migration 0071).
 *
 * A pull opens every envelope in a mailbox and saves at the end. Without the
 * batch, two envelopes from one device were both opened from the state before
 * either — the later save threw a step away, and under versioned saves the pull
 * would fail on every attempt instead. And one mailbox may carry envelopes
 * under two sessions with the same device: the crossing that made sibling
 * devices unreadable to each other.
 */
import { SessionBatch } from "@/data/crypto/v2/sessionBatch";
import type { SessionWrite } from "@/data/crypto/v2/ratchetSessionStore";
import { isSessionS2, type AnySessionState } from "@/data/crypto/v2/ratchetSessionWire";
import { suite2Pair } from "../helpers/suite2Session";

const state = (sessionId: string, label = sessionId) =>
  ({ sessionId, label }) as unknown as AnySessionState;
const label = (s: AnySessionState) => (s as unknown as { label: string }).label;

function store() {
  return {
    sessionsForPeer: async () => [{ deviceId: "android-1", sessionId: "s-stored", active: true }],
    loadSession: async (_u: string, d: string, sid: string) =>
      d === "android-1" && sid === "s-stored" ? { state: state("s-stored"), version: 7 } : null,
    holdsSession: async (_u: string, d: string, sid: string) =>
      d === "android-1" && sid === "s-stored",
    senderPurged: async () => false,
    revokedSessionDevice: async () => null,
    handshakeAnswered: async (_spk: string, sessionId: string) => sessionId === "answered-before",
    sessionForHandshake: async (_u: string, d: string, handshakeId: string) =>
      d === "android-1" && handshakeId === "h-stored" ? "s-stored" : null,
    answeredHandshake: async (handshakeId: string) =>
      handshakeId === "h-evicted" ? { evicted: true } : null,
    floors: { floorOf: async () => 1 },
  };
}

/** A store that records what a commit wrote, in order. */
function recorder() {
  const calls: string[] = [];
  const writes: Array<{ sessionId: string; write: SessionWrite; handshakes: number }> = [];
  return {
    calls,
    writes,
    sealInto: async (
      _tx: unknown,
      p: { state: AnySessionState; write: SessionWrite; handshakes?: readonly unknown[] },
    ) => {
      calls.push(`seal:${p.state.sessionId}`);
      writes.push({
        sessionId: p.state.sessionId,
        write: p.write,
        handshakes: p.handshakes?.length ?? 0,
      });
      return { raise: async () => undefined };
    },
    activate: async (_u: string, d: string, sessionId: string) => {
      calls.push(`activate:${d}:${sessionId}`);
    },
  };
}

describe("SessionBatch", () => {
  it("carries a suite-2 session through a batch as it was opened, and saves it once", async () => {
    const { bob } = suite2Pair();
    const batch = new SessionBatch(store());
    batch.record({
      peerUserId: "bob",
      peerDeviceId: "android-1",
      state: bob,
      target: { kind: "handshake" },
    });
    // MUTATION: the batch typed to suite 1 — a later envelope would read a suite-1 state.
    const loaded = await batch.loadSession("bob", "android-1", bob.sessionId, "fresh");
    expect(loaded!.state).toBe(bob);
    expect(isSessionS2(loaded!.state)).toBe(true);
    const r = recorder();
    await batch.commit({} as never, r, "t");
    expect(r.calls).toEqual([`seal:${bob.sessionId}`, `activate:android-1:${bob.sessionId}`]);
  });

  it("hands a later envelope the state an earlier one left", async () => {
    const batch = new SessionBatch(store());
    batch.record({
      peerUserId: "bob",
      peerDeviceId: "android-1",
      state: state("s-stored", "after-first"),
      target: { kind: "receive", version: 7 },
    });
    const loaded = await batch.loadSession("bob", "android-1", "s-stored", "fresh");
    expect(label(loaded!.state)).toBe("after-first");
  });

  it("saves each session once, with the target of its FIRST load", async () => {
    const batch = new SessionBatch(store());
    batch.record({
      peerUserId: "bob",
      peerDeviceId: "android-1",
      state: state("s-stored", "1"),
      target: { kind: "receive", version: 7 },
    });
    // The second open read the batch's own step, whose version means nothing
    // to the stored row.
    batch.record({
      peerUserId: "bob",
      peerDeviceId: "android-1",
      state: state("s-stored", "2"),
      target: { kind: "receive", version: -1 },
    });
    const r = recorder();
    await batch.commit({} as never, r, "t");
    expect(r.writes).toEqual([
      {
        sessionId: "s-stored",
        write: { kind: "receive", sessionId: "s-stored", version: 7, activate: false },
        handshakes: 0,
      },
    ]);
  });

  it("lists a session a handshake created in the batch, ahead of the stored ones", async () => {
    const batch = new SessionBatch(store());
    batch.record({
      peerUserId: "bob",
      peerDeviceId: "android-1",
      state: state("s-new"),
      target: { kind: "handshake" },
    });
    expect((await batch.sessionsForPeer("bob", "fresh")).map(r => r.sessionId)).toEqual([
      "s-new",
      "s-stored",
    ]);
    expect(await batch.loadSession("bob", "android-1", "s-new", "fresh")).not.toBeNull();
  });

  it("keeps two sessions with one device apart, and activates the one written on last", async () => {
    // The crossing: the device's own session and the one a handshake
    // just brought, both carrying envelopes in one pull. Keyed by device, the
    // second would have overwritten the first.
    const batch = new SessionBatch(store());
    batch.record({
      peerUserId: "bob",
      peerDeviceId: "android-1",
      state: state("s-new"),
      target: { kind: "handshake" },
      handshakes: [{ spkId: "spk-1", sessionId: "s-new", handshakeId: null }],
    });
    batch.record({
      peerUserId: "bob",
      peerDeviceId: "android-1",
      state: state("s-stored"),
      target: { kind: "receive", version: 7 },
    });
    const r = recorder();
    await batch.commit({} as never, r, "t");
    // Every state saved before any activation: activating as it went would
    // demote a session whose own save was still to come.
    expect(r.calls).toEqual(["seal:s-new", "seal:s-stored", "activate:android-1:s-stored"]);
    expect(r.writes[0].write).toEqual({ kind: "handshake", activate: false });
  });

  it("saves an active and a retained session of one device, and activates only the one used last", async () => {
    // One mailbox, envelopes under both of a device's stored sessions — the
    // active one and one it keeps to read with. Both states are saved,
    // each against the version it was read at, before any activation.
    const batch = new SessionBatch(store());
    batch.record({
      peerUserId: "bob",
      peerDeviceId: "android-1",
      state: state("s-retained"),
      target: { kind: "receive", version: 3 },
    });
    batch.record({
      peerUserId: "bob",
      peerDeviceId: "android-1",
      state: state("s-stored"),
      target: { kind: "receive", version: 7 },
    });
    batch.record({
      peerUserId: "bob",
      peerDeviceId: "android-1",
      state: state("s-retained", "later"),
      target: { kind: "receive", version: -1 },
    });
    const r = recorder();
    await batch.commit({} as never, r, "t");
    expect(r.calls).toEqual(["seal:s-retained", "seal:s-stored", "activate:android-1:s-retained"]);
    expect(r.writes.map(w => w.write)).toEqual([
      { kind: "receive", sessionId: "s-retained", version: 3, activate: false },
      { kind: "receive", sessionId: "s-stored", version: 7, activate: false },
    ]);
  });

  it("counts a handshake answered earlier in the same batch as answered", async () => {
    // A gateway serving one recorded first message twice in a pull would
    // otherwise reset the session the first copy created, before either is
    // committed.
    const batch = new SessionBatch(store());
    expect(await batch.handshakeAnswered("spk-1", "s-new", "fresh")).toBe(false);
    batch.record({
      peerUserId: "bob",
      peerDeviceId: "android-2",
      state: state("s-new"),
      target: { kind: "handshake" },
      handshakes: [{ spkId: "spk-1", sessionId: "s-new", handshakeId: null }],
    });
    expect(await batch.handshakeAnswered("spk-1", "s-new", "fresh")).toBe(true);
    // A different prekey is a different handshake.
    expect(await batch.handshakeAnswered("spk-2", "s-new", "fresh")).toBe(false);
    // And what the store recorded before the batch still counts.
    expect(await batch.handshakeAnswered("spk-1", "answered-before", "fresh")).toBe(true);
  });

  it("records every handshake a device made within one batch", async () => {
    // B1 then B2 from one device in one pull (a stripped proof forces the
    // second). Two sessions now, each saved with its own handshake, so neither
    // stays replayable; B2, written on last,
    // is the one answered on.
    const batch = new SessionBatch(store());
    batch.record({
      peerUserId: "bob",
      peerDeviceId: "android-2",
      state: state("s-1"),
      target: { kind: "handshake" },
      handshakes: [{ spkId: "spk-1", sessionId: "s-1", handshakeId: null }],
    });
    batch.record({
      peerUserId: "bob",
      peerDeviceId: "android-2",
      state: state("s-2"),
      target: { kind: "handshake" },
      handshakes: [{ spkId: "spk-1", sessionId: "s-2", handshakeId: null }],
    });
    expect(await batch.handshakeAnswered("spk-1", "s-1", "fresh")).toBe(true);
    expect(await batch.handshakeAnswered("spk-1", "s-2", "fresh")).toBe(true);
    const r = recorder();
    await batch.commit({} as never, r, "t");
    expect(r.writes.map(w => [w.sessionId, w.handshakes])).toEqual([
      ["s-1", 1],
      ["s-2", 1],
    ]);
    expect(r.calls.at(-1)).toBe("activate:android-2:s-2");
  });
});

describe("the floor a batch judges against", () => {
  const BOB = { userId: "bob", deviceId: "android-1" };

  it("is the floor the batch will leave: a suite-2 session confirmed earlier in the batch raises it", async () => {
    const { bob } = suite2Pair();
    const confirmed = {
      ...bob,
      expectConfirmation: null,
      sendConfirmation: null,
      pendingHandshake: null,
    } as AnySessionState;
    const batch = new SessionBatch(store());
    expect(await batch.floors.floorOf(BOB, "fresh")).toBe(1);
    batch.record({
      peerUserId: "bob",
      peerDeviceId: "android-1",
      state: confirmed,
      target: { kind: "receive", version: 1 },
    });
    // MUTATION (the store's floor alone): 1 — a suite-1 handshake later in the same pull
    // is answered after the pair confirmed suite 2.
    expect(await batch.floors.floorOf(BOB, "fresh")).toBe(2);
    // Another device of the account keeps its own floor.
    expect(await batch.floors.floorOf({ userId: "bob", deviceId: "android-2" }, "fresh")).toBe(1);
  });

  it("is not raised by a session still owing or awaiting its proof", async () => {
    const { bob } = suite2Pair();
    const batch = new SessionBatch(store());
    batch.record({
      peerUserId: "bob",
      peerDeviceId: "android-1",
      state: { ...bob, sendConfirmation: new Uint8Array(32) } as AnySessionState,
      target: { kind: "receive", version: 1 },
    });
    expect(await batch.floors.floorOf(BOB, "fresh")).toBe(1);
  });
});
