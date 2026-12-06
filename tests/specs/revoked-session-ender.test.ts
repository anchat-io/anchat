/**
 * The sessions of the devices this account removed, ended at the gateway
 * (serverless/device-sessions-owed): a removed device's session is refused by
 * every function that asks for the device, and ended at the gateway so it
 * reaches none that does not. Ended by `device.session-ended` (its function
 * revokes through `revoke_device`), carrying the evidence this
 * device builds: never the SDK's revoke, which the gateway reserves to a
 * session's own device under the policy `function`.
 *
 * And ONLY a session this device has proved is the removed device's: ending one signs, with the account key, a statement a
 * phone with no database erases itself on. Every case below is a server that
 * wants this device to end, and the account to sign for, a session that is not
 * the removed device's — and gets nothing ended and nothing signed.
 */
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import nacl from "tweetnacl";
import {
  RevokedSessionEnder,
  deviceSessionEndedMessage,
  type RevokedSessionEnderDeps,
} from "@/infrastructure/auth/RevokedSessionEnder";
import { deviceSessionMessage } from "@/infrastructure/auth/DeviceSessionBinder";
import { removalListingOf, type RemovalListing } from "@/infrastructure/auth/sessionBindingProof";
import { deviceKeysHash } from "@/data/crypto/v2/canonical";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { logger } from "@/infrastructure/logger";
import { RpcError } from "@/infrastructure/sync/types";
import { testSessionKey, type TestSessionKey } from "../helpers/sessionKey";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";

const USER = "user-a";
const ender_ = nacl.sign.keyPair();

/**
 * The install behind each session, by name: a real P-256 key whose thumbprint
 * is the session's `did`, as the gateway mints it — so a binding's session-key
 * proof is made by the install that holds the session, or by none.
 */
const sessions = new Map<string, TestSessionKey>();
const sessionOf = (name: string): TestSessionKey => {
  let key = sessions.get(name);
  if (!key) {
    key = testSessionKey(0x40 + sessions.size);
    sessions.set(name, key);
  }
  return key;
};
const did = (name: string) => sessionOf(name).did;
const keyOfDid = (session: string): TestSessionKey => {
  const key = [...sessions.values()].find(k => k.did === session);
  if (!key) throw new Error(`no install holds ${session}`);
  return key;
};
const OWN_DID = did("this install");

/** A device of the account: its three keys, as its credential lists them. */
function device(seed: number) {
  const signing = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(seed));
  const keys = {
    suite: CURRENT_SUITE.id,
    ed25519Pub: signing.publicKey,
    x25519Pub: new Uint8Array(32).fill(seed + 1),
    mlkemPub: new Uint8Array(1184).fill(seed + 2),
  };
  return { signing, keys, keysHash: deviceKeysHash(keys) };
}
const pixel = device(1); // removed
const ipad = device(11); // removed
const healthy = device(21); // stands

const wireKeys = (k: ReturnType<typeof device>["keys"]) => ({
  suite: k.suite,
  ed25519_pub: toBase64(k.ed25519Pub),
  x25519_pub: toBase64(k.x25519Pub),
  mlkem_pub: toBase64(k.mlkemPub),
});

/** What the device signed to bind its session (device-bind): this, byte for byte. */
const bindingSig = (
  d: ReturnType<typeof device>,
  user: string,
  deviceId: string,
  session: string,
) =>
  toBase64(nacl.sign.detached(deviceSessionMessage(user, deviceId, session), d.signing.secretKey));

/** What the session's own hardware key signed of the same binding. */
const sessionKeySig = (key: TestSessionKey, deviceId: string, session: string) =>
  key.sign(deviceSessionMessage(USER, deviceId, session));

/** An honest server's answer for one removed device: its own binding, by both keys, the keys its revocation kept. */
function owedOf(d: ReturnType<typeof device>, deviceId: string, session: string) {
  const key = keyOfDid(session);
  return {
    device_id: deviceId,
    session_device_id: session,
    binding_sig: bindingSig(d, USER, deviceId, session),
    session_key_sig: sessionKeySig(key, deviceId, session),
    session_key_jwk: key.jwk,
    device_keys: wireKeys(d.keys),
  };
}

/** This device's own verified roster: two removed devices, one that stands. */
const ROSTER: Record<string, RemovalListing> = {
  "pixel-gone": { kind: "listed", keysHash: pixel.keysHash, inHead: true },
  "ipad-gone": { kind: "listed", keysHash: ipad.keysHash, inHead: true },
  "ios-healthy": { kind: "active" },
};

