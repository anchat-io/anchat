/**
 * A recovered device restores the account's own
 * profile root from the escrow. The REAL `ProfileEscrow` (real crypto: the escrow key derived
 * from R_seed, its record certified by R, a real seal, the real reader rule) behind the REAL
 * `ProfileDistribution.ownerKeyMissing`, over real SQLite (the harness), with the server
 * modelled: `profile.escrow-fetch` and `profile.fetch`.
 *
 * Each state is reached from its own input, and every final cause ends in the existing
 * `profile-owner-key-lost` with ITS reason; `escrow-fetch-failed` never does.
 */
import { ed25519KeyPairFromSeed, randomBytes } from "@/data/crypto/core";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import type { ProfileEscrowKeyBody, RecordKind } from "@/data/crypto/v2/accountRecord";
import { deriveEscrowKey, sealProfileEscrow } from "@/data/crypto/v2/profileEscrow";
import { NO_RECOVERY_KEY } from "@/data/crypto/v2/rosterChain";
import type { ProfileEscrowOpenStore } from "@/data/crypto/v2/secretStore";
import {
  PROFILE_OWNER_KEY_LOST,
  PROFILE_OWN_BLOB_UNREADABLE,
} from "@/infrastructure/profile/ProfileDistribution";
import {
  ESCROW_OPENING_KEY_LIFE_MS,
  PROFILE_ESCROW_UPDATE_APP,
  ProfileEscrow,
} from "@/infrastructure/profile/ProfileEscrow";
import { SELF, makeHarness, type Harness } from "../helpers/profileDistributionHarness";
import {
  makeSignerKeyResolver,
  type SignerKeyResolver,
} from "@/infrastructure/profile/profileSigner";
import { profilePairDigest, sealProfilePair } from "@/data/crypto/v2/profileBlob";
import {
  PROFILE_TIER_CARD,
  PROFILE_TIER_FULL,
  deriveProfileKey,
} from "@/data/crypto/v2/profileKeys";
import { RpcError } from "@/infrastructure/sync/types";
import { genesis, next, testAccount, testDevice, wireOf } from "../helpers/rosterChain";
import { contentOf, makeOwner, publishAs } from "../helpers/profileFixture";

const R_SEED = new Uint8Array(32).fill(0x5a);
const OTHER_R_SEED = new Uint8Array(32).fill(0x5b);
const R_PUB = ed25519KeyPairFromSeed(R_SEED).publicKey;
const owner = makeOwner(SELF, 9, 4);
const EPOCH = 2;
const VERSION = 5;

beforeAll(() => {
  runRngHealthCheck();
  for (const m of ["log", "info", "warn", "error", "debug"] as const) {
    jest.spyOn(console, m).mockImplementation(() => undefined);
  }
});

/** The Keychain item, in memory. */
function memoryStore() {
  let held: Uint8Array | null = null;
  const removed: number[] = [];
  const store: ProfileEscrowOpenStore & { removed: number[]; held: () => Uint8Array | null } = {
    read: async n => (held && held.length === n ? held.slice() : null),
    write: async b => void (held = b.slice()),
    remove: async () => {
      held = null;
      removed.push(1);
    },
    removed,
    held: () => held,
  };
  return store;
}

/** The account records, in memory: what `put` wrote is what `read` answers. */
function memoryRecords() {
  const m = new Map<string, unknown>();
  return {
    put: async (kind: RecordKind, key: string, body: unknown) => void m.set(`${kind}:${key}`, body),
    read: async (kind: RecordKind, key: string) => (m.get(`${kind}:${key}`) ?? null) as never,
    raw: m,
  };
}

interface ServerState {
  escrow: Record<string, unknown>;
  profile: Record<string, unknown>;
  escrowFails?: boolean;
  /** Answers served before `escrow`, one per read (a read that races). */
  firstReads?: Array<Record<string, unknown>>;
}

const published = publishAs(owner, contentOf({ displayName: "Marta K" }), EPOCH, VERSION);

/** The published blob with its suite byte (the second) replaced. */
function blobWithSuiteByte(suite: number): string {
  const bytes = fromBase64(published.full_blob);
  bytes[1] = suite;
  return toBase64(bytes);
}

function escrowOf(
  over: { epoch?: number; root?: Uint8Array; pubSeed?: Uint8Array; user?: string } = {},
) {
  const k = deriveEscrowKey(over.pubSeed ?? R_SEED);
  const epoch = over.epoch ?? EPOCH;
  return {
    status: "ok",
    epoch,
    suite: 1,
    sealed: toBase64(
      sealProfileEscrow({
        userId: over.user ?? SELF,
        epoch,
        root: over.root ?? owner.root,
        pub: { x25519: k.x25519, mlkem: k.mlkem },
      }),
    ),
    profile_epoch: EPOCH,
    profile_version: VERSION,
  };
}

