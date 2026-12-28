/**
 * The delivery plane's three ports built from the other packages
 * (`src/infrastructure/delivery/deliveryPorts.ts`):
 * `DeliveryTargets` (a device as `door.keys` serves it), `SenderRosters` (a
 * sender's keys read through a door before anything is opened) and
 * `DepositOpener` (the session step, the certificate, the one decode, in the
 * pipeline's transaction). Each refusal is named; each `// MUTATION:` says
 * what breaking it shows.
 */
import { signDeviceCredential, type SignedDeviceCredential } from "@/data/crypto/v2/deviceIdentity";
import { testAccount, testDevice } from "../helpers/rosterChain";
import { requireSessionSuite, suiteSpec } from "@/data/crypto/v2/cipherSuite";
import * as prekeyBundle from "@/data/crypto/v2/prekeyBundle";
import * as senderCert from "@/data/crypto/v2/senderCert";
import * as dmEvent from "@/data/crypto/v2/dmEvent";
import * as deposit from "@/data/crypto/v2/deposit";
import { canonicalBytes, parseCanonical } from "@/data/crypto/v2/canonical";
import { encodeBoundBody, LABEL_SESSION_CONFIRM } from "@/data/crypto/v2/boundPlaintext";
import { controlProfile } from "@/data/crypto/v2/padding";
import { SenderCertError } from "@/data/crypto/v2/senderCert";
import { DmEventError } from "@/data/crypto/v2/dmEvent";
import { openLayer, sealLayer, UnknownSealedExtensionError } from "@/data/crypto/v2/sealedLayer";
import {
  DoorKeysAccountMismatchError,
  makeAfterCommit,
  makeDeliveryTargets,
  makeDepositOpener,
  makeDoorPrekeyBundle,
  makeDoorRosterRefresh,
  makeDoorSealBundle,
  makeDoorServedSignedPrekey,
  makeDoorSignerKey,
  NoDoorForCallError,
  makeSenderRosters,
  ServedKeysCache,
  SENDER_KEYS_FRESH_MS,
  TARGETS_FRESH_MS,
} from "@/infrastructure/delivery/deliveryPorts";
import type { HeldDoor } from "@/infrastructure/delivery/interfaces";
import { InfraLifetime } from "@/infrastructure/infraLifetime";
import { DeviceRemovedError } from "@/infrastructure/crypto/deviceRemoved";
import {
  ServedRosterRefusedError,
  type VerifiedKeys,
} from "@/infrastructure/delivery/servedRosterVerifier";
import type { PrekeyBundle } from "@/data/crypto/v2/prekeyBundle";
import { logger } from "@/infrastructure/logger";
import type { IntroToken } from "@/data/crypto/v2/introToken";
import { RpcError } from "@/infrastructure/sync/types";

/** A read that can wait: the class the targets' reads here are asked with. */
const BG = { cls: "background" } as const;

const BOB = "bob";
const ME = "me";
const TX = { emit: jest.fn() } as never;

const bundle = (deviceId: string): PrekeyBundle =>
  ({
    credential: {
      suite: 1,
      userId: BOB,
      deviceId,
      ed25519Pub: new Uint8Array(32).fill(7),
      deliveryKeysHash: new Uint8Array(32).fill(3),
    },
    deliveryKeys: { x25519Pub: new Uint8Array(32).fill(1), mlkemPub: new Uint8Array(1184).fill(2) },
    signedPrekey: {},
  }) as never;

function keys(devices: VerifiedKeys["devices"], userId = BOB): VerifiedKeys {
  return {
    userId,
    rosterVersion: 3,
    roster: {} as never,
    accountPublicKey: new Uint8Array(32),
    devices,
    verdict: null,
    identityKeyOf: () => null,
  };
}

const contactDoor: HeldDoor = { doorId: "d1", token: "t1", expiresMin: 10, handshake: null };
const introDoor: HeldDoor = {
  doorId: "d2",
  token: "t2",
  expiresMin: 10,
  handshake: {
    replyDoorToken: "r",
    replyDoorId: "rd",
    replyDoorExpiresAtMin: 9,
    paysIntroToken: true,
  },
};

let now = 1_000_000;
const clock = { nowMs: () => now };

function readDeps(answer: () => unknown, served: VerifiedKeys) {
  const calls: Array<{ door: HeldDoor; op: string; payload: Record<string, unknown> }> = [];
  const cache = new ServedKeysCache();
  const deps = {
    selfUserId: ME,
    ownKeys: jest.fn(async () =>
      keys([{ deviceId: "m2", bundle: bundle("m2"), mailboxId: "mbm" }], ME),
    ),
    refreshOwnRoster: jest.fn(async () => undefined),
    caller: {
      raise: jest.fn((_door: HeldDoor) => () => undefined),
      call: async (door: HeldDoor, op: string, payload: Record<string, unknown>) => {
        calls.push({ door, op, payload });
        return answer();
      },
    },
    verifier: {
      verifyServedKeys: jest.fn(async () => served),
      isPinned: jest.fn(async () => true),
      acceptCarried: jest.fn(async () => {
        throw new Error("no carried proof here");
      }),
    },
    cache,
    afterRosterVersion: async () => 2,
    introTokenFor: jest.fn(
      async () =>
        ({
          purpose: "intro",
          keyEpoch: 202611,
          nonce: new Uint8Array(32),
          output: new Uint8Array(64),
          tokenHash: "h",
        }) as unknown as IntroToken,
    ),
    introTokenRefused: jest.fn(),
    clock,
  };
  return { deps, calls, cache };
}

afterEach(() => jest.restoreAllMocks());

describe("a call's prekey bundle, through the contact's door", () => {
  it("claims the device's call-pool bundle on the door, never the message pool", async () => {
    const served = keys([{ deviceId: "b1", bundle: bundle("b1"), mailboxId: "mb1" }]);
    const { deps, calls, cache } = readDeps(
      () => ({ user_id: BOB, roster: {}, devices: [] }),
      served,
    );
    const source = makeDoorPrekeyBundle({
      ...deps,
      doors: { openDoorFor: async () => contactDoor },
    });
    const answer = await source(BOB, "b1", "call");
    // MUTATION: the pool left out (or "msg") — the call's handshake spends a
    // DM's one-time prekey, and the server refuses a read that names none.
    expect(calls).toEqual([
      {
        door: contactDoor,
        op: "door.keys",
        payload: { pool: "call", claim_prekeys: true, after_roster_version: 2, device_ids: ["b1"] },
      },
    ]);
    expect(answer).toEqual({ ok: true, bundle: bundle("b1") });
    // A claim of one device refreshes nothing the DM opener judges by.
    expect(cache.get(BOB)).toBeNull();
  });

  it("names a device not served, and a contact with no open door", async () => {
    const served = keys([{ deviceId: "b1", notPublished: "lapsed" }]);
    const { deps } = readDeps(() => ({ user_id: BOB, roster: {}, devices: [] }), served);
    const open = makeDoorPrekeyBundle({ ...deps, doors: { openDoorFor: async () => contactDoor } });
    expect(await open(BOB, "b1", "call")).toEqual({
      ok: false,
      reason: "not-published",
      detail: "lapsed",
    });
    expect(await open(BOB, "b2", "call")).toEqual({
      ok: false,
      reason: "not-published",
      detail: "not-served",
    });
    const shut = makeDoorPrekeyBundle({ ...deps, doors: { openDoorFor: async () => null } });
    // MUTATION: no door read as a device with no keys — the call fails as if
    // the contact had nothing published.
    await expect(shut(BOB, "b1", "call")).rejects.toBeInstanceOf(NoDoorForCallError);
  });
});

