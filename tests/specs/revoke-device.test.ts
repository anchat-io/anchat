/**
 * Removing a device from the account roster.
 *
 * Two refusals carry the weight here. Revoking the last device would leave the
 * account with none — then only the recovery words and a 24 h wait could ever
 * add one. And the revoked set must accumulate: an entry dropped from it reads,
 * to every peer, as a device that was never revoked at all.
 *
 * Every change is link N+1 of a chain, co-signed by this device. So
 * every published link below is checked the way every verifier will check it
 * — `extendChain` on the head it was built on — never by re-reading its own
 * fields: a roster peers cannot extend their chain with is not a revocation,
 * it is noise.
 */
import { revokeDevice } from "@/core/use-cases/deviceIdentity/revokeDevice";
import { forgetRevokedDevice } from "@/core/use-cases/deviceIdentity/forgetRevokedDevice";
import { rosterLinkIdempotencyKey } from "@/core/use-cases/deviceIdentity/ownRosterChange";
import {
  freshSelfRemovalHead,
  recordedSelfRemovalHead,
  signSelfRemoval,
  type SelfRemovalHead,
} from "@/core/use-cases/deviceIdentity/signSelfRemoval";
import {
  accountSignedBytes,
  cosignedBytes,
  rosterLinkHash,
  type SignedRoster,
} from "@/data/crypto/v2/roster";
import { extendChain, type RosterChainHead } from "@/data/crypto/v2/rosterChain";
import { parseRosterBlob } from "@/data/crypto/v2/rosterWire";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { RpcError } from "@/infrastructure/sync/types";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import nacl from "tweetnacl";
import {
  cosignerOf,
  genesis,
  headOf,
  next,
  renewed,
  storedKeysOf,
  testAccount,
  testDevice,
  wireOf,
  SERVER_NOW,
  SERVER_NOW_MS,
  serverClockAt,
} from "../helpers/rosterChain";

// Sealing this device's identity draws a nonce, which the RNG gate guards.
runRngHealthCheck();

const alice = testAccount("11111111-1111-4111-8111-111111111111", 0x44);
const USER = alice.userId;
const keep = testDevice(alice, "ios-KEEP", 0x61);
const drop = testDevice(alice, "android-DROP", 0x62);
const old = testDevice(alice, "ios-OLD", 0x63);
const otherGone = testDevice(alice, "ios-OTHER", 0x64);
const KEEP = keep.deviceId;
const DROP = drop.deviceId;
const NOW = "2026-09-04T10:00:00.000Z";
/** When this device signs the links below: server time, after the chain's. */
const ISSUED_AT = "2026-09-26T10:00:00.000Z";
const EXPIRES = "2026-10-04T10:00:00.000Z";
const DAY = 24 * 60 * 60 * 1000;
/** When the helper's `next` revokes a device. */
const HELPER_REVOKED_AT = "2026-09-25T12:00:00.000Z";

const g = genesis(alice, keep);
const withDrop = next(alice, g, { add: [drop], by: keep });

interface Enqueued {
  op: string;
  idempotency_key: string;
  payload: Record<string, unknown>;
}

/** Captures what the use case enqueued. */
function harness() {
  const enqueued: Enqueued[] = [];
  const owed: string[] = [];
  return {
    enqueued,
    /** Devices whose "was this you?" this removal answered. */
    /** Groups the revocation recorded as owing a re-key. */
    owed,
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
      },
      // The profile this device verified: none published.
      profileCommitment: async () => ({ state: "none" as const }),
      accountIdentity: alice.identity,
      rekeyOwed: {
        owe: async (ids: readonly string[]) => {
          owed.push(...ids);
        },
      },
    } as unknown as Parameters<typeof revokeDevice>[1],
  };
}

/** The link an enqueued row carries. */
function published(row: Enqueued): SignedRoster {
  return parseRosterBlob(
    row.payload.roster_blob as string,
    row.payload.account_sig as string,
    row.payload.cosig as string,
  );
}