async function rig(
  server: ServerState,
  opts: {
    signerListed?: boolean;
    siblings?: string[];
    keep?: boolean;
    signerKey?: SignerKeyResolver;
    /** The Keychain's delete fails. */
    deleteFails?: boolean;
    recoveryEnded?: boolean;
  } = {},
) {
  const store = memoryStore();
  const records = memoryRecords();
  const clock = { ms: Date.parse("2026-11-20T10:00:00Z") };
  const calls: string[] = [];
  // `profile.escrow-fetch` serves the escrow, the position and the stored blob in ONE read.
  const withBlob = (e: Record<string, unknown>) => {
    const p = server.profile;
    return p.status === "ok"
      ? {
          ...e,
          full_blob: p.full_blob,
          card_blob: p.card_blob,
          ...(p.signer_evidence ? { signer_evidence: p.signer_evidence } : {}),
        }
      : e;
  };
  const rpc = async (op: string): Promise<unknown> => {
    calls.push(op);
    if (op === "profile.escrow-fetch") {
      if (server.escrowFails) {
        throw new RpcError({ code: "NOT_CONNECTED", message: "socket closed", retryable: true });
      }
      const next = server.firstReads?.shift();
      return withBlob(next ?? server.escrow);
    }
    if (op === "profile.fetch") return { profiles: [server.profile] };
    return { profiles: [] };
  };
  // The escrow is built after the harness it reads through; the harness reaches it by this holder.
  const holder: { escrow: ProfileEscrow | null } = { escrow: null };
  const built = () => {
    if (!holder.escrow) throw new Error("rig: the escrow is not built yet");
    return holder.escrow;
  };
  const h: Harness = await makeHarness({
    rpc: op => rpc(op) as never,
    escrow: {
      open: self => built().open(self),
      settleOpeningKey: why => built().settleOpeningKey(why),
    },
  });
  if (opts.deleteFails) {
    store.remove = async () => {
      throw new Error("keychain locked");
    };
  }
  const escrow = new ProfileEscrow({
    selfUserId: () => SELF,
    db: h.db,
    records,
    ownRecoveryPub: async () => R_PUB,
    openingKeyStore: () => store,
    rpc: { invoke: (async (op: string) => rpc(op)) as never },
    signerKey:
      opts.signerKey ??
      (async (_u, id) =>
        opts.signerListed !== false && id === owner.deviceId ? owner.device.publicKey : null),
    nowMs: () => clock.ms,
    rootHeld: async userId => (await h.keys.getOwnFresh(userId)) !== null,
    recoveryEnded: async () => opts.recoveryEnded === true,
  });
  holder.escrow = escrow;
  // Moment 1 of the recovery: R is open, the opening key is kept and the record put.
  if (opts.keep !== false) await escrow.recoveryKeyOpen(R_SEED, "recovery");
  if (opts.siblings) h.devices.set(SELF, opts.siblings);
  h.db.raw
    .prepare(
      `INSERT INTO users (user_id, username, is_active, status, created_at, updated_at) VALUES (?, 'me', 1, 'OFFLINE', 't', 't')`,
    )
    .run(SELF);
  return { h, escrow, store, records, clock, calls };
}

const ownRow = (h: Harness) =>
  h.db.raw
    .prepare(`SELECT profile_state, profile_lost_reason FROM users WHERE user_id = ?`)
    .get(SELF) as {
    profile_state: string | null;
    profile_lost_reason: string | null;
  };

