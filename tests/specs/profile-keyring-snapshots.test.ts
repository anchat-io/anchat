/**
 * The own-device keyring carries,
 * beside each contact's KEY, the contact's last profile any device of the account READ — so a new
 * own device draws the name the account knew even when no door to the contact is open anywhere (the
 * contact did Forget on its only phone).
 *
 * The real `ProfileKeyring` and the real `ProfileSync` (the one writer of a peer's profile columns),
 * over REAL SQLite and the real key repository, two devices of one account against a server that
 * models the keyring's compare-and-set; the contact's door is scripted per device.
 *
 * RULE FOR THIS FILE: every assertion traces to a sentence of `profileKeyring.ts`'s header (format 2,
 * the bounds, the format is the label), `ProfileKeyring.ts`'s ("THE LAST-READ PROFILES RIDE IT"),
 * `ProfileSync.ts`'s ("WHAT IT HANDS ITS SIBLINGS") or `profileRows.ts`'s ("A SIBLING'S LAST READ").
 */
import { relationsBy } from "../helpers/profileFixture";
import nacl from "tweetnacl";

import { toBase64, fromBase64 } from "@/data/crypto/utils/encoding";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { canonicalBytes } from "@/data/crypto/v2/canonical";
import { padmeLength, padPlaintext } from "@/data/crypto/v2/padding";
import {
  KEYRING_FORMAT,
  KeyringError,
  KeyringFormatError,
  LABEL_PROFILE_KEYRING,
  MAX_KEYRING_BASE64,
  MAX_KEYRING_ENTRIES,
  MAX_KEYRING_PLAINTEXT_BYTES,
  deriveKeyringKey,
  mergeSnapshots,
  openKeyring,
  sealKeyring,
  snapshotFramedBytes,
  type ProfileSnapshot,
} from "@/data/crypto/v2/profileKeyring";
import { PROFILE_TIER_FULL } from "@/data/crypto/v2/profileKeys";
import { AVATAR_NONE, AVATAR_OWN_UPLOAD } from "@/data/crypto/v2/profileWire";
import type { InboundProfileKey } from "@/data/crypto/v2/profileGrant";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { ProfileKeyRepository } from "@/data/repositories/ProfileKeyRepository";
import { KEYRING_PUBLISH_OP, ProfileKeyring } from "@/infrastructure/profile/ProfileKeyring";
import { ProfileSync } from "@/infrastructure/profile/ProfileSync";
import {
  PROFILE_FROM_SIBLING,
  applySiblingSnapshot,
  listOwnSnapshots,
} from "@/infrastructure/profile/profileRows";
import type { OutboxRow } from "@/infrastructure/sync/types";
import { RpcError } from "@/infrastructure/sync/types";
import { holdsProfile, peerDisplayName, verifiedHandle } from "@/shared/formatters/userDisplay";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import {
  contentOf,
  fakeSealer,
  fullKeyOf,
  makeOwner,
  publishAs,
  type PublishedProfile,
} from "../helpers/profileFixture";

const self = makeOwner("self-acct", 3, 4);
const SELF = self.userId;
const marta = makeOwner("marta");

beforeAll(() => {
  runRngHealthCheck();
  for (const m of ["log", "info", "warn", "error", "debug"] as const) {
    jest.spyOn(console, m).mockImplementation(() => undefined);
  }
});

// ---------------------------------------------------------------------------------------------
// the server: one keyring row with its compare-and-set, the account's own profile unpublished
// ---------------------------------------------------------------------------------------------