/** Would every verifier holding `head` accept it? Returns the new head. */
function extends_(head: RosterChainHead, link: SignedRoster): RosterChainHead {
  const step = extendChain(head, link, alice.identity.publicKey);
  expect(step.kind).toBe("extended");
  if (step.kind !== "extended") throw new Error(JSON.stringify(step));
  return step.head;
}

const revokeInput = (head: RosterChainHead, deviceIds: string[], by = keep) => ({
  userId: USER,
  deviceIds,
  head,
  cosigner: cosignerOf(alice, by),
  nowIso: NOW,
  issuedAt: ISSUED_AT,
  rosterExpiresAt: EXPIRES,
  groupsToRekey: [] as string[],
  profileAtRemoval: { state: "none" as const },
  intent: { kind: "revoke" as const, deviceId: deviceIds[0] },
});

describe("revokeDevice", () => {
  it("publishes the next link without the device, co-signed by this device", async () => {
    const h = harness();
    const head = headOf(alice, [g, withDrop]);
    const res = await revokeDevice(revokeInput(head, [DROP]), h.deps);

    expect(res.rosterVersion).toBe(3);
    expect(h.enqueued).toHaveLength(1);
    expect(h.enqueued[0].op).toBe("device.revoke");
    // The intent rides beside the link, so a lost race can be rebuilt.
    expect(h.enqueued[0].payload.intent).toEqual({ kind: "revoke", deviceId: DROP });
    // Enqueueing answers nothing — there is no own-roster dep to answer with:
    // "was this you?" is answered when the removing link lands
    // (reviewOwnRoster), never on enqueue.

    const link = published(h.enqueued[0]);
    expect(link.devices.map(d => d.deviceId)).toEqual([KEEP]);
    // Revoked at the link's own signed `issued_at`.
    expect(link.revoked).toEqual([
      { deviceId: DROP, revokedAt: ISSUED_AT, profileAtRemoval: { state: "none" as const } },
    ]);
    expect(link.authorization).toMatchObject({ kind: "device", deviceId: KEEP });
    extends_(head, link);
  });

  it("carries earlier revocations forward", async () => {
    // The revoked set is the account's record of what it has disowned. An
    // entry dropped from it reads as a device that was never revoked.
    const withOld = next(alice, g, { add: [old], by: keep });
    const oldGone = next(alice, withOld, { remove: [old.deviceId], by: keep });
    const withDropToo = next(alice, oldGone, { add: [drop], by: keep });
    const h = harness();
    await revokeDevice(
      revokeInput(headOf(alice, [g, withOld, oldGone, withDropToo]), [DROP]),
      h.deps,
    );

    expect(published(h.enqueued[0]).revoked).toEqual([
      {
        deviceId: old.deviceId,
        revokedAt: HELPER_REVOKED_AT,
        profileAtRemoval: { state: "none" as const },
      },
      { deviceId: DROP, revokedAt: ISSUED_AT, profileAtRemoval: { state: "none" as const } },
    ]);
  });

  it("revokes every device it is given in one link", async () => {
    // "Remove all other devices" is one link, not N racing ones.
    const withOld = next(alice, withDrop, { add: [old], by: keep });
    const head = headOf(alice, [g, withDrop, withOld]);
    const h = harness();
    await revokeDevice(revokeInput(head, [DROP, old.deviceId]), h.deps);

    const link = published(h.enqueued[0]);
    expect(link.devices.map(d => d.deviceId)).toEqual([KEEP]);
    expect(link.revoked.map(r => r.deviceId).sort()).toEqual([DROP, old.deviceId].sort());
    expect(h.enqueued[0].payload.device_ids).toEqual([DROP, old.deviceId]);
    extends_(head, link);
  });

  it("refuses to revoke the account's only device", async () => {
    const h = harness();
    await expect(revokeDevice(revokeInput(headOf(alice, [g]), [KEEP]), h.deps)).rejects.toThrow(
      /only device/,
    );
    expect(h.enqueued).toHaveLength(0);
  });

  it("refuses a device that is not on the roster", async () => {
    // Burning a roster version to say nothing, and making every peer process a
    // change that changed nothing.
    const h = harness();
    await expect(
      revokeDevice(revokeInput(headOf(alice, [g, withDrop]), ["ios-GHOST"]), h.deps),
    ).rejects.toThrow(/not on the current roster/);
    expect(h.enqueued).toHaveLength(0);
  });

  it("refuses to co-sign from a device the head does not list", async () => {
    // Every verifier would refuse it (`cosigner-not-active`); publishing it
    // anyway would be a revocation that silently never happens.
    const h = harness();
    await expect(
      revokeDevice(revokeInput(headOf(alice, [g, withDrop]), [DROP], old), h.deps),
    ).rejects.toThrow(/not active in the roster it would extend/);
    expect(h.enqueued).toHaveLength(0);
  });

  it("keys idempotency on the link itself, not on its version", async () => {
    // A retry of the same link dedupes; a link REBUILT on another head at the
    // same version must not, or the outbox throws the rebuild away as a
    // duplicate of the one the server refused.
    const h1 = harness();
    const head = headOf(alice, [g, withDrop]);
    await revokeDevice(revokeInput(head, [DROP]), h1.deps);
    const link = published(h1.enqueued[0]);
    expect(h1.enqueued[0].idempotency_key).toBe(rosterLinkIdempotencyKey(USER, link));

    const otherV2 = next(alice, g, {
      add: [drop],
      by: keep,
      expiresAt: "2026-10-24T00:00:00.000Z",
    });
    const h2 = harness();
    await revokeDevice(revokeInput(headOf(alice, [g, otherV2]), [DROP]), h2.deps);
    expect(published(h2.enqueued[0]).rosterVersion).toBe(link.rosterVersion);
    expect(h2.enqueued[0].idempotency_key).not.toBe(h1.enqueued[0].idempotency_key);
  });
});