describe("a recovered device restores its profile root from the escrow", () => {
  it("restores: the root of the epoch, dirty, a rotation queued, the keyring and the own profile asked for, the opening key deleted", async () => {
    const r = await rig({
      escrow: escrowOf(),
      profile: { user_id: SELF, status: "ok", ...published },
    });
    r.h.db.raw
      .prepare(
        `UPDATE users SET profile_state = ?, profile_lost_reason = 'escrow-none' WHERE user_id = ?`,
      )
      .run(PROFILE_OWNER_KEY_LOST, SELF);

    expect(await r.h.dist.ownerKeyMissing(SELF)).toBe("present");

    const own = await r.h.keys.getOwnFresh(SELF);
    expect(own).toMatchObject({ epoch: EPOCH, version: VERSION, dirty: true });
    expect(Buffer.from(own!.root).equals(Buffer.from(owner.root))).toBe(true);
    // MUTATION: the rotation skipped — the blob stays signed by a device the roster no longer
    // lists, and every device that held K_p(e) keeps reading the next edit.
    expect(r.h.rotations).toEqual([SELF]);
    // The keyring read (root arrived) and the own profile read: the existing paths.
    expect(r.h.rootArrivals).toEqual(["root"]);
    expect(r.h.profileReads).toContainEqual({ ids: [SELF], reason: "grant-stored" });
    // MUTATION: the opening key deleted BEFORE the commit — a crash between them loses the
    // profile; here it is gone only after the root is stored.
    expect(r.store.held()).toBeNull();
    // The lost state, if one was set, is cleared in the same transaction.
    expect(ownRow(r.h)).toEqual({ profile_state: null, profile_lost_reason: null });
    // No grant mail, no sibling asked: the escrow needs nobody online.
    expect(r.h.mail()).toEqual([]);
  });

  it("restores when the recovery revoked the signer: the blob is judged at the roster it names (escrow-restored)", async () => {
    // The account's chain: v1 the old phone alone; v2 the recovery adds this device and revokes
    // the old phone (by R). The last publish was signed by the old phone under v1.
    const acct = testAccount(SELF, 0x71);
    const oldPhone = testDevice(acct, "old-phone", 0x72);
    const recovered = testDevice(acct, "recovered", 0x73);
    const v1 = genesis(acct, oldPhone);
    // A recovery's removal commits to no profile ('unverified': the pending device read none).
    const v2 = next(acct, v1, { add: [recovered], remove: [oldPhone.deviceId], by: "recovery" });
    const pair = sealProfilePair({
      userId: SELF,
      epoch: EPOCH,
      version: VERSION,
      rosterVersion: 1,
      fullKey: deriveProfileKey(owner.root, PROFILE_TIER_FULL, SELF, EPOCH),
      cardKey: deriveProfileKey(owner.root, PROFILE_TIER_CARD, SELF, EPOCH),
      content: contentOf({ displayName: "Marta K" }),
      signerDeviceId: oldPhone.deviceId,
      signerSecretKey: oldPhone.secretKey,
    });
    const evidence = {
      device_id: oldPhone.deviceId,
      suite: oldPhone.credential.suite,
      ed25519_pub: toBase64(oldPhone.credential.ed25519Pub),
      x25519_pub: toBase64(oldPhone.credential.x25519Pub),
      mlkem_pub: toBase64(oldPhone.credential.mlkemPub),
      links: [v1, v2].map(l => ({ roster_version: l.rosterVersion, ...wireOf(l) })),
    };
    const signerKey = makeSignerKeyResolver({
      trustOf: async () => ({
        userId: SELF,
        accountPublicKey: acct.identity.publicKey,
        roster: v2,
      }),
      refreshTrust: async () => undefined,
      fetchCredential: async () => {
        throw new RpcError({
          code: "NOT_FOUND",
          message: "no_credential",
          details: { reason: "no_credential" },
        });
      },
      nowMs: () => Date.parse("2026-09-26T00:00:00.000Z"),
      ownDeviceKey: async () => null,
    });
    const r = await rig(
      {
        escrow: escrowOf(),
        profile: {
          user_id: SELF,
          status: "ok",
          epoch: EPOCH,
          version: VERSION,
          full_blob: toBase64(pair.full),
          card_blob: toBase64(pair.card),
          signer_evidence: evidence,
        },
      },
      { signerKey },
    );
    // MUTATION: the head alone judges the signer — the restore ends escrow-proof-signer-unknown
    // and the profile is re-entered by hand.
    expect(await r.h.dist.ownerKeyMissing(SELF)).toBe("present");
    expect((await r.h.keys.getOwnFresh(SELF))?.epoch).toBe(EPOCH);
    expect(r.h.rotations).toEqual([SELF]);
    expect(r.h.ownState).toEqual([]);
    // Without the evidence (a server that withholds it) the signer is genuinely unknown.
    const withheld = await rig(
      {
        escrow: escrowOf(),
        profile: {
          user_id: SELF,
          status: "ok",
          epoch: EPOCH,
          version: VERSION,
          full_blob: toBase64(pair.full),
          card_blob: toBase64(pair.card),
        },
      },
      { signerKey },
    );
    expect(await withheld.h.dist.ownerKeyMissing(SELF)).toBe("lost");
    expect(withheld.h.ownStateReasons).toEqual(["escrow-proof-signer-unknown"]);
  });

  it("puts the escrow key record at moment 1, certified by R, and keeps exactly the 104-byte opening key", async () => {
    const r = await rig({
      escrow: escrowOf(),
      profile: { user_id: SELF, status: "ok", ...published },
    });
    const body = r.records.raw.get("profile-escrow-key:self") as ProfileEscrowKeyBody;
    const k = deriveEscrowKey(R_SEED);
    expect(body.x25519).toBe(toBase64(k.x25519));
    expect(Object.keys(body).sort()).toEqual(["mlkem", "sig", "x25519"]);
    expect(r.store.held()?.length).toBe(104);
  });

  it("a fetch that fails is escrow-fetch-failed: waiting, retried, never lost, the key kept", async () => {
    const r = await rig({
      escrow: escrowOf(),
      profile: { user_id: SELF, status: "ok", ...published },
      escrowFails: true,
    });
    // MUTATION: escrow-fetch-failed read as escrow-none — a restorable profile discarded.
    expect(await r.h.dist.ownerKeyMissing(SELF)).toBe("waiting");
    expect(r.h.ownState).toEqual([]);
    expect(await r.h.keys.getOwnFresh(SELF)).toBeNull();
    expect(r.store.held()).not.toBeNull();
  });

  it("a suite this build cannot read keeps the key and says 'update the app' — never lost", async () => {
    const r = await rig({
      escrow: { ...escrowOf(), suite: 255 },
      profile: { user_id: SELF, status: "ok", ...published },
    });
    expect(await r.h.dist.ownerKeyMissing(SELF)).toBe("waiting");
    expect(r.h.ownState).toEqual([PROFILE_ESCROW_UPDATE_APP]);
    expect(await r.h.keys.getOwnFresh(SELF)).toBeNull();
    expect(r.store.held()).not.toBeNull();
  });

  // Every row names its options (jest reads a missing last argument as `done`).
  const finalCases: Array<[string, () => ServerState, { signerListed?: boolean }]> = [
    [
      "escrow-none",
      () => ({
        escrow: { status: "none", profile_epoch: EPOCH, profile_version: VERSION },
        profile: { user_id: SELF, status: "ok", ...published },
      }),
      {},
    ],
    [
      "escrow-stale",
      () => ({
        escrow: { ...escrowOf({ epoch: 1 }), profile_epoch: EPOCH },
        profile: { user_id: SELF, status: "ok", ...published },
      }),
      {},
    ],
    [
      "escrow-ahead",
      () => ({
        escrow: { ...escrowOf({ epoch: 3 }), profile_epoch: EPOCH },
        profile: { user_id: SELF, status: "ok", ...published },
      }),
      {},
    ],
    [
      "escrow-malformed",
      () => ({
        escrow: { ...escrowOf(), sealed: toBase64(randomBytes(1535)) },
        profile: { user_id: SELF, status: "ok", ...published },
      }),
      {},
    ],
    [
      "escrow-not-mine",
      () => ({
        escrow: escrowOf({ pubSeed: OTHER_R_SEED }),
        profile: { user_id: SELF, status: "ok", ...published },
      }),
      {},
    ],
    [
      "escrow-root-wrong",
      () => ({
        escrow: escrowOf({ root: new Uint8Array(32).fill(1) }),
        profile: { user_id: SELF, status: "ok", ...published },
      }),
      {},
    ],
    // A session suite (2) on the escrow row: known to this build, of a scope an escrow never
    // carries — the writer's fault by its own name, never "update the app" and never a throw
    // out of `open()`.
    // MUTATION: the row's suite judged only `!== ESCROW_SUITE` — suite 2 reads "update the app".
    [
      "escrow-wrong-scope",
      () => ({
        escrow: { ...escrowOf(), suite: 2 },
        profile: { user_id: SELF, status: "ok", ...published },
      }),
      {},
    ],
    // A signer the verified chain cannot vouch for at its roster version — here, a signer not on
    // the head and no evidence served (genuinely unknown).
    [
      "escrow-proof-signer-unknown",
      () => ({ escrow: escrowOf(), profile: { user_id: SELF, status: "ok", ...published } }),
      { signerListed: false },
    ],
  ];

  it.each(finalCases)(
    "%s ends in profile-owner-key-lost with ITS reason, and the key is kept",
    async (reason, server, opts) => {
      const r = await rig(server(), opts);
      expect(await r.h.dist.ownerKeyMissing(SELF)).toBe("lost");
      // MUTATION: the reasons folded into one — every failure says the same.
      expect(r.h.ownState).toEqual([PROFILE_OWNER_KEY_LOST]);
      expect(r.h.ownStateReasons).toEqual([reason]);
      // MUTATION: the mint settles the opening key — a server that withheld the escrow twice
      // destroys the only way back to the person's profile.
      expect(r.store.held()).not.toBeNull();
      // A new epoch above the server's was minted (the person enters the profile again; the next
      // publish carries a fresh escrow).
      expect((await r.h.keys.getOwnFresh(SELF))?.epoch).toBe(EPOCH + 1);
    },
  );

  it("a session suite on the published blob is final escrow-wrong-scope, never 'update the app'", async () => {
    // The blob the escrow is proved against names suite 2 (its suite byte): the server's fault
    // by its own name. (Judged at the escrow: the lost branch then reads the same blob for the
    // server's epoch, which no epoch can be minted above without.)
    // MUTATION: only `UnsupportedSuiteError` named on the blob — suite 2 reads escrow-malformed.
    const r = await rig({
      escrow: escrowOf(),
      profile: { user_id: SELF, status: "ok", ...published, full_blob: blobWithSuiteByte(2) },
    });
    await expect(r.escrow.open(SELF)).resolves.toEqual({
      kind: "final",
      reason: "escrow-wrong-scope",
    });
    // A suite this build does not know on the same blob: "update the app", the key kept.
    const later = await rig({
      escrow: escrowOf(),
      profile: { user_id: SELF, status: "ok", ...published, full_blob: blobWithSuiteByte(255) },
    });
    await expect(later.escrow.open(SELF)).resolves.toEqual({
      kind: "escrow-unsupported-suite",
      suite: 255,
    });
    expect(later.store.held()).not.toBeNull();
  });

  it("an escrow bound to another account inside is escrow-bound-mismatch", async () => {
    // Sealed to the right key and context but naming another account inside: a hand-built seal.
    const { sealToKey } = await import("@/data/crypto/core");
    const { canonicalBytes } = await import("@/data/crypto/v2/canonical");
    const k = deriveEscrowKey(R_SEED);
    const lying = sealToKey({
      label: "anchat-profile-escrow-v1",
      context: canonicalBytes([SELF, EPOCH]),
      recipient: { form: "hybrid", x25519Public: k.x25519, mlkemPublic: k.mlkem },
      plaintext: canonicalBytes(["anchat-profile-escrow-v1", 1, "someone-else", EPOCH, owner.root]),
      classBytes: 1536,
    });
    const r = await rig({
      escrow: { ...escrowOf(), sealed: toBase64(lying) },
      profile: { user_id: SELF, status: "ok", ...published },
    });
    expect(await r.h.dist.ownerKeyMissing(SELF)).toBe("lost");
    expect(r.h.ownStateReasons).toEqual(["escrow-bound-mismatch"]);
  });

  it("a blob whose epoch is not the escrow's, confirmed by a second read, is escrow-ahead", async () => {
    const moved = publishAs(owner, contentOf(), EPOCH + 1, VERSION + 1);
    const r = await rig(
      { escrow: escrowOf(), profile: { user_id: SELF, status: "ok", ...moved } },
      {},
    );
    expect(await r.h.dist.ownerKeyMissing(SELF)).toBe("lost");
    expect(r.calls.filter(c => c === "profile.escrow-fetch")).toHaveLength(2);
    expect(r.h.ownStateReasons).toEqual(["escrow-ahead"]);
  });

  it("with a kept sibling, a final cause asks the sibling before lost, as today", async () => {
    const r = await rig(
      {
        escrow: { status: "none", profile_epoch: EPOCH, profile_version: VERSION },
        profile: { user_id: SELF, status: "ok", ...published },
      },
      { siblings: ["kept-tablet"] },
    );
    expect(await r.h.dist.ownerKeyMissing(SELF)).toBe("waiting");
    expect(r.h.ownState).toEqual([]);
  });

  it("no opening key (a device approved, not recovered) is the existing path, untouched: no escrow read", async () => {
    const r = await rig(
      { escrow: escrowOf(), profile: { user_id: SELF, status: "ok", ...published } },
      { keep: false },
    );
    expect(await r.h.dist.ownerKeyMissing(SELF)).toBe("lost");
    expect(r.calls).not.toContain("profile.escrow-fetch");
    expect(r.h.ownStateReasons).toEqual(["escrow-no-opening-key"]);
  });

  // The server's copy of the own blob is one the reader rule refuses: a named state, never a
  // throw (which failed every pass) and never "no profile published" (which minted epoch 1).
  // MUTATION: `serverOwnState` decodes without the reader rule — the pass throws.
  // MUTATION: an unreadable blob read as `null` — a root minted, the row `lost`.
  it("a malformed own blob served ends the pass as own-blob-unreadable, said once, nothing minted", async () => {
    const r = await rig(
      {
        escrow: escrowOf(),
        // The real header, cut short: a known format and suite, bytes that do not decode.
        profile: {
          user_id: SELF,
          status: "ok",
          ...published,
          full_blob: toBase64(fromBase64(published.full_blob).slice(0, 20)),
        },
      },
      { keep: false },
    );
    expect(await r.h.dist.ownerKeyMissing(SELF)).toBe("own-blob-unreadable");
    expect(r.h.ownState).toEqual([PROFILE_OWN_BLOB_UNREADABLE]);
    expect(r.h.ownStateReasons).toEqual(["malformed"]);
    expect(await r.h.keys.getOwnFresh(SELF)).toBeNull();
    // MUTATION: the dedupe removed — every pass writes the row and logs again.
    expect(await r.h.dist.ownerKeyMissing(SELF)).toBe("own-blob-unreadable");
    expect(r.h.ownState).toEqual([PROFILE_OWN_BLOB_UNREADABLE]);
  });

  it("a session suite on the own blob is own-blob-unreadable by its scope's name", async () => {
    const r = await rig(
      {
        escrow: escrowOf(),
        profile: { user_id: SELF, status: "ok", ...published, full_blob: blobWithSuiteByte(2) },
      },
      { keep: false },
    );
    expect(await r.h.dist.ownerKeyMissing(SELF)).toBe("own-blob-unreadable");
    expect(r.h.ownStateReasons).toEqual(["wrong-scope"]);
    expect(await r.h.keys.getOwnFresh(SELF)).toBeNull();
  });

  // MUTATION: suite 255 folded into own-blob-unreadable — "update the app" lost.
  it("suite 255 on the own blob is update-required: the row says update the app, nothing minted", async () => {
    const r = await rig(
      {
        escrow: escrowOf(),
        profile: { user_id: SELF, status: "ok", ...published, full_blob: blobWithSuiteByte(255) },
      },
      { keep: false },
    );
    expect(await r.h.dist.ownerKeyMissing(SELF)).toBe("update-required");
    expect(r.h.ownState).toEqual([PROFILE_ESCROW_UPDATE_APP]);
    expect(r.h.ownStateReasons).toEqual(["unsupported-suite"]);
    expect(await r.h.keys.getOwnFresh(SELF)).toBeNull();
  });

  it("an opening key older than 30 days is deleted and not used", async () => {
    const r = await rig({
      escrow: escrowOf(),
      profile: { user_id: SELF, status: "ok", ...published },
    });
    r.clock.ms += ESCROW_OPENING_KEY_LIFE_MS;
    expect(await r.h.dist.ownerKeyMissing(SELF)).toBe("lost");
    expect(r.calls).not.toContain("profile.escrow-fetch");
    expect(r.store.held()).toBeNull();
  });
});

