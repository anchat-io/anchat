/**
 * The group channel of `CallCryptoAdapter`: a group call's
 * control frames are sealed on the pairwise MESSAGE sessions, and those
 * sessions land in a transaction before anything leaves — as a message's do.
 */
jest.mock("@/infrastructure/crypto/directTargets", () => ({
  peerTargets: jest.fn(),
}));
jest.mock("@/infrastructure/crypto/deviceRemoved", () => ({
  refuseIfThisDeviceStopped: jest.fn(async () => undefined),
}));

import { inSessionSendLane } from "@/data/crypto/v2/sessionSendLane";
import {
  CallCryptoAdapter,
  CallSessionStore,
  type CallCryptoConfig,
} from "@/infrastructure/crypto/CallCrypto";
import { peerTargets } from "@/infrastructure/crypto/directTargets";
import { parseCallFrame } from "@/data/crypto/v2/callFrame";
import { ConcurrentStateWrite } from "@/data/repositories/ConcurrentStateWrite";
import {
  BoundPlaintextError,
  decodeBoundBody,
  encodeBoundBody,
  LABEL_CALL_FRAME,
  openLabelledText,
  sealLabelled,
} from "@/data/crypto/v2/boundPlaintext";
import { CURRENT_SUITE, requireSessionSuite } from "@/data/crypto/v2/cipherSuite";

const callFrame = (control: Record<string, unknown>, suite = 1) =>
  sealLabelled(LABEL_CALL_FRAME, JSON.stringify({ call_control: control }), suite);

const target = (userId: string, deviceId: string) => ({
  userId,
  deviceId,
  accountPublicKey: new Uint8Array(32),
  roster: {} as never,
});

function adapter(direct: Partial<CallCryptoConfig["direct"]>, order: string[] = []) {
  const config = {
    selfUserId: "alice",
    selfDeviceId: "alice-phone",
    refreshPeerTrust: jest.fn(async () => undefined),
    sessions: { senderPurged: async () => false },
    direct,
    runInTransaction: async <T>(work: (tx: never) => Promise<T>) => {
      order.push("begin");
      const out = await work("tx" as never);
      order.push("commit");
      return out;
    },
  } as unknown as CallCryptoConfig;
  return new CallCryptoAdapter(async () => config);
}

