/**
 * A group call's frames are per pair (over doors):
 * each a `group.*` call event sealed to the party's JOINED device alone, opened
 * only from a party, on the device that joined — a device the party names with
 * its first frame of a join the server confirmed (the seats name nobody). The
 * 1:1 call's sessions move to the group call unopened: the pair of the two
 * original parties needs no handshake. Every frame is judged by its counter.
 *
 * The REAL MeshSignaling and CallSessionStore over a scripted CallCrypto: a
 * frame is `{kind, device, data}`, a handshake opens a session in the store it
 * is opened into, a session frame opens only where a session is held.
 *
 * MUTATIONS (each fails the named case, on a Jest-mapped copy):
 *   - send() seals to every target of a party whose device is known      → "seals to the joined device alone, as a group call event"
 *   - receive() accepts a sender that is not a party                       → "hears no one who is not a party"
 *   - a handshake of a join not seen yet accepted at once                  → "holds a handshake of a join it has not seen, and asks for it to be confirmed"
 *   - releaseUnannounced skips the join comparison                         → "releases the held handshake only for the join the server confirmed"
 *   - the counter not judged                                               → "drops a frame it already took as CALL_FRAME_REPLAYED"
 *   - receive() opens frames side by side (no turn)                        → "opens a party's frames in the order they came: the offer behind its handshake"
 *   - a joined party's device not named by its first frame                 → "a party joined on a device not named yet: sealed to all its devices, named by its answer"
 *   - a session frame of a party held as rung taken at once                → "an invitee's offer on the session its ring made waits, held as rung, for its join to be confirmed"
 */
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { MeshSignaling, fromMeshEvent, toMeshEvent } from "@/calling/mesh/MeshSignaling";
import { CallSessionStore } from "@/core/use-cases/calls/callSessions";
import { logger } from "@/infrastructure/logger";

type Frame = { kind: "hs" | "msg"; device: string; data: Record<string, unknown> };

function fakeCrypto(devices: (userId: string) => string[] = u => [`${u}-dev`, `${u}-other`]) {
  const sealed: Array<{ targets: string[]; data: Record<string, unknown> }> = [];
  const crypto = {
    targetsFor: async (userId: string) => devices(userId).map(deviceId => ({ userId, deviceId })),
    seal: async (
      store: CallSessionStore,
      data: Record<string, unknown>,
      targets: Array<{ userId: string; deviceId: string }>,
    ) => {
      sealed.push({ targets: targets.map(t => t.deviceId), data });
      for (const t of targets) {
        if (!store.devicesOf(t.userId).includes(t.deviceId)) {
          store.save(t.userId, t.deviceId, { sessionId: "s" } as never);
        }
      }
      return { frame: { kind: "msg" }, refused: [] };
    },
    open: async (store: CallSessionStore, frame: Frame, sender: string, expect: string) => {
      if ((frame.kind === "hs") !== (expect === "handshake")) {
        return { ok: false, reason: "unexpected-envelope" };
      }
      if (frame.kind === "msg" && !store.devicesOf(sender).includes(frame.device)) {
        return { ok: false, reason: "no-session" };
      }
      if (frame.kind === "hs") store.save(sender, frame.device, { sessionId: "s" } as never);
      return { ok: true, data: frame.data, senderDeviceId: frame.device };
    },
  };
  return { crypto, sealed };
}

function setup(store = new CallSessionStore()) {
  const { crypto, sealed } = fakeCrypto();
  const delivered: Array<{ to: string; type: string }> = [];
  const unannounced: Array<[string, number]> = [];
  const mesh = new MeshSignaling(
    "g1",
    store,
    () => crypto as never,
    async (to, type) => {
      delivered.push({ to, type });
    },
    (userId, joinSeq) => unannounced.push([userId, joinSeq]),
  );
  return { mesh, sealed, delivered, store, unannounced };
}