describe("sealFor verifies the key record against the VERIFIED chain's recovery_pub", () => {
  async function sealing(over: { recoveryPub?: Uint8Array | null; record?: unknown }) {
    const records = memoryRecords();
    const h = await makeHarness();
    const escrow = new ProfileEscrow({
      selfUserId: () => SELF,
      db: h.db,
      records,
      ownRecoveryPub: async () => (over.recoveryPub === undefined ? R_PUB : over.recoveryPub),
      openingKeyStore: () => memoryStore(),
      rpc: { invoke: (async () => ({})) as never },
      signerKey: async () => null,
      nowMs: () => 0,
      rootHeld: async () => false,
      recoveryEnded: async () => false,
    });
    if (over.record === undefined) await escrow.recoveryKeyOpen(R_SEED, "signup");
    else if (over.record !== null) records.raw.set("profile-escrow-key:self", over.record);
    return escrow.sealFor({ userId: SELF, epoch: 3, root: owner.root });
  }

  it("seals to a record R certified for this account", async () => {
    const a = await sealing({});
    expect(a.kind).toBe("sealed");
    if (a.kind === "sealed") expect(Buffer.from(a.sealed, "base64").length).toBe(1536);
  });

  it("NO_RECOVERY_KEY is no-recovery-key, for good — never a key", async () => {
    // MUTATION: NO_RECOVERY_KEY treated as a key.
    expect(await sealing({ recoveryPub: NO_RECOVERY_KEY })).toEqual({ kind: "no-recovery-key" });
  });

  it("no record is escrow-key-absent; a record that fails is escrow-key-unverified — two facts", async () => {
    expect(await sealing({ record: null })).toEqual({ kind: "escrow-key-absent" });
    // A record certified by ANOTHER R (a seed holder with a colluding server): refused.
    // MUTATION: verify under the key the record names — a forged record redirects every escrow.
    const k = deriveEscrowKey(OTHER_R_SEED);
    const { signEscrowKey } = await import("@/data/crypto/v2/profileEscrow");
    const forged = {
      x25519: toBase64(k.x25519),
      mlkem: toBase64(k.mlkem),
      sig: toBase64(signEscrowKey(OTHER_R_SEED, SELF, { x25519: k.x25519, mlkem: k.mlkem })),
    };
    expect(await sealing({ record: forged })).toEqual({
      kind: "escrow-key-unverified",
      reason: "signature",
    });
  });

  it("an unread chain throws by name: the escrow is never decided without it", async () => {
    // MUTATION: skip verification when the chain read fails.
    await expect(sealing({ recoveryPub: null })).rejects.toThrow(/no verified own roster/);
  });
});

