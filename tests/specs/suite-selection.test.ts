/**
 * Selection before the handshake, against the pair's floor.
 *
 * The initiator runs a handshake under the highest suite its own accepted set and the
 * peer device's VERIFIED advertisement share, and never below the floor it holds for that
 * device. No common suite and a suite below the floor are refusals of that device by name,
 * before any key is used, and neither is final for the send (a peer that updates, a fetch
 * that serves a current prekey, answers otherwise). On the reader's side a handshake
 * refused for its suite is stored by name and asks the sender to fetch again.
 *
 * Every build accepts {2} after the cut: the production registry is read as it is. Suite 1
 * stays a known session suite, and what selects it is held by a MIXED REGISTRY: a build
 * that accepts {1, 2} (`ACCEPTED_SESSION_SUITE_BITS` read through a getter, switched per case
 * with `buildAccepts`, put back to the production set before each).
 */
jest.mock("@/data/crypto/v2/cipherSuite", () => {
  const actual = jest.requireActual("@/data/crypto/v2/cipherSuite");
  const accepted = { bits: actual.ACCEPTED_SESSION_SUITE_BITS as number };
  return {
    ...actual,
    __esModule: true,
    __accepted: accepted,
    __production: actual.ACCEPTED_SESSION_SUITE_BITS,
    get ACCEPTED_SESSION_SUITE_BITS() {
      return accepted.bits;
    },
    get ACCEPTED_SESSION_SUITES() {
      return actual.sessionSuitesOf(accepted.bits);
    },
  };
});

import * as cipherSuite from "@/data/crypto/v2/cipherSuite";
import {
  establishSession,
  rpcPrekeyBundle,
  verifiedAdvertisement,
  readServedBundle,
} from "@/core/use-cases/session/establishSession";
import { NoDeviceSealedError } from "@/infrastructure/crypto/directTargets";
import {
  handshakeSuiteRefusalDetail,
  handshakeSuiteRefusalOf,
  retryClassOf,
} from "@/core/use-cases/messages/retryClass";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { ACCEPTED_SESSION_SUITE_BITS } from "@/data/crypto/v2/cipherSuite";
import nacl from "tweetnacl";

import { BOB, BOB_DEVICE, party, type Party } from "../helpers/v2Party";

beforeAll(() => runRngHealthCheck());

const NOW_MS = Date.parse("2026-09-26T00:00:00.000Z");
let bob: Party;

const registry = cipherSuite as unknown as {
  __accepted: { bits: number };
  __production: number;
};
/** A mixed registry: this build accepts `bits` for the rest of the case. */
const buildAccepts = (bits: number) => {
  registry.__accepted.bits = bits;
};

beforeEach(() => {
  registry.__accepted.bits = registry.__production;
  bob = party(BOB, BOB_DEVICE, 0x40);
});

function handshakeWith(advertised: number, floor: number) {
  bob.signedPrekey.sessionSuites = advertised;
  const rpc = { invoke: jest.fn().mockResolvedValue(bob.bundle()) };
  const self = nacl.box.keyPair();
  const eph = nacl.box.keyPair();
  return {
    rpc,
    result: establishSession(
      {
        peerUserId: BOB,
        peerDeviceId: BOB_DEVICE,
        domain: "msg",
        peerAccountPublicKey: bob.account.publicKey,
        peerRoster: bob.roster(),
        selfKeys: {
          identitySecret: self.secretKey,
          identityPub: self.publicKey,
          ephemeralSecret: eph.secretKey,
          ephemeralPub: eph.publicKey,
        },
        nowMs: NOW_MS,
        floor,
      },
      { prekeyBundle: rpcPrekeyBundle(rpc) },
    ),
  };
}