let n = 0;
const ev = (type: string, body: Record<string, unknown>, callId = "g1") => ({
  call_id: callId,
  n: n++,
  type,
  body,
});
const offerEv = (joinSeq: number) =>
  ev("group.offer", { join_seq: joinSeq, offer_seq: 1, sdp: "{}" });
const frame = (
  from: string,
  device: string,
  kind: "hs" | "msg",
  data: Record<string, unknown>,
) => ({
  userId: from,
  data: { kind, device, data },
});
const offer = (from: string, device: string, kind: "hs" | "msg" = "hs", joinSeq = 1) =>
  frame(from, device, kind, offerEv(joinSeq));

beforeEach(() => jest.clearAllMocks());

it("the handler's frames and the wire's events are one another, field for field", () => {
  const offerFrame = {
    type: "call.mesh.offer",
    callId: "g1",
    senderId: "a",
    joinSeq: 2,
    offerSeq: 3,
    sdp: "{}",
  };
  const event = toMeshEvent("g1", 7, offerFrame);
  expect(event).toEqual({
    call_id: "g1",
    n: 7,
    type: "group.offer",
    body: { join_seq: 2, offer_seq: 3, sdp: "{}" },
  });
  expect(fromMeshEvent(event, "a")).toEqual([offerFrame]);
  const ice = toMeshEvent("g1", 8, {
    type: "call.mesh.ice",
    joinSeq: 2,
    candidate: JSON.stringify({ candidate: "c", sdpMid: "0", sdpMLineIndex: 0 }),
  });
  expect(fromMeshEvent(ice, "a")[0]).toMatchObject({ type: "call.mesh.ice", joinSeq: 2 });
  expect(() => toMeshEvent("g1", 9, { type: "call.offer" })).toThrow(/no group call frame/);
  // A party's leave carries its own join: a leave of an earlier join is
  // never read as one of a later. MUTATION: the join left out — the event is refused.
  const leave = toMeshEvent("g1", 10, { type: "group.leave", joinSeq: 4 });
  expect(leave).toEqual({ call_id: "g1", n: 10, type: "group.leave", body: { join_seq: 4 } });
  expect(fromMeshEvent(leave, "a")).toEqual([
    { callId: "g1", senderId: "a", type: "group.leave", joinSeq: 4 },
  ]);
});

it("seals to the joined device alone, as a group call event", async () => {
  const { mesh, sealed, delivered } = setup();
  await mesh.partyJoined({ userId: "b", deviceId: "b-dev", joinSeq: 1 });
  await mesh.send("b", {
    type: "call.mesh.ice",
    callId: "g1",
    joinSeq: 1,
    candidate: JSON.stringify({ candidate: "c", sdpMid: null, sdpMLineIndex: null }),
  });
  expect(sealed[0].targets).toEqual(["b-dev"]);
  expect(sealed[0].data).toMatchObject({ call_id: "g1", type: "group.ice" });
  expect(delivered).toEqual([{ to: "b", type: "call.mesh.ice" }]);
});

it("a party joined on a device not named yet: sealed to all its devices, named by its answer", async () => {
  const { mesh, sealed, store } = setup();
  await mesh.partyJoined({ userId: "c", deviceId: null, joinSeq: 3 });
  await mesh.send("c", { type: "call.mesh.offer", joinSeq: 4, offerSeq: 1, sdp: "{}" });
  expect(sealed[0].targets).toEqual(["c-dev", "c-other"]);
  const answer = frame(
    "c",
    "c-other",
    "msg",
    ev("group.answer", { join_seq: 3, answers_offer: 1, sdp: "{}" }),
  );
  const out = await mesh.receive(answer);
  expect(out.map(o => o.data.type)).toEqual(["call.mesh.answer"]);
  expect(mesh.party("c")?.deviceId).toBe("c-other");
  expect(store.devicesOf("c")).toEqual(["c-other"]);
});