type Served = { version: number; displayName: string };

/**
 * The old phone published VERSION and was removed by the tablet, which committed to the profile it
 * verified (epoch, version, digest); the recovery then removed the tablet
 * ('unverified'). `served` is what the server hands the restore, signed by the old phone under the
 * roster it was in.
 */
function revokedSignerFixture(served: Served | "honest") {
  const acct = testAccount(SELF, 0x71);
  const oldPhone = testDevice(acct, "old-phone", 0x72);
  const tablet = testDevice(acct, "tablet", 0x74);
  const recovered = testDevice(acct, "recovered", 0x73);
  const sealBy = (version: number, displayName: string) =>
    sealProfilePair({
      userId: SELF,
      epoch: EPOCH,
      version,
      rosterVersion: 2,
      fullKey: deriveProfileKey(owner.root, PROFILE_TIER_FULL, SELF, EPOCH),
      cardKey: deriveProfileKey(owner.root, PROFILE_TIER_CARD, SELF, EPOCH),
      content: contentOf({ displayName }),
      signerDeviceId: oldPhone.deviceId,
      signerSecretKey: oldPhone.secretKey,
    });
  const honest = sealBy(VERSION, "Marta K");
  const v1 = genesis(acct, oldPhone);
  const v2 = next(acct, v1, { add: [tablet], by: oldPhone });
  const v3 = next(acct, v2, {
    remove: [oldPhone.deviceId],
    by: tablet,
    profile: {
      state: "verified",
      epoch: EPOCH,
      version: VERSION,
      digest: profilePairDigest(honest.full, honest.card),
    },
  });
  const v4 = next(acct, v3, { add: [recovered], remove: [tablet.deviceId], by: "recovery" });
  const pair = served === "honest" ? honest : sealBy(served.version, served.displayName);
  const signerKey = makeSignerKeyResolver({
    trustOf: async () => ({ userId: SELF, accountPublicKey: acct.identity.publicKey, roster: v4 }),
    refreshTrust: async () => undefined,
    fetchCredential: async () => {
      throw new RpcError({
        code: "NOT_FOUND",
        message: "no_credential",
        details: { reason: "no_credential" },
      });
    },
    nowMs: () => Date.parse("2026-09-26T00:00:00.000Z"),
    ownDeviceKey: async () => null,
  });
  const profile = {
    user_id: SELF,
    status: "ok",
    epoch: EPOCH,
    version: served === "honest" ? VERSION : served.version,
    full_blob: toBase64(pair.full),
    card_blob: toBase64(pair.card),
    signer_evidence: {
      device_id: oldPhone.deviceId,
      suite: oldPhone.credential.suite,
      ed25519_pub: toBase64(oldPhone.credential.ed25519Pub),
      x25519_pub: toBase64(oldPhone.credential.x25519Pub),
      mlkem_pub: toBase64(oldPhone.credential.mlkemPub),
      // From the roster the blob names to the head.
      links: [v2, v3, v4].map(l => ({ roster_version: l.rosterVersion, ...wireOf(l) })),
    },
  };
  return { profile, signerKey };
}

