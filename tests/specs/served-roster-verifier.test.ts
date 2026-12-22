/**
 * A roster served through a door (`door.keys`) is judged by the
 * same rule as one served by `roster.chain` (`refreshPeerTrust`): first
 * contact pins the account key, another key is refused and stored nowhere, and
 * a device's identity key comes from its credential only when the accepted
 * roster admits it.
 */
import {
  OwnAccountNotAPeerError,
  OwnRosterNotHeldError,
  ServedRosterMalformedError,
  ServedRosterRefusedError,
  ServedRosterVerifier,
  verifyOwnServedKeys,
} from "@/infrastructure/delivery/servedRosterVerifier";
import { signDeviceCredential } from "@/data/crypto/v2/deviceIdentity";
import type { SignedRoster } from "@/data/crypto/v2/roster";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { PeerTrustRepository } from "@/data/repositories/PeerTrustRepository";
import { loadPeerTrust } from "@/core/use-cases/peerTrust/loadPeerTrust";
import { verifyPeer } from "@/core/use-cases/peerTrust/verifyPeer";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import {
  genesis,
  next,
  SERVER_NOW,
  serverClockAt,
  testAccount,
  testDevice,
  wireOf,
  type TestAccount,
  type TestDevice,
} from "../helpers/rosterChain";

const PEER = "33333333-3333-4333-8333-333333333333";
const peer = testAccount(PEER, 5);
const stranger = testAccount(PEER, 6);
const phone = testDevice(peer, "phone", 0x41);
const old = testDevice(peer, "old", 0x42);
const g = genesis(peer, phone);
const v2 = next(peer, g, { add: [old], by: phone });
const v3 = next(peer, v2, { remove: [old.deviceId], by: phone });

/** The roster section of a door.keys answer: the roster.chain answer object. */
const servedRoster = (links: SignedRoster[], key: TestAccount = peer, latest?: number) => ({
  links: links.map(l => ({ roster_version: l.rosterVersion, ...wireOf(l) })),
  latest_version: latest ?? links[links.length - 1].rosterVersion,
  account_public_key: toBase64(key.identity.publicKey),
  succession_version: 1,
});
/**
 * One device as `door.keys` serves it (`oh.ServedKeyBundle`, the shape
 * `prekeys.fetch` answers, with the mailbox beside it): the credential's fields
 * and a signed prekey, which the roster judge does not read.
 */
const servedDevice = (d: TestDevice, key: TestAccount = peer) => {
  const c = signDeviceCredential(d.credential, key.identity);
  return {
    device_id: d.deviceId,
    mailbox_id: `mb-${d.deviceId}`,
    cred_suite: c.suite,
    ed25519_pub: toBase64(c.ed25519Pub),
    x25519_pub: toBase64(c.x25519Pub),
    mlkem_pub: toBase64(c.mlkemPub),
    delivery_keys_hash: toBase64(c.deliveryKeysHash),
    delivery_x25519_pub: toBase64(new Uint8Array(32)),
    delivery_mlkem_pub: toBase64(new Uint8Array(1184)),
    account_sig: toBase64(c.accountSig),
    cred_created_at: c.createdAt,
    expires_at: c.expiresAt,
    spk_suite: c.suite,
    spk_id: "spk-1",
    spk_seq: 1,
    session_suites: 1,
    x25519_spk_pub: toBase64(new Uint8Array(32)),
    mlkem_spk_pub: toBase64(new Uint8Array(1184)),
    device_sig: toBase64(new Uint8Array(64)),
    spk_created_at: c.createdAt,
  };
};

function harness() {
  const state = { anchor: null as Record<string, unknown> | null, roster: null as unknown };
  const verifier = new ServedRosterVerifier({
    selfUserId: "me-self",
    db: {
      runInTransaction: async <T>(fn: (tx: never) => Promise<T>) =>
        fn({ emit: () => {}, get: async () => null } as never),
    },
    peerTrust: {
      findAccountIdentity: async () => state.anchor,
      findRoster: async () => state.roster,
      pinAccountIdentity: async (row: Record<string, unknown>) => {
        state.anchor = { ...row };
      },
      pinChainRoot: async () => undefined,
      acceptRoster: async (row: unknown) => {
        state.roster = row;
        return true;
      },
    } as never,
    clock: serverClockAt(SERVER_NOW),
    revokedIds: { list: async () => new Set<string>(), addAll: async () => undefined },
    sessions: { deleteForPeerExcept: async () => 0 },
  });
  return { state, verifier };
}