it("refuses to send to a party that has not joined", async () => {
  const { mesh } = setup();
  await mesh.partyJoined({ userId: "c", deviceId: null, joinSeq: null });
  await expect(mesh.send("c", { type: "call.mesh.offer" })).rejects.toThrow(/has not joined/);
});

it("broadcasts a media state to every joined party, each sealed for itself", async () => {
  const { mesh, delivered } = setup();
  await mesh.partyJoined({ userId: "b", deviceId: "b-dev", joinSeq: 1 });
  await mesh.partyJoined({ userId: "c", deviceId: "c-dev", joinSeq: 2 });
  await mesh.partyJoined({ userId: "d", deviceId: null, joinSeq: null });
  await mesh.broadcast({ type: "group.media", audio: true, video: false });
  expect(delivered.map(d => d.to).sort()).toEqual(["b", "c"]);
});

it("hears no one who is not a party", async () => {
  const { mesh } = setup();
  expect(await mesh.receive(offer("x", "x-dev"))).toEqual([]);
  expect(logger.warn).toHaveBeenCalledWith("call.mesh.frame_dropped", expect.anything());
});

it("opens the joiner's handshake under the join it holds, and names its device", async () => {
  const { mesh } = setup();
  await mesh.partyJoined({ userId: "c", deviceId: null, joinSeq: 2 });
  const out = await mesh.receive(offer("c", "c-dev", "hs", 2));
  expect(out.map(o => [o.from, o.data.type])).toEqual([["c", "call.mesh.offer"]]);
  expect(mesh.party("c")?.deviceId).toBe("c-dev");
});

it("holds a handshake of a join it has not seen, and asks for it to be confirmed", async () => {
  const { mesh, unannounced } = setup();
  await mesh.partyJoined({ userId: "c", deviceId: null, joinSeq: null });
  expect(await mesh.receive(offer("c", "c-dev", "hs", 2))).toEqual([]);
  expect(unannounced).toEqual([["c", 2]]);
  const released = await mesh.partyJoined({ userId: "c", deviceId: null, joinSeq: 2 });
  expect(released.map(o => o.data.type)).toEqual(["call.mesh.offer"]);
  expect(mesh.party("c")?.deviceId).toBe("c-dev");
});

it("an invitee's offer on the session its ring made waits, held as rung, for its join to be confirmed", async () => {
  // The adder sealed the ring to every device of the invitee (sessions with each):
  // the device that joined offers on its session, before this phone's heartbeat saw
  // the join.
  const store = new CallSessionStore();
  store.save("c", "c-dev", { sessionId: "ring" } as never);
  store.save("c", "c-other", { sessionId: "ring" } as never);
  const { mesh, unannounced } = setup(store);
  await mesh.partyJoined({ userId: "c", deviceId: null, joinSeq: null });
  expect(await mesh.receive(offer("c", "c-dev", "msg", 3))).toEqual([]);
  expect(unannounced).toEqual([["c", 3]]);
  const released = await mesh.partyJoined({ userId: "c", deviceId: null, joinSeq: 3 });
  expect(released.map(o => o.data.type)).toEqual(["call.mesh.offer"]);
  expect(mesh.party("c")?.deviceId).toBe("c-dev");
  expect(store.devicesOf("c")).toEqual(["c-dev"]);
});

it("releases the held handshake only for the join the server confirmed", async () => {
  const { mesh, store } = setup();
  await mesh.partyJoined({ userId: "c", deviceId: null, joinSeq: null });
  await mesh.receive(offer("c", "c-other", "hs", 2));
  // The server says the seat joined under 3 (another device, later): not this handshake's.
  expect(await mesh.partyJoined({ userId: "c", deviceId: null, joinSeq: 3 })).toEqual([]);
  // Nothing of it is kept: no session with a device that is not in the call.
  expect(store.devicesOf("c")).toEqual([]);
});