function makeServer() {
  const s = {
    keyring: null as null | { epoch: number; version: number; suite: number; ciphertext: string },
    invoke: async (op: string, payload: Record<string, unknown>): Promise<unknown> => {
      if (op === "keyring.fetch") {
        if (!s.keyring) return { status: "none" };
        const { epoch, version, suite } = s.keyring;
        if (payload.have_version === version)
          return { status: "up_to_date", epoch, version, suite };
        return { status: "ok", ...s.keyring };
      }
      if (op === "keyring.publish") {
        const current = s.keyring?.version ?? 0;
        if (payload.expected_version !== current) {
          throw new RpcError({
            code: "CONFLICT",
            message: "keyring_version",
            retryable: false,
            details: { reason: "keyring_version", current_version: current, current_epoch: 1 },
          });
        }
        s.keyring = {
          epoch: payload.epoch as number,
          version: current + 1,
          suite: payload.suite as number,
          ciphertext: payload.ciphertext as string,
        };
        return { version: current + 1 };
      }
      if (op === "profile.fetch") {
        const ids = payload.user_ids as string[];
        return { profiles: ids.map(id => ({ user_id: id, status: "not_published" })) };
      }
      throw new Error(`unscripted ${op}`);
    },
  };
  return s;
}

/** What the server's keyring holds, opened with this account's root. */
const serverKeyring = (server: ReturnType<typeof makeServer>) =>
  openKeyring({
    root: self.root,
    userId: SELF,
    epoch: server.keyring!.epoch,
    version: server.keyring!.version,
    suite: server.keyring!.suite,
    ciphertext: fromBase64(server.keyring!.ciphertext),
  });

// ---------------------------------------------------------------------------------------------
// a device of this account
// ---------------------------------------------------------------------------------------------

interface Device {
  f: LocalDbFixture;
  keys: ProfileKeyRepository;
  sync: ProfileSync;
  keyring: ProfileKeyring;
  /** What Marta's door answers this device: her published profile, or no door at all. */
  door: { profile: PublishedProfile | null };
  unreadable: boolean[];
  jobs: Promise<void>[];
  row: (id?: string) => Record<string, unknown>;
  keyringRows: () => OutboxRow[];
}

const devices: Device[] = [];
afterEach(async () => {
  for (const d of devices.splice(0)) await d.f.close();
});

async function device(server: ReturnType<typeof makeServer>): Promise<Device> {
  const f = await makeLocalDb();
  const keys = new ProfileKeyRepository(f.db as never, fakeSealer);
  const outbox = new OutboxRepository(f.db as never, SELF);
  await f.db.runInTransaction(tx =>
    keys.saveOwn({ userId: SELF, epoch: 1, root: self.root, version: 0, dirty: false }, tx),
  );
  const jobs: Promise<void>[] = [];
  const unreadable: boolean[] = [];
  const door: Device["door"] = { profile: null };
  const run = (_l: string, work: () => Promise<void>, onFailure: (e: unknown) => void) => {
    jobs.push(work().catch(onFailure));
  };
  // eslint-disable-next-line prefer-const
  let keyring: ProfileKeyring;
  const sync = new ProfileSync({
    selfUserId: () => SELF,
    acts: () => true,
    rpc: server as never,
    // Marta is a contact: her profile is read through her door, nowhere else.
    readRelationsOf: relationsBy(() => "delivery"),
    doorProfiles: {
      read: async () =>
        door.profile
          ? ({
              kind: "read",
              profile: { user_id: marta.userId, status: "ok", ...door.profile },
            } as never)
          : { kind: "no-door" },
    },
    db: f.db,
    keys,
    signerKey: async (userId, deviceId) =>
      userId === marta.userId && deviceId === marta.deviceId ? marta.device.publicKey : null,
    carriedFields: async () => [],
    queueKeyring: async tx => {
      await keyring.queuePublish(tx);
    },
    run,
    isRunning: () => true,
  });
  keyring = new ProfileKeyring({
    selfUserId: () => SELF,
    acts: () => true,
    rpc: server as never,
    db: f.db,
    keys,
    outbox,
    profileSync: sync,
    snapshots: {
      listLocal: tx => listOwnSnapshots(tx, SELF),
      apply: (tx, snaps) => sync.applySnapshots(tx, snaps),
    },
    setUnreadable: async (_u, on) => void unreadable.push(on),
    keyringNone: async () => undefined,
    run,
    isRunning: () => true,
  });
  sync.start();
  const d: Device = {
    f,
    keys,
    sync,
    keyring,
    door,
    unreadable,
    jobs,
    row: (id = marta.userId) =>
      (f.raw.prepare(`SELECT * FROM users WHERE user_id = ?`).get(id) ?? {}) as Record<
        string,
        unknown
      >,
    keyringRows: () =>
      f.raw
        .prepare(`SELECT * FROM outbox WHERE op = ? AND status = 'PENDING' ORDER BY rowid`)
        .all(KEYRING_PUBLISH_OP) as unknown as OutboxRow[],
  };
  devices.push(d);
  return d;
}

