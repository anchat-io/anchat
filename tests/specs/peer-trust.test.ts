/**
 * Roster refresh verdicts and derived verification state.
 *
 * These are the checks that turn a malicious gateway into a visible event
 * rather than a silent one. Each test below corresponds to something the
 * gateway can actually do — serve an older roster, serve two different rosters
 * at the same version, swap the account key — and asserts that the client
 * NAMES it instead of accepting it.
 */
import { derivePeerTrustStatus } from "@/data/crypto/v2/peerTrust";
import type { SignedRoster } from "@/data/crypto/v2/roster";
import { acceptGenesis, extendChain } from "@/data/crypto/v2/rosterChain";
import { rosterCommitment } from "@/data/crypto/v2/safetyNumber";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { forgetPeer, PeerTrustRepository } from "@/data/repositories/PeerTrustRepository";
import { makeTestDb, type TestDb } from "../helpers/sqlite";
import { genesis, headOf, next, testAccount, testDevice } from "../helpers/rosterChain";

const PEER_ID = "22222222-2222-4222-8222-222222222222";

const peer = testAccount(PEER_ID, 0x11);
// The gateway's own key, presented under the peer's id.
const attacker = testAccount(PEER_ID, 0x99);
const phoneA = testDevice(peer, "a", 0x51);
const phoneB = testDevice(peer, "b", 0x52);
const evil = testDevice(peer, "evil", 0x53);

const g = genesis(peer, phoneA);
const v2 = next(peer, g, { add: [phoneB], by: phoneA });
const v3 = next(peer, v2, { remove: [phoneB.deviceId], by: phoneA });

/**
 * What a fetched link does to the chain this device holds. The chain
 * rule has its own spec (`roster-chain`); these are the gateway's moves as a
 * peer sees them, each of which must come back NAMED rather than accepted.
 */
describe("a fetched peer roster", () => {
  it("accepts a newer link that extends the held chain", () => {
    expect(extendChain(headOf(peer, [g]), v2, peer.identity.publicKey).kind).toBe("extended");
  });

  it("accepts a first genesis when nothing is held", () => {
    expect(acceptGenesis(g, PEER_ID, peer.identity.publicKey, null).kind).toBe("extended");
  });

  it("reports the held link served again as unchanged", () => {
    // The ordinary refresh. Calling it anything else would make every routine
    // refresh look like an attack.
    expect(extendChain(headOf(peer, [g, v2]), v2, peer.identity.publicKey)).toEqual({
      kind: "unchanged",
    });
  });

  it("is unchanged when only the transport packaging differs", () => {
    // Same signed statement, devices listed in the other order. The base form
    // sorts, so the link hash — and so the verdict — must not move.
    const reordered: SignedRoster = { ...v2, devices: [...v2.devices].reverse() };
    expect(extendChain(headOf(peer, [g, v2]), reordered, peer.identity.publicKey)).toEqual({
      kind: "unchanged",
    });
  });

  it("detects equivocation — the same version with a different device set", () => {
    // The gateway serving one version-2 link to Alice and another to Bob. Both
    // carry genuine signatures; only a verifier comparing against what it
    // already accepted can see it.
    const fork = next(peer, g, { add: [evil], by: phoneA });
    expect(extendChain(headOf(peer, [g, v2]), fork, peer.identity.publicKey)).toEqual({
      kind: "equivocation",
      version: 2,
    });
  });

  it("reports a link older than the one already accepted as rolled back", () => {
    // Revocation suppression: replay version 2 to hide the revoke in version 3.
    expect(extendChain(headOf(peer, [g, v2, v3]), v2, peer.identity.publicKey)).toEqual({
      kind: "rolled-back",
      headVersion: 3,
      servedVersion: 2,
    });
  });

  it("refuses a chain signed by anything but the pinned account key", () => {
    expect(
      acceptGenesis(genesis(attacker, phoneA), PEER_ID, peer.identity.publicKey, null),
    ).toMatchObject({
      kind: "refused",
      reason: "bad-account-signature",
    });
  });
});

