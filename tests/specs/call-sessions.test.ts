/**
 * Call signaling on v2, both halves.
 *
 * A call's frames go through the direct-message pipeline in the CALL domain,
 * over sessions that exist only in the call's own store. What this pins:
 * - an invite opens on the callee, and the call continues both ways on the
 *   sessions the invite created, including the key confirmation;
 * - the call domain is a different root: a message reader cannot open an
 *   invite, and an invite cannot spend a message-pool one-time prekey;
 * - the one-time prekey is deleted before the session is kept, and a
 *   failed delete keeps nothing;
 * - two calls share nothing, and a cleared call holds nothing;
 * - seals and opens of one call run in turn, so a burst cannot reuse a key.
 */
import { rpcPrekeyBundle } from "@/core/use-cases/session/establishSession";
import * as SecureStore from "expo-secure-store";

import {
  CallSessionStore,
  openCallFrame,
  sealCallFrame,
  type OpenCallDeps,
  type SealCallDeps,
} from "@/core/use-cases/calls/callSessions";
import { openDirectEnvelope } from "@/core/use-cases/messages/decryptDirectMessage";
import type { RatchetTarget } from "@/core/use-cases/messages/encryptDirectMessage";
import { encodeCredential } from "@/data/crypto/v2/credentialWire";
import { getWrapKey } from "@/data/crypto/v2/secretStore";
import { deriveInstallSalt } from "@/data/crypto/v2/installSalt";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { freshRatchetKeysS2 } from "@/infrastructure/crypto/freshKeys";
import { __resetSendHighwaterCache } from "@/data/crypto/v2/sendHighwater";
import type { PrekeyPool } from "@/data/repositories/DevicePrekeySecretRepository";

import {
  ALICE,
  ALICE_DEVICE,
  BOB,
  BOB_DEVICE,
  freshKeys,
  judge,
  judgeDevice,
  party,
  prekeyStore,
  type Party,
  JUDGE_NOW_MS,
} from "../helpers/v2Party";
import { OTHER_SUITE, registerOtherSuite } from "../helpers/otherSuite";
import {
  decodeRatchetEnvelope,
  envelopeKind,
  ENVELOPE_RATCHET,
} from "@/data/crypto/v2/directEnvelope";
import { asSuite2, readS2, suite2Pair } from "../helpers/suite2Session";

const NOW_ISO = "2026-09-20T12:00:00.000Z";
/** The same instant as `NOW_ISO` — one clock, not two that disagree by a year. */
const NOW_MS = Date.parse(NOW_ISO);

beforeAll(() => runRngHealthCheck());

const keys = freshKeys();

/** The floors of pairs that never confirmed anything above suite 1: the lowest suite. */
const NO_FLOOR_RAISED = { floorOf: async () => 1 };

/** One side of a call: its identity, its sealed prekeys, what it asked the server. */
async function side(p: Party, rootId: string, opkPool: PrekeyPool) {
  const wrapKey = await getWrapKey(rootId);
  const prekeys = prekeyStore(p, wrapKey, opkPool);
  const fetches: Array<Record<string, unknown>> = [];
  const consumed: string[] = [];
  return {
    p,
    prekeys,
    fetches,
    consumed,
    sealDeps: (peer: Party, withOpk = true): SealCallDeps => ({
      prekeyBundle: rpcPrekeyBundle({
        invoke: (async (_op: string, payload: unknown) => {
          fetches.push(payload as Record<string, unknown>);
          return peer.bundle(withOpk);
        }) as never,
      }),
      selfDeviceId: p.deviceId,
      selfIdentity: { secret: p.identity.secretKey, public: p.identity.publicKey },
      selfCredential: async () => encodeCredential(p.signedCredential),
      installSalt: deriveInstallSalt(wrapKey),
      freshRatchetKeys: keys.ratchet,
      freshRatchetKeysS2,
      freshEphemeralKeys: keys.ephemeral,
      freshOuterSealKeys: keys.outer,
      serverTime: { nowMs: () => JUDGE_NOW_MS },
      // No pair here confirmed anything above suite 1 (the floors: call-suite-floor.test.ts).
      callFloors: NO_FLOOR_RAISED,
    }),
    openDeps: (overrides: Partial<OpenCallDeps> = {}): OpenCallDeps => ({
      authenticateInitiator: judge,
      judgeSendingDevice: judgeDevice,
      prekeySecrets: prekeys,
      selfDeviceId: p.deviceId,
      wrapKey,
      installSalt: deriveInstallSalt(wrapKey),
      consumeOneTimePrekey: async keyId => {
        consumed.push(keyId);
        prekeys.consume(keyId);
      },
      callFloors: NO_FLOOR_RAISED,
      ...overrides,
    }),
  };
}