function ender(opts: {
  owed: unknown[] | RpcError;
  /** How `device.session-ended` answers, per session it is asked to end. */
  end?: (did: string) => RpcError | Error | undefined;
  device?: RevokedSessionEnderDeps["device"];
  roster?: Record<string, RemovalListing>;
}) {
  const calls: { op: string; payload: Record<string, unknown> }[] = [];
  /** The sessions an evidence statement was signed for. */
  const revoked: string[] = [];
  /** The AnChat device each statement carries the removal of. */
  const removedFor: string[] = [];
  /** Which record of the removal each statement rests on. */
  const basis: string[] = [];
  const roster = opts.roster ?? ROSTER;
  const deps: RevokedSessionEnderDeps = {
    rpc: {
      invoke: (async (op: string, payload: Record<string, unknown>) => {
        calls.push({ op, payload });
        if (op === "device.sessions-owed") {
          if (opts.owed instanceof RpcError) throw opts.owed;
          return { sessions: opts.owed };
        }
        const answer = opts.end?.(payload.session_device_id as string);
        if (answer) throw answer;
        return { ended: true };
      }) as never,
    },
    userId: () => USER,
    sign: async message => nacl.sign.detached(message, ender_.secretKey),
    device: opts.device ?? (async () => ({ deviceId: "ios-a" })),
    sessionDid: async () => OWN_DID,
    removalListing: async deviceId => roster[deviceId] ?? { kind: "not-removed" },
    // The account's statement is signed inside this call (CompositionRoot):
    // a session that never reaches it signs nothing.
    removalEvidence: async (session, removedDeviceId, removal) => {
      revoked.push(session);
      removedFor.push(removedDeviceId);
      basis.push(removal);
      return evidenceOf(session, removedDeviceId);
    },
  };
  const ended = () =>
    calls.filter(c => c.op === "device.session-ended").map(c => c.payload.revoked_device_id);
  return { e: new RevokedSessionEnder(deps), calls, revoked, removedFor, basis, ended };
}

/** The statement the stub signs for a session, so a test can tell which went where. */
const evidenceOf = (session: string, removedDeviceId: string) =>
  `removal of ${removedDeviceId} as ${session}`;

const DID_PIXEL = did("pixel");
const DID_IPAD = did("ipad");
const DID_HEALTHY = did("healthy");
const owed = [owedOf(pixel, "pixel-gone", DID_PIXEL), owedOf(ipad, "ipad-gone", DID_IPAD)];

const settled = (over: Partial<Record<string, number>>) => ({
  outcome: "settled",
  ended: 0,
  endedCleared: 0,
  refused: 0,
  unproven: 0,
  awaitingRoster: 0,
  keysUnrecorded: 0,
  ...over,
});

beforeEach(() => jest.clearAllMocks());

it("asks device.session-ended to end each removed device's session, with the account's evidence", async () => {
  const t = ender({ owed });
  await expect(t.e.endOwed("bound")).resolves.toEqual(settled({ ended: 2 }));
  expect(t.revoked).toEqual([DID_PIXEL, DID_IPAD]);
  // Each statement names the AnChat device it removes, so the removed phone
  // reads the account's evidence of THAT removal.
  // MUTATION: the removed device's id not passed — the evidence names the wrong one.
  expect(t.removedFor).toEqual(["pixel-gone", "ipad-gone"]);
  const recorded = t.calls.filter(c => c.op === "device.session-ended").map(c => c.payload);
  // The evidence travels in the one call that ends the session:
  // the function hands it to `revoke_device`. MUTATION: no evidence — the
  // function refuses the request, and a removed phone could only take the
  // gateway's word. MUTATION: another session's statement — the removed phone
  // reads a removal that does not name it, and keeps running.
  expect(recorded.map(({ signature: _s, ...rest }) => rest)).toEqual([
    {
      device_id: "ios-a",
      revoked_device_id: "pixel-gone",
      session_device_id: DID_PIXEL,
      evidence: evidenceOf(DID_PIXEL, "pixel-gone"),
    },
    {
      device_id: "ios-a",
      revoked_device_id: "ipad-gone",
      session_device_id: DID_IPAD,
      evidence: evidenceOf(DID_IPAD, "ipad-gone"),
    },
  ]);
  // MUTATION: unsigned — a lifted access token records every removed session
  // ended before any device ended it.
  expect(
    nacl.sign.detached.verify(
      deviceSessionEndedMessage(USER, "ios-a", "pixel-gone", DID_PIXEL),
      Buffer.from(recorded[0].signature as string, "base64"),
      ender_.publicKey,
    ),
  ).toBe(true);
  expect(logger.error).not.toHaveBeenCalled();
});