const settle = async (d: Device) => {
  for (let i = 0; i < 10 && d.jobs.length > 0; i++) await Promise.all(d.jobs.splice(0));
};

/** Marta granted this device her full key (as a grant lands). */
const granted = (d: Device, epoch = 2) =>
  d.f.db.runInTransaction(async tx => {
    await d.keys.storeInbound(
      { ownerUserId: marta.userId, tier: PROFILE_TIER_FULL, epoch, key: fullKeyOf(marta, epoch) },
      "t",
      tx,
    );
  });

/** The device reads Marta's profile (a profile screen opened) and lets everything settle. */
const readMarta = async (d: Device) => {
  d.sync.request([marta.userId], "profile-screen");
  await settle(d);
};

/** Send every waiting keyring row, as the flusher would. */
const flushKeyring = async (d: Device) => {
  for (const r of d.keyringRows()) {
    d.f.raw.prepare(`UPDATE outbox SET status = 'INFLIGHT' WHERE outbox_id = ?`).run(r.outbox_id);
    await d.keyring.publish({ ...r, idempotency_key: r.idempotency_key ?? r.outbox_id });
    d.f.raw.prepare(`UPDATE outbox SET status = 'SYNCED' WHERE outbox_id = ?`).run(r.outbox_id);
  }
};

const v5 = publishAs(marta, contentOf({ displayName: "Marta K", username: "Marta" }), 2, 5);
const v6 = publishAs(marta, contentOf({ displayName: "Marta New", username: "Marta" }), 2, 6);

/** The primary: read Marta live at v5 (her handle verified), and published the keyring. */
async function primaryThatReadMarta(server: ReturnType<typeof makeServer>): Promise<Device> {
  const primary = await device(server);
  await granted(primary);
  primary.door.profile = v5;
  await readMarta(primary);
  // `verifyHandle` confirmed her username on this device.
  primary.f.raw
    .prepare(`UPDATE users SET handle_verified_for = username WHERE user_id = ?`)
    .run(marta.userId);
  await flushKeyring(primary);
  return primary;
}

// ---------------------------------------------------------------------------------------------

describe("a new own device draws a contact's last name when no door is open", () => {
  it("the root arrives, the keyring brings the key AND the name the primary read; the closed door changes nothing", async () => {
    const server = makeServer();
    const primary = await primaryThatReadMarta(server);
    expect(primary.row().profile_version).toBe(5);
    expect(serverKeyring(server).snapshots.map(s => [s.ownerUserId, s.version])).toEqual([
      [marta.userId, 5],
    ]);

    // Marta did Forget on her only phone: no door of hers is open to anyone.
    const fresh = await device(server);
    fresh.keyring.request("root-arrived");
    await settle(fresh);

    // MUTATION (ProfileKeyring.mergeRemote: snapshots not applied): display_name null, "User" drawn.
    const r = fresh.row();
    expect(r).toMatchObject({
      display_name: "Marta K",
      username: "Marta",
      handle_verified_for: "Marta",
      profile_state: PROFILE_FROM_SIBLING,
      profile_snapshot_version: 5,
      profile_version: null,
      bio: null,
    });
    expect(peerDisplayName(r as never)).toBe("Marta K");
    expect(verifiedHandle(r as never)).toBe("@Marta");
    // A sibling's word is a name, never a profile whose flags a screen acts on.
    expect(holdsProfile(r as never)).toBe(false);

    // The pass that tries her door finds none: the name stays, and nothing renames its state.
    await readMarta(fresh);
    expect(fresh.row()).toMatchObject({
      display_name: "Marta K",
      profile_state: PROFILE_FROM_SIBLING,
    });
  });

  it("a live read later replaces the snapshot, and a NEWER version is handed back to the siblings", async () => {
    const server = makeServer();
    await primaryThatReadMarta(server);
    const fresh = await device(server);
    fresh.keyring.request("root-arrived");
    await settle(fresh);
    expect(fresh.keyringRows()).toHaveLength(0);

    // Her door opens again, at a version no device of the account has read.
    fresh.door.profile = v6;
    await readMarta(fresh);
    const r = fresh.row();
    expect(r).toMatchObject({
      display_name: "Marta New",
      profile_version: 6,
      profile_state: null,
      profile_snapshot_version: null,
    });
    expect(holdsProfile(r as never)).toBe(true);
    // MUTATION (ProfileSync: queueKeyring not called): no row, and the primary keeps "Marta K".
    expect(fresh.keyringRows()).toHaveLength(1);
    await flushKeyring(fresh);
    expect(serverKeyring(server).snapshots.map(s => [s.displayName, s.version])).toEqual([
      ["Marta New", 6],
    ]);
  });

  it("a live read of the SAME version as the snapshot clears it and owes the siblings nothing", async () => {
    const server = makeServer();
    await primaryThatReadMarta(server);
    const fresh = await device(server);
    fresh.keyring.request("root-arrived");
    await settle(fresh);
    fresh.door.profile = v5;
    await readMarta(fresh);
    expect(fresh.row()).toMatchObject({ profile_version: 5, profile_snapshot_version: null });
    expect(fresh.keyringRows()).toHaveLength(0);
  });
});

