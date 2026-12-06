/**
 * One place decides every change to our own roster — the first attempt and
 * every rebuild after a lost race.
 *
 * Each intent is re-decided against the head it will be built on: a revoke of
 * a device already gone, a clear of an entry already cleared, a refresh that is
 * no longer due — each is "already true", never a link that burns a version to
 * say nothing. And every link that IS enqueued is checked the way every
 * verifier will check it: `extendChain` on the head it names.
 *
 * The rebuild case is the one with teeth. Our revocation of a device lost the
 * race to a link that device co-signed, adding a device of its own. Rebuilt
 * naively, the revocation would remove the thief's phone and keep the phone it
 * let in.
 */
import { memoryDeliveryKeyStore } from "../helpers/deliveryKeyStore";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { profilePairDigest, sealProfileBlob } from "@/data/crypto/v2/profileBlob";
import { PROFILE_TIER_FULL, deriveProfileKey } from "@/data/crypto/v2/profileKeys";
import { readVerifiedProfileCommitment } from "@/core/use-cases/deviceIdentity/profileAtRemoval";
import { makeSignerKeyResolver } from "@/infrastructure/profile/profileSigner";
import { RpcError } from "@/infrastructure/sync/types";
import { contentOf } from "../helpers/profileFixture";
import { runRosterIntent } from "@/core/use-cases/deviceIdentity/runRosterIntent";
import {
  buildNextLink,
  CosignerLapsedError,
  intentEntry,
  JoinDeviceListedUnderOtherKeyError,
  type RosterIntent,
} from "@/core/use-cases/deviceIdentity/ownRosterChange";
import { credentialHash, rosterEntryFor, type SignedRoster } from "@/data/crypto/v2/roster";
import { PRODUCTION_POLICY } from "@/data/crypto/v2/rosterPolicy";
import { decodeCredential } from "@/data/crypto/v2/credentialWire";
import { fromBase64 } from "@/data/crypto/utils/encoding";
import { extendChain, type RosterChainHead } from "@/data/crypto/v2/rosterChain";
import { parseRosterBlob } from "@/data/crypto/v2/rosterWire";
import { toBase64 } from "@/data/crypto/utils/encoding";
import {
  cosignerOf,
  genesis,
  headOf,
  isoPlus,
  next,
  renewed,
  SERVER_NOW,
  SERVER_NOW_MS,
  testAccount,
  testDevice,
  type TestDevice,
  wireOf,
  serverClockAt,
} from "../helpers/rosterChain";

const alice = testAccount("11111111-1111-4111-8111-111111111111", 0x21);
const self = testDevice(alice, "ios-SELF", 0x71);
const tablet = testDevice(alice, "ios-TABLET", 0x72);
const laptop = testDevice(alice, "mac-LAPTOP", 0x73);
const accomplice = testDevice(alice, "android-ACCOMPLICE", 0x74);
const newPhone = testDevice(alice, "android-NEW", 0x75);

const NOW = "2026-09-25T12:00:00.000Z";
const DAY = 24 * 60 * 60 * 1000;
/** When this device signs, by default: the server's clock in tests. */
const ISSUED_AT = SERVER_NOW;
const NEXT_EXPIRES = isoPlus(ISSUED_AT, 30 * DAY);

const g = genesis(alice, self);
const withTablet = next(alice, g, { add: [tablet], by: self });
const withLaptop = next(alice, withTablet, { add: [laptop], by: self });

interface Enqueued {
  op: string;
  idempotency_key: string;
  payload: Record<string, unknown>;
}

/** `served`: the chain `roster.chain` answers with, for a rebuild's look back. */
function harness(served: SignedRoster[] = []) {
  const enqueued: Enqueued[] = [];
  const asked: number[] = [];
  const owed: Array<{ groups: string[]; after: number }> = [];
  const acknowledged: string[] = [];
  const contested: string[] = [];
  const statuses: Array<{ deviceId: string; status: string }> = [];
  /** Whether a roster op of this account is still on its way. */
  const inFlight = { value: false };
  // This device's delivery keys: the one its credential commits to.
  const deliveryKeys = memoryDeliveryKeyStore().put("delivery_key_current", {
    pair: self.delivery,
    atMs: Date.parse(SERVER_NOW),
  });
  return {
    enqueued,
    deliveryKeys,
    inFlight,
    asked,
    owed,
    acknowledged,
    contested,
    statuses,
    deps: {
      db: {
        runInTransaction: async <T>(fn: (tx: never) => Promise<T>) =>
          fn({ emit: () => {} } as never),
      },
      outbox: {
        enqueue: async (_tx: unknown, row: Enqueued) => {
          enqueued.push(row);
          return { outbox_id: `row-${enqueued.length}` };
        },
        rosterOpInFlight: async () => inFlight.value,
      },
      clock: serverClockAt(SERVER_NOW),
      rpc: {
        invoke: async (op: string, req: { after_version: number }) => {
          asked.push(req.after_version);
          const links = served.filter(l => l.rosterVersion > req.after_version);
          return {
            links: links.map(l => ({ roster_version: l.rosterVersion, ...wireOf(l) })),
            latest_version: Math.max(req.after_version, ...served.map(l => l.rosterVersion)),
            account_public_key: toBase64(alice.identity.publicKey),
            server_now_ms: SERVER_NOW_MS,
          };
        },
      },
      // The profile this device verified: none published.
      profileCommitment: async () => ({ state: "none" as const }),
      // One public group's key held here: a rebuilt approval owes it to the new device.
      archiveKeys: {
        listHeld: async () => [{ conversation_id: "group-1", key_id: "key-1" }],
      },
      accountIdentity: alice.identity,
      rekeyOwed: {
        owe: async (groups: readonly string[], _reason: string, after: number) => {
          owed.push({ groups: [...groups], after });
        },
      },
      ownRoster: {
        acknowledgeDevice: async (_u: string, id: string) => {
          acknowledged.push(id);
        },
        contestDevice: async (_u: string, id: string) => {
          contested.push(id);
        },
      },
      joinRequests: {
        setStatus: async (_u: string, deviceId: string, status: string) => {
          statuses.push({ deviceId, status });
        },
      },
      deliveryKeys,
    } as unknown as Parameters<typeof runRosterIntent>[2],
  };
}