describe("a contact's keys outside a deposit, through its door", () => {
  const VERDICT = { anchor: "matched", roster: "accepted", rosterVersion: 3 } as const;
  const served = (): VerifiedKeys => ({
    ...keys([
      {
        deviceId: "b1",
        bundle: { ...bundle("b1"), signedPrekey: { spkId: "spk-9" } } as never,
        mailboxId: "mb1",
      },
    ]),
    verdict: VERDICT,
  });
  const answer = () => ({ user_id: BOB, roster: {}, devices: [] });

  it("the roster refresh reads door.keys unclaimed and returns the chain's own verdict", async () => {
    const { deps, calls } = readDeps(answer, served());
    const refresh = makeDoorRosterRefresh({
      ...deps,
      doors: { openDoorFor: async () => contactDoor },
      closeDoorNow: async () => undefined,
    });
    expect(await refresh(BOB)).toEqual(VERDICT);
    expect(calls).toEqual([
      {
        door: contactDoor,
        op: "door.keys",
        payload: { pool: "msg", claim_prekeys: false, after_roster_version: 2 },
      },
    ]);
  });

  it("a chain the door's answer was refused for is the verdict, as roster.chain's refusal is", async () => {
    const refused = { anchor: "substituted", roster: "skipped", rosterVersion: null } as const;
    const { deps } = readDeps(answer, served());
    deps.verifier.verifyServedKeys.mockRejectedValue(new ServedRosterRefusedError(BOB, refused));
    const refresh = makeDoorRosterRefresh({
      ...deps,
      doors: { openDoorFor: async () => contactDoor },
      closeDoorNow: async () => undefined,
    });
    // MUTATION: the refusal thrown on — a substituted key reaches the screens as
    // "could not refresh" instead of the warning it is.
    expect(await refresh(BOB)).toEqual(refused);
  });

  it("a closed door is recorded closed and the next contact door read", async () => {
    const second: HeldDoor = { doorId: "d2", token: "t2", expiresMin: 10, handshake: null };
    const closed: string[] = [];
    const held = [contactDoor, second];
    const { deps, calls } = readDeps(answer, served());
    const call = deps.caller.call;
    deps.caller.call = async (door, op, payload) => {
      if (door.doorId === "d1") {
        throw new RpcError({
          code: "DOOR_CLOSED",
          message: "this door does not open",
          retryable: false,
        });
      }
      return call(door, op, payload);
    };
    const refresh = makeDoorRosterRefresh({
      ...deps,
      doors: { openDoorFor: async () => held.find(d => !closed.includes(d.doorId)) ?? null },
      closeDoorNow: async (_peer, doorId) => void closed.push(doorId),
    });
    // MUTATION: DOOR_CLOSED rethrown — the trust refresher logs a failure and reads the same
    // closed door again after every cooldown.
    expect(await refresh(BOB)).toEqual(VERDICT);
    expect(closed).toEqual(["d1"]);
    expect(calls.map(c => c.door.doorId)).toEqual(["d2"]);
  });

  it("every contact door closed: no-open-door, which the trust refresher waits on", async () => {
    const closed: string[] = [];
    const { deps } = readDeps(answer, served());
    deps.caller.call = async () => {
      throw new RpcError({
        code: "DOOR_CLOSED",
        message: "this door does not open",
        retryable: false,
      });
    };
    const refresh = makeDoorRosterRefresh({
      ...deps,
      doors: { openDoorFor: async () => (closed.includes("d1") ? null : contactDoor) },
      closeDoorNow: async (_peer, doorId) => void closed.push(doorId),
    });
    await expect(refresh(BOB)).rejects.toMatchObject({
      name: "NoSharedConversationError",
      reason: "no-open-door",
    });
    expect(closed).toEqual(["d1"]);
  });

  it("no open door, or only an intro door: nothing is asked, by name, and no token is spent", async () => {
    for (const door of [null, introDoor]) {
      const { deps, calls } = readDeps(answer, served());
      const doors = { openDoorFor: async () => door };
      const closeDoorNow = async () => undefined;
      // MUTATION: no door answered as a verdict — a roster never read is reported read.
      await expect(
        makeDoorRosterRefresh({ ...deps, doors, closeDoorNow })(BOB),
      ).rejects.toMatchObject({
        name: "NoSharedConversationError",
        reason: "no-open-door",
      });
      // That device is not sealed to now; the seal goes on for the others.
      expect(await makeDoorSealBundle({ ...deps, doors, closeDoorNow })(BOB, "b1", "msg")).toEqual({
        ok: false,
        reason: "not-published",
        detail: "no-open-door",
      });
      expect(await makeDoorServedSignedPrekey({ ...deps, doors, closeDoorNow })(BOB, "b1")).toEqual(
        {
          kind: "unknown",
          detail: "no-open-door",
        },
      );
      // MUTATION: an intro door read through — a trust refresh spends an intro token.
      expect(calls).toEqual([]);
      expect(deps.introTokenFor).not.toHaveBeenCalled();
    }
  });

  it("a seal's bundle is claimed on the door from the pool asked; the served signed prekey is read unclaimed", async () => {
    const { deps, calls } = readDeps(answer, served());
    const doors = { openDoorFor: async () => contactDoor };
    const closeDoorNow = async () => undefined;
    expect(
      await makeDoorSealBundle({ ...deps, doors, closeDoorNow })(BOB, "b1", "msg"),
    ).toMatchObject({
      ok: true,
    });
    // The whole served bundle rides along: its advertisement is judged once verified.
    expect(
      await makeDoorServedSignedPrekey({ ...deps, doors, closeDoorNow })(BOB, "b1"),
    ).toMatchObject({
      kind: "advertised",
      spkId: "spk-9",
      bundle: { signedPrekey: { spkId: "spk-9" } },
    });
    expect(calls.map(c => c.payload)).toEqual([
      { pool: "msg", claim_prekeys: true, after_roster_version: 2, device_ids: ["b1"] },
      { pool: "msg", claim_prekeys: false, after_roster_version: 2 },
    ]);
  });
});

