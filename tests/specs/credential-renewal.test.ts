/**
 * A device renewing its own credential, end to end.
 *
 * Everything below the network is REAL: every repository on real SQLite with
 * the real migrations, the production `maintainOwnDevice`, `reviewOwnRoster`
 * and `loadThisDeviceCosigner`, real signed chains. The server is a fake that
 * lands what the outbox would send and serves the chain back.
 *
 * What is under test is the one thing that would brick a device if wrong: its
 * OWN renewal must never read, on its own phone, as someone else's key under
 * its id ("displaced", which is final). So this device knows its slot by its
 * KEYS, which a renewal keeps; it presents the credential its own verified
 * head lists, adopting a renewal from the verified link that carried it; and
 * it never queues a second change while one is on its way.
 */
import { memoryDeliveryKeyStore } from "../helpers/deliveryKeyStore";
import { reconcileDeliveryKeys } from "@/data/crypto/v2/secretStore";
import { maintainOwnDevice } from "@/core/use-cases/deviceIdentity/maintainOwnDevice";
import { reviewOwnRoster } from "@/core/use-cases/deviceIdentity/reviewOwnRoster";
import { loadThisDeviceCosigner } from "@/core/use-cases/deviceIdentity/ownRosterChange";
import { DevicePrekeySecretRepository } from "@/data/repositories/DevicePrekeySecretRepository";
import { JUDGEMENT } from "../helpers/signedPrekeys";
import { OwnRosterRepository } from "@/data/repositories/OwnRosterRepository";
import { OwnDeviceCredentialRepository } from "@/data/repositories/OwnDeviceCredentialRepository";
import { RosterRevokedIdRepository } from "@/data/repositories/RosterRevokedIdRepository";
import { RatchetSessionRepository } from "@/data/repositories/RatchetSessionRepository";
import { GroupRekeyOwedRepository } from "@/data/repositories/GroupRekeyOwedRepository";
import { AccountJoinRequestRepository } from "@/data/repositories/AccountJoinRequestRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { PRODUCTION_POLICY } from "@/data/crypto/v2/rosterPolicy";
import { credentialHash, rosterLinkHash, type SignedRoster } from "@/data/crypto/v2/roster";
import { parseRosterBlob } from "@/data/crypto/v2/rosterWire";
import { decodeCredential } from "@/data/crypto/v2/credentialWire";
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { ServerClock } from "@/infrastructure/time/ServerClock";
import { thisDeviceStop } from "@/infrastructure/crypto/deviceRemoved";
import { signDeviceCredential } from "@/data/crypto/v2/deviceIdentity";
import { makeTestDb } from "../helpers/sqlite";
import {
  genesis,
  next,
  storedKeysOf,
  testAccount,
  testDevice,
  wireOf,
} from "../helpers/rosterChain";

beforeAll(() => runRngHealthCheck());

const alice = testAccount("11111111-1111-4111-8111-111111111111", 0x5a);
const USER = alice.userId;
const self = testDevice(alice, "ios-SELF", 0xc1);
const tablet = testDevice(alice, "android-TABLET", 0xc2);
const WRAP = new Uint8Array(32).fill(0x3d);
const NOW = "2026-10-26T00:00:00.000Z";

/** A month after the credentials were minted: renewal is due. */
const RENEW_AT = Date.parse("2026-10-26T00:00:00.000Z");