describe("a device-removed signer cannot steer the restore", () => {
  it("the blob the removing device verified restores", async () => {
    const { profile, signerKey } = revokedSignerFixture("honest");
    const r = await rig({ escrow: escrowOf(), profile }, { signerKey });
    expect(await r.h.dist.ownerKeyMissing(SELF)).toBe("present");
    expect((await r.h.keys.getOwnFresh(SELF))?.epoch).toBe(EPOCH);
  });

  it.each([
    // MUTATION: the committed version not compared — the attacker's newer profile is restored.
    ["above the committed version", VERSION + 1, "escrow-signed-after-removal"],
    // MUTATION: the digest not compared — the removed phone re-signs AT the committed version.
    ["at the committed version, other bytes", VERSION, "escrow-not-the-committed-blob"],
    // MUTATION: the floor ignored by a reader with no memory — an older profile it signed while
    // listed is restored in place of the one the tablet verified.
    ["below the committed version", VERSION - 1, "escrow-below-committed-floor"],
  ])("%s is never restored, by name", async (_what, version, reason) => {
    const { profile, signerKey } = revokedSignerFixture({ version, displayName: "Not Marta" });
    const r = await rig({ escrow: escrowOf(), profile }, { signerKey });
    expect(await r.h.dist.ownerKeyMissing(SELF)).toBe("lost");
    expect(r.h.ownStateReasons).toEqual([reason]);
    // One read: a cryptographic verdict on the bytes served, no second read changes it.
    expect(r.calls.filter(c => c === "profile.escrow-fetch")).toHaveLength(1);
  });
});

describe("one read is never a final verdict", () => {
  it("a first read that says 'none' and a second that holds the escrow restores", async () => {
    const r = await rig({
      escrow: escrowOf(),
      profile: { user_id: SELF, status: "ok", ...published },
      firstReads: [{ status: "none", profile_epoch: EPOCH, profile_version: VERSION }],
    });
    // MUTATION: the first 'none' final — the opening key deleted and a new epoch minted over a
    // restorable profile.
    expect(await r.h.dist.ownerKeyMissing(SELF)).toBe("present");
    expect((await r.h.keys.getOwnFresh(SELF))?.epoch).toBe(EPOCH);
  });

  it("two reads that disagree on the cause are escrow-fetch-failed: waiting, nothing minted, the key kept", async () => {
    const r = await rig({
      escrow: { ...escrowOf({ epoch: 1 }), profile_epoch: EPOCH },
      profile: { user_id: SELF, status: "ok", ...published },
      firstReads: [{ status: "none", profile_epoch: EPOCH, profile_version: VERSION }],
    });
    expect(await r.h.dist.ownerKeyMissing(SELF)).toBe("waiting");
    expect(await r.h.keys.getOwnFresh(SELF)).toBeNull();
    expect(r.store.held()).not.toBeNull();
  });

  it("a refusal a retry cannot change surfaces; it is never 'fetch failed' for 30 days", async () => {
    const r = await rig({
      escrow: escrowOf(),
      profile: { user_id: SELF, status: "ok", ...published },
    });
    const store = r.store;
    const failing = new ProfileEscrow({
      selfUserId: () => SELF,
      db: r.h.db,
      records: r.records,
      ownRecoveryPub: async () => R_PUB,
      openingKeyStore: () => store,
      rpc: {
        invoke: (async () => {
          throw new RpcError({ code: "AUTH_FORBIDDEN", message: "no", retryable: false });
        }) as never,
      },
      signerKey: async () => null,
      nowMs: () => r.clock.ms,
      rootHeld: async () => false,
      recoveryEnded: async () => false,
    });
    await expect(failing.open(SELF)).rejects.toThrow(/no/);
  });
});