describe("a door the contact closed, to every reader of its keys outside a deposit", () => {
  const served = (): VerifiedKeys =>
    keys([
      {
        deviceId: "b1",
        bundle: { ...bundle("b1"), signedPrekey: { spkId: "spk-9" } } as never,
        mailboxId: "mb1",
      },
    ]);
  const answer = () => ({ user_id: BOB, roster: {}, devices: [] });
  const second: HeldDoor = { doorId: "d3", token: "t3", expiresMin: 10, handshake: null };
  const refusal = (code: "DOOR_CLOSED" | "ACCOUNT_VANISHED" | "TIMEOUT") =>
    new RpcError({ code, message: code, retryable: code === "TIMEOUT" });

  type ReaderDeps = ReturnType<typeof readDeps>["deps"] & {
    doors: { openDoorFor: (userId: string) => Promise<HeldDoor | null> };
    closeDoorNow: (peerUserId: string, doorId: string) => Promise<void>;
  };
  const readers: Array<{
    name: string;
    tag: string;
    read: (deps: ReaderDeps) => Promise<unknown>;
    answered: unknown;
    noDoor: unknown;
  }> = [
    {
      name: "a seal's bundle",
      tag: "doors.seal_bundle_door_closed",
      read: deps => makeDoorSealBundle(deps)(BOB, "b1", "msg"),
      answered: { ok: true },
      noDoor: { ok: false, reason: "not-published", detail: "no-open-door" },
    },
    {
      name: "the served signed prekey",
      tag: "doors.served_prekey_door_closed",
      read: deps => makeDoorServedSignedPrekey(deps)(BOB, "b1"),
      answered: { kind: "advertised", spkId: "spk-9" },
      noDoor: { kind: "unknown", detail: "no-open-door" },
    },
    {
      name: "a profile's signer key",
      tag: "doors.signer_key_door_closed",
      read: deps => makeDoorSignerKey(deps)(BOB, "b1"),
      answered: { kind: "key" },
      noDoor: { kind: "none", reason: "no-open-door" },
    },
  ];

  /** A door pool where the doors named answer `code`, and a keeper that records a close. */
  function setup(refusing: Record<string, ReturnType<typeof refusal>>, held: HeldDoor[]) {
    const closed: string[] = [];
    const { deps, calls } = readDeps(answer, served());
    const call = deps.caller.call;
    deps.caller.call = async (door, op, payload) => {
      calls.push({ door, op, payload });
      const err = refusing[door.doorId];
      if (err) throw err;
      calls.pop();
      return call(door, op, payload);
    };
    const reader: ReaderDeps = {
      ...deps,
      doors: { openDoorFor: async () => held.find(d => !closed.includes(d.doorId)) ?? null },
      closeDoorNow: async (_peer, doorId) => void closed.push(doorId),
    };
    return { reader, closed, calls };
  }

  beforeEach(() => {
    jest.spyOn(prekeyBundle, "verifyPrekeyBundle").mockReturnValue({ ok: true });
  });

  describe.each(readers)("$name", ({ tag, read, answered, noDoor }) => {
    it("DOOR_CLOSED records that door closed once, at info, and the next contact door is read", async () => {
      const info = jest.spyOn(logger, "info").mockImplementation(() => {});
      const { reader, closed, calls } = setup({ d1: refusal("DOOR_CLOSED") }, [
        contactDoor,
        second,
      ]);
      // MUTATION: DOOR_CLOSED rethrown — the read fails (a profile pass ends at ERROR, a
      // hand-over is not sealed) and the same closed door is asked again next time.
      expect(await read(reader)).toMatchObject(answered as object);
      expect(closed).toEqual(["d1"]);
      expect(calls.map(c => c.door.doorId)).toEqual(["d1", "d3"]);
      expect(info.mock.calls.filter(c => c[0] === tag)).toEqual([[tag, {}]]);
      // The closed door is never asked again (the signer's next read is answered from what
      // the open door served).
      calls.length = 0;
      expect(await read(reader)).toMatchObject(answered as object);
      expect(calls.map(c => c.door.doorId)).not.toContain("d1");
      expect(closed).toEqual(["d1"]);
    });

    it("every contact door closed: the reader's own answer for no open door", async () => {
      const { reader, closed } = setup({ d1: refusal("DOOR_CLOSED"), d3: refusal("DOOR_CLOSED") }, [
        contactDoor,
        second,
      ]);
      expect(await read(reader)).toEqual(noDoor);
      expect(closed).toEqual(["d1", "d3"]);
    });

    it("a closed door handed out again is thrown, never read in a loop", async () => {
      const { reader } = setup({ d1: refusal("DOOR_CLOSED") }, [contactDoor]);
      // The keeper records nothing: the same door comes back.
      reader.closeDoorNow = async () => undefined;
      await expect(read(reader)).rejects.toThrow(/door d1 was closed and handed out again/);
    });

    it.each(["ACCOUNT_VANISHED", "TIMEOUT"] as const)(
      "%s is thrown as it came, and no door is closed",
      async code => {
        const err = refusal(code);
        const { reader, closed } = setup({ d1: err }, [contactDoor, second]);
        // MUTATION: every refusal read as a closed door — a vanished peer or a slow gateway
        // closes a contact's door for good.
        await expect(read(reader)).rejects.toBe(err);
        expect(closed).toEqual([]);
      },
    );
  });
});

describe("DeliveryTargets", () => {
  it("serves a device's target from its claimed bundle, judged first", async () => {
    const served = keys([{ deviceId: "b1", bundle: bundle("b1"), mailboxId: "mb1" }]);
    const { deps, calls } = readDeps(() => ({ user_id: BOB, roster: {}, devices: [] }), served);
    const verify = jest.spyOn(prekeyBundle, "verifyPrekeyBundle").mockReturnValue({ ok: true });
    const t = await makeDeliveryTargets(deps).targetOf(BOB, "b1", contactDoor, BG);
    expect(calls[0]).toMatchObject({
      op: "door.keys",
      payload: { pool: "msg", claim_prekeys: true, after_roster_version: 2, device_ids: ["b1"] },
    });
    expect("notPublished" in t).toBe(false);
    expect(t).toMatchObject({ userId: BOB, deviceId: "b1", mailboxId: "mb1", credentialSuite: 1 });
    // MUTATION: the bundle sealed to without the judge — a substituted credential's keys are used.
    expect(verify).toHaveBeenCalledTimes(1);
  });

  it("names a bundle the judge refuses, and a device the server did not publish", async () => {
    const served = keys([
      { deviceId: "b1", bundle: bundle("b1"), mailboxId: "mb1" },
      { deviceId: "b2", notPublished: "lapsed" },
    ]);
    const { deps } = readDeps(() => ({ user_id: BOB }), served);
    jest
      .spyOn(prekeyBundle, "verifyPrekeyBundle")
      .mockReturnValue({ ok: false, reason: "delivery-keys-mismatch" });
    const targets = makeDeliveryTargets(deps);
    expect(await targets.targetOf(BOB, "b1", contactDoor, BG)).toEqual({
      deviceId: "b1",
      notPublished: "bundle-refused:delivery-keys-mismatch",
    });
    expect(await targets.targetOf(BOB, "b2", contactDoor, BG)).toEqual({
      deviceId: "b2",
      notPublished: "lapsed",
    });
    expect(await targets.targetOf(BOB, "b9", contactDoor, BG)).toEqual({
      deviceId: "b9",
      notPublished: "not-served",
    });
  });

  it("refuses an answer that names another account", async () => {
    const { deps } = readDeps(() => ({ user_id: "mallory" }), keys([]));
    // MUTATION: the user_id not compared — this device seals to mallory's devices.
    await expect(
      makeDeliveryTargets(deps).targetOf(BOB, "b1", contactDoor, BG),
    ).rejects.toBeInstanceOf(DoorKeysAccountMismatchError);
  });

  it("a person's row and a background row to one contact send one read, opened as the person's", async () => {
    let answer!: (v: unknown) => void;
    const pending = new Promise(r => (answer = r));
    const { deps, calls } = readDeps(() => pending, keys([]));
    const targets = makeDeliveryTargets(deps);
    const background = targets.devicesOf(BOB, contactDoor, { cls: "background" });
    const person = targets.devicesOf(BOB, contactDoor, { cls: "interactive" });
    await new Promise(r => setTimeout(r, 0));
    // MUTATION: the class in the key — two frames, which the server can count.
    expect(calls).toHaveLength(1);
    // MUTATION: not raised — the person's row waits behind the background read's place.
    expect(deps.caller.raise).toHaveBeenCalledWith(contactDoor);
    answer({ user_id: BOB, roster: {}, devices: [] });
    await Promise.all([background, person]);
  });

  it("shows an intro token through a stranger's intro door, and none through a contact's", async () => {
    const { deps, calls } = readDeps(() => ({ user_id: BOB }), keys([]));
    const targets = makeDeliveryTargets(deps);
    await targets.devicesOf(BOB, introDoor, BG);
    await targets.devicesOf(BOB, contactDoor, BG);
    // MUTATION: no token on the intro door — door.keys answers INTRO_TOKEN_REQUIRED.
    expect(calls[0].payload.intro_token).toBeDefined();
    expect(calls[1].payload.intro_token).toBeUndefined();
  });

  it("hands a token the intro door refused back to the purse, and keeps a contact door's refusal its own", async () => {
    // A token buys one first contact's reads; past them
    // the read is INTRO_TOKEN_SPENT, and the next read must draw a fresh token.
    const refusal = () => {
      throw new RpcError({
        code: "INTRO_TOKEN_SPENT",
        message: "the intro token is spent",
        retryable: false,
        details: { reason: "intro_token_reads" },
      });
    };
    const { deps } = readDeps(refusal, keys([]));
    const targets = makeDeliveryTargets(deps);
    await expect(targets.devicesOf(BOB, introDoor, BG)).rejects.toMatchObject({
      code: "INTRO_TOKEN_SPENT",
    });
    const shown = await deps.introTokenFor.mock.results[0].value;
    // MUTATION: the refusal not said — the purse shows the spent token again.
    expect(deps.introTokenRefused).toHaveBeenCalledWith(introDoor, shown, "INTRO_TOKEN_SPENT");

    const closed = readDeps(() => {
      throw new RpcError({ code: "DOOR_CLOSED", message: "closed", retryable: false });
    }, keys([]));
    await expect(
      makeDeliveryTargets(closed.deps).devicesOf(BOB, introDoor, BG),
    ).rejects.toMatchObject({
      code: "DOOR_CLOSED",
    });
    await expect(
      makeDeliveryTargets(closed.deps).devicesOf(BOB, contactDoor, BG),
    ).rejects.toMatchObject({
      code: "DOOR_CLOSED",
    });
    expect(closed.deps.introTokenRefused).not.toHaveBeenCalled();
  });

  it("lists the devices with their mailboxes; with no door, the last read, or nobody", async () => {
    const served = keys([
      { deviceId: "b1", bundle: bundle("b1"), mailboxId: "mb1" },
      { deviceId: "b2", notPublished: "no_mailbox" },
    ]);
    const { deps, calls } = readDeps(() => ({ user_id: BOB }), served);
    const targets = makeDeliveryTargets(deps);
    expect(await targets.devicesOf(BOB, null, BG)).toEqual([]);
    const listed = await targets.devicesOf(BOB, contactDoor, BG);
    expect(calls[0].payload).toMatchObject({ claim_prekeys: false });
    expect(listed).toEqual([
      { deviceId: "b1", mailboxId: "mb1" },
      { deviceId: "b2", notPublished: "no_mailbox" },
    ]);
    // MUTATION: the unclaimed read not kept — with no door, nobody is named.
    expect(await targets.devicesOf(BOB, null, BG)).toEqual(listed);
  });
});