describe("derivePeerTrustStatus", () => {
  const roster = g;
  const peerKey = toBase64(peer.identity.publicKey);
  const current = { peerAccountPublicKey: peerKey, roster };

  function attest(over: Partial<{ key: string; rc: string; version: number; seen: string }> = {}) {
    return {
      peerAccountPublicKey: over.key ?? peerKey,
      rcValue: over.rc ?? toBase64(rosterCommitment(roster).value),
      rcRosterVersion: over.version ?? 1,
      verifiedAt: "2026-09-02T10:00:00.000Z",
      seenRcValue: over.seen ?? null,
    };
  }

  it("is unknown before anything has been fetched", () => {
    const t = derivePeerTrustStatus({ current: null, verified: null });
    expect(t.status.kind).toBe("unknown");
    expect(t.devices).toBeNull();
  });

  it("is unverified once known but never confirmed", () => {
    const t = derivePeerTrustStatus({ current, verified: null });
    expect(t.status.kind).toBe("unverified");
    expect(t.devices).toEqual({ count: 1, rosterVersion: 1 });
  });

  it("is verified when the key and the device set are unchanged", () => {
    const { status } = derivePeerTrustStatus({ current, verified: attest() });
    expect(status.kind).toBe("verified");
    // The date rides along: "Verified" with no when is a label, not a fact the
    // user can place.
    if (status.kind === "verified") {
      expect(status.verifiedAt).toBe("2026-09-02T10:00:00.000Z");
    }
  });

  it("reports an account-key change when the anchor was substituted", () => {
    const t = derivePeerTrustStatus({
      current: { ...current, peerAccountPublicKey: toBase64(attacker.identity.publicKey) },
      verified: attest(),
    });
    expect(t.status.kind).toBe("account-key-changed");
  });

  it("treats a verification recorded before the anchor was stored as changed", () => {
    // Migration 0033 backfills an empty key. It matches nothing, so the row
    // reads as "verify again" rather than showing a tick this device can no
    // longer evaluate.
    const t = derivePeerTrustStatus({ current, verified: attest({ key: "" }) });
    expect(t.status.kind).toBe("account-key-changed");
  });

  it("reports a roster change when only the device set moved", () => {
    const grown = v2;
    const t = derivePeerTrustStatus({
      current: { ...current, roster: grown },
      verified: attest(),
    });
    expect(t.status).toEqual({
      kind: "roster-changed",
      verifiedAtVersion: 1,
      currentVersion: 2,
      seen: false,
    });
  });

  it("a device list seen on the safety page is seen, and still a roster change", () => {
    const seenRc = toBase64(rosterCommitment(v2).value);
    const t = derivePeerTrustStatus({
      current: { ...current, roster: v2 },
      verified: attest({ seen: seenRc }),
    });
    // MUTATION: turned into `verified` — a look confirms a device nobody confirmed.
    expect(t.status).toEqual({
      kind: "roster-changed",
      verifiedAtVersion: 1,
      currentVersion: 2,
      seen: true,
    });
  });

  it("a list seen before the devices changed again is not seen", () => {
    const v3 = next(peer, v2, { add: [evil], by: phoneA });
    const t = derivePeerTrustStatus({
      current: { ...current, roster: v3 },
      verified: attest({ seen: toBase64(rosterCommitment(v2).value) }),
    });
    // MUTATION: seen kept as a flag or by version — the next new device shows no notice.
    expect(t.status.kind === "roster-changed" && t.status.seen).toBe(false);
  });

  it("a replaced identity is a key change whatever was seen", () => {
    const t = derivePeerTrustStatus({
      current: { ...current, peerAccountPublicKey: toBase64(attacker.identity.publicKey) },
      verified: attest({ seen: toBase64(rosterCommitment(roster).value) }),
    });
    expect(t.status.kind).toBe("account-key-changed");
  });

  it("stays verified across an expiry refresh — RC covers the active set only", () => {
    // v3 RC covers the active set only. A refresh link moves the version and
    // the expiry, never a device; prompting "a device was added or removed"
    // for it is alarm fatigue.
    const refreshed = next(peer, g, { by: phoneA, expiresAt: "2027-01-25T00:00:00.000Z" });
    const t = derivePeerTrustStatus({
      current: { ...current, roster: refreshed },
      verified: attest(),
    });
    expect(t.status.kind).toBe("verified");
    expect(t.devices).toEqual({ count: 1, rosterVersion: 2 });
  });

  it("prefers the account-key change when both moved", () => {
    // A substituted key also changes the roster commitment. Reporting the
    // cheaper prompt here would tell the user "confirm this device" when what
    // happened is that someone replaced their contact.
    const t = derivePeerTrustStatus({
      current: {
        peerAccountPublicKey: toBase64(attacker.identity.publicKey),
        roster: next(attacker, genesis(attacker, phoneA), { add: [evil], by: phoneA }),
      },
      verified: attest(),
    });
    expect(t.status.kind).toBe("account-key-changed");
  });
});