describe("a group call frame on the message sessions", () => {
  beforeEach(() => {
    (peerTargets as jest.Mock).mockImplementation(async (userId: string) => {
      if (userId === "dave") throw new Error("no verified roster");
      return userId === "bob"
        ? [target("bob", "bob-phone"), target("bob", "bob-tablet")]
        : [target("carol", "carol-phone")];
    });
  });

  it("Seals every member device in its send lane, after a step already in one has raised its anchor", async () => {
    const sealToDevices = jest.fn(async ({ targets }: { targets: { deviceId: string }[] }) => ({
      envelopes: new Map(targets.map(t => [t.deviceId, new Uint8Array([1])])),
      sessions: targets.map(t => ({
        peerUserId: "x",
        peerDeviceId: t.deviceId,
        state: { suite: 1 },
      })) as never,
      refused: [],
    }));
    const crypto = adapter({
      sealToDevices: sealToDevices as never,
      commitSessions: jest.fn(async () => async () => undefined),
    });
    let release!: () => void;
    const held = new Promise<void>(r => {
      release = r;
    });
    // Another send step to ONE of the devices (a deposit seal), between its commit and its raise.
    const other = inSessionSendLane("alice", "carol", "carol-phone", () => held);
    const out = crypto.sealForMembers({ type: "call.mute" }, ["bob", "carol"]);
    for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r));
    // MUTATION: no lane in `sealForMembers` — sealed (and committed) beside the other step.
    expect(sealToDevices).not.toHaveBeenCalled();
    release();
    await other;
    await out;
    expect(sealToDevices).toHaveBeenCalledTimes(1);
  });

  it("seals once, commits before returning, and splits the frame per member", async () => {
    const order: string[] = [];
    let sealedPlaintext: Uint8Array = new Uint8Array(0);
    const crypto = adapter(
      {
        sealToDevices: jest.fn(async ({ targets, plaintext }) => {
          order.push("seal");
          // A function of each session's suite: resolved for a suite-1 one.
          sealedPlaintext = typeof plaintext === "function" ? plaintext(1) : plaintext;
          return {
            envelopes: new Map(
              targets.map((t: { deviceId: string }) => [t.deviceId, new Uint8Array([1])]),
            ),
            sessions: targets.map((t: { deviceId: string }) => ({
              peerUserId: "x",
              peerDeviceId: t.deviceId,
              state: { suite: 1 },
            })) as never,
            refused: [],
          };
        }),
        commitSessions: jest.fn(async () => {
          order.push("sessions");
          return async () => {
            order.push("raise");
          };
        }),
      },
      order,
    );
    const out = await crypto.sealForMembers({ type: "call.mute", callId: "c" }, [
      "bob",
      "carol",
      "dave",
    ]);

    expect(order).toEqual(["seal", "begin", "sessions", "commit", "raise"]);
    expect(JSON.parse(openLabelledText(sealedPlaintext, LABEL_CALL_FRAME, 1))).toEqual({
      call_control: { type: "call.mute", callId: "c" },
    });
    // Not a message body: spliced into the message stream, the reader refuses
    // it rather than rendering it as something the member said — by its label:
    // a call frame is padded as content (the relay reads its type), so it
    // passes the size check a message body does and is told apart by what it says.
    expect(() => decodeBoundBody(sealedPlaintext, requireSessionSuite)).toThrow(
      BoundPlaintextError,
    );
    expect(out.unverifiedMembers).toEqual(["dave"]);
    expect([...parseCallFrame(out.whole).envelopes.keys()].sort()).toEqual([
      "bob-phone",
      "bob-tablet",
      "carol-phone",
    ]);
    expect(parseCallFrame(out.whole).channel).toBe("message");
    // One frame, the one signaling-relay delivers to every party: no
    // per-member split is built that nothing sends.
    expect(Object.keys(out).sort()).toEqual(["refused", "unverifiedMembers", "whole"]);
  });

  it("starts over when a session moved under it", async () => {
    let commits = 0;
    const sealToDevices = jest.fn(async () => ({
      envelopes: new Map([["carol-phone", new Uint8Array([1])]]),
      sessions: [{ peerDeviceId: "carol-phone", state: { suite: 1 } }] as never,
      refused: [],
    }));
    const crypto = adapter({
      sealToDevices,
      commitSessions: jest.fn(async () => {
        commits += 1;
        if (commits === 1) throw new ConcurrentStateWrite("session with carol");
        return async () => undefined;
      }),
    });
    await crypto.sealForMembers({ type: "call.mute" }, ["carol"]);
    expect(sealToDevices).toHaveBeenCalledTimes(2);
  });

  it("throws when no member device could be sealed to", async () => {
    const crypto = adapter({
      sealToDevices: jest.fn(async () => ({ envelopes: new Map(), sessions: [], refused: [] })),
      commitSessions: jest.fn(async () => async () => undefined),
    });
    await expect(crypto.sealForMembers({ type: "call.mute" }, ["dave"])).rejects.toThrow(
      "no member device could be sealed to",
    );
  });

  it("opens in a transaction, commits the session, and runs the recovery on a failed proof", async () => {
    const order: string[] = [];
    const frame = {
      type: "call",
      v: 2,
      channel: "message",
      to: { "alice-phone": { s: 1, e: "AQ==" } },
    };
    const opened = adapter(
      {
        openEnvelopeRaw: jest.fn(async () => ({
          ok: true as const,
          plaintext: callFrame({ type: "call.mute", callId: "c" }),
          senderDeviceId: "bob-phone",
          suite: 1,
          confirmed: false,
          commit: async () => {
            order.push("session");
            return async () => {
              order.push("raise");
            };
          },
        })),
      },
      order,
    );
    await expect(opened.openFromMember(frame, "bob")).resolves.toEqual({
      ok: true,
      data: { type: "call.mute", callId: "c" },
      senderDeviceId: "bob-phone",
    });
    expect(order).toEqual(["begin", "session", "commit", "raise"]);

    const recover = jest.fn(async () => undefined);
    const failed = adapter({
      openEnvelopeRaw: jest.fn(async () => ({
        ok: false as const,
        reason: "key-confirmation-failed" as const,
        recover,
      })),
    });
    await expect(failed.openFromMember(frame, "bob")).resolves.toMatchObject({
      ok: false,
      reason: "key-confirmation-failed",
    });
    expect(recover).toHaveBeenCalled();
  });

  it("will not open a 1:1 frame as a group frame", async () => {
    const crypto = adapter({ openEnvelopeRaw: jest.fn() });
    const oneToOne = {
      type: "call",
      v: 2,
      channel: "call",
      to: { "alice-phone": { s: 1, e: "AQ==" } },
    };
    await expect(crypto.openFromMember(oneToOne, "bob")).resolves.toMatchObject({
      ok: false,
      reason: "not-a-frame",
    });
  });

  it("will not read a message body as a call control frame, nor consume it", async () => {
    const frame = {
      type: "call",
      v: 2,
      channel: "message",
      to: { "alice-phone": { s: 1, e: "AQ==" } },
    };
    const commit = jest.fn(async () => async () => undefined);
    const crypto = adapter({
      openEnvelopeRaw: jest.fn(async () => ({
        ok: true as const,
        // A message body, bound and labelled as one.
        plaintext: encodeBoundBody(
          {
            suite: CURRENT_SUITE.id,
            senderUserId: "bob",
            conversationId: "g",
            messageId: "m",
            versionId: "0".repeat(32),
            purpose: "message",
            sentAtMs: 0,
            addressed: [],
            rosterVersions: [],
          },
          { text: "hello" },
          requireSessionSuite,
        ),
        senderDeviceId: "bob-phone",
        suite: 1,
        confirmed: false,
        commit,
      })),
    });
    await expect(crypto.openFromMember(frame, "bob")).resolves.toMatchObject({
      ok: false,
      reason: "malformed",
    });
    // A message spliced into a call frame is not stepped past: it stays a
    // message that can still arrive, not one that later reads as a replay.
    expect(commit).not.toHaveBeenCalled();
  });

  it("a mixed pair: each envelope declares its session's suite, and its plaintext names it", async () => {
    const perDevice = new Map<string, Uint8Array>();
    const crypto = adapter({
      sealToDevices: jest.fn(async ({ targets, plaintext }) => {
        // bob-phone runs suite 2, every other device suite 1.
        const suiteOf = (d: string) => (d === "bob-phone" ? 2 : 1);
        for (const t of targets as readonly { deviceId: string }[]) {
          perDevice.set(
            t.deviceId,
            typeof plaintext === "function" ? plaintext(suiteOf(t.deviceId)) : plaintext,
          );
        }
        return {
          envelopes: new Map(
            (targets as readonly { deviceId: string }[]).map(t => [
              t.deviceId,
              new Uint8Array([1]),
            ]),
          ),
          sessions: (targets as readonly { deviceId: string }[]).map(t => ({
            peerDeviceId: t.deviceId,
            state: { suite: suiteOf(t.deviceId) },
          })) as never,
          refused: [],
        };
      }),
      commitSessions: jest.fn(async () => async () => undefined),
    });
    const out = await crypto.sealForMembers({ type: "call.mute" }, ["bob"]);
    const envelopes = parseCallFrame(out.whole).envelopes;
    // MUTATION: one suite declared for the frame — bob-phone's envelope named suite 1.
    expect(envelopes.get("bob-phone")!.suite).toBe(2);
    expect(envelopes.get("bob-tablet")!.suite).toBe(1);
    // MUTATION: the plaintext under one suite for every session — refused by bob-phone.
    expect(openLabelledText(perDevice.get("bob-phone")!, LABEL_CALL_FRAME, 2)).toContain(
      "call.mute",
    );
    expect(() => openLabelledText(perDevice.get("bob-phone")!, LABEL_CALL_FRAME, 1)).toThrow();
    expect(openLabelledText(perDevice.get("bob-tablet")!, LABEL_CALL_FRAME, 1)).toContain(
      "call.mute",
    );
  });

  it("compares the declaration and the sealed copy with the session that opened it", async () => {
    const frameDeclaring = (s: number) => ({
      type: "call",
      v: 2,
      channel: "message",
      to: { "alice-phone": { s, e: "AQ==" } },
    });
    const opensUnder = (sessionSuite: number, sealedSuite: number) => {
      const commit = jest.fn(async () => async () => undefined);
      return {
        commit,
        crypto: adapter({
          openEnvelopeRaw: jest.fn(async () => ({
            ok: true as const,
            plaintext: callFrame({ type: "call.mute", callId: "c" }, sealedSuite),
            senderDeviceId: "bob-phone",
            suite: sessionSuite,
            confirmed: false,
            commit,
          })),
        }),
      };
    };
    // All three agree on suite 2: read.
    const honest = opensUnder(2, 2);
    await expect(honest.crypto.openFromMember(frameDeclaring(2), "bob")).resolves.toMatchObject({
      ok: true,
      data: { type: "call.mute" },
    });
    // MUTATION: the declaration not compared — an envelope relabelled in flight is read.
    const relabelled = opensUnder(1, 1);
    await expect(relabelled.crypto.openFromMember(frameDeclaring(2), "bob")).resolves.toMatchObject(
      { ok: false, reason: "bound-field-mismatch" },
    );
    expect(relabelled.commit).not.toHaveBeenCalled();
    // MUTATION: the sealed copy not compared — a suite-1 session reads a suite-2 plaintext.
    const crossed = opensUnder(1, 2);
    await expect(crossed.crypto.openFromMember(frameDeclaring(1), "bob")).resolves.toMatchObject({
      ok: false,
      reason: "bound-field-mismatch",
    });
    expect(crossed.commit).not.toHaveBeenCalled();
  });

  it("opens a handshake only as an invite, and nothing but a handshake as one", async () => {
    // Kind byte first: 4 = handshake, 2 = ratchet. Refused before any crypto
    // runs, so the rule holds whatever the envelope carries.
    const frameOf = (kind: number) => ({
      type: "call",
      v: 2,
      channel: "call",
      to: { "alice-phone": { s: 1, e: Buffer.from([kind, 0, 0]).toString("base64") } },
    });
    const crypto = adapter({});
    const store = new CallSessionStore();
    await expect(crypto.open(store, frameOf(4), "bob", "session")).resolves.toMatchObject({
      ok: false,
      reason: "unexpected-envelope",
    });
    await expect(crypto.open(store, frameOf(2), "bob", "handshake")).resolves.toMatchObject({
      ok: false,
      reason: "unexpected-envelope",
    });
  });
});

describe("a 1:1 call frame from an account that vanished", () => {
  it("is refused by name before the frame is read — no prekey is spent on it", async () => {
    const config = {
      selfUserId: "alice",
      selfDeviceId: "alice-phone",
      sessions: { senderPurged: jest.fn(async (userId: string) => userId === "bob") },
    } as unknown as CallCryptoConfig;
    const crypto = new CallCryptoAdapter(async () => config);

    // MUTATION: drop the look at the tombstone from `CallCryptoAdapter.open`.
    expect(await crypto.open(new CallSessionStore(), {}, "bob", "handshake")).toEqual({
      ok: false,
      reason: "sender-purged",
    });
    // The same frame from anyone else is read, and is not a call frame.
    expect(await crypto.open(new CallSessionStore(), {}, "carol", "handshake")).toMatchObject({
      ok: false,
      reason: "not-a-frame",
    });
  });
});