describe("a row's targets are read only when what is held is stale", () => {
  const served = () => keys([{ deviceId: "b1", bundle: bundle("b1"), mailboxId: "mb1" }]);
  const otherDoor: HeldDoor = { doorId: "d9", token: "t9", expiresMin: 10, handshake: null };

  it("a second send to the same contact through the same door reads nothing", async () => {
    const { deps, calls } = readDeps(() => ({ user_id: BOB }), served());
    const targets = makeDeliveryTargets(deps);
    const first = await targets.devicesOf(BOB, contactDoor, BG);
    // MUTATION: always read — every row pays a door.keys round trip per account.
    expect(await targets.devicesOf(BOB, contactDoor, BG)).toEqual(first);
    expect(calls).toHaveLength(1);
  });

  it("an hour later, through another door (a hand-over), or behind the held roster, it reads again", async () => {
    const { deps, calls } = readDeps(() => ({ user_id: BOB }), served());
    const targets = makeDeliveryTargets(deps);
    await targets.devicesOf(BOB, contactDoor, BG);
    await targets.devicesOf(BOB, otherDoor, BG);
    expect(calls).toHaveLength(2);
    await targets.devicesOf(BOB, otherDoor, BG);
    expect(calls).toHaveLength(2);
    now += TARGETS_FRESH_MS;
    await targets.devicesOf(BOB, otherDoor, BG);
    expect(calls).toHaveLength(3);
    // The roster this device holds verified moved past the read's (another read reached it).
    deps.afterRosterVersion = async () => 4;
    await targets.devicesOf(BOB, otherDoor, BG);
    // MUTATION: the held version not compared — a device the contact added waits an hour.
    expect(calls).toHaveLength(4);
  });

  it("a stranger's intro door is never answered from what is held; `fresh` always reads", async () => {
    const { deps, calls } = readDeps(() => ({ user_id: BOB }), served());
    const targets = makeDeliveryTargets(deps);
    await targets.devicesOf(BOB, introDoor, BG);
    await targets.devicesOf(BOB, introDoor, BG);
    expect(calls).toHaveLength(2);
    await targets.devicesOf(BOB, contactDoor, BG);
    await targets.devicesOf(BOB, contactDoor, { fresh: true, ...BG });
    // MUTATION: `fresh` ignored — a mailbox the door refused is named again from what is held.
    expect(calls).toHaveLength(4);
  });

  it("a burst of reads to one contact asks its door once", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>(r => (release = r));
    const { deps, calls } = readDeps(() => ({ user_id: BOB }), served());
    const slow = deps.caller.call;
    deps.caller.call = async (...args: Parameters<typeof slow>) => {
      await gate;
      return slow(...args);
    };
    const targets = makeDeliveryTargets(deps);
    const reads = Array.from({ length: 5 }, () => targets.devicesOf(BOB, contactDoor, BG));
    release();
    await Promise.all(reads);
    // MUTATION: no single flight — forty queued texts read the contact's door forty times.
    expect(calls).toHaveLength(1);
  });

  it("a `fresh` read never joins a read already in flight", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>(r => (release = r));
    const { deps, calls } = readDeps(() => ({ user_id: BOB }), served());
    const slow = deps.caller.call;
    deps.caller.call = async (...args: Parameters<typeof slow>) => {
      await gate;
      return slow(...args);
    };
    const targets = makeDeliveryTargets(deps);
    // A read began before the mailbox was refused; the copy then asks again, fresh.
    const older = targets.devicesOf(BOB, contactDoor, BG);
    await new Promise(r => setImmediate(r));
    const fresh = targets.devicesOf(BOB, contactDoor, { fresh: true, ...BG });
    // A later plain read joins the fresh one, not the older.
    const later = targets.devicesOf(BOB, contactDoor, BG);
    release();
    await Promise.all([older, fresh, later]);
    // MUTATION: joined — the refused mailbox is answered by the read from before the refusal.
    expect(calls).toHaveLength(2);
  });

  it("a seal that claims nothing is answered from the held keys; one that claims reads the door", async () => {
    const { deps, calls } = readDeps(() => ({ user_id: BOB }), served());
    jest.spyOn(prekeyBundle, "verifyPrekeyBundle").mockReturnValue({ ok: true });
    const targets = makeDeliveryTargets(deps);
    await targets.devicesOf(BOB, contactDoor, BG);
    const t = await targets.targetOf(BOB, "b1", contactDoor, { claim: false, ...BG });
    expect(t).toMatchObject({ deviceId: "b1", mailboxId: "mb1" });
    // MUTATION: always read — every seal pays a second door.keys round trip.
    expect(calls).toHaveLength(1);
    await targets.targetOf(BOB, "b1", contactDoor, { claim: true, ...BG });
    expect(calls).toHaveLength(2);
    expect(calls[1].payload).toMatchObject({ claim_prekeys: true, device_ids: ["b1"] });
  });
});