it("a session refused for good is said and skipped, never holding the rest back", async () => {
  const t = ender({
    owed,
    end: session =>
      session === DID_PIXEL
        ? new RpcError({ code: "VALIDATION_FAILED", message: "no", retryable: false })
        : undefined,
  });
  // MUTATION: every refusal read as unavailable — one session refused for
  // good blocks every one listed after it, on every run.
  await expect(t.e.endOwed("bound")).resolves.toEqual(settled({ ended: 1, refused: 1 }));
  expect(logger.error).toHaveBeenCalledWith("device_session.end_refused", expect.any(RpcError), {
    code: "VALIDATION_FAILED",
  });
  // Both were asked; only the second was ended.
  expect(t.ended()).toEqual(["pixel-gone", "ipad-gone"]);
});

it("a revoke the gateway did not take leaves it owed — asked again later, nothing after it", async () => {
  const t = ender({
    owed,
    end: () =>
      new RpcError({
        code: "DEVICE_REVOKE_FAILED",
        message: "the gateway did not end it",
        retryable: true,
      }),
  });
  // MUTATION: a retryable answer counted as refused or ended — the session is
  // given up, or recorded as ended though the gateway never took it.
  await expect(t.e.endOwed("bound")).resolves.toEqual({
    outcome: "unavailable",
    ended: 0,
    step: "end",
  });
  expect(t.ended()).toEqual(["pixel-gone"]);
  expect(logger.warn).toHaveBeenCalledWith(
    "device_session.end_unavailable",
    expect.objectContaining({ step: "end", code: "DEVICE_REVOKE_FAILED" }),
  );
});

it("an answer that is no RPC answer is this app's bug, thrown as it came", async () => {
  const t = ender({ owed, end: () => new TypeError("boom") });
  await expect(t.e.endOwed("bound")).rejects.toThrow("boom");
});

it("never revokes another device with the SDK: the only call is to the namespace's function", async () => {
  const t = ender({ owed });
  await t.e.endOwed("bound");
  // The deps hold no gateway revoke at all; every network call is an RPC, and
  // these two are the only ones.
  expect([...new Set(t.calls.map(c => c.op))]).toEqual([
    "device.sessions-owed",
    "device.session-ended",
  ]);
});

it("waits for a device that stands, and says a server that could not answer", async () => {
  const pending = ender({ owed, device: async () => ({ deferred: "pending" }) });
  await expect(pending.e.endOwed("x")).resolves.toEqual({ outcome: "deferred", reason: "pending" });
  expect(pending.calls).toEqual([]);
  const down = ender({
    owed: new RpcError({ code: "DEVICE_UNBOUND", message: "unbound", retryable: true }),
  });
  await expect(down.e.endOwed("x")).resolves.toEqual({
    outcome: "unavailable",
    ended: 0,
    step: "owed",
  });
});