describe("the opening key's bound, on every path", () => {
  it("a restore whose Keychain delete fails still runs what a root's arrival triggers; the next start retries", async () => {
    const r = await rig(
      { escrow: escrowOf(), profile: { user_id: SELF, status: "ok", ...published } },
      { deleteFails: true },
    );
    // MUTATION: the delete awaited before the triggers — a failed delete skips the keyring and
    // own-profile reads for this restore.
    expect(await r.h.dist.ownerKeyMissing(SELF)).toBe("present");
    expect(r.h.rootArrivals).toEqual(["root"]);
    expect(r.h.rotations).toEqual([SELF]);
    expect(r.store.held()).not.toBeNull();
  });

  it("a root that landed first (a sibling's) deletes the opening key at the next ask", async () => {
    const r = await rig({
      escrow: escrowOf(),
      profile: { user_id: SELF, status: "ok", ...published },
    });
    await r.h.giveRoot(EPOCH, VERSION);
    // MUTATION: the early 'present' return keeps the key — a live device holds R-derived halves
    // for good.
    expect(await r.h.dist.ownerKeyMissing(SELF)).toBe("present");
    expect(r.store.held()).toBeNull();
  });

  it("a root MINTED over a lost epoch keeps the key for its 30 days, until the person's own publish clears the state", async () => {
    const r = await rig({
      escrow: { status: "none", profile_epoch: EPOCH, profile_version: VERSION },
      profile: { user_id: SELF, status: "ok", ...published },
    });
    expect(await r.h.dist.ownerKeyMissing(SELF)).toBe("lost");
    // What the real markOwnState writes (the harness only records it).
    r.h.db.raw
      .prepare(`UPDATE users SET profile_state = ? WHERE user_id = ?`)
      .run(PROFILE_OWNER_KEY_LOST, SELF);
    // MUTATION: a minted root read as 'root-held' — the boot deletes the key.
    await r.escrow.settleOpeningKey("boot");
    expect(r.store.held()).not.toBeNull();
    // The person's own publish at the new epoch landed (markOwnPublished clears the state).
    r.h.db.raw.prepare(`UPDATE users SET profile_state = NULL WHERE user_id = ?`).run(SELF);
    await r.escrow.settleOpeningKey("boot");
    expect(r.store.held()).toBeNull();

    const bound = await rig({
      escrow: { status: "none", profile_epoch: EPOCH, profile_version: VERSION },
      profile: { user_id: SELF, status: "ok", ...published },
    });
    expect(await bound.h.dist.ownerKeyMissing(SELF)).toBe("lost");
    bound.h.db.raw
      .prepare(`UPDATE users SET profile_state = ? WHERE user_id = ?`)
      .run(PROFILE_OWNER_KEY_LOST, SELF);
    bound.clock.ms += ESCROW_OPENING_KEY_LIFE_MS;
    await bound.escrow.settleOpeningKey("boot");
    expect(bound.store.held()).toBeNull();
  });

  it("the start of the account settles it: 30 days, a recovery that ended — and keeps it otherwise", async () => {
    const kept = await rig({
      escrow: escrowOf(),
      profile: { user_id: SELF, status: "ok", ...published },
    });
    await kept.escrow.settleOpeningKey("boot");
    expect(kept.store.held()).not.toBeNull();
    // MUTATION: the bound read only inside open() — a key whose recovery never completed stays.
    kept.clock.ms += ESCROW_OPENING_KEY_LIFE_MS;
    await kept.escrow.settleOpeningKey("boot");
    expect(kept.store.held()).toBeNull();

    const ended = await rig(
      { escrow: escrowOf(), profile: { user_id: SELF, status: "ok", ...published } },
      { recoveryEnded: true },
    );
    await ended.escrow.settleOpeningKey("boot");
    expect(ended.store.held()).toBeNull();
  });
});

/**
 * After a recovery with 12 + 6 words the root was never restored — the restore
 * ran only when the own profile's sync reached "no key", and that sync was refused before it
 * opened anything. The restore is asked when the device becomes a member (`admitted`), with no
 * own-sync event at all; and a publish never runs with the root missing while the escrow may
 * still restore it (it would blank the profile).
 */