describe("SenderRosters", () => {
  function rosters(door: HeldDoor | null, ownDoor: HeldDoor | null = null) {
    const { deps, calls, cache } = readDeps(
      () => ({ user_id: calls.at(-1)?.door === ownDoor && ownDoor ? ME : BOB }),
      keys([]),
    );
    const tokenCalls: string[] = [];
    const r = makeSenderRosters({
      ...deps,
      doors: {
        closeDoorsOfUnlistedIssuers: async () => 0,
        closedDoorToken: async () => false,
        closedDoorIssuers: async () => new Set<string>(),
        contactDoorsFor: async () => (door ? [door] : []),
        ownDoor: async () => ownDoor,
        awaitsHandover: async () => true,
      },
      closeDoorNow: async () => undefined,
      tokens: {
        callWithToken: async token => {
          tokenCalls.push(token);
          return { user_id: BOB, roster: {}, devices: [] };
        },
      },
    });
    return { r, calls, cache, tokenCalls, deps };
  }

  it("judges this account's own siblings by its own roster, never as a peer", async () => {
    const own: HeldDoor = { ...contactDoor, doorId: "own" };
    const { r, deps, cache } = rosters(null, own);
    expect(await r.refreshViaHeldDoor(ME)).toBe(true);
    // MUTATION: the own door's answer through the peer verifier — this account
    // pinned and held as its own contact, a second representation of its devices.
    expect(deps.verifier.verifyServedKeys).not.toHaveBeenCalled();
    expect(deps.ownKeys).toHaveBeenCalledTimes(1);
    // MUTATION: the own roster not reviewed first — a sibling added since is
    // judged against a roster that does not list it yet.
    expect(deps.refreshOwnRoster).toHaveBeenCalledTimes(1);
    expect(cache.get(ME)?.keys.devices).toEqual([
      { deviceId: "m2", bundle: bundle("m2"), mailboxId: "mbm" },
    ]);
  });

  it("is fresh only for an hour after the sender's keys were read through a door", async () => {
    const { r } = rosters(contactDoor);
    expect(await r.isFresh(BOB)).toBe(false);
    expect(await r.refreshViaHeldDoor(BOB)).toBe(true);
    expect(await r.isFresh(BOB)).toBe(true);
    now += SENDER_KEYS_FRESH_MS + 1;
    // MUTATION: no age bound — a removed device's certificate judged by year-old keys.
    expect(await r.isFresh(BOB)).toBe(false);
  });

  it("answers false, reading nothing, when no door to the sender is held", async () => {
    const { r, calls } = rosters(null);
    // MUTATION: true here — the deposit is opened with nothing to judge its certificate by.
    expect(await r.refreshViaHeldDoor(BOB)).toBe(false);
    expect(calls).toEqual([]);
  });

  it("a door-form proof stands for SENDER_KEYS_FRESH_MS: past it the door is read again, and a sender whose contact doors all closed is fresh again", async () => {
    const served = { ...keys([]), roster: { devices: [{ deviceId: "b1" }] } as never };
    const { deps } = readDeps(() => ({}), served);
    const tokenCalls: string[] = [];
    const r = makeSenderRosters({
      ...deps,
      doors: {
        // Every contact door of Bob's this device held answered DOOR_CLOSED: issued by b1.
        closeDoorsOfUnlistedIssuers: async () => 0,
        closedDoorToken: async () => false,
        closedDoorIssuers: async () => new Set(["b1"]),
        contactDoorsFor: async () => [],
        ownDoor: async () => null,
        awaitsHandover: async () => true,
      },
      closeDoorNow: async () => undefined,
      tokens: {
        callWithToken: async token => {
          tokenCalls.push(token);
          return { user_id: BOB, roster: {}, devices: [] };
        },
      },
    });
    const form = { form: "door" as const, doorToken: "handed.mac" };
    expect(await r.acceptCarried!(BOB, "b1", form)).toMatchObject({ kind: "listed" });
    expect(await r.isFresh(BOB)).toBe(true);
    // Within the hour: answered from what the read proved, no second read.
    expect(await r.acceptCarried!(BOB, "b1", form)).toMatchObject({ kind: "listed" });
    expect(tokenCalls).toEqual(["handed.mac"]);
    now += SENDER_KEYS_FRESH_MS + 1;
    // The retry an hour on: the held keys are stale, no contact door is left to read them by,
    // and the sender's device issued a door recorded closed — only the proof's door can judge it.
    expect(await r.isFresh(BOB)).toBe(false);
    expect(await r.issuedClosedDoor(BOB, "b1")).toBe(true);
    expect(await r.refreshViaHeldDoor(BOB)).toBe(false);
    // MUTATION (no age on the memo): listed from the memo, nothing refreshed, and the deposit
    //   is judged by stale keys for good.
    expect(await r.acceptCarried!(BOB, "b1", form)).toMatchObject({ kind: "listed" });
    expect(tokenCalls).toEqual(["handed.mac", "handed.mac"]);
    expect(await r.isFresh(BOB)).toBe(true);
  });

  it("reads a reply door by its token, and names whose door it is", async () => {
    const { r, tokenCalls } = rosters(null);
    expect(await r.readReplyDoor("reply-token", { cls: "arrival", door: "carried" })).toEqual({
      userId: BOB,
      rosterCurrent: false,
    });
    expect(tokenCalls).toEqual(["reply-token"]);
    expect(await r.isFresh(BOB)).toBe(true);
  });

  it.each([
    ["accepted", true],
    ["unchanged", true],
    ["rolled-back", false],
    ["equivocation", false],
    ["refused", false],
  ] as const)("a reply door whose chain is %s: current %s", async (roster, current) => {
    const { r, deps } = rosters(null);
    deps.verifier.verifyServedKeys.mockResolvedValue({
      ...keys([]),
      verdict: { anchor: "matched", roster, rosterVersion: 3 } as never,
    });
    // MUTATION: always current — a stale or refused chain is recorded verified.
    expect(
      (await r.readReplyDoor("reply-token", { cls: "interactive", door: "qr" })).rosterCurrent,
    ).toBe(current);
  });
});