describe("the initiator's selection", () => {
  it("every build accepts suite 2 alone after the cut", () => {
    expect(registry.__production).toBe(0b10);
    expect(ACCEPTED_SESSION_SUITE_BITS).toBe(0b10);
  });

  it("runs under suite 2 against a peer that advertises {1, 2}", async () => {
    const done = await handshakeWith(0b11, 1).result;
    expect(done.ok && done.offer.suite).toBe(2);
  });

  it("refuses a peer that advertises suite 1 alone, by name: nothing is ever run under suite 1", async () => {
    // MUTATION: suite 1 left in the accepted set — an old prekey a gateway serves gets a
    // suite-1 session after the cut.
    await expect(handshakeWith(0b01, 1).result).resolves.toMatchObject({
      ok: false,
      reason: "no-common-suite",
    });
  });

  describe("a mixed registry: a build that accepts {1, 2}", () => {
    it("runs under the highest common suite when the peer advertises more", async () => {
      buildAccepts(0b11);
      const done = await handshakeWith(0b11, 1).result;
      expect(done.ok && done.offer.suite).toBe(2);
    });

    it("runs under suite 1 against a peer that advertises {1} alone, at a floor of 1", async () => {
      buildAccepts(0b11);
      const done = await handshakeWith(0b01, 1).result;
      expect(done.ok && done.offer.suite).toBe(1);
    });

    it("refuses a device whose highest common suite is below the pair's floor, by name", async () => {
      buildAccepts(0b11);
      // MUTATION: the floor not passed to the selection — a pair that confirmed suite 2 is
      // handed a suite-1 session by a gateway serving an old prekey.
      await expect(handshakeWith(0b01, 2).result).resolves.toMatchObject({
        ok: false,
        reason: "suite-below-floor",
        detail: expect.stringContaining("below the floor 2"),
      });
    });

    it("refuses a device that shares no suite with this build, by name", async () => {
      buildAccepts(0b01);
      await expect(handshakeWith(0b10, 1).result).resolves.toMatchObject({
        ok: false,
        reason: "no-common-suite",
      });
    });

    it("produces no handshake material for a refused device", async () => {
      buildAccepts(0b11);
      const done = await handshakeWith(0b01, 2).result;
      expect(done).not.toHaveProperty("rootKey");
      expect(done).not.toHaveProperty("headerBytes");
    });
  });
});

describe("neither refusal is final for the send", () => {
  it.each(["no-common-suite", "suite-below-floor"] as const)("%s", reason => {
    const error = new NoDeviceSealedError("none sealed", [
      { userId: BOB, deviceId: BOB_DEVICE, reason },
    ]);
    // MUTATION: listed in KEY_VERIFICATION_FAILURES — a peer that updates is never sent to again.
    expect(error.isFinal).toBe(false);
  });
});

describe("the verified advertisement", () => {
  it("is read only from a bundle that verifies against the peer's roster", () => {
    bob.signedPrekey.sessionSuites = 0b11;
    const read = readServedBundle(BOB, BOB_DEVICE, bob.bundle(false));
    if (!read.ok) throw new Error(read.reason);
    expect(
      verifiedAdvertisement(
        read.bundle,
        { accountPublicKey: bob.account.publicKey, roster: bob.roster() },
        NOW_MS,
      ),
    ).toEqual({ ok: true, spkId: "spk-1", sessionSuites: 0b11 });
  });

  it("an advertisement edited in flight is refused: the device signed another set", () => {
    bob.signedPrekey.sessionSuites = 0b01;
    const served = { ...bob.bundle(false), session_suites: 0b11 };
    const read = readServedBundle(BOB, BOB_DEVICE, served);
    if (!read.ok) throw new Error(read.reason);
    // MUTATION: the verdict not asked — a gateway steers a pair into a replacement it chose.
    expect(
      verifiedAdvertisement(
        read.bundle,
        { accountPublicKey: bob.account.publicKey, roster: bob.roster() },
        NOW_MS,
      ),
    ).toEqual({ ok: false, reason: "bad-prekey-signature" });
  });
});

describe("the reader's refusal of a handshake's suite", () => {
  it.each(["suite-not-accepted", "suite-not-highest", "suite-below-floor"] as const)(
    "%s is stored by name and asks the sender to fetch again (the retry request's prekey class)",
    reason => {
      const detail = handshakeSuiteRefusalDetail(reason);
      expect(handshakeSuiteRefusalOf(detail)).toBe(reason);
      // MUTATION: `bad-envelope` never classed — a pair a stale prekey steered below its
      // floor never starts over.
      expect(retryClassOf("bad-envelope", detail)).toEqual({ retryClass: "prekey", atOnce: true });
    },
  );

  it("every other bad envelope is never asked for", () => {
    expect(retryClassOf("bad-envelope", "openHandshake: the seal did not open")).toBeNull();
    expect(handshakeSuiteRefusalOf("handshake suite-sideways")).toBeNull();
  });
});