/**
 * Clearing an entry from the Removed record.
 *
 * The dangerous confusion this guards against is "tidy the list" quietly
 * meaning "put the device back". These assert that the current device set is
 * untouched, that only the named revoked entry goes, and that the cleared id
 * stays unable to return.
 */
describe("forgetRevokedDevice", () => {
  const withBoth = next(alice, withDrop, { add: [otherGone], by: keep });
  const bothGone = next(alice, withBoth, { remove: [DROP, otherGone.deviceId], by: keep });
  const input = (deviceId: string, head: RosterChainHead) => ({
    userId: USER,
    deviceId,
    head,
    cosigner: cosignerOf(alice, keep),
    nowIso: NOW,
    issuedAt: ISSUED_AT,
    rosterExpiresAt: EXPIRES,
    groupsToRekey: [] as string[],
    profileAtRemoval: { state: "none" as const },
  });

  it("drops only the named entry and leaves the device set alone", async () => {
    const h = harness();
    const head = headOf(alice, [g, withDrop, withBoth, bothGone]);

    const { rosterVersion } = await forgetRevokedDevice(
      input(DROP, head),
      h.deps as unknown as Parameters<typeof forgetRevokedDevice>[1],
    );

    expect(rosterVersion).toBe(5);
    const [row] = h.enqueued;
    // The plain roster publish: nothing to purge server-side, so a dedicated
    // endpoint would suggest this does more than it does.
    expect(row.op).toBe("roster.publish");
    const link = published(row);
    expect(row.idempotency_key).toBe(rosterLinkIdempotencyKey(USER, link));
    expect(link.devices.map(d => d.deviceId)).toEqual([KEEP]);
    expect(link.revoked.map(r => r.deviceId)).toEqual([otherGone.deviceId]);
  });

  it("publishes a link every verifier accepts, which still never lets the id back", async () => {
    const h = harness();
    const head = headOf(alice, [g, withDrop, withBoth, bothGone]);
    await forgetRevokedDevice(
      input(DROP, head),
      h.deps as unknown as Parameters<typeof forgetRevokedDevice>[1],
    );
    const after = extends_(head, published(h.enqueued[0]));

    // The record forgot it; the chain did not.
    expect(after.revokedEver.has(DROP)).toBe(true);
    const back = next(alice, after.roster, { add: [drop], by: keep });
    expect(extendChain(after, back, alice.identity.publicKey)).toMatchObject({
      kind: "refused",
      reason: "revoked-device-returned",
    });
  });

  it("refuses an id that is not on the revoked list", async () => {
    const h = harness();
    await expect(
      forgetRevokedDevice(
        input(DROP, headOf(alice, [g, withDrop])),
        h.deps as unknown as Parameters<typeof forgetRevokedDevice>[1],
      ),
    ).rejects.toThrow(/not a revoked device/);
    expect(h.enqueued).toHaveLength(0);
  });

  it("is never handed a head that lists a device in both sets", async () => {
    // `forgetRevokedDevice` works from a verified head, and a head exists only
    // because `extendChain` accepted it. Dropping the revoked half of a
    // both-sets roster would leave the device CURRENT — "tidy the list"
    // silently reinstating it. `signRoster` refuses to produce this, so the
    // link is signed by hand: the shape a hostile gateway would have to serve.
    const head = headOf(alice, [g, withDrop]);
    const fields = {
      ...withDrop,
      rosterVersion: 3,
      prevRosterHash: rosterLinkHash(withDrop),
      authorization: { kind: "device" as const, deviceId: KEEP, credential: keep.credential },
      revoked: [
        { deviceId: DROP, revokedAt: ISSUED_AT, profileAtRemoval: { state: "none" as const } },
      ],
    };
    const cosig = nacl.sign.detached(cosignedBytes(fields), keep.secretKey);
    const accountSig = nacl.sign.detached(
      accountSignedBytes(fields, cosig),
      alice.identity.secretKey,
    );
    expect(
      extendChain(head, { ...fields, cosig, accountSig }, alice.identity.publicKey),
    ).toMatchObject({
      kind: "refused",
      reason: "device-in-both-sets",
    });
  });
});