describe("DepositOpener", () => {
  const plaintext = new Uint8Array([9, 9, 9]);
  const seen: Array<() => Promise<void>> = [];
  function opener(
    over: {
      ok?: boolean;
      reason?: string;
      cache?: ServedKeysCache;
      plaintext?: Uint8Array;
      /** The suite of the session that opened the envelope. */
      suite?: number;
      /** A handshake's credential, admitted in the open. */
      initiatorCredential?: SignedDeviceCredential;
    } = {},
  ) {
    const cache = over.cache ?? new ServedKeysCache();
    const raise = jest.fn(async () => undefined);
    const commit = jest.fn(async () => raise);
    const recover = jest.fn(async () => undefined);
    const behind: string[] = [];
    const sealed = new Map<string, Uint8Array>();
    const openEnvelope = jest.fn(async () =>
      over.ok === false
        ? { ok: false as const, reason: (over.reason ?? "no-session") as never, recover }
        : {
            ok: true as const,
            plaintext: over.plaintext ?? plaintext,
            senderDeviceId: "b1",
            suite: over.suite ?? 1,
            confirmed: false,
            ...(over.initiatorCredential ? { initiatorCredential: over.initiatorCredential } : {}),
            commit,
          },
    );
    const o = makeDepositOpener({
      selfUserId: ME,
      selfDeviceId: "m1",
      openEnvelope,
      cache,
      heldRosterVersion: async () => 3,
      onRosterBehind: u => behind.push(u),
      afterCommit: (_tx, work) => seen.push(work),
      ownSeal: {
        seal: async bytes => {
          const id = `s${sealed.size}`;
          sealed.set(id, bytes);
          return id;
        },
        open: async id => sealed.get(id)!,
      },
      clock,
    });
    return { o, openEnvelope, commit, raise, recover, behind };
  }
  const dep = (kind: number = deposit.DEPOSIT_KIND.RATCHET) => ({
    deposit: {
      kind,
      senderUserId: BOB,
      senderDeviceId: "b1",
      body: new Uint8Array([1]),
      // The opener judges the opened event, never the hint: these cases decode
      // a message, a receipt and a request alike under a deposit that tells nothing.
      tell: deposit.DEPOSIT_TELL.NOTHING,
    },
    mailboxSeq: 5,
    depositedMin: 100,
  });

  function certOk() {
    jest
      .spyOn(dmEvent, "openDmEventLayer")
      .mockReturnValue({ content: new Uint8Array(), extensions: {} });
    return jest.spyOn(senderCert, "verifySenderCert").mockResolvedValue({
      senderUserId: BOB,
      senderDeviceId: "b1",
      rosterVersion: 3,
      sealedAtMs: 1,
    });
  }

  it("opens, proves and decodes an event; its step committed and its raise after the commit", async () => {
    const verify = certOk();
    jest.spyOn(dmEvent, "decodeDmEvent").mockReturnValue({
      type: "message.new",
      bound: {
        fields: { messageId: "m", versionId: "v", conversationId: "c1" },
        body: { position: 77 },
      },
    } as never);
    const { o, commit, raise } = opener();
    const out = await o.open(dep(), TX);
    expect(commit).toHaveBeenCalledTimes(1);
    // MUTATION: the raise run inside the transaction — an anchor for a step that may roll back.
    expect(raise).not.toHaveBeenCalled();
    await seen.pop()!();
    expect(raise).toHaveBeenCalledTimes(1);
    expect(out).toMatchObject({
      kind: "event",
      event: {
        type: "message.new",
        eventId: "m:v",
        conversationId: "c1",
        position: 77,
        sender: { userId: BOB, deviceId: "b1" },
        depositedMin: 100,
        mailboxSeq: 5,
        depositKind: deposit.DEPOSIT_KIND.RATCHET,
      },
    });
    // The certificate is judged against the hint and the session it opened under.
    expect(verify.mock.calls[0][0]).toMatchObject({
      hint: { senderUserId: BOB, senderDeviceId: "b1" },
      session: { peerUserId: BOB, peerDeviceId: "b1" },
      self: { userId: ME, deviceId: "m1" },
      depositedMin: 100,
    });
  });

  it("a handshake's device stands by the credential it carried, admitted in the open: no served keys needed", async () => {
    jest
      .spyOn(dmEvent, "openDmEventLayer")
      .mockReturnValue({ content: new Uint8Array(), extensions: {} });
    const standings: unknown[] = [];
    jest.spyOn(senderCert, "verifySenderCert").mockImplementation(async input => {
      standings.push(await input.senderStanding());
      return { senderUserId: BOB, senderDeviceId: "b1", rosterVersion: 3, sealedAtMs: 1 };
    });
    jest.spyOn(dmEvent, "decodeDmEvent").mockReturnValue({
      type: "receipt",
      event: { eventId: "e", conversationId: "c", readThrough: 1 },
    } as never);
    const credential = {
      suite: 1,
      userId: BOB,
      deviceId: "b1",
      ed25519Pub: new Uint8Array(32).fill(5),
      x25519Pub: new Uint8Array(32).fill(6),
      mlkemPub: new Uint8Array(1184).fill(7),
    } as unknown as SignedDeviceCredential;
    // A full recovery's new phone: nothing of its account served here, the cache empty.
    const { o } = opener({ initiatorCredential: credential });
    const out = await o.open(dep(deposit.DEPOSIT_KIND.HANDSHAKE), TX);
    // MUTATION: the served keys asked for a handshake — "no served keys held" is thrown.
    expect(standings).toEqual([{ standing: true, ed25519Pub: credential.ed25519Pub }]);
    expect(out).toMatchObject({
      kind: "event",
      event: { senderCredential: { deviceId: "b1", ed25519Pub: credential.ed25519Pub } },
    });
    // A ratchet open carries none: it is the served keys' to say, and none are held.
    const { o: ratchet } = opener();
    await expect(ratchet.open(dep(), TX)).rejects.toThrow(/no served keys held/);
  });

  it("a handshake kept for later keeps its carried credential: judged again, it stands by it", async () => {
    jest
      .spyOn(dmEvent, "openDmEventLayer")
      .mockReturnValue({ content: new Uint8Array(), extensions: {} });
    const standings: unknown[] = [];
    jest
      .spyOn(senderCert, "verifySenderCert")
      .mockRejectedValueOnce(new SenderCertError("SENDER_CERT_ROSTER_AHEAD", "ahead"))
      .mockImplementationOnce(async input => {
        standings.push(await input.senderStanding());
        return { senderUserId: BOB, senderDeviceId: "b1", rosterVersion: 4, sealedAtMs: 1 };
      });
    jest.spyOn(dmEvent, "decodeDmEvent").mockReturnValue({
      type: "receipt",
      event: { eventId: "e", conversationId: "c", readThrough: 1 },
    } as never);
    const account = testAccount(BOB, 3);
    const credential = signDeviceCredential(
      testDevice(account, "b1", 0x41).credential,
      account.identity,
    );
    // A recovered phone: nothing of its account served here, the cache empty.
    const { o } = opener({ initiatorCredential: credential });
    const kept = await o.open(dep(deposit.DEPOSIT_KIND.HANDSHAKE), TX);
    if (kept.kind !== "keep") throw new Error(`kept, not ${kept.kind}`);
    const again = await o.reverify(
      {
        sealedPlaintext: kept.sealedPlaintext,
        senderUserId: BOB,
        mailboxSeq: 5,
        depositedMin: 100,
        depositKind: deposit.DEPOSIT_KIND.HANDSHAKE,
      },
      TX,
    );
    // MUTATION: the credential not kept — "no served keys held" on every retry.
    expect(standings).toEqual([{ standing: true, ed25519Pub: credential.ed25519Pub }]);
    expect(again).toMatchObject({ kind: "event", event: { senderCredential: { deviceId: "b1" } } });
  });

  it("opens an intro handshake's envelope, not its body", async () => {
    certOk();
    jest.spyOn(dmEvent, "decodeDmEvent").mockReturnValue({
      type: "receipt",
      event: { eventId: "e", conversationId: "c", readThrough: 1 },
    } as never);
    const envelope = new Uint8Array([2, 2]);
    jest
      .spyOn(deposit, "readIntroHandshakeBody")
      .mockReturnValue({ replyDoorToken: "r", envelope });
    const { o, openEnvelope } = opener();
    await o.open(dep(deposit.DEPOSIT_KIND.INTRO_HANDSHAKE), TX);
    // MUTATION: the 0x05 body opened whole — every first contact fails to open.
    expect((openEnvelope.mock.calls[0] as unknown as [{ envelope: Uint8Array }])[0].envelope).toBe(
      envelope,
    );
  });

  it("names an envelope that does not open, and runs its recovery in the transaction", async () => {
    const { o, recover, commit } = opener({ ok: false, reason: "bad-envelope" });
    expect(await o.open(dep(), TX)).toEqual({ kind: "refused", reason: "open:bad-envelope" });
    expect(recover).toHaveBeenCalledWith(TX);
    expect(commit).not.toHaveBeenCalled();
  });

  it("a ratchet envelope no session recognises waits for the session; a dead one is refused", async () => {
    // MUTATION (`no-session` refused): a new phone's second message, behind its waiting
    // handshake, is acked and lost.
    const waits = opener({ ok: false });
    expect(await waits.o.open(dep(), TX)).toEqual({
      kind: "wait",
      reason: "awaiting-session",
      senderUserId: BOB,
    });
    expect(waits.commit).not.toHaveBeenCalled();
    // A session that recognised it and refused the step, or one this device let go: verdicts.
    for (const reason of ["ratchet-refused", "session-evicted"]) {
      const dead = opener({ ok: false, reason });
      expect(await dead.o.open(dep(), TX)).toEqual({ kind: "refused", reason: `open:${reason}` });
    }
  });

  it("keeps a certificate minted ahead of the held roster, asks for the roster, and judges it again later", async () => {
    jest
      .spyOn(dmEvent, "openDmEventLayer")
      .mockReturnValue({ content: new Uint8Array(), extensions: {} });
    const verify = jest
      .spyOn(senderCert, "verifySenderCert")
      .mockRejectedValueOnce(new SenderCertError("SENDER_CERT_ROSTER_AHEAD", "ahead"))
      .mockResolvedValueOnce({
        senderUserId: BOB,
        senderDeviceId: "b1",
        rosterVersion: 4,
        sealedAtMs: 1,
      });
    jest.spyOn(dmEvent, "decodeDmEvent").mockReturnValue({
      type: "receipt",
      event: { eventId: "e1", conversationId: "c", readThrough: 4 },
    } as never);
    const { o, behind, commit } = opener();
    const kept = await o.open(dep(), TX);
    // MUTATION: refused instead of kept — the step committed and the message is gone for good.
    expect(kept).toMatchObject({ kind: "keep", reason: "roster-ahead", senderUserId: BOB });
    expect(commit).toHaveBeenCalledTimes(1);
    expect(behind).toEqual([BOB]);
    if (kept.kind !== "keep") throw new Error("kept");
    const again = await o.reverify(
      {
        sealedPlaintext: kept.sealedPlaintext,
        senderUserId: BOB,
        mailboxSeq: 5,
        depositedMin: 100,
        depositKind: 2,
      },
      TX,
    );
    expect(again).toMatchObject({ kind: "event", event: { eventId: "e1", position: 4 } });
    // The second judgement is of the same plaintext, with the devices it opened under.
    expect(verify.mock.calls[1][0]).toMatchObject({
      hint: { senderDeviceId: "b1" },
      session: { peerDeviceId: "b1" },
    });
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it("refuses any other certificate by its name", async () => {
    jest
      .spyOn(dmEvent, "openDmEventLayer")
      .mockReturnValue({ content: new Uint8Array(), extensions: {} });
    jest
      .spyOn(senderCert, "verifySenderCert")
      .mockRejectedValue(new SenderCertError("SENDER_CERT_BAD_SIGNATURE", "bad"));
    const { o } = opener();
    expect(await o.open(dep(), TX)).toEqual({
      kind: "refused",
      reason: "SENDER_CERT_BAD_SIGNATURE",
    });
  });

  it("answers a certificate's suite by name and never stops the page", async () => {
    // The real check 3 of verifySenderCert, on the suites a certificate can name:
    // a certificate that parses (checks 1-2), its suite the only thing varied.
    const SENDER = "22222222-2222-4222-8222-222222222222";
    const check3 = async (suite: number) => {
      const fields = senderCert.senderCertFields({
        suite: 1,
        senderUserId: SENDER,
        senderDeviceId: "b1",
        rosterVersion: 3,
        recipientUserId: ME,
        recipientDeviceId: "m1",
        nowMs: 1_700_000_000_000,
      });
      const body = senderCert.certBody({ ...fields, suite });
      try {
        await senderCert.verifySenderCert({
          extensions: { senderCert: canonicalBytes([body, new Uint8Array(64)]), sealedAtMs: 1 },
          hint: { senderUserId: SENDER, senderDeviceId: "b1" },
          session: { peerUserId: BOB, peerDeviceId: "b1" },
          self: { userId: ME, deviceId: "m1" },
          depositedMin: 0,
          senderRoster: { heldVersion: async () => 3, refresh: async () => undefined },
          senderStanding: async () => ({ standing: true, ed25519Pub: new Uint8Array(32) }),
        });
        return null;
      } catch (err) {
        return err;
      }
    };
    for (const [suite, outcome] of [
      // A certificate under a session suite or no suite: no build makes one; final.
      // MUTATION: SuiteScopeError / MissingSuiteError thrown out of the opener — the
      // transaction rolls back and every later deposit of the mailbox waits behind it.
      [2, { kind: "refused", reason: "SENDER_CERT_WRONG_SCOPE" }],
      [0, { kind: "refused", reason: "SENDER_CERT_NO_SUITE" }],
      // A suite this build does not know: kept for the update, as before.
      [9, { kind: "keep", reason: "update-required" }],
    ] as const) {
      jest.restoreAllMocks();
      jest
        .spyOn(dmEvent, "openDmEventLayer")
        .mockReturnValue({ content: new Uint8Array(), extensions: {} });
      const thrown = await check3(suite);
      expect(thrown).toBeTruthy();
      jest.spyOn(senderCert, "verifySenderCert").mockRejectedValue(thrown);
      const { o } = opener();
      expect(await o.open(dep(), TX)).toMatchObject(outcome);
    }
  });

  it("suites 0, 2 and 9 at the layer, the body and a group control: each answered by name, none thrown", async () => {
    const enc = new TextEncoder();
    /** A DM message body with its suite frame (the second) at `suite`. */
    const bodyUnder = (suite: number) => {
      const honest = encodeBoundBody(
        {
          suite: 1,
          senderUserId: BOB,
          conversationId: "dm-1",
          messageId: "m-1",
          versionId: "a".repeat(32),
          purpose: "message",
          sentAtMs: 1_790_000_000_000,
          addressed: ["m1"],
          rosterVersions: [{ userId: BOB, version: 3 }],
        },
        { text: "hi", position: 1 },
        requireSessionSuite,
      );
      const frames = parseCanonical(openLayer(honest, "content"));
      frames[1] = enc.encode(String(suite));
      return sealLayer(canonicalBytes(frames), "content");
    };
    const layers: Array<[string, (suite: number) => Uint8Array]> = [
      // The layer's own read of the suite: a control-sized label's padding profile.
      [
        "the layer",
        s =>
          sealLayer(
            canonicalBytes([LABEL_SESSION_CONFIRM, String(s), "payload"]),
            // At the control size of the suite it names (suite 2's is its own); a suite
            // this build does not know is refused before any size is judged.
            controlProfile(suiteSpec(s)?.controlBytes ?? 2048),
          ),
      ],
      ["the message body", bodyUnder],
      // The sender-key carrier: a pairwise group control, sealed in the session.
      [
        "a group control (the sender-key carrier)",
        s =>
          sealLayer(
            canonicalBytes(["anchat-group.sender-key-v1", String(s), canonicalBytes([])]),
            "content",
          ),
      ],
    ];
    for (const [layer, under] of layers) {
      for (const [suite, outcome] of [
        // No suite: malformed, final.
        [0, { kind: "refused", reason: "DM_EVENT_MALFORMED" }],
        // A session object naming suite 2, opened by a suite-1 session: refused
        // by name. The build reads suite 2, so it is no "update required".
        // MUTATION: the decode not comparing with `sessionSuite` — the event is read.
        [2, { kind: "refused", reason: "DM_EVENT_SUITE_MISMATCH" }],
        [9, { kind: "keep", reason: "update-required" }],
      ] as const) {
        jest.restoreAllMocks();
        jest.spyOn(senderCert, "verifySenderCert").mockResolvedValue({
          senderUserId: BOB,
          senderDeviceId: "b1",
          rosterVersion: 3,
          sealedAtMs: 1,
        });
        const { o } = opener({ plaintext: under(suite) });
        const out = await o.open(dep(), TX);
        expect({ layer, suite, out }).toMatchObject({ layer, suite, out: outcome });
      }
    }
    // The same objects opened by a suite-2 session: read, past the decode.
    for (const [layer, under] of layers) {
      jest.restoreAllMocks();
      jest.spyOn(senderCert, "verifySenderCert").mockResolvedValue({
        senderUserId: BOB,
        senderDeviceId: "b1",
        rosterVersion: 3,
        sealedAtMs: 1,
      });
      const { o } = opener({ plaintext: under(2), suite: 2 });
      const out = await o.open(dep(), TX);
      // MUTATION: the opener's session suite not handed to the decode — refused.
      expect({ layer, out }).not.toMatchObject({
        out: { reason: expect.stringMatching(/SUITE|update-required/) },
      });
    }
  });

  it("keeps a layer of a newer build, and refuses a malformed event by name", async () => {
    jest.spyOn(dmEvent, "openDmEventLayer").mockImplementationOnce(() => {
      throw new UnknownSealedExtensionError(9);
    });
    const { o } = opener();
    // MUTATION: refused — a message from a newer app is lost instead of read after the update.
    expect(await o.open(dep(), TX)).toMatchObject({ kind: "keep", reason: "update-required" });
    certOk();
    jest.spyOn(dmEvent, "decodeDmEvent").mockImplementation(() => {
      throw new DmEventError("DM_EVENT_MALFORMED", "x");
    });
    expect(await o.open(dep(), TX)).toEqual({ kind: "refused", reason: "DM_EVENT_MALFORMED" });
  });

  it("judges the sender's standing by its served credential; no keys held is a fault, not a verdict", async () => {
    jest
      .spyOn(dmEvent, "openDmEventLayer")
      .mockReturnValue({ content: new Uint8Array(), extensions: {} });
    let standing: unknown = null;
    jest.spyOn(senderCert, "verifySenderCert").mockImplementation(async input => {
      standing = await input.senderStanding();
      return { senderUserId: BOB, senderDeviceId: "b1", rosterVersion: 3, sealedAtMs: 1 };
    });
    jest.spyOn(dmEvent, "decodeDmEvent").mockReturnValue({
      type: "receipt",
      event: { eventId: "e", conversationId: "c", readThrough: 1 },
    } as never);
    // MUTATION: a missing cache read as "standing" — any key would verify.
    await expect(opener().o.open(dep(), TX)).rejects.toThrow(/no served keys/);
    const cache = new ServedKeysCache();
    cache.put(keys([{ deviceId: "b1", bundle: bundle("b1"), mailboxId: "mb" }]), now);
    jest
      .spyOn(prekeyBundle, "verifyDeviceCredential")
      .mockReturnValue({ ok: false, reason: "device-revoked" } as never);
    await opener({ cache }).o.open(dep(), TX);
    expect(standing).toEqual({ standing: false, reason: "removed" });
    jest.spyOn(prekeyBundle, "verifyDeviceCredential").mockReturnValue({ ok: true } as never);
    await opener({ cache }).o.open(dep(), TX);
    expect(standing).toMatchObject({ standing: true });
  });
});

describe("makeAfterCommit", () => {
  /** A port over a fake emitter, its jobs owned by `lifetime`; `fire` delivers what was emitted. */
  function port(lifetime: InfraLifetime) {
    const handlers = new Map<string, (p: unknown) => void>();
    const declared: string[] = [];
    const ac = makeAfterCommit(
      {
        declareCommand: t => declared.push(t),
        on: (t, h) => {
          handlers.set(t, h);
          return () => handlers.delete(t);
        },
      },
      lifetime,
    );
    const emitted: unknown[] = [];
    const tx = { emit: (_t: string, p: unknown) => emitted.push(p) } as never;
    const fire = () => {
      const h = [...handlers.values()][0];
      for (const p of emitted.splice(0)) h(p);
    };
    return { ac, tx, fire, handlers, declared };
  }

  it("runs the work on the transaction's emit, once, and never for one that did not emit", async () => {
    const { ac, handlers, declared } = port(new InfraLifetime());
    const emitted: unknown[] = [];
    const recording = { emit: (_t: string, p: unknown) => emitted.push(p) } as never;
    const work = jest.fn(async () => undefined);
    ac.afterCommit(recording, work, "test.job");
    expect(work).not.toHaveBeenCalled();
    // MUTATION: a coalesced (undeclared) topic — the payload is dropped inside a batch and nothing runs.
    expect(declared).toHaveLength(1);
    const h = [...handlers.values()][0];
    h(emitted[0]);
    h(emitted[0]);
    await Promise.resolve();
    expect(work).toHaveBeenCalledTimes(1);
    ac.dispose();
    expect(handlers.size).toBe(0);
  });

  it("names a failed job by its own label, so a group log follow is never told as an anchor raise", async () => {
    // Every failure was logged `delivery.anchor_raise_failed`.
    // MUTATION: a hard-coded name (or label) — the two failures below read the same.
    const { ac, tx, fire } = port(new InfraLifetime());
    const error = jest.spyOn(logger, "error").mockImplementation(() => undefined);
    try {
      const followFailure = new Error("log.issue lost its answer");
      const raiseFailure = new Error("raise refused");
      ac.afterCommit(
        tx,
        async () => {
          throw followFailure;
        },
        "glog.follow_invitation",
      );
      ac.labelled("delivery.anchor_raise")(tx, async () => {
        throw raiseFailure;
      });
      fire();
      await new Promise(resolve => setImmediate(resolve));
      const failed = error.mock.calls.filter(c => c[0] === "after_commit.failed");
      expect(failed).toEqual([
        ["after_commit.failed", followFailure, { label: "glog.follow_invitation" }],
        ["after_commit.failed", raiseFailure, { label: "delivery.anchor_raise" }],
      ]);
    } finally {
      error.mockRestore();
      ac.dispose();
    }
  });

  it("is a job of the stack: its quiesce waits for it, and none starts once the stack closed", async () => {
    // A logout's after-commit jobs ran beside the lifetime, met the closed
    // LocalDb as an ERROR, and nothing waited for them.
    // MUTATION: `entry.work()` run outside `scope.run` — the idle below settles before the job.
    const lifetime = new InfraLifetime();
    const { ac, tx, fire } = port(lifetime);
    let release!: () => void;
    let finished = false;
    ac.afterCommit(
      tx,
      async () => {
        await new Promise<void>(resolve => (release = resolve));
        finished = true;
      },
      "glog.rejoin_ask",
    );
    fire();
    lifetime.close();
    const idle = lifetime.idle(5_000);
    await Promise.resolve();
    expect(finished).toBe(false);
    release();
    await idle;
    expect(finished).toBe(true);
    // A commit after the close starts nothing.
    const late = jest.fn(async () => undefined);
    ac.afterCommit(tx, late, "glog.leave_request");
    fire();
    await new Promise(resolve => setImmediate(resolve));
    expect(late).not.toHaveBeenCalled();
    ac.dispose();
  });

  it("a job ended by the close or by this device's stop is said as that, never as after_commit.failed", async () => {
    // MUTATION: the failure handed to `logger.error` straight — the closed LocalDb is a red ERROR.
    const lifetime = new InfraLifetime();
    const { ac, tx, fire } = port(lifetime);
    const error = jest.spyOn(logger, "error").mockImplementation(() => undefined);
    const info = jest.spyOn(logger, "info").mockImplementation(() => undefined);
    try {
      let release!: () => void;
      const gate = new Promise<void>(resolve => (release = resolve));
      ac.afterCommit(
        tx,
        async () => {
          await gate;
          throw new Error("[LocalDb] not initialized");
        },
        "glog.reach_on_slot",
      );
      ac.afterCommit(
        tx,
        async () => {
          throw new DeviceRemovedError();
        },
        "glog.recovery_announce",
      );
      fire();
      await new Promise(resolve => setImmediate(resolve));
      expect(info).toHaveBeenCalledWith(
        "infra.job_ended_by_device_stop",
        expect.objectContaining({ label: "glog.recovery_announce", stop: "removed" }),
      );
      lifetime.close();
      release();
      await lifetime.idle(5_000);
      expect(error.mock.calls.filter(c => c[0] === "after_commit.failed")).toEqual([]);
    } finally {
      error.mockRestore();
      info.mockRestore();
      ac.dispose();
    }
  });
});