async function world(chain: SignedRoster[], nowMs: number, device = self) {
  const db = makeTestDb();
  const repos = {
    prekeySecrets: new DevicePrekeySecretRepository(db, JUDGEMENT),
    ownRoster: new OwnRosterRepository(db),
    ownCredential: new OwnDeviceCredentialRepository(db),
    revokedIds: new RosterRevokedIdRepository(db),
    sessions: new RatchetSessionRepository(db),
    rekeyOwed: new GroupRekeyOwedRepository(db),
    joinRequests: new AccountJoinRequestRepository(db),
    outbox: new OutboxRepository(db, USER),
  };
  const keys = storedKeysOf(alice, device, WRAP);
  await repos.prekeySecrets.insertMany([keys.identity], db.tx() as never);
  await repos.ownCredential.record(keys.credential, db.tx() as never);

  const served = [...chain];
  const rpc = {
    invoke: async (op: string, req: { after_version: number }) => {
      if (op !== "roster.chain") throw new Error(`unexpected op ${op}`);
      const links = served.filter(l => l.rosterVersion > req.after_version);
      return {
        links: links.map(l => ({ roster_version: l.rosterVersion, ...wireOf(l) })),
        latest_version: Math.max(...served.map(l => l.rosterVersion)),
        account_public_key: toBase64(alice.identity.publicKey),
        server_now_ms: nowMs,
        succession_version: 1,
      };
    },
  };
  // The phone's own clock agrees with the server's: no offset to measure.
  const clock = new ServerClock(() => nowMs);
  // The delivery key the stored credential commits to.
  const deliveryKeys = memoryDeliveryKeyStore().put("delivery_key_current", {
    pair: device.delivery,
    atMs: nowMs,
  });
  const deps = {
    deliveryKeys,
    db: { runInTransaction: async <T>(fn: (tx: never) => Promise<T>) => fn(db.tx() as never) },
    rpc,
    clock,
    conversations: { listActiveGroupIdsForUser: async () => [] as string[] },
    signRenewal: async (fields: Parameters<typeof signDeviceCredential>[0]) =>
      signDeviceCredential(fields, alice.identity),
    activeGroupIds: async () => [] as string[],
    // The profile this device verified: none published.
    profileCommitment: async () => ({ state: "none" as const }),
    ...repos,
  };

  /** What the outbox queued, as the server would land it. */
  const queued = (): Array<{ op: string; payload: Record<string, unknown> }> =>
    (
      db.raw.prepare(`SELECT op, payload FROM outbox ORDER BY enqueued_at`).all() as Array<{
        op: string;
        payload: string;
      }>
    ).map(r => ({ op: r.op, payload: JSON.parse(r.payload) }));
  const land = () => {
    const last = queued().at(-1)!;
    served.push(
      parseRosterBlob(
        last.payload.roster_blob as string,
        last.payload.account_sig as string,
        last.payload.cosig as string,
      ),
    );
  };
  const maintain = () =>
    maintainOwnDevice(
      {
        userId: USER,
        deviceId: device.deviceId,
        seed: new Uint8Array(32),
        wrapKey: WRAP,
        nowIso: NOW,
        policy: PRODUCTION_POLICY,
      },
      { ...deps, accountIdentity: alice.identity } as never,
    );
  const review = () =>
    reviewOwnRoster(
      {
        userId: USER,
        deviceId: device.deviceId,
        accountPublicKey: alice.identity.publicKey,
        nowIso: NOW,
      },
      deps as never,
    );
  /** The credential this device presents, decoded. */
  const presented = () =>
    decodeCredential(
      fromBase64(
        (
          db.raw
            .prepare(`SELECT credential FROM own_device_credential WHERE device_id = ?`)
            .get(device.deviceId) as { credential: string }
        ).credential,
      ),
    );
  return { db, repos, deps, deliveryKeys, queued, land, maintain, review, presented };
}

// `maintainOwnDevice` derives I_acct from the seed it is handed. The test
// account's identity is not seed-derived, so the use case's own derivation is
// replaced by the test account — the only seam, and only for the key.
jest.mock("@/data/crypto/v2/accountIdentity", () => {
  const actual = jest.requireActual("@/data/crypto/v2/accountIdentity");
  return {
    ...actual,
    deriveAccountIdentity: () => (globalThis as { __acct?: unknown }).__acct,
  };
});
beforeEach(() => {
  (globalThis as { __acct?: unknown }).__acct = alice.identity;
});