function ctx(
  head: RosterChainHead,
  over: {
    nowIso?: string;
    issuedAt?: string;
    by?: TestDevice;
    lostAtVersion?: number;
    groupsToRekey?: string[];
  } = {},
) {
  const issuedAt = over.issuedAt ?? ISSUED_AT;
  return {
    userId: alice.userId,
    head,
    cosigner: cosignerOf(alice, over.by ?? self),
    nowIso: over.nowIso ?? NOW,
    issuedAt,
    policy: PRODUCTION_POLICY,
    rosterExpiresAt: isoPlus(issuedAt, 30 * DAY),
    groupsToRekey: over.groupsToRekey ?? [],
    ...(over.lostAtVersion !== undefined ? { lostAtVersion: over.lostAtVersion } : {}),
  };
}

/** The one link enqueued, checked as every verifier will check it. */
function theLink(h: ReturnType<typeof harness>, head: RosterChainHead): SignedRoster {
  // The roster link; an approval's archive hand-over rows follow it.
  const links = h.enqueued.filter(r => r.op !== "archivekey.distribute");
  expect(links).toHaveLength(1);
  const p = links[0].payload;
  const link = parseRosterBlob(p.roster_blob as string, p.account_sig as string, p.cosig as string);
  expect(extendChain(head, link, alice.identity.publicKey)).toMatchObject({ kind: "extended" });
  expect(link.authorization.kind).toBe("device");
  return link;
}

const run = (intent: RosterIntent, c: ReturnType<typeof ctx>, h = harness()) =>
  runRosterIntent(intent, c, h.deps).then(outcome => ({ outcome, h }));

describe("revoke", () => {
  it("builds N+1 co-signed by this device, with the device moved to the revoked set", async () => {
    const head = headOf(alice, [g, withTablet]);
    const { outcome, h } = await run({ kind: "revoke", deviceId: tablet.deviceId }, ctx(head));

    expect(outcome).toEqual({ kind: "enqueued", rosterVersion: 3 });
    expect(h.enqueued[0].op).toBe("device.revoke");
    const link = theLink(h, head);
    expect(link.devices.map(d => d.deviceId)).toEqual([self.deviceId]);
    expect(link.revoked.map(r => r.deviceId)).toEqual([tablet.deviceId]);
  });

  it("is already true for a device the head no longer lists", async () => {
    const gone = next(alice, withTablet, { remove: [tablet.deviceId], by: self });
    const { outcome, h } = await run(
      { kind: "revoke", deviceId: tablet.deviceId },
      ctx(headOf(alice, [g, withTablet, gone])),
    );
    expect(outcome).toEqual({ kind: "already-true" });
    expect(h.enqueued).toEqual([]);
  });

  it("revokes every other active device for 'remove all others', in one link", async () => {
    const head = headOf(alice, [g, withTablet, withLaptop]);
    const { h } = await run({ kind: "revoke-all-others" }, ctx(head));

    const link = theLink(h, head);
    expect(link.devices.map(d => d.deviceId)).toEqual([self.deviceId]);
    expect(link.revoked.map(r => r.deviceId).sort()).toEqual(
      [laptop.deviceId, tablet.deviceId].sort(),
    );
  });

  it("is already true for 'remove all others' when this is the only device", async () => {
    const { outcome } = await run({ kind: "revoke-all-others" }, ctx(headOf(alice, [g])));
    expect(outcome).toEqual({ kind: "already-true" });
  });
});

describe("clear", () => {
  const tabletGone = next(alice, withTablet, { remove: [tablet.deviceId], by: self });

  it("drops a revoked entry that is still in the revoked set", async () => {
    const head = headOf(alice, [g, withTablet, tabletGone]);
    const { outcome, h } = await run({ kind: "clear", deviceId: tablet.deviceId }, ctx(head));

    expect(outcome).toEqual({ kind: "enqueued", rosterVersion: 4 });
    expect(h.enqueued[0].op).toBe("roster.publish");
    expect(theLink(h, head).revoked).toEqual([]);
  });

  it("is already true for an id the revoked set does not hold", async () => {
    const cleared = next(alice, tabletGone, { clear: [tablet.deviceId], by: self });
    const { outcome, h } = await run(
      { kind: "clear", deviceId: tablet.deviceId },
      ctx(headOf(alice, [g, withTablet, tabletGone, cleared])),
    );
    expect(outcome).toEqual({ kind: "already-true" });
    expect(h.enqueued).toEqual([]);
  });
});