it("drops a frame it already took as CALL_FRAME_REPLAYED", async () => {
  const { mesh } = setup();
  await mesh.partyJoined({ userId: "c", deviceId: "c-dev", joinSeq: 2 });
  const once = offer("c", "c-dev", "hs", 2);
  expect(await mesh.receive(once)).toHaveLength(1);
  const again = frame("c", "c-dev", "msg", once.data.data);
  expect(await mesh.receive(again)).toEqual([]);
  expect(logger.info).toHaveBeenCalledWith("call.frame_replayed", expect.anything());
});

it("opens a frame that came before its handshake once the handshake did", async () => {
  const { mesh } = setup();
  await mesh.partyJoined({ userId: "c", deviceId: "c-dev", joinSeq: 2 });
  const ice = frame(
    "c",
    "c-dev",
    "msg",
    ev("group.ice", {
      join_seq: 2,
      candidates: [{ candidate: "c", sdpMid: null, sdpMLineIndex: null }],
    }),
  );
  expect(await mesh.receive(ice)).toEqual([]);
  const out = await mesh.receive(offer("c", "c-dev", "hs", 2));
  expect(out.map(o => o.data.type)).toEqual(["call.mesh.offer", "call.mesh.ice"]);
});

it("drops a frame sealed for another call, or that is no call event", async () => {
  const { mesh } = setup();
  await mesh.partyJoined({ userId: "c", deviceId: "c-dev", joinSeq: 2 });
  const other = frame("c", "c-dev", "hs", { ...offerEv(2), call_id: "other" });
  expect(await mesh.receive(other)).toEqual([]);
  const junk = frame("c", "c-dev", "hs", { type: "call.mesh.offer", callId: "g1" });
  expect(await mesh.receive(junk)).toEqual([]);
});

it("keeps the 1:1 call's session: the original pair opens with no new handshake", async () => {
  const store = new CallSessionStore();
  store.save("b", "b-dev", { sessionId: "s" } as never);
  const { mesh, sealed } = setup(store);
  await mesh.partyJoined({ userId: "b", deviceId: "b-dev", joinSeq: 1 });
  const out = await mesh.receive(offer("b", "b-dev", "msg", 1));
  expect(out).toHaveLength(1);
  await mesh.send("b", { type: "call.mesh.answer", joinSeq: 2, answersOffer: 1, sdp: "{}" });
  expect(store.devicesOf("b")).toEqual(["b-dev"]);
  expect(sealed).toHaveLength(1);
});

it("a re-bind on the same device keeps its session: its next frames name the new join", async () => {
  const store = new CallSessionStore();
  store.save("b", "b-dev", { sessionId: "old" } as never);
  const { mesh } = setup(store);
  await mesh.partyJoined({ userId: "b", deviceId: "b-dev", joinSeq: 1 });
  await mesh.partyJoined({ userId: "b", deviceId: null, joinSeq: 4 });
  expect(store.devicesOf("b")).toEqual(["b-dev"]);
  const out = await mesh.receive(offer("b", "b-dev", "msg", 4));
  expect(out).toHaveLength(1);
  expect(mesh.party("b")).toEqual({ userId: "b", deviceId: "b-dev", joinSeq: 4 });
});

it("forgets a party that left: its frames are no one's", async () => {
  const { mesh } = setup();
  await mesh.partyJoined({ userId: "c", deviceId: "c-dev", joinSeq: 2 });
  await mesh.partyLeft("c");
  expect(await mesh.receive(offer("c", "c-dev", "hs", 2))).toEqual([]);
});