describe("a server that pairs a session the removed device never proved", () => {
  /** The server's claim is refused: nothing ended, nothing signed, said at error level. */
  async function refused(claim: unknown, roster?: Record<string, RemovalListing>) {
    // An honest session listed after it is still ended: one lie holds nothing back.
    const t = ender({ owed: [claim, owed[1]], roster });
    await expect(t.e.endOwed("bound")).resolves.toEqual(settled({ ended: 1, unproven: 1 }));
    expect(t.revoked).toEqual([DID_IPAD]);
    expect(t.ended()).toEqual(["ipad-gone"]);
    expect(logger.error).toHaveBeenCalledWith(
      "device_session.pairing_unproven",
      undefined,
      expect.objectContaining({ reason: expect.any(String) }),
    );
    return t;
  }

  it("refuses a healthy phone's session under a removed device's id", async () => {
    // The attack this closes: the removed pixel's own binding, its keys, and
    // the healthy phone's `did`. The pixel never signed that session.
    // MUTATION: no signature check — the healthy phone's session is ended and
    // the account signs the statement it erases itself on.
    await refused({ ...owed[0], session_device_id: DID_HEALTHY });
  });

  it("refuses a binding a removed device signed over a healthy phone's session, with no key of it", async () => {
    // The removed pixel still holds its Ed25519 key, which signs any bytes it
    // is handed: here, a binding of ITS id to the healthy phone's `did`. The
    // signature and the keys are the pixel's own, exactly as our chain listed
    // them — before the session key signed too, this ended the healthy
    // phone's session and signed its erasure.
    const foreign = {
      device_id: "pixel-gone",
      session_device_id: DID_HEALTHY,
      binding_sig: bindingSig(pixel, USER, "pixel-gone", DID_HEALTHY),
      device_keys: wireKeys(pixel.keys),
    };
    const pixelKey = keyOfDid(DID_PIXEL);
    for (const proof of [
      // the pixel's own hardware key over the healthy session, under its JWK
      {
        session_key_sig: sessionKeySig(pixelKey, "pixel-gone", DID_HEALTHY),
        session_key_jwk: pixelKey.jwk,
      },
      // ... or presented under the healthy phone's public key, which it is not
      {
        session_key_sig: sessionKeySig(pixelKey, "pixel-gone", DID_HEALTHY),
        session_key_jwk: keyOfDid(DID_HEALTHY).jwk,
      },
      // ... or none at all
      { session_key_sig: "", session_key_jwk: "" },
    ]) {
      jest.clearAllMocks();
      // MUTATION: the session key not checked — the removed device's word
      // alone names the healthy phone's session.
      await refused({ ...foreign, ...proof });
    }
  });

  it("refuses the healthy device's own genuine binding offered under a removed id", async () => {
    // A real signature over the healthy session — by keys our chain never
    // listed for the removed id.
    // MUTATION: the keys not checked against our chain — any genuine binding
    // of any device passes as the removed one's.
    await refused({
      device_id: "pixel-gone",
      session_device_id: DID_HEALTHY,
      binding_sig: bindingSig(healthy, USER, "pixel-gone", DID_HEALTHY),
      device_keys: wireKeys(healthy.keys),
    });
  });

  it("refuses a session of a device our roster holds as one that stands", async () => {
    // The healthy device's own, genuine, binding: true, and not owed an end.
    // MUTATION: the head not consulted — the server ends a standing device's
    // session by listing it as owed.
    await refused(owedOf(healthy, "ios-healthy", DID_HEALTHY));
  });

  it("refuses a binding signature over another session, device or account", async () => {
    for (const sig of [
      bindingSig(pixel, USER, "pixel-gone", DID_HEALTHY), // another session
      bindingSig(pixel, USER, "ipad-gone", DID_PIXEL), // another device
      bindingSig(pixel, "user-b", "pixel-gone", DID_PIXEL), // another account
    ]) {
      jest.clearAllMocks();
      // MUTATION: a message that leaves one of the three out — a signature
      // the device made for one of them passes for the others.
      await refused({ ...owed[0], binding_sig: sig });
    }
  });

  it("refuses keys that are not the ones our chain listed for the device", async () => {
    // One byte of the ML-KEM key changed: the Ed25519 key still verifies the
    // signature, the keys are not the device's. MUTATION: only the Ed25519 key
    // compared — keys_hash, the chain's own name for the device, is skipped.
    const keys = wireKeys({ ...pixel.keys, mlkemPub: new Uint8Array(1184).fill(99) });
    await refused({ ...owed[0], device_keys: keys });
  });

  it("refuses another removed device's keys and binding under this id", async () => {
    // The ipad's genuine keys and its own signature over the pixel's slot.
    await refused({
      device_id: "pixel-gone",
      session_device_id: DID_PIXEL,
      binding_sig: bindingSig(ipad, USER, "pixel-gone", DID_PIXEL),
      device_keys: wireKeys(ipad.keys),
    });
  });

  it("refuses a session with anything missing or malformed — never thrown, never taken", async () => {
    const { binding_sig: _s, ...noSig } = owed[0];
    for (const claim of [
      noSig,
      { ...owed[0], device_keys: null }, // the server kept no keys
      { ...owed[0], binding_sig: "not base64!" },
      { ...owed[0], binding_sig: toBase64(new Uint8Array(63)) },
      {
        ...owed[0],
        device_keys: { ...wireKeys(pixel.keys), x25519_pub: toBase64(new Uint8Array(31)) },
      },
      { ...owed[0], session_device_id: "did-gone\nother" },
      { ...owed[0], device_id: "pixel gone" },
      { session_device_id: DID_PIXEL },
      "pixel-gone",
    ]) {
      jest.clearAllMocks();
      // MUTATION: a missing proof read as no proof needed (the earlier
      // shape) — or as a bug that throws and stops every other session.
      await refused(claim);
    }
  });

  it("refuses an old binding replayed onto the session this install uses now", async () => {
    // This install ran the pixel before (a hardware key the Keychain kept
    // over a reinstall) and is another device now: the pixel's binding of
    // that `did` is genuine, and the session is not the pixel's any more.
    // MUTATION: no own-session check — this phone's own session is ended
    // (or the run throws on it and ends nothing after it).
    await refused(owedOf(pixel, "pixel-gone", OWN_DID));
  });

  it("ends an old session of a device that bound again, which was that device's own", async () => {
    // The pixel bound DID_PIXEL, then a new hardware key: both sessions were
    // the pixel's, each by its own signature, and ending either signs a true
    // statement. (A session that moved on to ANOTHER install of the account is
    // the case this cannot tell.)
    const t = ender({
      owed: [owedOf(pixel, "pixel-gone", DID_PIXEL), owedOf(pixel, "pixel-gone", did("pixel-2"))],
    });
    await expect(t.e.endOwed("bound")).resolves.toEqual(settled({ ended: 2 }));
  });
});