describe("maintain", () => {
  /** A device whose credential was minted on `createdAt`, under the 90-day policy. */
  const minted = (id: string, seed: number, createdAt: string) =>
    testDevice(alice, id, seed, createdAt);

  it("is already true when nothing is due", async () => {
    // The credential is a day old, the roster has 29 days left, nobody lapsed.
    const { outcome, h } = await run({ kind: "maintain" }, ctx(headOf(alice, [g, withTablet])));
    expect(outcome).toEqual({ kind: "already-true" });
    expect(h.enqueued).toEqual([]);
  });

  it("renews this device's credential a third of the way through its life, keeping its keys", async () => {
    // Minted 09-25; a month on, renewal is due — and so is the roster's expiry.
    // ONE link carries both.
    const at = "2026-10-26T00:00:00.000Z";
    const head = headOf(alice, [g, withTablet]);
    const { outcome, h } = await run({ kind: "maintain" }, ctx(head, { issuedAt: at }));

    expect(outcome).toEqual({ kind: "enqueued", rosterVersion: 3 });
    const link = theLink(h, head);
    expect(link.renewedCredential).toMatchObject({
      deviceId: self.deviceId,
      createdAt: at,
      expiresAt: isoPlus(at, 90 * DAY),
    });
    expect(link.renewedCredential!.ed25519Pub).toEqual(self.credential.ed25519Pub);
    expect(link.expiresAt).toBe(isoPlus(at, 30 * DAY));
    // The renewed credential rides to the server for registration — exactly
    // the one the link lists. Nothing is written locally: the device adopts it
    // only when its own verified head lists it (`reviewOwnRoster`).
    const registered = decodeCredential(fromBase64(h.enqueued[0].payload.credential as string));
    expect(credentialHash(registered)).toEqual(credentialHash(link.renewedCredential!));
    // ...committing to a NEW delivery key, staged as pending before the link
    // was queued, its public halves riding beside the credential.
    // MUTATION: the renewal keeps the delivery key — the chain rule refuses it.
    // MUTATION: the pending key not staged — the device cannot open what is sealed to it.
    const pending = h.deliveryKeys.peek("delivery_key_pending");
    expect(pending).not.toBeNull();
    expect(registered.deliveryKeysHash).toEqual(pending!.pair.hash);
    expect(registered.deliveryKeysHash).not.toEqual(self.credential.deliveryKeysHash);
    expect(h.enqueued[0].payload.delivery_x25519_pub).toBe(toBase64(pending!.pair.x25519Pub));
    expect(h.enqueued[0].payload.delivery_mlkem_pub).toBe(toBase64(pending!.pair.mlkemPub));
    expect(h.deliveryKeys.peek("delivery_key_current")!.pair.hash).toEqual(self.delivery.hash);
  });

  it("builds nothing while a roster change of this account is still on its way", async () => {
    // A link built beside one in flight is built on a head about to move; two
    // renewals queued at once once made this device's own landed renewal
    // read as "displaced".
    // MUTATION: dropping the in-flight check enqueues a second link.
    const at = "2026-10-26T00:00:00.000Z";
    const head = headOf(alice, [g, withTablet]);
    const busy = harness();
    busy.inFlight.value = true;
    const { outcome, h } = await run({ kind: "maintain" }, ctx(head, { issuedAt: at }), busy);
    expect(outcome).toEqual({ kind: "in-flight" });
    expect(h.enqueued).toEqual([]);
    expect(h.owed).toEqual([]);
    // MUTATION: the pending key staged before the in-flight check — the key a
    // queued renewal commits to would be overwritten.
    expect(h.deliveryKeys.peek("delivery_key_pending")).toBeNull();
  });

  it("prunes a companion that lapsed, without renewing anything not due", async () => {
    const short = minted("android-SHORT", 0x7a, "2026-07-01T10:00:00.000Z");
    const withShort = next(alice, g, { add: [short], by: self });
    const head = headOf(alice, [g, withShort]);
    const { h } = await run(
      { kind: "maintain" },
      ctx(head, { issuedAt: "2026-10-01T12:00:00.000Z" }),
    );
    const link = theLink(h, head);
    expect(link.devices.map(d => d.deviceId)).toEqual([self.deviceId]);
    expect(link.revoked.map(r => r.deviceId)).toEqual([short.deviceId]);
    expect(link.renewedCredential).toBeNull();
    expect(link.primaryDeviceId).toBe(self.deviceId);
  });

  it("takes the primary role from a primary that lapsed", async () => {
    const oldPrimary = minted("ios-OLDPRIMARY", 0x7b, "2026-07-01T10:00:00.000Z");
    const gOld = genesis(alice, oldPrimary);
    const withSelf = next(alice, gOld, { add: [self], by: oldPrimary });
    const head = headOf(alice, [gOld, withSelf]);
    const { h } = await run(
      { kind: "maintain" },
      ctx(head, { issuedAt: "2026-10-01T12:00:00.000Z" }),
    );
    const link = theLink(h, head);
    expect(link.primaryDeviceId).toBe(self.deviceId);
    expect(link.revoked.map(r => r.deviceId)).toEqual([oldPrimary.deviceId]);
  });

  it("revives a lapsed primary that is the only device left, and revokes the rest", async () => {
    const primary = minted("ios-PRIMARY", 0x7c, "2026-06-01T10:00:00.000Z");
    const companion = minted("ios-COMPANION", 0x7d, "2026-06-15T10:00:00.000Z");
    const gP = genesis(
      alice,
      primary,
      alice.recovery.publicKey,
      "2026-06-15T12:00:00.000Z",
      "2026-07-15T00:00:00.000Z",
    );
    const both = next(alice, gP, {
      add: [companion],
      by: primary,
      expiresAt: "2026-07-15T00:00:00.000Z",
    });
    const head = headOf(alice, [gP, both]);
    const at = "2026-10-01T12:00:00.000Z";
    // The co-signer here is the primary: its delivery key is the one held.
    const held = harness();
    held.deliveryKeys.put("delivery_key_current", { pair: primary.delivery, atMs: Date.parse(at) });
    const { outcome, h } = await run(
      { kind: "maintain" },
      ctx(head, { issuedAt: at, by: primary }),
      held,
    );
    expect(outcome).toEqual({ kind: "enqueued", rosterVersion: 3 });
    const link = theLink(h, head);
    expect(link.devices.map(d => d.deviceId)).toEqual([primary.deviceId]);
    expect(link.revoked.map(r => r.deviceId)).toEqual([companion.deviceId]);
    expect(link.renewedCredential?.createdAt).toBe(at);
  });

  it("waits — not lapsed for good — when it is the primary and a companion is still valid", async () => {
    // The primary does not lose the account by going unused: it
    // signs nothing now, and revives once every other device has lapsed.
    // MUTATION: answering "lapsed" stops the primary for good.
    // Minted 07-01, so lapsed on 09-29; this device, minted 09-25, is valid.
    const primary = minted("ios-PRIMARY", 0x7c, "2026-07-01T10:00:00.000Z");
    const gP = genesis(
      alice,
      primary,
      alice.recovery.publicKey,
      "2026-07-01T12:00:00.000Z",
      "2026-07-31T00:00:00.000Z",
    );
    const withSelf = next(alice, gP, {
      add: [self],
      by: primary,
      issuedAt: "2026-09-25T12:00:00.000Z",
      expiresAt: "2026-10-20T00:00:00.000Z",
    });
    const { outcome, h } = await run(
      { kind: "maintain" },
      ctx(headOf(alice, [gP, withSelf]), { issuedAt: "2026-10-01T12:00:00.000Z", by: primary }),
    );
    expect(outcome).toEqual({ kind: "awaiting-revive" });
    expect(h.enqueued).toEqual([]);
  });

  it("is lapsed — and builds nothing — for a companion past its window", async () => {
    const short = minted("android-LAPSED", 0x7e, "2026-07-01T10:00:00.000Z");
    const withShort = next(alice, g, { add: [short], by: self });
    const { outcome, h } = await run(
      { kind: "maintain" },
      ctx(headOf(alice, [g, withShort]), { issuedAt: "2026-10-01T12:00:00.000Z", by: short }),
    );
    expect(outcome).toEqual({ kind: "lapsed" });
    expect(h.enqueued).toEqual([]);
  });
});