function targetOf(p: Party): RatchetTarget {
  return {
    userId: p.userId,
    deviceId: p.deviceId,
    accountPublicKey: p.account.publicKey,
    roster: p.roster(),
  };
}

describe("a call's signaling on v2 sessions", () => {
  let alice: Party;
  let bob: Party;

  beforeEach(() => {
    (SecureStore as unknown as { __store: Map<string, string> }).__store.clear();
    __resetSendHighwaterCache();
    alice = party(ALICE, ALICE_DEVICE, 0x10);
    bob = party(BOB, BOB_DEVICE, 0x40);
  });

  it("refuses a frame whose declared suite is not the sealed one, keeping nothing", async () => {
    const unregister = registerOtherSuite();
    try {
      const caller = await side(alice, "root-alice", "call");
      const callee = await side(bob, "root-bob", "call");
      const callerStore = new CallSessionStore();
      const calleeStore = new CallSessionStore();
      const invite = await sealCallFrame(
        callerStore,
        {
          plaintext: '{"type":"call.invite"}',
          targets: [targetOf(bob)],
          nowIso: NOW_ISO,
          nowMs: NOW_MS,
        },
        caller.sealDeps(bob),
      );
      // The frame's open `suite` edited to another known one: the plaintext
      // inside says what it was sealed under.
      const edited = await openCallFrame(
        calleeStore,
        {
          envelope: invite.envelopes.get(BOB_DEVICE)!.envelope,
          senderUserId: ALICE,
          nowMs: NOW_MS,
          declaredSuite: OTHER_SUITE,
        },
        callee.openDeps(),
      );
      // MUTATION: the declared copy not compared — the frame is read.
      expect(edited).toMatchObject({ ok: false, reason: "bound-field-mismatch" });
      expect((edited as { detail?: string }).detail).toContain("SUITE_MISMATCH");
      // Read before anything is kept: no session, and no one-time prekey spent,
      // for a frame that was refused.
      expect(calleeStore.devicesOf(ALICE)).toEqual([]);
      expect(callee.consumed).toEqual([]);
    } finally {
      unregister();
    }
  });

  it("opens the invite on the callee and continues both ways, confirmation included", async () => {
    const caller = await side(alice, "root-alice", "call");
    const callee = await side(bob, "root-bob", "call");
    const callerStore = new CallSessionStore();
    const calleeStore = new CallSessionStore();

    const invite = await sealCallFrame(
      callerStore,
      {
        plaintext: '{"type":"call.invite"}',
        targets: [targetOf(bob)],
        nowIso: NOW_ISO,
        nowMs: NOW_MS,
      },
      caller.sealDeps(bob),
    );
    // The bundle came from the CALL pool.
    expect(caller.fetches).toEqual([{ user_id: BOB, device_id: BOB_DEVICE, pool: "call" }]);
    // Every build accepts {2} after the cut: a call's session is suite 2, declared per envelope.
    expect(invite.envelopes.get(BOB_DEVICE)!.suite).toBe(2);
    expect(callerStore.devicesOf(BOB)).toEqual([BOB_DEVICE]);

    const opened = await openCallFrame(
      calleeStore,
      {
        envelope: invite.envelopes.get(BOB_DEVICE)!.envelope,
        senderUserId: ALICE,
        nowMs: NOW_MS,
        declaredSuite: invite.envelopes.get(BOB_DEVICE)!.suite,
      },
      callee.openDeps(),
    );
    expect(opened).toEqual({
      ok: true,
      plaintext: '{"type":"call.invite"}',
      senderDeviceId: ALICE_DEVICE,
    });
    expect(callee.consumed).toEqual(["opk-1"]);
    expect(calleeStore.devicesOf(ALICE)).toEqual([ALICE_DEVICE]);

    // The callee's first frame back carries the key-confirmation proof; the caller accepts it.
    const ring = await sealCallFrame(
      calleeStore,
      {
        plaintext: '{"type":"call.ring"}',
        targets: [targetOf(alice)],
        nowIso: NOW_ISO,
        nowMs: NOW_MS + 1,
      },
      callee.sealDeps(alice),
    );
    expect(callee.fetches).toEqual([]);
    const heard = await openCallFrame(
      callerStore,
      {
        envelope: ring.envelopes.get(ALICE_DEVICE)!.envelope,
        senderUserId: BOB,
        nowMs: NOW_MS + 1,
        declaredSuite: ring.envelopes.get(ALICE_DEVICE)!.suite,
      },
      caller.openDeps(),
    );
    expect(heard).toMatchObject({
      ok: true,
      plaintext: '{"type":"call.ring"}',
      senderDeviceId: BOB_DEVICE,
    });

    // And onward, after the first turn.
    const offer = await sealCallFrame(
      callerStore,
      {
        plaintext: '{"type":"call.offer"}',
        targets: [targetOf(bob)],
        nowIso: NOW_ISO,
        nowMs: NOW_MS + 2,
      },
      caller.sealDeps(bob),
    );
    expect(caller.fetches).toHaveLength(1);
    const got = await openCallFrame(
      calleeStore,
      {
        envelope: offer.envelopes.get(BOB_DEVICE)!.envelope,
        senderUserId: ALICE,
        nowMs: NOW_MS + 2,
        declaredSuite: offer.envelopes.get(BOB_DEVICE)!.suite,
      },
      callee.openDeps(),
    );
    expect(got).toMatchObject({ ok: true, plaintext: '{"type":"call.offer"}' });
  });

  it("survives the callee's first frame being lost", async () => {
    // The callee answered while the caller's socket was down: the answer — its
    // first frame, and once the only one with the proof — never reached the
    // caller. The ICE candidate after it must still open, or the caller drops
    // the session and every frame of the call after it is unreadable.
    const caller = await side(alice, "root-alice", "call");
    const callee = await side(bob, "root-bob", "call");
    const callerStore = new CallSessionStore();
    const calleeStore = new CallSessionStore();
    const seal = (
      store: CallSessionStore,
      plaintext: string,
      to: Party,
      deps: SealCallDeps,
      at: number,
    ) =>
      sealCallFrame(
        store,
        { plaintext, targets: [targetOf(to)], nowIso: NOW_ISO, nowMs: NOW_MS + at },
        deps,
      );

    const invite = await seal(callerStore, '{"type":"call.invite"}', bob, caller.sealDeps(bob), 0);
    await openCallFrame(
      calleeStore,
      {
        envelope: invite.envelopes.get(BOB_DEVICE)!.envelope,
        senderUserId: ALICE,
        nowMs: NOW_MS,
        declaredSuite: invite.envelopes.get(BOB_DEVICE)!.suite,
      },
      callee.openDeps(),
    );

    await seal(calleeStore, '{"type":"call.accept"}', alice, callee.sealDeps(alice), 1); // lost
    const ice = await seal(
      calleeStore,
      '{"type":"call.ice_candidate"}',
      alice,
      callee.sealDeps(alice),
      2,
    );
    expect(
      await openCallFrame(
        callerStore,
        {
          envelope: ice.envelopes.get(ALICE_DEVICE)!.envelope,
          senderUserId: BOB,
          nowMs: NOW_MS + 2,
          declaredSuite: ice.envelopes.get(ALICE_DEVICE)!.suite,
        },
        caller.openDeps(),
      ),
    ).toMatchObject({ ok: true, plaintext: '{"type":"call.ice_candidate"}' });
    expect(callerStore.devicesOf(BOB)).toEqual([BOB_DEVICE]);
  });

  it("is a different root from a message: a message reader cannot open an invite", async () => {
    const caller = await side(alice, "root-alice", "call");
    const callee = await side(bob, "root-bob", "call");
    const invite = await sealCallFrame(
      new CallSessionStore(),
      { plaintext: "x", targets: [targetOf(bob)], nowIso: NOW_ISO, nowMs: NOW_MS },
      caller.sealDeps(bob),
    );
    const { consumeOneTimePrekey: _c, ...readerDeps } = callee.openDeps();
    const asMessage = await openDirectEnvelope(
      invite.envelopes.get(BOB_DEVICE)!.envelope,
      { senderUserId: ALICE, nowMs: NOW_MS, via: "fresh" },
      {
        ...readerDeps,
        // The message domain reads the pair's floor; a fresh one is suite 1.
        sessions: Object.assign(new CallSessionStore(), {
          floors: { floorOf: async () => 1 },
        }),
        domain: "msg",
      },
    );
    expect(asMessage).toMatchObject({ ok: false, reason: "bad-envelope" });
  });

  it("will not answer a call handshake with a one-time prekey from the message pool", async () => {
    const caller = await side(alice, "root-alice", "call");
    // Bob's opk-1 is a MESSAGE-pool key here; a bundle naming it is not a call bundle.
    const callee = await side(bob, "root-bob", "msg");
    const calleeStore = new CallSessionStore();
    const invite = await sealCallFrame(
      new CallSessionStore(),
      { plaintext: "x", targets: [targetOf(bob)], nowIso: NOW_ISO, nowMs: NOW_MS },
      caller.sealDeps(bob),
    );
    const opened = await openCallFrame(
      calleeStore,
      {
        envelope: invite.envelopes.get(BOB_DEVICE)!.envelope,
        senderUserId: ALICE,
        nowMs: NOW_MS,
        declaredSuite: invite.envelopes.get(BOB_DEVICE)!.suite,
      },
      callee.openDeps(),
    );
    expect(opened).toMatchObject({ ok: false, reason: "bad-envelope" });
    expect(opened.ok || opened.detail).toMatch(/msg pool, not call/);
    expect(callee.consumed).toEqual([]);
    expect(calleeStore.devicesOf(ALICE)).toEqual([]);
  });

  it("keeps no session when the one-time prekey could not be deleted", async () => {
    const caller = await side(alice, "root-alice", "call");
    const callee = await side(bob, "root-bob", "call");
    const calleeStore = new CallSessionStore();
    const invite = await sealCallFrame(
      new CallSessionStore(),
      { plaintext: "x", targets: [targetOf(bob)], nowIso: NOW_ISO, nowMs: NOW_MS },
      caller.sealDeps(bob),
    );
    await expect(
      openCallFrame(
        calleeStore,
        {
          envelope: invite.envelopes.get(BOB_DEVICE)!.envelope,
          senderUserId: ALICE,
          nowMs: NOW_MS,
          declaredSuite: invite.envelopes.get(BOB_DEVICE)!.suite,
        },
        callee.openDeps({
          consumeOneTimePrekey: async () => {
            throw new Error("database is locked");
          },
        }),
      ),
    ).rejects.toThrow("database is locked");
    expect(calleeStore.devicesOf(ALICE)).toEqual([]);
  });

  it("refuses an invite from a device its account does not list", async () => {
    const caller = await side(alice, "root-alice", "call");
    const callee = await side(bob, "root-bob", "call");
    const calleeStore = new CallSessionStore();
    const invite = await sealCallFrame(
      new CallSessionStore(),
      { plaintext: "x", targets: [targetOf(bob)], nowIso: NOW_ISO, nowMs: NOW_MS },
      caller.sealDeps(bob),
    );
    const opened = await openCallFrame(
      calleeStore,
      {
        envelope: invite.envelopes.get(BOB_DEVICE)!.envelope,
        senderUserId: ALICE,
        nowMs: NOW_MS,
        declaredSuite: invite.envelopes.get(BOB_DEVICE)!.suite,
      },
      callee.openDeps({
        authenticateInitiator: async () => ({
          ok: false,
          verdict: "refused",
          reason: "device-revoked",
        }),
      }),
    );
    expect(opened).toMatchObject({ ok: false, reason: "sender-device-revoked" });
    expect(callee.consumed).toEqual([]);
    expect(calleeStore.devicesOf(ALICE)).toEqual([]);
  });

  it("seals on a suite-2 session the call holds, with no handshake", async () => {
    const caller = await side(alice, "root-alice", "call");
    const store = new CallSessionStore();
    const s2 = suite2Pair();
    store.save(BOB, BOB_DEVICE, s2.alice);
    const sealed = await sealCallFrame(
      store,
      { plaintext: "on suite 2", targets: [targetOf(bob)], nowIso: NOW_ISO, nowMs: NOW_MS },
      caller.sealDeps(bob),
    );
    // MUTATION: the call's store typed to suite 1 — the send cannot step a suite-2 session.
    expect(caller.fetches).toEqual([]);
    expect(sealed.refused).toEqual([]);
    const envelope = sealed.envelopes.get(BOB_DEVICE)!.envelope;
    expect(envelopeKind(envelope)).toBe(ENVELOPE_RATCHET);
    const held = await store.loadVersioned(BOB, BOB_DEVICE, "fresh");
    expect(held!.version).toBe(2);
    expect(asSuite2(held!.state).totalSent).toBe(1);
    // The peer's suite-2 session opens it.
    readS2(s2.bob, decodeRatchetEnvelope(envelope), NOW_MS);
  });

  it("shares nothing between two calls, and a cleared call holds nothing", async () => {
    const caller = await side(alice, "root-alice", "call");
    const first = new CallSessionStore();
    const second = new CallSessionStore();
    await sealCallFrame(
      first,
      { plaintext: "x", targets: [targetOf(bob)], nowIso: NOW_ISO, nowMs: NOW_MS },
      caller.sealDeps(bob),
    );
    expect(second.devicesOf(BOB)).toEqual([]);
    await sealCallFrame(
      second,
      { plaintext: "x", targets: [targetOf(bob)], nowIso: NOW_ISO, nowMs: NOW_MS },
      caller.sealDeps(bob),
    );
    // A fresh handshake for the second call: nothing reused across calls.
    expect(caller.fetches).toHaveLength(2);
    first.clear();
    expect(first.devicesOf(BOB)).toEqual([]);
    expect(await first.sessionsForPeer(BOB, "fresh")).toEqual([]);
  });

  it("steps one session at a time, so a burst of frames all open in order", async () => {
    const caller = await side(alice, "root-alice", "call");
    const callee = await side(bob, "root-bob", "call");
    const callerStore = new CallSessionStore();
    const calleeStore = new CallSessionStore();
    const invite = await sealCallFrame(
      callerStore,
      { plaintext: "invite", targets: [targetOf(bob)], nowIso: NOW_ISO, nowMs: NOW_MS },
      caller.sealDeps(bob),
    );
    await openCallFrame(
      calleeStore,
      {
        envelope: invite.envelopes.get(BOB_DEVICE)!.envelope,
        senderUserId: ALICE,
        nowMs: NOW_MS,
        declaredSuite: invite.envelopes.get(BOB_DEVICE)!.suite,
      },
      callee.openDeps(),
    );

    // Five candidates fired without awaiting each other, as ICE trickle does.
    const burst = await Promise.all(
      [1, 2, 3, 4, 5].map(i =>
        sealCallFrame(
          callerStore,
          { plaintext: `ice-${i}`, targets: [targetOf(bob)], nowIso: NOW_ISO, nowMs: NOW_MS + i },
          caller.sealDeps(bob),
        ),
      ),
    );
    const plaintexts: string[] = [];
    for (const frame of burst) {
      const opened = await openCallFrame(
        calleeStore,
        {
          envelope: frame.envelopes.get(BOB_DEVICE)!.envelope,
          senderUserId: ALICE,
          nowMs: NOW_MS + 10,
          declaredSuite: frame.envelopes.get(BOB_DEVICE)!.suite,
        },
        callee.openDeps(),
      );
      expect(opened.ok).toBe(true);
      if (opened.ok) plaintexts.push(opened.plaintext);
    }
    expect(plaintexts).toEqual(["ice-1", "ice-2", "ice-3", "ice-4", "ice-5"]);
  });
});