describe("seen on a phone: the restore does not wait for the own sync", () => {
  it("admitted with no root: the escrow restores the root, with no own-sync event", async () => {
    const r = await rig({
      escrow: escrowOf(),
      profile: { user_id: SELF, status: "ok", ...published },
    });
    r.h.dist.restoreOwnRootIfMissing("admitted");
    await r.h.settle();
    // MUTATION: the admitted moment only pulls the keyring (`keyring_pull_skipped no-root`) —
    // the root is never restored.
    const own = await r.h.keys.getOwnFresh(SELF);
    expect(own).toMatchObject({ epoch: EPOCH, version: VERSION, dirty: true });
    expect(Buffer.from(own!.root).equals(Buffer.from(owner.root))).toBe(true);
    // Nothing of the own profile's sync was needed: the escrow read carries its blob.
    expect(r.calls).toEqual(["profile.escrow-fetch"]);
    expect(r.store.held()).toBeNull();
  });

  it("a root MINTED over a lost epoch: the next admission asks the escrow again and the restored root replaces it", async () => {
    const none = { status: "none", profile_epoch: EPOCH, profile_version: VERSION };
    const r = await rig({
      escrow: escrowOf(),
      firstReads: [none, none],
      profile: { user_id: SELF, status: "ok", ...published },
    });
    expect(await r.h.dist.ownerKeyMissing(SELF)).toBe("lost");
    expect((await r.h.keys.getOwnFresh(SELF))?.epoch).toBe(EPOCH + 1);
    r.h.db.raw
      .prepare(`UPDATE users SET profile_state = ? WHERE user_id = ?`)
      .run(PROFILE_OWNER_KEY_LOST, SELF);
    // MUTATION: the admission returns on any root held — the kept key is never read.
    r.h.dist.restoreOwnRootIfMissing("admitted");
    await r.h.settle();
    const own = await r.h.keys.getOwnFresh(SELF);
    expect(own).toMatchObject({ epoch: EPOCH, version: VERSION, dirty: true });
    expect(Buffer.from(own!.root).equals(Buffer.from(owner.root))).toBe(true);
    expect(ownRow(r.h).profile_state).toBeNull();
    expect(r.store.held()).toBeNull();
  });

  it("a minted root under a publish still on its way is not replaced: that publish was sealed with it", async () => {
    const none = { status: "none", profile_epoch: EPOCH, profile_version: VERSION };
    const r = await rig({
      escrow: escrowOf(),
      firstReads: [none, none],
      profile: { user_id: SELF, status: "ok", ...published },
    });
    expect(await r.h.dist.ownerKeyMissing(SELF)).toBe("lost");
    r.h.db.raw
      .prepare(`UPDATE users SET profile_state = ? WHERE user_id = ?`)
      .run(PROFILE_OWNER_KEY_LOST, SELF);
    // The person typed a profile at the minted epoch: its publish is queued, sealed with it.
    r.h.db.raw
      .prepare(
        `INSERT INTO outbox (outbox_id, user_id, op, payload, idempotency_key, status, enqueued_at)
         VALUES ('pub-1', ?, 'profile.publish', '{}', 'pub-1', 'PENDING', 't')`,
      )
      .run(SELF);
    r.h.dist.restoreOwnRootIfMissing("admitted");
    await r.h.settle();
    // MUTATION: replaced all the same — the queued publish lands under a root that is gone.
    expect((await r.h.keys.getOwnFresh(SELF))?.epoch).toBe(EPOCH + 1);
  });

  it("a minted root the person already published at is never replaced: nothing is read", async () => {
    const none = { status: "none", profile_epoch: EPOCH, profile_version: VERSION };
    const r = await rig({
      escrow: escrowOf(),
      firstReads: [none, none],
      profile: { user_id: SELF, status: "ok", ...published },
    });
    expect(await r.h.dist.ownerKeyMissing(SELF)).toBe("lost");
    // The person's publish at the minted epoch landed: the state is cleared.
    const reads = r.calls.length;
    r.h.dist.restoreOwnRootIfMissing("admitted");
    await r.h.settle();
    expect(r.calls.length).toBe(reads);
    expect((await r.h.keys.getOwnFresh(SELF))?.epoch).toBe(EPOCH + 1);
  });

  it("admitted with the root held: nothing is read", async () => {
    const r = await rig({
      escrow: escrowOf(),
      profile: { user_id: SELF, status: "ok", ...published },
    });
    await r.h.giveRoot(EPOCH, VERSION);
    r.h.dist.restoreOwnRootIfMissing("admitted");
    await r.h.settle();
    expect(r.calls).toEqual([]);
  });

  it("admitted while the escrow cannot be read: waiting, nothing minted, the key kept", async () => {
    const r = await rig({
      escrow: escrowOf(),
      profile: { user_id: SELF, status: "ok", ...published },
      escrowFails: true,
    });
    r.h.dist.restoreOwnRootIfMissing("admitted");
    await r.h.settle();
    expect(await r.h.keys.getOwnFresh(SELF)).toBeNull();
    expect(r.h.ownState).toEqual([]);
    expect(r.store.held()).not.toBeNull();
  });

  /** A publisher over the rig: what it would send is recorded, and nothing lands. */
  async function publisherOver(
    r: Awaited<ReturnType<typeof rig>>,
    profile: Record<string, unknown>,
  ) {
    const { ProfilePublisher } = await import("@/infrastructure/profile/ProfilePublisher");
    const sent: Array<Record<string, unknown>> = [];
    const stored: Array<Record<string, unknown>> = [];
    const publisher = new ProfilePublisher({
      rpc: {
        invoke: (async (op: string, payload: Record<string, unknown>) => {
          if (op === "profile.fetch") return { profiles: [profile] };
          if (op === "profile.publish") {
            sent.push(payload);
            throw new RpcError({ code: "NOT_CONNECTED", message: "held here", retryable: true });
          }
          throw new Error(`unscripted ${op}`);
        }) as never,
      },
      db: r.h.db as never,
      outbox: {
        updatePayload: async (_id, payload) => {
          stored.push(payload as Record<string, unknown>);
          return 1;
        },
        unsettledOrParkedPayloads: async () => [],
      },
      keys: r.h.keys,
      keyring: {
        sealForRotation: async () => ({ expected_version: 0, suite: 1, ciphertext: "AAAA" }),
      },
      escrow: { sealFor: async () => ({ kind: "sealed", suite: 1, sealed: "escrow" }) },
      rosterVersion: async () => 1,
      refreshOwnRoster: async () => undefined,
      requestRecordsPull: () => undefined,
      signerKey: async (_u, id) => (id === owner.deviceId ? owner.device.publicKey : null),
      deviceId: async () => owner.deviceId,
      ownerKeyMissing: u => r.h.dist.ownerKeyMissing(u),
      signer: async () => ({ deviceId: owner.deviceId, secretKey: owner.device.secretKey }),
      queueChangeNotices: async () => undefined,
      changeNoticeTargets: async () => [],
      regrantNewEpoch: async () => undefined,
    });
    const row = {
      outbox_id: "ob-1",
      op: "profile.publish",
      idempotency_key: "k-1",
      payload: JSON.stringify({ user_id: SELF, fields: ["bio"], rotate: false }),
    } as never;
    return { publisher, sent, stored, row };
  }

  it("a publish with the root missing restores it first and is built on the server's profile, never a blank one", async () => {
    const profile = { user_id: SELF, status: "ok", ...published };
    const r = await rig({ escrow: escrowOf(), profile });
    const { publisher, sent, stored, row } = await publisherOver(r, profile);
    await publisher.publish(row).catch(() => undefined);
    // The root came back from the escrow before anything was built.
    expect((await r.h.keys.getOwnFresh(SELF))?.epoch).toBe(EPOCH);
    expect(sent).toHaveLength(1);
    // Built on what the server holds: the restored root opened it, and the name it carries is
    // the published one — the recovered phone's empty local row never replaces it.
    // MUTATION: built from the local row (`contentFromColumns`) — the profile is blanked.
    expect(sent[0].expected_version).toBe(VERSION);
    const sealed = stored[0].sealed as {
      epoch: number;
      new_root_sealed: string;
      full_blob: string;
    };
    // The restored root is dirty: the publish rotates, its new root sealed in the row.
    const newRoot = await r.h.keys.openFromPayload(sealed.new_root_sealed);
    const { openProfileBlob } = await import("@/data/crypto/v2/profileBlob");
    const opened = openProfileBlob({
      userId: SELF,
      blob: fromBase64(sealed.full_blob),
      signerKeyOf: id => (id === owner.deviceId ? owner.device.publicKey : null),
      applied: null,
      held: t =>
        t === PROFILE_TIER_FULL
          ? { epoch: sealed.epoch, key: deriveProfileKey(newRoot, t, SELF, sealed.epoch) }
          : null,
    });
    expect(opened.status).toBe("opened");
    if (opened.status === "opened") expect(opened.plaintext.displayName).toBe("Marta K");
    expect(r.h.ownState).toEqual([]);
  });

  it("a publish with the root missing and the escrow unreadable sends nothing: waiting", async () => {
    const profile = { user_id: SELF, status: "ok", ...published };
    const r = await rig({ escrow: escrowOf(), profile, escrowFails: true });
    const { publisher, sent, row } = await publisherOver(r, profile);
    const { ProfileOwnerKeyLostError } = await import("@/infrastructure/profile/ProfilePublisher");
    const err = await publisher.publish(row).catch(e => e);
    // MUTATION: a publish built without the root — a new epoch minted over a restorable profile.
    expect(err).toBeInstanceOf(ProfileOwnerKeyLostError);
    expect((err as InstanceType<typeof ProfileOwnerKeyLostError>).outcome).toBe("waiting");
    expect(sent).toEqual([]);
    expect(await r.h.keys.getOwnFresh(SELF)).toBeNull();
  });
});