describe("transfer-primary", () => {
  it("hands the role on and changes nothing else", async () => {
    const head = headOf(alice, [g, withTablet]);
    const { outcome, h } = await run(
      { kind: "transfer-primary", deviceId: tablet.deviceId },
      ctx(head),
    );
    expect(outcome).toEqual({ kind: "enqueued", rosterVersion: 3 });
    const link = theLink(h, head);
    expect(link.primaryDeviceId).toBe(tablet.deviceId);
    expect(link.devices).toEqual(head.roster.devices);
    expect(link.revoked).toEqual(head.roster.revoked);
  });

  it("is moot when the target was removed first", async () => {
    const gone = next(alice, withTablet, { remove: [tablet.deviceId], by: self });
    const { outcome, h } = await run(
      { kind: "transfer-primary", deviceId: tablet.deviceId },
      ctx(headOf(alice, [g, withTablet, gone])),
    );
    expect(outcome).toEqual({ kind: "moot", reason: "target-gone" });
    expect(h.enqueued).toEqual([]);
  });

  it("is moot from a device that is not the primary", async () => {
    const { outcome, h } = await run(
      { kind: "transfer-primary", deviceId: self.deviceId },
      ctx(headOf(alice, [g, withTablet]), { by: tablet }),
    );
    expect(outcome).toEqual({ kind: "moot", reason: "not-primary" });
    expect(h.enqueued).toEqual([]);
  });
});

describe("buildNextLink when this device removes itself", () => {
  it("hands the role to the successor when the primary had lapsed — a companion's Forget", () => {
    // The primary lapsed unused and is still listed; this companion forgets
    // itself, pruning it. The role goes to the device that stays.
    // MUTATION: handing the successor only from a primary names this device,
    // which the link no longer lists — a Forget no verifier accepts.
    const oldPrimary = testDevice(alice, "ios-OLDPRIMARY", 0x7b, "2026-07-01T10:00:00.000Z");
    const stays = testDevice(alice, "mac-STAYS", 0x7f);
    const gOld = genesis(alice, oldPrimary);
    const three = next(alice, gOld, { add: [self, stays], by: oldPrimary });
    const head = headOf(alice, [gOld, three]);
    const at = "2026-10-01T12:00:00.000Z";
    const link = buildNextLink(
      head,
      {
        profileAtRemoval: { state: "none" as const },
        revoke: [self.deviceId],
        issuedAt: at,
        expiresAt: isoPlus(at, 30 * DAY),
      },
      cosignerOf(alice, self),
      alice.identity,
    );
    expect(link.devices.map(d => d.deviceId)).toEqual([stays.deviceId]);
    expect(link.revoked.map(r => r.deviceId).sort()).toEqual(
      [oldPrimary.deviceId, self.deviceId].sort(),
    );
    expect(link.primaryDeviceId).toBe(stays.deviceId);
    expect(extendChain(head, link, alice.identity.publicKey)).toMatchObject({ kind: "extended" });
  });
});

describe("buildNextLink and a renewal not adopted yet", () => {
  it("refuses, by name, to co-sign under a credential the head no longer lists", () => {
    // The head lists this device's renewal; it still holds the one before.
    // Every verifier refuses that co-signature for good
    // (`cosigner-credential-mismatch`) — said here, before anything is signed.
    // MUTATION: dropping the check builds a link no verifier accepts.
    const at = "2026-10-26T00:00:00.000Z";
    const renewedLink = next(alice, withTablet, {
      renew: renewed(self, at),
      by: self,
      issuedAt: at,
    });
    const head = headOf(alice, [g, withTablet, renewedLink]);
    expect(() =>
      buildNextLink(
        head,
        {
          profileAtRemoval: { state: "none" as const },
          revoke: [tablet.deviceId],
          issuedAt: at,
          expiresAt: isoPlus(at, 30 * DAY),
        },
        cosignerOf(alice, self),
        alice.identity,
      ),
    ).toThrow(/adopt the renewal first/);
  });
});