describe("a newer version wins, whichever kind holds it", () => {
  it("an older snapshot never overwrites a newer read; the device holding the newer one publishes it; the older reader takes it", async () => {
    const server = makeServer();
    const primary = await primaryThatReadMarta(server); // keyring: Marta v5

    const other = await device(server);
    await granted(other);
    other.door.profile = v6;
    await readMarta(other);
    // Its own read row was queued; take it away to see what the PULL alone decides.
    other.f.raw.prepare(`DELETE FROM outbox`).run();
    other.keyring.request("event");
    await settle(other);

    // MUTATION (mergeSnapshots: `r.version !== l.version`): "Marta K" over v6.
    expect(other.row()).toMatchObject({
      display_name: "Marta New",
      profile_version: 6,
      profile_state: null,
    });
    // The server holds an older version than this device read: the keyring is owed.
    expect(other.keyringRows()).toHaveLength(1);
    await flushKeyring(other);
    expect(serverKeyring(server).snapshots[0].version).toBe(6);

    // The primary read v5 itself, in full; the sibling's v6 is newer: the drawn name moves, the
    // profile it read stays held.
    const before = primary.row();
    primary.keyring.request("event");
    await settle(primary);
    // MUTATION (live columns cleared): profile_version null, tier null, state
    //   profile-from-sibling — the contact is no longer held, its flags unread, for good.
    expect(primary.row()).toMatchObject({
      display_name: "Marta New",
      profile_version: 5,
      profile_tier: before.profile_tier,
      profile_digest: before.profile_digest,
      profile_epoch: before.profile_epoch,
      bio: before.bio,
      screenshot_block_enabled: before.screenshot_block_enabled,
      ghost_trail_enabled: before.ghost_trail_enabled,
      profile_snapshot_version: 6,
      profile_state: null,
    });
    expect(holdsProfile(primary.row() as never)).toBe(true);
    // What it hands its siblings is the newest it draws: v6, never back to v5.
    expect(
      (await primary.f.db.runInTransaction(tx => listOwnSnapshots(tx, SELF))).map(x => [
        x.displayName,
        x.version,
      ]),
    ).toEqual([["Marta New", 6]]);
    // The server's v5 blob read again (the door's) changes nothing drawn: the newer word stays.
    primary.door.profile = v5;
    await readMarta(primary);
    expect(primary.row()).toMatchObject({ display_name: "Marta New", profile_version: 5 });
    // A live read of v6 takes the drawn fields as its own and clears the snapshot.
    primary.door.profile = v6;
    await readMarta(primary);
    expect(primary.row()).toMatchObject({
      display_name: "Marta New",
      profile_version: 6,
      profile_snapshot_version: null,
      profile_state: null,
    });
  });

  it("a snapshot over a row with no live profile is the row's profile, by name", async () => {
    const server = makeServer();
    const d = await device(server);
    await granted(d);
    // A stub row: no profile read here.
    d.f.raw
      .prepare(
        `INSERT INTO users (user_id, is_active, status, created_at, updated_at)
         VALUES (?, 1, 'OFFLINE', 'now', 'now')`,
      )
      .run(marta.userId);
    expect(
      await d.f.db.runInTransaction(tx =>
        applySiblingSnapshot(tx, {
          ownerUserId: marta.userId,
          version: 3,
          readMinute: 1,
          displayName: "Marta S",
          username: "",
          avatar: { kind: AVATAR_NONE },
        }),
      ),
    ).toEqual({ kind: "applied" });
    // MUTATION (only the drawn fields, whatever the row): no state, and the row reads as no
    //   profile at all while drawing a name.
    expect(d.row()).toMatchObject({
      display_name: "Marta S",
      profile_version: null,
      profile_snapshot_version: 3,
      profile_state: PROFILE_FROM_SIBLING,
    });
    expect(holdsProfile(d.row() as never)).toBe(false);
  });

  it("the writer itself: a snapshot below or equal to what the row holds writes no name", async () => {
    const server = makeServer();
    const d = await device(server);
    await granted(d);
    d.door.profile = v6;
    await readMarta(d);
    const snap = (version: number, displayName: string): ProfileSnapshot => ({
      ownerUserId: marta.userId,
      version,
      readMinute: 99_999_999,
      displayName,
      username: "",
      avatar: { kind: AVATAR_NONE },
    });
    const apply = (s: ProfileSnapshot) =>
      d.f.db.runInTransaction(tx => applySiblingSnapshot(tx, s));
    expect(await apply(snap(4, "Old"))).toEqual({ kind: "kept-newer" });
    // The same version read later moves only the read time (the keyring's order).
    expect(await apply(snap(6, "Other"))).toEqual({ kind: "read-later" });
    expect(d.row()).toMatchObject({ display_name: "Marta New", profile_read_min: 99_999_999 });
    expect(await apply(snap(7, "Newer"))).toEqual({ kind: "applied" });
    // A live profile is held: the name moves, the live state stays.
    expect(d.row()).toMatchObject({
      display_name: "Newer",
      profile_version: 6,
      profile_snapshot_version: 7,
      profile_state: null,
    });
  });

  it("the pure merge: higher version wins, an equal version only moves the read time", () => {
    const keys: InboundProfileKey[] = ["a", "b"].map(o => ({
      ownerUserId: o,
      tier: PROFILE_TIER_FULL,
      epoch: 1,
      key: new Uint8Array(32),
    }));
    const s = (o: string, version: number, readMinute = 1): ProfileSnapshot => ({
      ownerUserId: o,
      version,
      readMinute,
      displayName: `${o}${version}`,
      username: "",
      avatar: { kind: AVATAR_NONE },
    });
    const m = mergeSnapshots({
      userId: SELF,
      epoch: 1,
      version: 2,
      keys,
      local: [s("a", 5), s("b", 3)],
      remote: [s("a", 4), s("b", 3, 9)],
    });
    expect(m.fromRemote.map(x => [x.ownerUserId, x.version, x.readMinute])).toEqual([["b", 3, 9]]);
    expect(m.remoteBehind).toBe(true); // a@5 is not on the server
    expect(
      mergeSnapshots({
        userId: SELF,
        epoch: 1,
        version: 2,
        keys,
        local: [s("a", 4)],
        remote: [s("a", 4)],
      }).remoteBehind,
    ).toBe(false);
  });
});

