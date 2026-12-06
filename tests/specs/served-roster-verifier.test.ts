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