describe("this account's own devices", () => {
  const ownDeps = (roster: SignedRoster | null) => ({
    selfUserId: PEER,
    ownRoster: async () => roster,
    selfAccountPublicKey: async () => peer.identity.publicKey,
    clock: serverClockAt(SERVER_NOW),
  });

  it("are judged against the roster this device holds, and nothing is pinned or held", async () => {
    const h = harness();
    const v = await verifyOwnServedKeys(ownDeps(v3), [servedDevice(phone), servedDevice(old)]);
    expect(v.identityKeyOf("phone")).toEqual(phone.credential.ed25519Pub);
    // MUTATION: a sibling's key believed without the own roster's word.
    expect(v.identityKeyOf("old")).toBeNull();
    expect(h.state.anchor).toBeNull();
    expect(h.state.roster).toBeNull();
  });

  it("refuse with no own roster held, and the peer verifier refuses this account", async () => {
    await expect(verifyOwnServedKeys(ownDeps(null), [])).rejects.toBeInstanceOf(
      OwnRosterNotHeldError,
    );
    const h = harness();
    // MUTATION: this account judged as a peer — its own roster pinned as a contact's.
    await expect(
      h.verifier.verifyServed("me-self", servedRoster([g, v2, v3]), []),
    ).rejects.toBeInstanceOf(OwnAccountNotAPeerError);
    expect(h.state.anchor).toBeNull();
  });
});

describe("ServedRosterVerifier", () => {
  it("first contact pins the key, and admits the key of a device the roster lists", async () => {
    const h = harness();
    const v = await h.verifier.verifyServed(PEER, servedRoster([g, v2, v3]), [
      servedDevice(phone),
      servedDevice(old),
    ]);
    expect(v.rosterVersion).toBe(3);
    expect(h.state.anchor).toMatchObject({ account_public_key: toBase64(peer.identity.publicKey) });
    expect(v.identityKeyOf("phone")).toEqual(phone.credential.ed25519Pub);
    // MUTATION: a key taken from the credential without the roster's word — a
    // removed device's key is believed.
    expect(v.identityKeyOf("old")).toBeNull();
    expect(v.identityKeyOf("never-served")).toBeNull();
  });

  it("answers each served device's bundle and mailbox, and names one the server did not publish", async () => {
    const h = harness();
    const v = await h.verifier.verifyServedKeys(PEER, servedRoster([g]), [
      servedDevice(phone),
      { device_id: "tablet", not_published: "lapsed" },
    ]);
    expect(v.roster.rosterVersion).toBe(1);
    // MUTATION: the mailbox dropped from the entry — a target is sealed to no mailbox.
    expect(v.devices[0]).toMatchObject({ deviceId: "phone", mailboxId: "mb-phone" });
    expect(v.devices[1]).toEqual({ deviceId: "tablet", notPublished: "lapsed" });
  });

  it("a credential signed by another key is no device of the account", async () => {
    const h = harness();
    const v = await h.verifier.verifyServed(PEER, servedRoster([g]), [
      servedDevice(phone, stranger),
    ]);
    // MUTATION: the credential's signature not checked against the pinned key.
    expect(v.identityKeyOf("phone")).toBeNull();
  });

  it("another account key under a pinned account is refused, and nothing is stored", async () => {
    const h = harness();
    await h.verifier.verifyServed(PEER, servedRoster([g]), [servedDevice(phone)]);
    const pinned = h.state.anchor;
    // MUTATION: the pin overwritten — a substituted key becomes trusted silently.
    await expect(
      h.verifier.verifyServed(PEER, servedRoster([genesis(stranger, phone)], stranger), []),
    ).rejects.toBeInstanceOf(ServedRosterRefusedError);
    expect(h.state.anchor).toEqual(pinned);
  });

  it("a chain that stops short of its own latest version is refused by name", async () => {
    const h = harness();
    // MUTATION: walked as complete — a door hiding the revocation in v3 is believed.
    await expect(
      h.verifier.verifyServed(PEER, servedRoster([g, v2], peer, 3), []),
    ).rejects.toBeInstanceOf(ServedRosterMalformedError);
    expect(h.state.anchor).toBeNull();
  });
});