describe("what our own roster cannot judge yet is its own fact", () => {
  it("waits, ending nothing, for a removal our roster does not record yet", async () => {
    // The server is ahead of this device's walk — or names a device it never
    // had. Neither is "nothing owed", and neither is a lie this device can show.
    const t = ender({ owed: [owedOf(pixel, "pixel-new", DID_PIXEL)] });
    await expect(t.e.endOwed("x")).resolves.toEqual(settled({ awaitingRoster: 1 }));
    expect(t.revoked).toEqual([]);
    expect(t.calls.some(c => c.op === "device.session-ended")).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith(
      "device_session.end_awaits_roster",
      expect.objectContaining({ device: "pixel-new" }),
    );
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("names a removal recorded before the keys were kept, and ends nothing for it", async () => {
    const t = ender({
      owed: [owed[0]],
      roster: { "pixel-gone": { kind: "keys-unrecorded" } },
    });
    // MUTATION: an unrecorded listing read as "anything goes" — the pairing
    // taken on the server's word again.
    await expect(t.e.endOwed("x")).resolves.toEqual(settled({ keysUnrecorded: 1 }));
    expect(t.revoked).toEqual([]);
  });
});

describe('a device cleared from "Removed" before its session was ended', () => {
  // "Clear revoked entry" drops the device from the head's revoked list; the
  // removal is still a fact of the chain, kept by the cumulative revoked set,
  // with the keys it was listed under. The session it left is still owed.
  const cleared: Record<string, RemovalListing> = {
    ...ROSTER,
    "pixel-gone": { kind: "listed", keysHash: pixel.keysHash, inHead: false },
  };

  it("is ended, its statement resting on the chain's record — and holds no other session back", async () => {
    const t = ender({ owed, roster: cleared });
    // MUTATION: the basis taken from the head alone — the evidence encoder
    // finds no revoked entry and throws, and every session after it in the
    // run is left (bug in revoke1056b, closed here).
    await expect(t.e.endOwed("bound")).resolves.toEqual(settled({ ended: 2, endedCleared: 1 }));
    expect(t.revoked).toEqual([DID_PIXEL, DID_IPAD]);
    expect(t.basis).toEqual(["cleared", "in-head"]);
    expect(logger.info).toHaveBeenCalledWith("device_session.ended_cleared_removal", {
      device: "pixel-gone",
    });
  });

  it("is still proved like any other: a lie about it ends nothing", async () => {
    // MUTATION: a cleared removal waved through without the proof.
    const t = ender({
      owed: [{ ...owed[0], session_device_id: DID_HEALTHY }],
      roster: cleared,
    });
    await expect(t.e.endOwed("bound")).resolves.toEqual(settled({ unproven: 1 }));
    expect(t.revoked).toEqual([]);
  });
});

it("reads a cleared removal from the head and the cumulative set, each fact apart", () => {
  const keys = { listedKeysHash: pixel.keysHash };
  // MUTATION: `inHead` hard-wired — a cleared removal reads as the head's, and
  // the statement's encoder throws on it.
  expect(removalListingOf({ stands: false, revoked: false }, keys)).toEqual({
    kind: "listed",
    keysHash: pixel.keysHash,
    inHead: false,
  });
  expect(removalListingOf({ stands: false, revoked: true }, keys)).toEqual({
    kind: "listed",
    keysHash: pixel.keysHash,
    inHead: true,
  });
  expect(removalListingOf({ stands: true, revoked: false }, keys)).toEqual({ kind: "active" });
  expect(removalListingOf({ stands: false, revoked: false }, null)).toEqual({
    kind: "not-removed",
  });
  expect(removalListingOf({ stands: false, revoked: true }, { listedKeysHash: null })).toEqual({
    kind: "keys-unrecorded",
  });
});