it("a party that leaves while its frame is being opened: the frame is dropped by name, nothing throws", async () => {
  const { crypto } = fakeCrypto();
  let release!: () => void;
  const gate = new Promise<void>(r => (release = r));
  const slow = {
    ...crypto,
    open: async (...args: Parameters<typeof crypto.open>) => {
      await gate;
      return crypto.open(...args);
    },
  };
  const mesh = new MeshSignaling(
    "g1",
    new CallSessionStore(),
    () => slow as never,
    async () => undefined,
  );
  await mesh.partyJoined({ userId: "c", deviceId: "c-dev", joinSeq: 2 });
  const opening = mesh.receive(offer("c", "c-dev", "hs", 2));
  const leaving = mesh.partyLeft("c");
  release();
  // In the opening turn: the frame being opened finishes first, then the party goes.
  // MUTATION: partyLeft outside the turn and `admit`'s non-null assertion — a TypeError.
  await expect(opening).resolves.toHaveLength(1);
  await leaving;
  expect(mesh.party("c")).toBeUndefined();
  // A frame opened after the leave: no party, dropped by name.
  expect(await mesh.receive(offer("c", "c-dev", "hs", 2))).toEqual([]);
});

it("seals nothing for a party that left while its devices were read", async () => {
  const { crypto, sealed } = fakeCrypto();
  let release!: () => void;
  const gate = new Promise<void>(r => (release = r));
  const slow = {
    ...crypto,
    targetsFor: async (u: string) => {
      await gate;
      return crypto.targetsFor(u);
    },
  };
  const delivered: string[] = [];
  const mesh = new MeshSignaling(
    "g1",
    new CallSessionStore(),
    () => slow as never,
    async to => {
      delivered.push(to);
    },
  );
  await mesh.partyJoined({ userId: "c", deviceId: "c-dev", joinSeq: 2 });
  const sending = mesh.send("c", { type: "group.media", audio: true, video: false });
  await mesh.partyLeft("c");
  release();
  await sending;
  // MUTATION: the party not read again after the wait — a handshake to a party that left.
  expect(sealed).toEqual([]);
  expect(delivered).toEqual([]);
});

it("hands on what came on the 1:1 call before the hand-over, judged as if it came now", async () => {
  const { mesh } = setup();
  await mesh.partyJoined({ userId: "b", deviceId: "b-dev", joinSeq: 2 });
  const out = await mesh.receiveOpened(
    "b",
    "b-dev",
    ev("group.media", { audio: false, video: true }),
  );
  expect(out.map(o => o.data)).toEqual([
    { callId: "g1", senderId: "b", type: "group.media", audio: false, video: true },
  ]);
});

it("opens a party's frames in the order they came: the offer behind its handshake", async () => {
  // The joiner's first candidate was the pair's handshake,
  // its offer a session frame right behind it. Opened side by side, the offer
  // read "no session yet" while the handshake was still opening, was held only
  // after the handshake had replayed what was held, and waited for good.
  const { crypto } = fakeCrypto();
  const gates: Array<() => void> = [];
  const gatedOpen = crypto.open;
  const gated = {
    ...crypto,
    open: async (...args: Parameters<typeof gatedOpen>) => {
      await new Promise<void>(release => gates.push(release));
      return gatedOpen(...args);
    },
  };
  const mesh = new MeshSignaling(
    "g1",
    new CallSessionStore(),
    () => gated as never,
    async () => undefined,
  );
  await mesh.partyJoined({ userId: "d", deviceId: "d-dev", joinSeq: 1 });
  const candidate = frame(
    "d",
    "d-dev",
    "hs",
    ev("group.ice", {
      join_seq: 1,
      candidates: [{ candidate: "c", sdpMid: null, sdpMLineIndex: null }],
    }),
  );
  const first = mesh.receive(candidate);
  const second = mesh.receive(offer("d", "d-dev", "msg", 1));
  const settled = Promise.all([first, second]);
  let done = false;
  void settled.then(() => (done = true));
  while (!done) {
    await new Promise(r => setImmediate(r));
    gates.shift()?.();
  }
  const [a, b] = await settled;
  expect([...a, ...b].map(o => o.data.type)).toEqual(["call.mesh.ice", "call.mesh.offer"]);
});