describe("a credential renewal of this device's own", () => {
  const g = genesis(alice, self);
  const withTablet = next(alice, g, { add: [tablet], by: self });

  it("is queued with its link, and the device still presents the credential its head lists", async () => {
    const w = await world([g, withTablet], RENEW_AT);
    await w.review();
    const result = await w.maintain();

    expect(result).toMatchObject({ kind: "maintained", outcome: { kind: "enqueued" } });
    // Nothing local changes until the head lists it: the link may lose a race.
    expect(credentialHash(w.presented())).toEqual(credentialHash(self.credential));
    // The op carries the renewal, for the server to register in the same commit.
    const sent = decodeCredential(fromBase64(w.queued()[0].payload.credential as string));
    expect(sent.createdAt).toBe(NOW);
  });

  it("is adopted once this device's own verified head lists it — never read as displaced", async () => {
    // MUTATION: judging the slot by credential hash records `self_displaced_at`
    // here, and the device stops for good.
    const w = await world([g, withTablet], RENEW_AT);
    await w.review();
    await w.maintain();
    w.land();

    const { verdict } = await w.review();
    expect(verdict).toMatchObject({ kind: "current" });
    expect(w.presented().createdAt).toBe(NOW);
    expect(await thisDeviceStop(w.repos.ownRoster, USER, "fresh")).toBeNull();
    // The next link is co-signed under the renewed credential, as the chain
    // rule requires of a device the head lists under it.
    const cosigner = await loadThisDeviceCosigner(self.deviceId, { ...w.repos, wrapKey: WRAP });
    expect(cosigner.credential.createdAt).toBe(NOW);
    // The adopted credential commits to the delivery key the renewal staged:
    // reconciled, it is current and the one it replaced is previous.
    // MUTATION: `reconcileDeliveryKeys` keyed on the current key alone — the
    // adopted renewal names a key the device would refuse as not its own.
    const staged = w.deliveryKeys.peek("delivery_key_pending")!.pair;
    const ring = await reconcileDeliveryKeys(
      w.deliveryKeys,
      w.presented().deliveryKeysHash,
      RENEW_AT,
    );
    expect(ring.current.hash).toEqual(staged.hash);
    expect(ring.previous?.hash).toEqual(self.delivery.hash);
    expect(w.deliveryKeys.peek("delivery_key_pending")).toBeNull();
  });

  it("is recognised on the next pass when its acknowledgement was lost", async () => {
    // The link landed; the device never heard. The next present pass reviews
    // first — which adopts — and then has nothing due.
    const w = await world([g, withTablet], RENEW_AT);
    await w.review();
    await w.maintain();
    w.land();
    // The outbox row settles as the flusher would on the server's answer.
    w.db.raw.prepare(`UPDATE outbox SET status = 'SYNCED'`).run();

    const again = await w.maintain();
    expect(again).toMatchObject({ kind: "maintained", outcome: { kind: "already-true" } });
    expect(w.queued()).toHaveLength(1);
    expect(w.presented().createdAt).toBe(NOW);
  });

  it("is adopted once when two reviews race: the second finds it adopted and changes nothing", async () => {
    // Two reviews walk the same landed renewal. Adoption is guarded by the
    // credential each one read: the first lands it, the second is a no-op.
    // MUTATION: an unguarded UPDATE would let a review that read before an
    // adoption write its own stale "current" back over it.
    const w = await world([g, withTablet], RENEW_AT);
    await w.review();
    await w.maintain();
    w.land();
    await Promise.all([w.review(), w.review()]);
    expect(w.presented().createdAt).toBe(NOW);
    const before = w.presented();
    const row = w.db.raw
      .prepare(`SELECT credential FROM own_device_credential WHERE device_id = ?`)
      .get(self.deviceId) as { credential: string };
    // Adopting over a credential that is no longer the one held changes nothing.
    expect(
      await w.repos.ownCredential.adoptRenewal(
        self.deviceId,
        toBase64(new Uint8Array(8)),
        row.credential,
        NOW,
        w.db.tx() as never,
      ),
    ).toBe(false);
    expect(w.presented()).toEqual(before);
  });

  it("is never queued twice: a second pass while the first is on its way builds nothing", async () => {
    // The scenario that bricked a device: pass one queues renewal A, the app is
    // killed before it is sent, pass two queued renewal B; A landed, and B was
    // all this device remembered — "displaced", final.
    // MUTATION: dropping the in-flight check queues a second link here.
    const w = await world([g, withTablet], RENEW_AT);
    await w.review();
    await w.maintain();
    const second = await w.maintain();
    expect(second).toMatchObject({ kind: "maintained", outcome: { kind: "in-flight" } });
    expect(w.queued()).toHaveLength(1);

    w.land();
    const { verdict } = await w.review();
    expect(verdict).toMatchObject({ kind: "current" });
    expect(w.presented().createdAt).toBe(NOW);
  });

  it("records the device as lapsed — and builds nothing — when it is a companion past its window", async () => {
    // Minted 2026-09-25 for 90 days; opened on 2027-01-01. The tablet is a
    // companion; the account's primary is the phone. No way back but as a new
    // device.
    const w = await world([g, withTablet], Date.parse("2027-01-01T00:00:00.000Z"), tablet);
    await w.review();
    const result = await w.maintain();

    expect(result).toMatchObject({ kind: "maintained", outcome: { kind: "lapsed" } });
    expect(w.queued()).toEqual([]);
    expect(await thisDeviceStop(w.repos.ownRoster, USER, "fresh")).toMatchObject({
      kind: "lapsed",
    });
  });

  it("waits — and is not stopped — when it is the primary and a companion is still valid", async () => {
    // A primary does not lose the account by going unused. The
    // tablet was renewed later and is still valid: the phone signs nothing,
    // and is not recorded as lapsed — it revives once the tablet lapses too.
    // MUTATION: recording it lapsed stops the primary for good.
    const tabletLater = testDevice(alice, "android-TABLET", 0xc2, "2026-11-01T00:00:00.000Z");
    const withLater = next(alice, g, {
      add: [tabletLater],
      by: self,
      issuedAt: "2026-11-01T00:00:00.000Z",
      expiresAt: "2026-11-30T00:00:00.000Z",
    });
    const w = await world([g, withLater], Date.parse("2027-01-01T00:00:00.000Z"));
    await w.review();
    const result = await w.maintain();

    expect(result).toMatchObject({ kind: "maintained", outcome: { kind: "awaiting-revive" } });
    expect(w.queued()).toEqual([]);
    expect(await thisDeviceStop(w.repos.ownRoster, USER, "fresh")).toBeNull();
  });

  it("revives the primary that every other device has outlived, renewing it and revoking the rest", async () => {
    const w = await world([g, withTablet], Date.parse("2027-01-01T00:00:00.000Z"));
    await w.review();
    const result = await w.maintain();

    expect(result).toMatchObject({ kind: "maintained", outcome: { kind: "enqueued" } });
    const link = parseRosterBlob(
      w.queued()[0].payload.roster_blob as string,
      w.queued()[0].payload.account_sig as string,
      w.queued()[0].payload.cosig as string,
    );
    expect(link.prevRosterHash).toEqual(rosterLinkHash(withTablet));
    expect(link.devices.map(d => d.deviceId)).toEqual([self.deviceId]);
    expect(link.revoked.map(r => r.deviceId)).toEqual([tablet.deviceId]);
    expect(link.renewedCredential?.createdAt).toBe("2027-01-01T00:00:00.000Z");
  });
});