describe("a chain served from its start to a device that holds part of it", () => {
  const fresh = testDevice(peer, "fresh", 0x43);
  const other = testDevice(peer, "other", 0x44);

  it("walks on from the held version: a code's door serving links 1..3 to a device holding v2", async () => {
    const h = harness();
    await h.verifier.verifyServed(PEER, servedRoster([g, v2]), []);
    const v = await h.verifier.verifyServedKeys(PEER, servedRoster([g, v2, v3]), []);
    // MUTATION: walked from its start — link 1 reads as a rollback and nothing advances.
    expect(v.verdict).toMatchObject({ roster: "accepted" });
    expect(v.rosterVersion).toBe(3);
  });

  it("a device added later is a roster that changed, walked from the held version", async () => {
    const h = harness();
    await h.verifier.verifyServed(PEER, servedRoster([g, v2, v3]), []);
    const v4 = next(peer, v3, { add: [fresh], by: phone });
    const v = await h.verifier.verifyServedKeys(PEER, servedRoster([g, v2, v3, v4]), []);
    expect(v.verdict).toMatchObject({ roster: "accepted" });
    expect(v.rosterVersion).toBe(4);
  });

  it("a second history at the held version is still equivocation", async () => {
    const h = harness();
    await h.verifier.verifyServed(PEER, servedRoster([g, v2]), []);
    const v2b = next(peer, g, { add: [other], by: phone });
    const v3b = next(peer, v2b, { remove: [other.deviceId], by: phone });
    // MUTATION: the held version's own link dropped too — the second history is walked on.
    const v = await h.verifier.verifyServedKeys(PEER, servedRoster([g, v2b, v3b]), []);
    expect(v.verdict).toMatchObject({ roster: "equivocation" });
    expect(v.rosterVersion).toBe(2);
  });

  it("a chain that ends below the held version is still a rollback", async () => {
    const h = harness();
    await h.verifier.verifyServed(PEER, servedRoster([g, v2, v3]), []);
    // MUTATION: filtered whatever its end — an old chain reads as nothing new.
    const v = await h.verifier.verifyServedKeys(PEER, servedRoster([g, v2]), []);
    expect(v.verdict).toMatchObject({ roster: "rolled-back" });
  });

  it("another account key served from the start is still refused", async () => {
    const h = harness();
    await h.verifier.verifyServed(PEER, servedRoster([g, v2]), []);
    const sg = genesis(stranger, phone);
    await expect(
      h.verifier.verifyServed(
        PEER,
        servedRoster([sg, next(stranger, sg, { add: [old], by: phone })], stranger),
        [],
      ),
    ).rejects.toBeInstanceOf(ServedRosterRefusedError);
  });
});

describe("the held chain served whole again", () => {
  it("is unchanged, and current", async () => {
    const h = harness();
    await h.verifier.verifyServed(PEER, servedRoster([g, v2, v3]), []);
    // MUTATION: walked from its start — link 1 reads as a rollback of the held v3.
    const v = await h.verifier.verifyServedKeys(PEER, servedRoster([g, v2, v3]), []);
    expect(v.verdict).toMatchObject({ roster: "unchanged" });
    expect(v.rosterVersion).toBe(3);
  });
});

describe("a verification over a chain served from its start (the real judge and tables)", () => {
  let f: LocalDbFixture;
  beforeEach(async () => {
    f = await makeLocalDb();
  });
  afterEach(async () => {
    await f.close();
  });

  it("holding v2, a code's door serving 1..3 records verified at 3; a device added later is a roster that changed", async () => {
    const repo = new PeerTrustRepository(f.db as never);
    const verifier = new ServedRosterVerifier({
      selfUserId: "me-self",
      db: f.db as never,
      peerTrust: repo,
      clock: serverClockAt(SERVER_NOW),
      revokedIds: { list: async () => new Set<string>(), addAll: async () => undefined },
      sessions: { deleteForPeerExcept: async () => 0 },
    });
    const self = {
      userId: "me-self",
      accountPublicKey: new Uint8Array(32).fill(5),
      rootHash: new Uint8Array(32).fill(6),
    };
    const trust = () => loadPeerTrust({ peerUserId: PEER }, { peerTrust: repo });
    // Known before the scan, at v2 (an ordinary read some time ago).
    await verifier.verifyServed(PEER, servedRoster([g, v2]), []);
    // The scan: the code's door names no version, so the chain comes from its start.
    const read = await verifier.verifyServedKeys(PEER, servedRoster([g, v2, v3]), []);
    expect(read.verdict).toMatchObject({ roster: "accepted" });
    await verifyPeer(
      { peerUserId: PEER, self, nowIso: SERVER_NOW },
      { db: f.db as never, peerTrust: repo },
    );
    // MUTATION: walked from its start — recorded over v2, and the next door read says
    //   "New device — confirm" for a friend just verified in person.
    expect((await trust()).status.kind).toBe("verified");
    // An ordinary read later serves the same head: still verified.
    await verifier.verifyServedKeys(PEER, servedRoster([v3]), []);
    expect((await trust()).status.kind).toBe("verified");
    // A device really added since: the roster changed.
    const fresh = testDevice(peer, "fresh", 0x45);
    const v4 = next(peer, v3, { add: [fresh], by: phone });
    await verifier.verifyServedKeys(PEER, servedRoster([g, v2, v3, v4]), []);
    expect((await trust()).status.kind).toBe("roster-changed");
  });
});