/**
 * Forget takes this device off its own roster before destroying its keys. Measured on one Pixel before this existed: three roster entries
 * after two Forget-and-import cycles, one of them real. Now it
 * SIGNS the removal and enqueues nothing: the request is kept in a ledger that
 * outlives the wipe and sent to the public `device.revoke-self`
 * (`forget-self-revoke` spec).
 */
describe("signSelfRemoval", () => {
  const thisDevice = testDevice(alice, "android-THIS", 0x65);
  const THIS = thisDevice.deviceId;
  const WRAP = new Uint8Array(32).fill(0x2a);
  const keys = storedKeysOf(alice, thisDevice, WRAP);
  const POLICY = {
    credentialLifetimeMs: 90 * DAY,
    rosterLifetimeMs: 30 * DAY,
    signedTimeQuantumMs: DAY,
  };

  /**
   * Deps whose rpc serves `chain` from roster.chain, the way the gateway does,
   * to a device that has recorded `recorded` (or nothing). Every op the rpc is
   * asked is recorded: a Forget may read the chain and nothing else.
   */
  function depsFor(chain: SignedRoster[] | "not_found", recorded: SignedRoster | null = null) {
    const root = chain === "not_found" ? recorded && g : chain[0];
    const asked: string[] = [];
    const deps = {
      rpc: {
        invoke: async (op: string, req: { after_version: number }) => {
          asked.push(op);
          if (chain === "not_found") {
            throw new RpcError({
              code: "NOT_FOUND",
              message: "no roster",
              retryable: false,
              details: { server_now_ms: SERVER_NOW_MS },
            });
          }
          const links = chain.filter(l => l.rosterVersion > req.after_version);
          return {
            links: links.map(l => ({ roster_version: l.rosterVersion, ...wireOf(l) })),
            latest_version: Math.max(...chain.map(l => l.rosterVersion)),
            account_public_key: toBase64(alice.identity.publicKey),
            server_now_ms: SERVER_NOW_MS,
          };
        },
      },
      ownRoster: {
        find: async () =>
          recorded && root
            ? {
                user_id: USER,
                roster_version: recorded.rosterVersion,
                ...wireOf(recorded),
                root_hash: toBase64(rosterLinkHash(root)),
              }
            : null,
      },
      revokedIds: { list: async () => new Set<string>() },
      prekeySecrets: { findOne: async () => keys.identity },
      ownCredential: { find: async () => keys.credential },
      wrapKey: WRAP,
      accountIdentity: alice.identity,
      // The profile this device knows: read with no network.
      knownProfileCommitment: async () => ({ state: "none" as const }),
      // Server time, as the chain read above measured it.
      clock: serverClockAt(ISSUED_AT),
    };
    return {
      deps: deps as unknown as Parameters<typeof freshSelfRemovalHead>[1] &
        Parameters<typeof signSelfRemoval>[2],
      asked,
    };
  }
  const account = { userId: USER, deviceId: THIS };

  async function signOn(on: SelfRemovalHead, deps: Parameters<typeof signSelfRemoval>[2]) {
    if (on.kind !== "head") throw new Error(`no head: ${on.kind}`);
    return signSelfRemoval({ ...account, policy: POLICY }, on, deps);
  }

  /** The link a signed request carries. */
  function linkOf(result: Awaited<ReturnType<typeof signSelfRemoval>>): SignedRoster {
    if (result.outcome !== "signed") throw new Error(result.outcome);
    expect(result.request.user_id).toBe(USER);
    return parseRosterBlob(
      result.request.roster_blob,
      result.request.account_sig,
      result.request.cosig,
    );
  }

  it("signs a link without this device, co-signed by itself, and keeps the others", async () => {
    const withThis = next(alice, g, { add: [thisDevice], by: keep });
    const { deps, asked } = depsFor([g, withThis], withThis);
    const result = await signOn(await freshSelfRemovalHead(account, deps), deps);

    expect(result.outcome === "signed" && result.rosterVersion).toBe(3);
    const link = linkOf(result);
    expect(link.devices.map(d => d.deviceId)).toEqual([KEEP]);
    // Dated in server time, as the chain read just before measured it — not
    // this phone's own clock.
    expect(link.revoked).toEqual([
      { deviceId: THIS, revokedAt: SERVER_NOW, profileAtRemoval: { state: "none" as const } },
    ]);
    // Co-signed by the device it removes: what device.revoke-self takes.
    expect(link.authorization.kind === "device" && link.authorization.deviceId).toBe(THIS);
    // Loaded through the production path: the sealed key and the recorded
    // credential must be the ones the chain lists for this device.
    extends_(headOf(alice, [g, withThis]), link);
    // MUTATION: the removal still queued as device.revoke — it rides an outbox
    // the wipe erases, under a session the logout ends.
    expect(asked.every(op => op === "roster.chain")).toBe(true);
  });

  it("co-signs under a renewal of its own the head lists and no review adopted yet", async () => {
    // The renewal landed; this device never reviewed since. Co-signed under the
    // credential it still holds, the removal would be refused for good
    // (`cosigner-credential-mismatch`) and the wiped device would stay listed.
    // MUTATION: co-signing under the stored credential fails `extends_`.
    const withThis = next(alice, g, { add: [thisDevice], by: keep });
    const renewal = renewed(thisDevice, SERVER_NOW);
    const renewedLink = next(alice, withThis, {
      renew: renewal,
      by: thisDevice,
      issuedAt: SERVER_NOW,
    });
    const { deps } = depsFor([g, withThis, renewedLink], withThis);
    const result = await signOn(await freshSelfRemovalHead(account, deps), deps);
    const link = linkOf(result);
    expect(link.rosterVersion).toBe(4);
    expect(link.authorization.kind === "device" && link.authorization.credential.createdAt).toBe(
      SERVER_NOW,
    );
    extends_(headOf(alice, [g, withThis, renewedLink]), link);
  });

  it("removes this device even when it is the account's only one", async () => {
    // The common case: one phone, Forget, import again. Without this every cycle
    // added a dead entry.
    const own = genesis(alice, thisDevice);
    const { deps } = depsFor([own], own);
    const link = linkOf(await signOn(await freshSelfRemovalHead(account, deps), deps));
    expect(link.devices).toEqual([]);
    extends_(headOf(alice, [own]), link);
  });

  it("signs on the head this device recorded, with no network at all", async () => {
    // Offline: the chain read cannot answer, and the removal must still be
    // signed — on the head a review verified. If the chain moved meanwhile, the
    // server says link_stale by name.
    const withThis = next(alice, g, { add: [thisDevice], by: keep });
    const { deps, asked } = depsFor("not_found", withThis);
    const on = await recordedSelfRemovalHead(account, deps);
    expect(on.kind === "head" && on.from).toBe("recorded");
    const link = linkOf(await signOn(on, deps));
    expect(link.devices.map(d => d.deviceId)).toEqual([KEEP]);
    extends_(headOf(alice, [g, withThis]), link);
    // MUTATION: the recorded head read through the network — offline, nothing
    // is ever signed and the device stays ACTIVE.
    expect(asked).toEqual([]);
  });

  it("has nothing to sign when this device is not on the roster", async () => {
    const { deps } = depsFor([g, withDrop]);
    expect(await freshSelfRemovalHead(account, deps)).toEqual({ kind: "not_on_roster" });
    const recorded = depsFor("not_found", withDrop).deps;
    expect(await recordedSelfRemovalHead(account, recorded)).toEqual({ kind: "not_on_roster" });
  });

  it("has nothing to sign when the account has no roster", async () => {
    const { deps } = depsFor("not_found");
    expect(await freshSelfRemovalHead(account, deps)).toEqual({ kind: "not_on_roster" });
    expect(await recordedSelfRemovalHead(account, deps)).toEqual({ kind: "not_on_roster" });
  });

  it("signs nothing on a chain it cannot extend — an answer, not a network failure", async () => {
    // A seed holder's link lands on top: building N+1 on it would put the
    // account's signature on a history no verifier accepts. Returned, not
    // thrown, so the Forget never answers it by signing on the recorded head.
    const withThis = next(alice, g, { add: [thisDevice], by: keep });
    const thief = testDevice(alice, "android-THIEF", 0x66);
    const forged = next(alice, withThis, { add: [thief], by: thief });
    const { deps } = depsFor([g, withThis, forged], withThis);
    expect(await freshSelfRemovalHead(account, deps)).toEqual({
      kind: "unextendable",
      verdict: "refused",
      rosterVersion: 3,
    });
  });
});

describe("revokeDevice and re-keys", () => {
  it("owes a re-key of every group, in the same transaction as the revocation", async () => {
    // Retiring the keys the removed device holds needs the network; owing it
    // here is what survives an offline revoke or a killed app.
    const h = harness();
    await revokeDevice(
      { ...revokeInput(headOf(alice, [g, withDrop]), [DROP]), groupsToRekey: ["g-1", "g-2"] },
      h.deps,
    );
    expect(h.owed).toEqual(["g-1", "g-2"]);
    expect(h.enqueued.map(e => e.op)).toEqual(["device.revoke"]);
  });
});