describe("A row the keyring would not seal is left out, never a failed publish", () => {
  it("a name over the bound and a username that is not one are left out; the rest are listed and sealed", async () => {
    const server = makeServer();
    const d = await device(server);
    await granted(d);
    d.door.profile = v5;
    await readMarta(d);
    const insert = d.f.raw.prepare(
      `INSERT INTO users (user_id, username, display_name, handle_verified_for, is_active, status,
         created_at, updated_at, profile_version, profile_read_min)
       VALUES (?, ?, ?, ?, 1, 'OFFLINE', 'now', 'now', 2, 1)`,
    );
    insert.run("user-long-name", null, "x".repeat(33), null);
    insert.run("user-bad-handle", "not a handle!", "Fine", "not a handle!");
    const list = await d.f.db.runInTransaction(tx => listOwnSnapshots(tx, SELF));
    // MUTATION (only the avatar checked): both are listed, and `sealKeyring` throws below.
    expect(list.map(x => x.ownerUserId)).toEqual([marta.userId]);
    expect(() =>
      sealKeyring({
        root: ROOT,
        userId: SELF,
        epoch: 1,
        version: 1,
        entries: [],
        snapshots: list,
      }),
    ).not.toThrow();
  });
});

describe("the handle rides only when it was verified", () => {
  it("listOwnSnapshots carries the username only while handle_verified_for equals it", async () => {
    const server = makeServer();
    const d = await device(server);
    await granted(d);
    d.door.profile = v5;
    await readMarta(d);
    const list = () => d.f.db.runInTransaction(tx => listOwnSnapshots(tx, SELF));
    expect((await list())[0]).toMatchObject({ displayName: "Marta K", username: "", version: 5 });
    d.f.raw
      .prepare(`UPDATE users SET handle_verified_for = username WHERE user_id = ?`)
      .run(marta.userId);
    expect((await list())[0].username).toBe("Marta");
  });
});