describe("verification ends with the contact", () => {
  let db: TestDb;
  let repo: PeerTrustRepository;
  beforeEach(() => {
    db = makeTestDb();
    repo = new PeerTrustRepository(db);
  });
  afterEach(() => db.close());

  const seedVerified = async () => {
    const tx = db.tx() as never;
    await repo.pinAccountIdentity(
      {
        peer_user_id: PEER_ID,
        account_public_key: "pk",
        succession_version: 0,
        first_seen_at: "2026-09-01T00:00:00.000Z",
        updated_at: "2026-09-01T00:00:00.000Z",
        root_hash: "root",
        recovery_pub: "rpub",
      },
      tx,
    );
    await repo.acceptRoster(
      {
        peer_user_id: PEER_ID,
        roster_version: 1,
        roster_blob: "blob",
        account_sig: "sig",
        cosig: "cosig",
        expires_at: "2027-09-01T00:00:00.000Z",
        fetched_at: "2026-09-01T00:00:00.000Z",
      },
      tx,
    );
    await repo.recordVerification(
      {
        peer_user_id: PEER_ID,
        sn_value: "sn",
        rc_value: "rc",
        rc_roster_version: 1,
        verified_at: "2026-09-01T00:00:00.000Z",
        peer_account_public_key: "pk",
      },
      tx,
    );
  };

  const rows = (table: string) =>
    (
      db.raw.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE peer_user_id = ?`).get(PEER_ID) as {
        n: number;
      }
    ).n;

  it("ends the verification with the contact, and keeps the pinned key", async () => {
    // A chat re-opened months later read "Verified" under a date from a
    // relationship that no longer existed — so the verification ends. The PIN
    // does not: the delete is the gateway's word, and
    // wiping the pin on it let a faked delete re-pin a substituted key as a
    // first sight, with no key-change warning.
    await seedVerified();
    expect(rows("peer_verifications")).toBe(1);

    await repo.endVerification(PEER_ID, db.tx() as never);

    expect(rows("peer_verifications")).toBe(0);
    expect(await repo.findAccountIdentity(PEER_ID)).toMatchObject({
      account_public_key: "pk",
      root_hash: "root",
    });
    expect(rows("peer_rosters")).toBe(1);
  });

  it("forgets everything about an account that is gone", async () => {
    await seedVerified();
    await forgetPeer(PEER_ID, db.tx() as never);
    expect(rows("peer_verifications")).toBe(0);
    expect(rows("peer_account_identities")).toBe(0);
    expect(rows("peer_rosters")).toBe(0);
  });

  it("leaves other peers alone", async () => {
    await seedVerified();
    await repo.endVerification("33333333-3333-4333-8333-333333333333", db.tx() as never);
    await forgetPeer("33333333-3333-4333-8333-333333333333", db.tx() as never);
    expect(rows("peer_verifications")).toBe(1);
    expect(rows("peer_account_identities")).toBe(1);
  });
});