describe("buildNextLink refuses what every verifier would refuse", () => {
  const head = () => headOf(alice, [g, withTablet]);
  const build = (
    change: Omit<Parameters<typeof buildNextLink>[1], "profileAtRemoval">,
    by = self,
  ) =>
    buildNextLink(
      head(),
      { profileAtRemoval: { state: "none" as const }, ...change },
      cosignerOf(alice, by),
      alice.identity,
    );

  it("refuses a lapsed companion's signature", () => {
    const lapsed = testDevice(alice, "ios-LAPSEDCO", 0x76, "2026-07-01T10:00:00.000Z");
    const h = headOf(alice, [g, next(alice, g, { add: [lapsed], by: self })]);
    expect(() =>
      buildNextLink(
        h,
        {
          profileAtRemoval: { state: "none" as const },
          issuedAt: "2026-10-01T12:00:00.000Z",
          expiresAt: "2026-10-30T00:00:00.000Z",
        },
        cosignerOf(alice, lapsed),
        alice.identity,
      ),
    ).toThrow(CosignerLapsedError);
  });

  it("refuses a transfer from a device that is not the primary", () => {
    expect(() =>
      build({ primary: self.deviceId, issuedAt: ISSUED_AT, expiresAt: NEXT_EXPIRES }, tablet),
    ).toThrow(/only the valid primary/);
  });

  it("refuses a transfer that also does something else", () => {
    expect(() =>
      build({
        primary: tablet.deviceId,
        add: [rosterEntryFor(laptop.credential)],
        issuedAt: ISSUED_AT,
        expiresAt: NEXT_EXPIRES,
      }),
    ).toThrow(/changes nothing else/);
  });

  it("refuses a renewal that changes a key", () => {
    expect(() =>
      build({
        renew: { ...self.credential, x25519Pub: new Uint8Array(32).fill(1), createdAt: ISSUED_AT },
        issuedAt: ISSUED_AT,
        expiresAt: NEXT_EXPIRES,
      }),
    ).toThrow(/keeps this device's keys/);
  });
});

describe("approve and genesis", () => {
  const intent: RosterIntent = {
    kind: "approve",
    deviceId: newPhone.deviceId,
    ...intentEntry(rosterEntryFor(newPhone.credential)),
  };

  it("adds the device under the credential it committed to", async () => {
    const head = headOf(alice, [g, withTablet]);
    const { h } = await run(intent, ctx(head));
    expect(h.enqueued[0].op).toBe("device.approve");
    const added = theLink(h, head).devices.find(d => d.deviceId === newPhone.deviceId);
    expect(added?.credHash).toEqual(credentialHash(newPhone.credential));
  });

  it("owes the device every archive key again, behind the rebuilt link", async () => {
    // A rebuilt link is a NEW row: the lost one's hand-over closed with it
    // (PARENT_FAILED). MUTATION: the rebuild queues the link alone — a device
    // approved after a race waits for its keys on a holder's app being in front.
    const head = headOf(alice, [g, withTablet]);
    const { h } = await run(intent, ctx(head));
    expect(h.enqueued.map(r => r.op)).toEqual(["device.approve", "archivekey.distribute"]);
    const handOver = h.enqueued[1] as Enqueued & { parent_outbox_id?: string };
    expect(handOver.parent_outbox_id).toBe("row-1");
    expect(handOver.payload).toEqual({
      conversation_id: "group-1",
      archive_handover: {
        user_ids: [alice.userId],
        key_id: "key-1",
        device_ids: [newPhone.deviceId],
        devices_listed_at: theLink(h, head).rosterVersion,
      },
    });
  });

  it("is already true for a device the head lists under the confirmed key, and answers for it", async () => {
    // Tablet's link won the race with exactly the key the owner confirmed on
    // this device. Its co-signature is not ours, so the review may be asking
    // "was this you?" about the device the owner just approved here.
    const approved = next(alice, withTablet, { add: [newPhone], by: tablet });
    const { outcome, h } = await run(intent, ctx(headOf(alice, [g, withTablet, approved])));
    expect(outcome).toEqual({ kind: "already-true" });
    expect(h.enqueued).toEqual([]);
    expect(h.acknowledged).toEqual([newPhone.deviceId]);
  });

  it("refuses when the head lists that id under a key the owner did not confirm", async () => {
    const otherKey = testDevice(alice, newPhone.deviceId, 0xb5);
    const listed = next(alice, withTablet, { add: [otherKey], by: tablet });
    const h = harness();
    await expect(
      runRosterIntent(intent, ctx(headOf(alice, [g, withTablet, listed])), h.deps),
    ).rejects.toBeInstanceOf(JoinDeviceListedUnderOtherKeyError);
    expect(h.enqueued).toEqual([]);
    expect(h.acknowledged).toEqual([]);
    // Recorded, not only logged: the request stops reading "approved", and
    // "That was me" can no longer accept the other key (review iteration 3).
    expect(h.contested).toEqual([newPhone.deviceId]);
    expect(h.statuses).toEqual([{ deviceId: newPhone.deviceId, status: "contested" }]);
  });

  it("never builds a link that lists an active device a second time", () => {
    // duplicate-device on every verifier; the builder refuses it first.
    expect(() =>
      buildNextLink(
        headOf(alice, [g, withTablet]),
        {
          profileAtRemoval: { state: "none" as const },
          add: [rosterEntryFor(tablet.credential)],
          issuedAt: ISSUED_AT,
          expiresAt: NEXT_EXPIRES,
        },
        cosignerOf(alice, self),
        alice.identity,
      ),
    ).toThrow(/already active/);
  });

  it("does nothing for a genesis that lost — this device joins that account instead", async () => {
    const { outcome, h } = await run({ kind: "genesis" }, ctx(headOf(alice, [g])));
    expect(outcome).toEqual({ kind: "already-true" });
    expect(h.enqueued).toEqual([]);
  });
});

describe("a revocation rebuilt after it lost the race", () => {
  // This device built v3 revoking the tablet. The tablet — still active in v2
  // — got its own v3 in first, co-signed by itself, adding an accomplice.
  const tabletAddsAccomplice = next(alice, withTablet, { add: [accomplice], by: tablet });
  const chain = [g, withTablet, tabletAddsAccomplice];

  it("revokes the device AND the device it let in while the revocation was lost", async () => {
    const head = headOf(alice, chain);
    const { outcome, h } = await run(
      { kind: "revoke", deviceId: tablet.deviceId },
      ctx(head, { lostAtVersion: 3 }),
      harness(chain),
    );

    expect(outcome).toEqual({ kind: "enqueued", rosterVersion: 4 });
    const link = theLink(h, head);
    expect(link.devices.map(d => d.deviceId)).toEqual([self.deviceId]);
    expect(link.revoked.map(r => r.deviceId).sort()).toEqual(
      [accomplice.deviceId, tablet.deviceId].sort(),
    );
  });

  it("fetches the WHOLE chain for the look back, and verifies it from genesis", async () => {
    // Links taken on the server's word would let it name any of our devices
    // as "added by the revoked one". So the look back reads from version 0
    // and walks every link by the chain rule, pinned to our own root.
    // MUTATION: fetching from `builtOn` again (the pre-review code) makes this
    // [1] — and leaves nothing to walk from genesis.
    const h = harness(chain);
    await runRosterIntent(
      { kind: "revoke", deviceId: tablet.deviceId },
      ctx(headOf(alice, chain), { lostAtVersion: 3 }),
      h.deps,
    );
    expect(h.asked).toEqual([0]);
  });

  it("still compares from the link the lost attempt was built on", async () => {
    // The tablet added the laptop at v3 — BEFORE this device's lost attempt
    // was built (on v3, as v4). That addition is history the owner already
    // saw, not something that beat the revocation.
    // MUTATION: dropping the `rosterVersion >= builtOn` filter revokes the
    // laptop too.
    const tabletAddsLaptop = next(alice, withTablet, { add: [laptop], by: tablet });
    const selfRefreshes = next(alice, tabletAddsLaptop, { by: self, issuedAt: ISSUED_AT });
    const served = [g, withTablet, tabletAddsLaptop, selfRefreshes];
    const head = headOf(alice, served);
    const { h } = await run(
      { kind: "revoke", deviceId: tablet.deviceId },
      ctx(head, { lostAtVersion: 5 }),
      harness(served),
    );
    const link = theLink(h, head);
    expect(link.revoked.map(r => r.deviceId)).toEqual([tablet.deviceId]);
    expect(link.devices.map(d => d.deviceId).sort()).toEqual(
      [laptop.deviceId, self.deviceId].sort(),
    );
  });

  it("refuses a served chain with a forged link, and enqueues nothing", async () => {
    // Honestly, THIS device added the laptop at v3. The server serves a v3
    // claiming the TABLET added it — account-signed (the server holds the
    // seed) but co-signed with a key that is not the tablet's. Believed, it
    // would widen our revocation of the tablet to the laptop.
    // MUTATION: taking served links without `extendChain` (or ignoring a
    // refused step) revokes the laptop here instead of throwing.
    const honestV3 = next(alice, withTablet, { add: [laptop], by: self });
    const forgedV3 = next(alice, withTablet, {
      add: [laptop],
      by: tablet,
      cosignWith: testDevice(alice, "forger", 0x7f).secretKey,
    });
    const h = harness([g, withTablet, forgedV3]);
    await expect(
      runRosterIntent(
        { kind: "revoke", deviceId: tablet.deviceId },
        ctx(headOf(alice, [g, withTablet, honestV3]), { lostAtVersion: 3 }),
        h.deps,
      ),
    ).rejects.toThrow(/does not verify at v3/);
    expect(h.enqueued).toEqual([]);
  });

  it("refuses a served chain that verifies but ends at another head", async () => {
    // Every link genuinely signed — a history this device did NOT record.
    // The review recorded laptop-added-by-self; the server shows the tablet
    // adding an accomplice at the same version. Only the comparison with the
    // recorded head tells them apart.
    // MUTATION: removing the `constantTimeEqual(head.hash, ctx.head.hash)`
    // check revokes the accomplice (absent from our head) and enqueues.
    const laptopAddedBySelf = next(alice, withTablet, { add: [laptop], by: self });
    const h = harness(chain);
    await expect(
      runRosterIntent(
        { kind: "revoke", deviceId: tablet.deviceId },
        ctx(headOf(alice, [g, withTablet, laptopAddedBySelf]), { lostAtVersion: 3 }),
        h.deps,
      ),
    ).rejects.toThrow(/does not reach the head/);
    expect(h.enqueued).toEqual([]);
  });

  it("refuses a served chain cut short of the recorded head", async () => {
    // Withholding the latest links hides what beat the revocation.
    const h = harness([g, withTablet]);
    await expect(
      runRosterIntent(
        { kind: "revoke", deviceId: tablet.deviceId },
        ctx(headOf(alice, chain), { lostAtVersion: 3 }),
        h.deps,
      ),
    ).rejects.toThrow(/does not reach the head/);
    expect(h.enqueued).toEqual([]);
  });

  it("refuses a served chain rooted in another genesis", async () => {
    // A genesis this device never pinned: substitution. MUTATION: passing
    // `null` instead of `ctx.head.rootHash` to `acceptGenesis` would let the
    // walk start from it (and fail later only by luck of the head compare).
    const otherRoot = genesis(alice, tablet);
    const h = harness([otherRoot]);
    await expect(
      runRosterIntent(
        { kind: "revoke", deviceId: tablet.deviceId },
        ctx(headOf(alice, chain), { lostAtVersion: 3 }),
        h.deps,
      ),
    ).rejects.toThrow(/does not verify at v1/);
    expect(h.enqueued).toEqual([]);
  });

  it("keeps a device another, still trusted device added in the meantime", async () => {
    // Only what the device being revoked let in is suspect. MUTATION: dropping
    // the `revoking.has(auth.deviceId)` filter revokes the laptop here too.
    const laptopAddedBySelf = next(alice, withTablet, { add: [laptop], by: self });
    const served = [g, withTablet, laptopAddedBySelf];
    const head = headOf(alice, served);
    const { h } = await run(
      { kind: "revoke", deviceId: tablet.deviceId },
      ctx(head, { lostAtVersion: 3 }),
      harness(served),
    );
    const link = theLink(h, head);
    expect(link.devices.map(d => d.deviceId).sort()).toEqual(
      [laptop.deviceId, self.deviceId].sort(),
    );
    expect(link.revoked.map(r => r.deviceId)).toEqual([tablet.deviceId]);
  });

  it("keys the rebuilt link apart from the one the server refused", async () => {
    // Same version, different link: the outbox must not discard the rebuild
    // as a duplicate of the refused attempt.
    const lostHead = headOf(alice, [g, withTablet]);
    const lost = await run({ kind: "revoke", deviceId: tablet.deviceId }, ctx(lostHead));
    const rebuilt = await run(
      { kind: "revoke", deviceId: tablet.deviceId },
      ctx(headOf(alice, chain), { lostAtVersion: 3 }),
      harness(chain),
    );
    expect(rebuilt.h.enqueued[0].idempotency_key).not.toBe(lost.h.enqueued[0].idempotency_key);
  });

  it("also revokes what a device it let in let in, before the revocation landed", async () => {
    // The tablet adds the accomplice; the accomplice adds a new phone. Both
    // descend from the device being revoked. MUTATION: without `tainted.add`
    // the new phone survives the rebuild.
    const accompliceAddsPhone = next(alice, tabletAddsAccomplice, {
      add: [newPhone],
      by: accomplice,
    });
    const served = [g, withTablet, tabletAddsAccomplice, accompliceAddsPhone];
    const head = headOf(alice, served);
    const { h } = await run(
      { kind: "revoke", deviceId: tablet.deviceId },
      ctx(head, { lostAtVersion: 3 }),
      harness(served),
    );
    const link = theLink(h, head);
    expect(link.devices.map(d => d.deviceId)).toEqual([self.deviceId]);
    expect(link.revoked.map(r => r.deviceId).sort()).toEqual(
      [accomplice.deviceId, newPhone.deviceId, tablet.deviceId].sort(),
    );
  });

  it("re-anchors the owed re-keys at the head when another link already made the revocation", async () => {
    // Another of our devices revoked the tablet first. Nothing to rebuild —
    // but the re-keys our lost attempt owed must not stay pinned to the lost
    // version, whose FAILED row would read as a refused revocation forever.
    // The chain moved on past the lost version (v3) before the rebuild ran.
    const selfRevokesTablet = next(alice, withTablet, { remove: [tablet.deviceId], by: self });
    const refreshed = next(alice, selfRevokesTablet, { by: self, issuedAt: ISSUED_AT });
    const served = [g, withTablet, selfRevokesTablet, refreshed];
    const head = headOf(alice, served);
    const { outcome, h } = await run(
      { kind: "revoke", deviceId: tablet.deviceId },
      ctx(head, { lostAtVersion: 3, groupsToRekey: ["group-1"] }),
      harness(served),
    );
    expect(outcome).toEqual({ kind: "already-true" });
    expect(h.enqueued).toHaveLength(0);
    // At the head (v4), not at the lost v3.
    expect(h.owed).toEqual([{ groups: ["group-1"], after: 4 }]);
  });

  it("owes nothing new on a first attempt that finds the device already gone", async () => {
    const selfRevokesTablet = next(alice, withTablet, { remove: [tablet.deviceId], by: self });
    const { outcome, h } = await run(
      { kind: "revoke", deviceId: tablet.deviceId },
      ctx(headOf(alice, [g, withTablet, selfRevokesTablet]), { groupsToRekey: ["group-1"] }),
    );
    expect(outcome).toEqual({ kind: "already-true" });
    expect(h.owed).toEqual([]);
  });
});

// A recovery's link is signed by R and I_acct and extends
// the head; its cancel is the server's record alone. A hostile server that
// kept the link can serve it later, as the next one, while the head still sits
// where the recovery started — and every verifier accepts it: the chain rule
// cannot know it was cancelled. The cancel therefore moves the head.
describe("supersede-recovery", () => {
  /** The thief's recovery (seed + words): its new phone in, every device of ours out. */
  const recoveryOn = (base: SignedRoster) =>
    next(alice, base, {
      add: [accomplice],
      remove: base.devices.map(d => d.deviceId),
      by: "recovery",
    });

  it("is what the walk needs: a cancelled recovery's link, served again, still extends the head", () => {
    const head = headOf(alice, [g, withTablet]);
    // Confirmed: nothing in the link says it was cancelled.
    expect(extendChain(head, recoveryOn(withTablet), alice.identity.publicKey)).toMatchObject({
      kind: "extended",
    });
  });

  it("builds one link of this device's on the recovery's base, after which the recovery's link is refused", async () => {
    const head = headOf(alice, [g, withTablet]);
    const { outcome, h } = await run(
      { kind: "supersede-recovery", baseVersion: withTablet.rosterVersion },
      ctx(head),
    );
    // MUTATION: no link built — the head stays where the cancelled
    // recovery's link extends it, and a hostile server can serve it.
    expect(outcome).toEqual({ kind: "enqueued", rosterVersion: withTablet.rosterVersion + 1 });
    expect(h.enqueued[0].op).toBe("roster.publish");
    const link = theLink(h, head);
    // The roster as it stands: no device added or removed.
    expect(link.devices.map(d => d.deviceId).sort()).toEqual(
      withTablet.devices.map(d => d.deviceId).sort(),
    );
    expect(link.revoked).toEqual(withTablet.revoked);
    // A verifier that holds it refuses the recovery's link for good.
    const moved = headOf(alice, [g, withTablet, link]);
    expect(extendChain(moved, recoveryOn(withTablet), alice.identity.publicKey).kind).not.toBe(
      "extended",
    );
    // Its intent rides with it, so a lost race is decided again.
    expect(h.enqueued[0].payload.intent).toEqual({
      kind: "supersede-recovery",
      baseVersion: withTablet.rosterVersion,
    });
  });

  it("is already true once any link took the recovery's version", async () => {
    const { outcome, h } = await run(
      { kind: "supersede-recovery", baseVersion: withTablet.rosterVersion },
      ctx(headOf(alice, [g, withTablet, withLaptop])),
    );
    // MUTATION: built anyway — the chain grows a link per cancel retry.
    expect(outcome).toEqual({ kind: "already-true" });
    expect(h.enqueued).toEqual([]);
  });
});

/**
 * End to end and with nothing injected but the network: the account's stored
 * profile was last published by a sibling that is still LISTED and has since LAPSED. Its
 * credential is served to nobody (`PEER_DEVICE_EXPIRED`), so the removal's commitment is read
 * through the real reader rule with the evidence the server serves for a signer not active at
 * the head (profile.fetch, oramahost ProfileSignerEvidence). The prune completes and commits to
 * the profile it verified.
 */
describe("the last publisher lapsed", () => {
  const PROFILE_ROOT = new Uint8Array(32).fill(9);
  const lapsedAt = "2026-10-01T12:00:00.000Z";
  // Minted 07-01: lapsed by 09-29 (the production window).
  const drawer = testDevice(alice, "android-DRAWER", 0x7d, "2026-07-01T10:00:00.000Z");
  const withDrawer = next(alice, g, { add: [drawer], by: self });
  const head = headOf(alice, [g, withDrawer]);

  beforeAll(() => runRngHealthCheck());

  function served(withEvidence: boolean) {
    const blob = sealProfileBlob({
      userId: alice.userId,
      tier: PROFILE_TIER_FULL,
      epoch: 1,
      version: 4,
      rosterVersion: withDrawer.rosterVersion,
      key: deriveProfileKey(PROFILE_ROOT, PROFILE_TIER_FULL, alice.userId, 1),
      content: contentOf(),
      signerDeviceId: drawer.deviceId,
      signerSecretKey: drawer.secretKey,
    });
    const evidence = {
      device_id: drawer.deviceId,
      suite: drawer.credential.suite,
      ed25519_pub: toBase64(drawer.credential.ed25519Pub),
      x25519_pub: toBase64(drawer.credential.x25519Pub),
      mlkem_pub: toBase64(drawer.credential.mlkemPub),
      links: [withDrawer].map(l => ({ roster_version: l.rosterVersion, ...wireOf(l) })),
    };
    const rpc = {
      invoke: async (op: string) => {
        if (op !== "profile.fetch") throw new Error(`unexpected op ${op}`);
        return {
          profiles: [
            {
              user_id: alice.userId,
              status: "ok",
              epoch: 1,
              version: 4,
              full_blob: toBase64(blob),
              card_blob: "",
              ...(withEvidence ? { signer_evidence: evidence } : {}),
            },
          ],
        };
      },
    };
    const signerKey = makeSignerKeyResolver({
      trustOf: async () => ({
        userId: alice.userId,
        accountPublicKey: alice.identity.publicKey,
        roster: withDrawer,
      }),
      refreshTrust: async () => undefined,
      // A lapsed credential is handed to nobody (prekeys-fetch).
      fetchCredential: async () => {
        throw new RpcError({ code: "PEER_DEVICE_EXPIRED", message: "lapsed" });
      },
      nowMs: () => Date.parse(lapsedAt),
      ownDeviceKey: async () => null,
    });
    const profileCommitment = () =>
      readVerifiedProfileCommitment({
        userId: alice.userId,
        rpc: rpc as unknown as Parameters<typeof readVerifiedProfileCommitment>[0]["rpc"],
        ownRoot: async () => ({ epoch: 1, root: PROFILE_ROOT }),
        signerKey,
      });
    return { blob, profileCommitment };
  }

  it("a maintenance pass prunes the lapsed publisher, committing to the profile it verified", async () => {
    const { blob, profileCommitment } = served(true);
    const h = harness();
    const deps = { ...h.deps, profileCommitment } as typeof h.deps;
    // MUTATION: a lapsed listed signer refused by the reader rule ("signer on the head") — the
    // pass throws profile-signer-unknown, on every pass, and the phone can never prune.
    const outcome = await runRosterIntent(
      { kind: "maintain" },
      ctx(head, { issuedAt: lapsedAt }),
      deps,
    );
    expect(outcome).toEqual({ kind: "enqueued", rosterVersion: 3 });
    const link = theLink(h, head);
    expect(link.revoked.map(r => r.deviceId)).toEqual([drawer.deviceId]);
    expect(link.revoked[0].profileAtRemoval).toEqual({
      state: "verified",
      epoch: 1,
      version: 4,
      // The pair it was served in: this fixture's card is empty bytes.
      digest: profilePairDigest(blob, new Uint8Array(0)),
    });
  });

  it("without the evidence the server serves for it, the pass cannot verify (the server's half)", async () => {
    // MUTATION (server): evidence for revoked signers only — exactly this.
    const { profileCommitment } = served(false);
    const h = harness();
    const deps = { ...h.deps, profileCommitment } as typeof h.deps;
    await expect(
      runRosterIntent({ kind: "maintain" }, ctx(head, { issuedAt: lapsedAt }), deps),
    ).rejects.toThrow(/profile-signer-unknown/);
    expect(h.enqueued).toEqual([]);
  });
});