// ---------------------------------------------------------------------------------------------
// the format and the bounds
// ---------------------------------------------------------------------------------------------

const ROOT = new Uint8Array(32).fill(7);
const USER = "user-marta";

/** A box sealed under the right key whose plaintext is whatever the fields say. */
function forge(fields: Array<string | number | Uint8Array>, version = 3, epoch = 2) {
  const nonce = new Uint8Array(24).fill(5);
  const box = nacl.secretbox(
    padPlaintext(canonicalBytes(fields), "content"),
    nonce,
    deriveKeyringKey(ROOT, USER, epoch),
  );
  const ciphertext = new Uint8Array(24 + box.length);
  ciphertext.set(nonce, 0);
  ciphertext.set(box, 24);
  return { suite: 1, ciphertext, version, epoch };
}
const openForged = (k: ReturnType<typeof forge>) => openKeyring({ root: ROOT, userId: USER, ...k });

describe("the format is the label, and another one is refused by name", () => {
  it("format 3 (a newer build's) is KeyringFormatError with the format; format 1 opens as keys", () => {
    const formatOf = (label: string) => {
      try {
        openForged(forge([label, 1, USER, 2, 3, 0]));
      } catch (e) {
        if (e instanceof KeyringFormatError) return [e.reason, e.format];
        throw e;
      }
      return "opened";
    };
    // MUTATION (no FORMAT_LABEL test): "keyring-malformed", and a newer one is overwritten.
    expect(formatOf("anchat-profile-keyring-v3")).toEqual(["keyring-format-unknown", 3]);
    // Format 1 is a strict prefix of format 2: its keys, and nothing after them.
    const k = new Uint8Array(32).fill(9);
    // MUTATION (format 1 refused): "keyring-format-unknown", and its keys are written over.
    expect(
      openForged(forge(["anchat-profile-keyring-v1", 1, USER, 2, 3, 1, "o-1", 2, 4, k])),
    ).toEqual({
      entries: [{ ownerUserId: "o-1", tier: 2, epoch: 4, key: k }],
      snapshots: [],
      format: 1,
    });
    // A format-1 keyring with frames after its keys is not one.
    // MUTATION (`<` for format 1): a trailing snapshot section is read past, unchecked.
    expect(() =>
      openForged(forge(["anchat-profile-keyring-v1", 1, USER, 2, 3, 1, "o-1", 2, 4, k, 0])),
    ).toThrow(KeyringError);
    expect(LABEL_PROFILE_KEYRING).toBe(`anchat-profile-keyring-v${KEYRING_FORMAT}`);
    // Something that is not a keyring at all stays malformed.
    expect(() => openForged(forge(["anchat-something-else", 1, USER, 2, 3, 0, 0]))).toThrow(
      KeyringError,
    );
  });

  it("a NEWER format on the server is never written over by this build; an unknown OLDER one is", async () => {
    for (const [label, overwritten] of [
      ["anchat-profile-keyring-v3", false],
      // No build sealed it; any format below this build's but format 1 is unreadable.
      ["anchat-profile-keyring-v0", true],
    ] as const) {
      const server = makeServer();
      const d = await device(server);
      await granted(d);
      const nonce = new Uint8Array(24).fill(5);
      const box = nacl.secretbox(
        padPlaintext(canonicalBytes([label, 1, SELF, 1, 1, 0, 0]), "content"),
        nonce,
        deriveKeyringKey(self.root, SELF, 1),
      );
      const ct = new Uint8Array(24 + box.length);
      ct.set(nonce, 0);
      ct.set(box, 24);
      server.keyring = { epoch: 1, version: 1, suite: 1, ciphertext: toBase64(ct) };
      d.f.raw.prepare(`DELETE FROM outbox`).run();
      d.keyring.request("event");
      await settle(d);
      // MUTATION (ProfileKeyring.pull: a newer format handled as unreadable): v3 is overwritten.
      expect([d.unreadable.includes(true), d.keyringRows().length > 0]).toEqual([
        overwritten,
        overwritten,
      ]);
    }
  });

  it("a format-1 keyring (an older build's) is merged into this device's keys, never written over", async () => {
    const server = makeServer();
    // A NEW device: it holds Marta's key, and nothing else.
    const d = await device(server);
    await granted(d);
    // The older build's keyring holds a key this device lacks (the other phone is gone).
    const only = { ownerUserId: "user-only-there", tier: PROFILE_TIER_FULL, epoch: 3 };
    const onlyKey = new Uint8Array(32).fill(0x33);
    const nonce = new Uint8Array(24).fill(5);
    const box = nacl.secretbox(
      padPlaintext(
        canonicalBytes([
          "anchat-profile-keyring-v1",
          1,
          SELF,
          1,
          4,
          1,
          only.ownerUserId,
          only.tier,
          only.epoch,
          onlyKey,
        ]),
        "content",
      ),
      nonce,
      deriveKeyringKey(self.root, SELF, 1),
    );
    const ct = new Uint8Array(24 + box.length);
    ct.set(nonce, 0);
    ct.set(box, 24);
    server.keyring = { epoch: 1, version: 4, suite: 1, ciphertext: toBase64(ct) };
    d.f.raw.prepare(`DELETE FROM outbox`).run();
    d.keyring.request("event");
    await settle(d);
    // Read, not unreadable: its key is stored here.
    // MUTATION (format 1 unreadable): the key is not stored, and this device's own few keys are
    //   sealed over it.
    expect(d.unreadable).not.toContain(true);
    const held = await d.f.db.runInTransaction(tx => d.keys.listInbound(tx));
    expect(held.map(k => k.ownerUserId).sort()).toEqual([marta.userId, only.ownerUserId].sort());
    // This device holds Marta's key, which the server's lacks: it republishes, as format 2, the
    // union — the older keyring's key kept.
    await flushKeyring(d);
    const after = serverKeyring(server);
    expect(after.format).toBe(KEYRING_FORMAT);
    expect(after.entries.map(k => k.ownerUserId).sort()).toEqual(
      [marta.userId, only.ownerUserId].sort(),
    );
    expect(after.entries.find(k => k.ownerUserId === only.ownerUserId)?.key).toEqual(onlyKey);
  });
});

describe("the bounds — every key always, snapshots in the room left, in one order", () => {
  const worstSnapshot = (i: number): ProfileSnapshot => ({
    ownerUserId: `${String(i).padStart(8, "0")}-aaaa-bbbb-cccc-dddddddddddd`,
    version: Number.MAX_SAFE_INTEGER,
    readMinute: 99_999_999,
    displayName: "𝔐".repeat(32), // 4 UTF-8 bytes each
    username: `M${"a".repeat(31)}`,
    avatar: { kind: AVATAR_OWN_UPLOAD, ref: "r".repeat(256), key: new Uint8Array(32) },
  });
  const key = (i: number): InboundProfileKey => ({
    ownerUserId: `${String(i).padStart(8, "0")}-aaaa-bbbb-cccc-dddddddddddd`,
    tier: PROFILE_TIER_FULL,
    epoch: 0xffffffff,
    key: new Uint8Array(32).fill(i % 251),
  });

  it("the plaintext bound is the largest whose Padmé class fits the server's base64 bound", () => {
    const b64 = (framed: number) => Math.ceil((padmeLength(framed + 4) + 24 + 16) / 3) * 4;
    expect(b64(MAX_KEYRING_PLAINTEXT_BYTES)).toBeLessThan(MAX_KEYRING_BASE64);
    expect(b64(MAX_KEYRING_PLAINTEXT_BYTES + 1)).toBeGreaterThan(MAX_KEYRING_BASE64);
  });

  it("a snapshot is at most 541 framed bytes, and a typical one under 200", () => {
    expect(snapshotFramedBytes(worstSnapshot(1))).toBe(541);
    const typical: ProfileSnapshot = {
      ownerUserId: "8f2c1b9e-7a3d-4e5f-9b1c-2d3e4f5a6b7c",
      version: 12,
      readMinute: 29_500_000,
      displayName: "Marta Kowalska",
      username: "marta_k",
      avatar: { kind: AVATAR_OWN_UPLOAD, ref: "b".repeat(59), key: new Uint8Array(32) },
    };
    expect(snapshotFramedBytes(typical)).toBeLessThan(200);
  });

  it("8000 keys at their worst and a worst snapshot for each: every key sealed, the snapshots that fit, the rest counted, under the bound", () => {
    const keys = Array.from({ length: MAX_KEYRING_ENTRIES }, (_, i) => key(i));
    const snaps = Array.from({ length: MAX_KEYRING_ENTRIES }, (_, i) => ({
      ...worstSnapshot(i),
      readMinute: i, // the most recently read is the highest index
    }));
    const sealed = sealKeyring({
      root: ROOT,
      userId: USER,
      epoch: 2,
      version: 3,
      entries: keys,
      snapshots: snaps,
    });
    expect(Math.ceil(sealed.ciphertext.length / 3) * 4).toBeLessThan(MAX_KEYRING_BASE64);
    const opened = openKeyring({ root: ROOT, userId: USER, epoch: 2, version: 3, ...sealed });
    expect(opened.entries).toHaveLength(MAX_KEYRING_ENTRIES);
    expect(opened.snapshots.length + sealed.snapshotsLeftOut).toBe(MAX_KEYRING_ENTRIES);
    // ~530 worst snapshots fit beside 8000 worst keys; the kept ones are the most recently read.
    expect(opened.snapshots.length).toBeGreaterThan(500);
    expect(opened.snapshots[0].readMinute).toBe(MAX_KEYRING_ENTRIES - 1);
    expect(Math.min(...opened.snapshots.map(s => s.readMinute))).toBe(
      MAX_KEYRING_ENTRIES - opened.snapshots.length,
    );
  });

  it("a snapshot of an owner the keyring holds no key for is never sealed, and refused when read", () => {
    const sealed = sealKeyring({
      root: ROOT,
      userId: USER,
      epoch: 2,
      version: 3,
      entries: [key(1)],
      snapshots: [worstSnapshot(1), worstSnapshot(2)],
    });
    const opened = openKeyring({ root: ROOT, userId: USER, epoch: 2, version: 3, ...sealed });
    expect(opened.snapshots.map(s => s.ownerUserId)).toEqual([key(1).ownerUserId]);
    const k = key(1);
    const s = worstSnapshot(2);
    expect(() =>
      openForged(
        forge([
          LABEL_PROFILE_KEYRING,
          1,
          USER,
          2,
          3,
          1,
          k.ownerUserId,
          k.tier,
          k.epoch,
          k.key,
          1,
          s.ownerUserId,
          1,
          1,
          "x",
          "",
          0,
          "",
          new Uint8Array(0),
        ]),
      ),
    ).toThrow(/snapshot of an owner with no key/);
  });
});
