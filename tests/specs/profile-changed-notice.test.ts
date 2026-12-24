/**
 * A contact renamed itself and the other phone never showed it.
 *
 * Previously every edit was broadcast on `users/global`, in the clear, to every
 * signed-in user — the leak the encrypted profile closed. The pull that replaced it
 * ran on triggers (a profile screen, a conversation or the foreground after 24 hours,
 * a grant stored, the owner's own sibling), and none of them is "the contact edited".
 * Now an ordinary publish, once the server took it, mails `profile.changed` to every
 * device this one granted the epoch to, sealed at send with the version held then;
 * the receiver fetches at once when it is behind.
 *
 * Real SQLite, the real ProfilePublisher, ProfileDistribution, OutboxRepository and
 * device-mail drain, a real ProfileSync for the read; the pairwise crypto and the
 * network are recorders. MUTATION lines say what breaks each.
 */
jest.mock("@react-native-async-storage/async-storage", () => ({}));
jest.mock("@/infrastructure/CompositionRoot", () => ({ getLocalFirstInfra: () => ({}) }));

import { relationsBy } from "../helpers/profileFixture";
import { toBase64 } from "@/data/crypto/utils/encoding";
import {
  controlPayloadCapacity,
  openLabelled,
  sealLabelled,
} from "@/data/crypto/v2/boundPlaintext";
import {
  LABEL_PROFILE_CHANGED,
  MAIL_KIND_PROFILE_CHANGED,
  ProfileGrantError,
  decodeProfileChanged,
  encodeProfileChanged,
  type ProfileChanged,
} from "@/data/crypto/v2/profileGrant";
import { PROFILE_TIER_CARD, PROFILE_TIER_FULL } from "@/data/crypto/v2/profileKeys";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { ProfilePublisher } from "@/infrastructure/profile/ProfilePublisher";
import { ProfileSync } from "@/infrastructure/profile/ProfileSync";
import { readAudience } from "@/infrastructure/profile/profileAudience";
import {
  prepareProfileMail,
  type PrepareProfileMailDeps,
} from "@/infrastructure/profile/profileMail";
import { drainDeviceMail } from "@/infrastructure/sync/deviceMail";
import { HeldWrapKey } from "@/data/crypto/v2/secretStore";
import type { OutboxRow } from "@/infrastructure/sync/types";
import {
  SELF,
  SELF_DEVICE,
  block,
  conversation,
  makeHarness,
  member,
  type Harness,
} from "../helpers/profileDistributionHarness";
import { deviceKeys } from "../helpers/profileFixture";

beforeAll(() => {
  runRngHealthCheck();
  for (const m of ["log", "info", "warn", "error", "debug"] as const) {
    jest.spyOn(console, m).mockImplementation(() => undefined);
  }
});

const BOB = "bob";
const CAROL = "carol";
const SIGNER = deviceKeys(3);

let h: Harness;
beforeEach(async () => {
  h = await makeHarness();
});
afterEach(() => h.db.close());

// -----------------------------------------------------------------------------
// the owner's phone
// -----------------------------------------------------------------------------

/** The server's copy of this account's profile, as profile-publish keeps it. */
function profileServer() {
  let stored: { epoch: number; version: number; full_blob: string; card_blob: string } | null =
    null;
  return {
    invoke: async (op: string, payload: Record<string, unknown>) => {
      if (op === "profile.fetch") {
        return {
          profiles: [
            stored
              ? { user_id: SELF, status: "ok", ...stored }
              : { user_id: SELF, status: "not_published" },
          ],
        };
      }
      if (op === "profile.publish") {
        const version = (stored?.version ?? 0) + 1;
        stored = {
          epoch: payload.epoch as number,
          version,
          full_blob: payload.full_blob as string,
          card_blob: payload.card_blob as string,
        };
        return { version };
      }
      throw new Error(`unscripted ${op}`);
    },
  };
}

function publisherOn(server: ReturnType<typeof profileServer>) {
  h.db.raw
    .prepare(
      `INSERT INTO users (user_id, username, display_name, is_active, status, created_at, updated_at)
       VALUES (?, 'Me', 'Me', 1, 'OFFLINE', 't', 't')`,
    )
    .run(SELF);
  const publisher = new ProfilePublisher({
    rpc: server as never,
    db: h.db as never,
    outbox: { updatePayload: async () => 1, unsettledOrParkedPayloads: async () => [] },
    keys: h.keys,
    keyring: {
      sealForRotation: async () => ({ expected_version: 0, suite: 1, ciphertext: "AAAA" }),
    },
    escrow: { sealFor: async () => ({ kind: "no-recovery-key" }) },
    rosterVersion: async () => 1,
    refreshOwnRoster: async () => undefined,
    requestRecordsPull: () => undefined,
    signerKey: async (_u, deviceId) => (deviceId === SELF_DEVICE ? SIGNER.publicKey : null),
    deviceId: async () => SELF_DEVICE,
    ownerKeyMissing: async () => "waiting",
    signer: async () => ({ deviceId: SELF_DEVICE, secretKey: SIGNER.secretKey }),
    // What CompositionRoot wires: the distribution queues the notices in the landing's tx.
    queueChangeNotices: (tx, e, unasked) => h.dist.queueChangeNotices(tx, e, unasked),
    changeNoticeTargets: userId => h.dist.changeNoticeTargets(userId),
    regrantNewEpoch: (tx, e) => h.dist.regrantNewEpoch(tx, e),
  });
  let n = 0;
  const publish = (rotate = false) =>
    publisher.publish({
      outbox_id: `ob-${++n}`,
      op: "profile.publish",
      idempotency_key: `${SELF}:profile:${n}`,
      payload: JSON.stringify({
        user_id: SELF,
        fields: ["display_name"],
        rotate,
        rotate_from: rotate ? 1 : null,
      }),
    } as unknown as OutboxRow);
  return { publish };
}

const notices = () => h.mail().filter(m => m.kind === MAIL_KIND_PROFILE_CHANGED);
const noticeDevices = () => notices().map(m => [m.recipientUserId, m.recipientDeviceId]);
/** The change notices queued as deposits, through a contact's door. */
const changedDeposits = () =>
  h
    .deposits()
    .filter(d => d.type === MAIL_KIND_PROFILE_CHANGED)
    .map(d => [d.recipientUserId, d.recipientDeviceId])
    .sort();

/** An accepted DM with Bob (two devices) and a private group with Carol, each granted. */
async function holders(): Promise<void> {
  await h.giveRoot(1);
  conversation(h, "dm-bob", "DIRECT", SELF);
  member(h, "dm-bob", SELF);
  member(h, "dm-bob", BOB);
  conversation(h, "g", "GROUP", SELF);
  member(h, "g", SELF);
  member(h, "g", CAROL);
  h.setDevices(BOB, ["bob-1", "bob-2"]);
  h.setDevices(CAROL, ["carol-1"]);
  // The DM's grants go by themselves, the group's on this side's act (opening it).
  await h.dist.reconcile([{ automatic: true }, { automatic: false, conversationId: "g" }]);
  expect((await h.keys.listGrantedOut(1)).map(g => g.recipientDeviceId).sort()).toEqual([
    "bob-1",
    "bob-2",
    "carol-1",
  ]);
}

describe("the owner's publish queues one notice per device that holds the epoch", () => {
  it("a publish the server took queues `profile.changed` to each granted device, naming the epoch only", async () => {
    // MUTATION: `queueChangeNotices` not called from the landing — no notice, the rename is never seen.
    await holders();
    const { publish } = publisherOn(profileServer());
    await publish();
    expect(noticeDevices().sort()).toEqual([
      [BOB, "bob-1"],
      [BOB, "bob-2"],
      [CAROL, "carol-1"],
    ]);
    // The row says what it is owed and nothing else: no version (read at send), no key.
    expect(notices().map(m => m.profile)).toEqual([{ epoch: 1 }, { epoch: 1 }, { epoch: 1 }]);
  });

  it("while incognito only friends are told, through their doors, and the flag is read through the landing's transaction", async () => {
    // By design: Ghost Trail still tells FRIENDS the profile moved — by deposit, through the
    // contact's door. Device mail carries none: the server refuses every one while incognito.
    // MUTATION: the friend filter dropped — the group co-member (carol) is told by a ghost.
    // MUTATION: the old early return back — bob, a friend, keeps the old name until he reads.
    await holders();
    h.relations.set(BOB, "delivery");
    h.relations.set(CAROL, "delivery");
    h.incognito.value = true;
    h.incognitoReads.length = 0;
    const { publish } = publisherOn(profileServer());
    await publish();
    expect(noticeDevices()).toEqual([]);
    expect(changedDeposits()).toEqual([
      [BOB, "bob-1"],
      [BOB, "bob-2"],
    ]);
    expect(h.incognitoReads.length).toBeGreaterThan(0);
    // MUTATION: `isIncognito(userId)` without the tx — on a device, a 30 s hang of the write lane.
    // (The read before the landing — who the presence rule mails unasked, A2b — is outside any
    // transaction and needs none; the one inside the landing is handed its `tx`.)
    expect(h.incognitoReads.some(r => r.withTx)).toBe(true);
    expect(h.dbCallsInsideTx).toEqual([]);
  });

  it("while incognito, the admins of a group this account asked to join are sent no device mail", async () => {
    // The admins are on the account plane: a change notice to them is device mail, which the
    // server refuses for good while the requester is incognito. None is queued; a friend reached
    // through a door is still told by deposit.
    await holders();
    const ADMIN = "admin";
    conversation(h, "pub", "GROUP", ADMIN, { isPublic: true });
    member(h, "pub", ADMIN);
    member(h, "pub", "stranger");
    member(h, "pub", SELF, "PENDING");
    h.db.raw
      .prepare(
        `UPDATE conversation_participants SET requested_by = user_id WHERE conversation_id = 'pub' AND user_id = ?`,
      )
      .run(SELF);
    h.setDevices(ADMIN, ["admin-1"]);
    h.setDevices("stranger", ["stranger-1"]);
    await h.db.runInTransaction(tx => h.keys.replaceJoinAdmins("pub", [ADMIN], tx));
    await h.dist.reconcile([{ automatic: true }]);
    expect((await h.keys.listGrantedOut(1)).map(g => g.recipientDeviceId)).toContain("admin-1");
    h.relations.set(BOB, "delivery");
    h.incognito.value = true;
    const { publish } = publisherOn(profileServer());
    await publish();
    // MUTATION: the account plane's incognito check dropped — the admin's notice is queued and
    //   the server refuses it.
    expect(noticeDevices()).toEqual([]);
    expect(changedDeposits()).toEqual([
      [BOB, "bob-1"],
      [BOB, "bob-2"],
    ]);
  });

  it("none for a member who left the audience (before the rotation that follows takes the key back)", async () => {
    // MUTATION: grants_out read without the audience — the departed member is told of every edit.
    await holders();
    h.db.raw
      .prepare(`UPDATE conversation_participants SET left_at = 't' WHERE user_id = ?`)
      .run(CAROL);
    const { publish } = publisherOn(profileServer());
    await publish();
    expect(noticeDevices().sort()).toEqual([
      [BOB, "bob-1"],
      [BOB, "bob-2"],
    ]);
  });

  it("none for a holder with a block between, even where a public group still gives it the card", async () => {
    // MUTATION: `now.blocked` dropped from the check — a blocked account is mailed at each edit.
    await h.giveRoot(1);
    conversation(h, "pub", "GROUP", SELF, { isPublic: true, cryptoModel: "archive" });
    member(h, "pub", SELF);
    member(h, "pub", "dave");
    h.setDevices("dave", ["dave-1"]);
    await h.dist.reconcile([{ automatic: false, conversationId: "pub" }]);
    expect((await h.keys.listGrantedOut(1)).map(g => [g.recipientDeviceId, g.tier])).toEqual([
      ["dave-1", PROFILE_TIER_CARD],
    ]);
    block(h, "dave", SELF);
    const audience = await readAudience(h.db, SELF, ["dave"]);
    expect(audience.get("dave")).toMatchObject({ tier: PROFILE_TIER_CARD, blocked: true });
    const { publish } = publisherOn(profileServer());
    await publish();
    expect(notices()).toEqual([]);
  });

  it("none to this account's own devices: they hear `profile.updated` on the own topic", async () => {
    await holders();
    await h.db.runInTransaction(tx =>
      h.keys.recordGrantedOut(
        { epoch: 1, recipientUserId: SELF, recipientDeviceId: "dev-me-2", tier: PROFILE_TIER_FULL },
        "t",
        tx,
      ),
    );
    const { publish } = publisherOn(profileServer());
    await publish();
    expect(noticeDevices().map(([u]) => u)).not.toContain(SELF);
    expect(notices()).toHaveLength(3);
  });

  it("coalesced while unsent: a second publish adds nothing to a device whose notice is not sealed yet", async () => {
    // MUTATION: no `hasUnsealedDeviceMail` check — one notice per edit per device, all waiting.
    await holders();
    const { publish } = publisherOn(profileServer());
    await publish();
    await publish();
    expect(notices()).toHaveLength(3);
  });

  it("a notice already SEALED (an older version in its envelope) is not the newer one: a new row goes behind it", async () => {
    // MUTATION: the envelope test dropped from the coalescing — the device is told version 1 and
    // never version 2.
    await holders();
    const { publish } = publisherOn(profileServer());
    await publish();
    const sealedRow = h.db.raw
      .prepare(
        `SELECT outbox_id, payload FROM outbox WHERE op = 'device-mail.send'
          AND json_extract(payload, '$.kind') = 'profile.changed'
          AND json_extract(payload, '$.recipient_device_id') = 'bob-1'`,
      )
      .get() as { outbox_id: string; payload: string };
    h.db.raw
      .prepare(`UPDATE outbox SET payload = ? WHERE outbox_id = ?`)
      .run(
        JSON.stringify({ ...JSON.parse(sealedRow.payload), envelope: "AgkJ" }),
        sealedRow.outbox_id,
      );
    await publish();
    expect(noticeDevices().filter(([, d]) => d === "bob-1")).toHaveLength(2);
    expect(notices()).toHaveLength(4);
    // The two notices to bob-1 share one order key: the newer waits for the older (outboxOrder.ts).
    const keys = h.db.raw
      .prepare(
        `SELECT DISTINCT order_key FROM outbox WHERE json_extract(payload, '$.recipient_device_id') = 'bob-1'
          AND json_extract(payload, '$.kind') = 'profile.changed'`,
      )
      .all() as Array<{ order_key: string }>;
    expect(keys).toEqual([{ order_key: "profile-changed:bob-1" }]);
  });

  it("a rotation queues none: its new grants carry the version", async () => {
    // The landing of a rotation owes none (its grants say it); the `!rotated` guard itself is
    // held by profile-publisher.test.ts, where the queueing is a recorder.
    await holders();
    const { publish } = publisherOn(profileServer());
    await publish(); // the first publish never rotates: nothing on the server to protect
    // The first publish's notices went out; the rotation must add none of its own.
    h.db.raw.prepare(`UPDATE outbox SET status = 'SYNCED' WHERE op = 'device-mail.send'`).run();
    const before = notices().length;
    expect(await publish(true)).toMatchObject({ epoch: 2, rotated: true });
    expect(notices()).toHaveLength(before);
  });

  it("the landing reads nothing on the database from inside its transaction", async () => {
    await holders();
    h.dbCallsInsideTx.length = 0;
    const { publish } = publisherOn(profileServer());
    await publish();
    expect(notices()).toHaveLength(3);
    // MUTATION: any repository read in the landing without its `tx` (listGrantedOut, readAudience on db).
    expect(h.dbCallsInsideTx).toEqual([]);
  });
});

// -----------------------------------------------------------------------------
// sealed at send
// -----------------------------------------------------------------------------

describe("sealed at send, with the version held then", () => {
  const audienceEntry = {
    userId: BOB,
    tier: PROFILE_TIER_FULL,
    acceptedDirect: true,
    askedByOwner: false,
    coMember: false,
    blocked: false,
  } as const;
  let sealed: Uint8Array[];
  function deps(over: Partial<PrepareProfileMailDeps> = {}): PrepareProfileMailDeps {
    return {
      selfUserId: SELF,
      selfDeviceId: async () => SELF_DEVICE,
      keys: h.keys,
      audienceOf: async () => audienceEntry,
      pairCode: async () => ({ code: "", seq: 0 }),
      isIncognito: async () => false,
      directCrypto: {
        deviceTarget: (async (u: string, d: string) => ({
          trust: {},
          target: { userId: u, deviceId: d },
        })) as never,
        sealToDevices: (async (input: {
          targets: Array<{ deviceId: string }>;
          plaintext: Uint8Array | ((suite: number) => Uint8Array);
        }) => {
          // Resolved for a suite-1 session: the mail names its own session's suite.
          sealed.push(typeof input.plaintext === "function" ? input.plaintext(1) : input.plaintext);
          return {
            envelopes: new Map(input.targets.map(t => [t.deviceId, new Uint8Array([2, 9])])),
            sessions: [],
            refused: [],
          };
        }) as never,
        commitSessions: (async () => async () => undefined) as never,
      },
      db: h.db,
      deviceNowMs: () => Date.parse("2026-11-03T12:00:00.000Z"),
      ...over,
    };
  }
  const request = (epoch = 1) => ({
    mailId: "m1",
    recipientUserId: BOB,
    recipientDeviceId: "bob-1",
    intent: { kind: MAIL_KIND_PROFILE_CHANGED, epoch } as const,
  });
  beforeEach(() => {
    sealed = [];
  });

  it("the version sealed is the one this device holds NOW, not at the enqueue", async () => {
    // MUTATION: the version taken from the row (or the enqueue) — a waiting notice says an old version.
    await h.giveRoot(1, 7);
    const out = await prepareProfileMail(request(), async () => undefined, deps());
    expect(out.kind).toBe("sealed");
    const n = decodeProfileChanged(openLabelled(sealed[0], LABEL_PROFILE_CHANGED, 1));
    expect(n).toEqual({
      ownerUserId: SELF,
      ownerDeviceId: SELF_DEVICE,
      recipientUserId: BOB,
      recipientDeviceId: "bob-1",
      epoch: 1,
      version: 7,
    });
  });

  const cases: Array<[string, Partial<PrepareProfileMailDeps>, number]> = [
    [
      "incognito",
      {
        isIncognito: async () => true,
        audienceOf: async () => ({ ...audienceEntry, acceptedDirect: false, coMember: true }),
      },
      1,
    ],
    ["not-in-audience", { audienceOf: async () => null }, 1],
    ["blocked", { audienceOf: async () => ({ ...audienceEntry, blocked: true }) }, 1],
    ["epoch-superseded", {}, 2],
  ];
  it.each(cases)("moot when %s, nothing sealed", async (reason, over, epoch) => {
    await h.giveRoot(1, 7);
    const out = await prepareProfileMail(request(epoch), async () => undefined, deps(over));
    expect(out).toEqual({ kind: "moot", reason });
    expect(sealed).toEqual([]);
  });

  it("moot with nothing-to-send when this device holds no root", async () => {
    const out = await prepareProfileMail(request(), async () => undefined, deps());
    expect(out).toEqual({ kind: "moot", reason: "nothing-to-send" });
  });

  it("the notice at its worst case is far inside a control envelope", () => {
    const longest = "x".repeat(64);
    const worst = encodeProfileChanged({
      ownerUserId: longest,
      ownerDeviceId: longest,
      recipientUserId: longest,
      recipientDeviceId: longest,
      epoch: 4_294_967_295,
      version: Number.MAX_SAFE_INTEGER,
    });
    const capacity = controlPayloadCapacity(LABEL_PROFILE_CHANGED, 1);
    expect({ needBytes: worst.length, fits: worst.length <= capacity / 4 }).toEqual({
      needBytes: worst.length,
      fits: true,
    });
    expect(decodeProfileChanged(worst).version).toBe(Number.MAX_SAFE_INTEGER);
  });
});

// -----------------------------------------------------------------------------
// the contact's phone
// -----------------------------------------------------------------------------

describe("the contact's phone reads the profile at once when the notice is ahead", () => {
  const notice = (over: Partial<ProfileChanged> = {}): ProfileChanged => ({
    ownerUserId: BOB,
    ownerDeviceId: "bob-1",
    recipientUserId: SELF,
    recipientDeviceId: SELF_DEVICE,
    epoch: 1,
    version: 5,
    ...over,
  });

  /** One mail from Bob's device, through the real drain; the opener answers `plaintext`. */
  async function deliver(n: ProfileChanged, session = { deviceId: "bob-1" }) {
    const acked: string[] = [];
    const infra = {
      db: h.db,
      // The page's wrap key, as the stack holds it (`withWrapKeyHeld`); the fake opener reads none.
      holdWrapKey: <T>(work: (held: HeldWrapKey) => Promise<T>) =>
        work(new HeldWrapKey("root", new Uint8Array(32))),
      devicePrekeySecretRepo: { findIdentity: async () => ({ device_id: SELF_DEVICE }) },
      profileDistribution: h.dist,
      rpc: {
        invoke: async (op: string, payload: Record<string, unknown>) => {
          if (op === "device-mail.fetch") {
            return acked.length > 0
              ? { mail: [], has_more: false }
              : {
                  mail: [
                    {
                      mail_id: "notice-1",
                      sender_user_id: BOB,
                      sender_device_id: session.deviceId,
                      kind: MAIL_KIND_PROFILE_CHANGED,
                      envelope: toBase64(new Uint8Array([2, 1, 2])),
                    },
                  ],
                  has_more: false,
                };
          }
          if (op === "device-mail.ack") {
            acked.push(...(payload.mail_ids as string[]));
            return {};
          }
          throw new Error(`unexpected op ${op}`);
        },
      },
      directCrypto: {
        openEnvelopeRaw: async () => ({
          ok: true,
          suite: 1,
          plaintext: sealLabelled(LABEL_PROFILE_CHANGED, encodeProfileChanged(n), 1),
          senderDeviceId: session.deviceId,
          confirmed: false,
          commit: async () => async () => undefined,
        }),
      },
    };
    await drainDeviceMail(infra as never);
    return { acked };
  }

  const holdBobAt = (version: number | null) =>
    h.db.raw
      .prepare(
        `INSERT INTO users (user_id, is_active, status, profile_version, created_at, updated_at)
         VALUES (?, 1, 'OFFLINE', ?, 't', 't')`,
      )
      .run(BOB, version);

  it("a version above the one held asks for Bob's profile, `owner-changed`", async () => {
    // MUTATION: the notice ignored by the receiver (no `receiveChanged`) — the drain takes it and nothing reads.
    holdBobAt(4);
    const { acked } = await deliver(notice({ version: 5 }));
    expect(acked).toEqual(["notice-1"]);
    expect(h.profileReads).toEqual([{ ids: [BOB], reason: "owner-changed" }]);
  });

  it("a row with no profile yet is behind any notice", async () => {
    holdBobAt(null);
    await deliver(notice({ version: 1 }));
    expect(h.profileReads).toEqual([{ ids: [BOB], reason: "owner-changed" }]);
  });

  it("an equal or lower version asks for nothing", async () => {
    // MUTATION: `<=` read as `<` — every replayed notice is a fetch.
    holdBobAt(5);
    const { acked } = await deliver(notice({ version: 5 }));
    await deliver(notice({ version: 3 }));
    expect(acked).toEqual(["notice-1"]);
    expect(h.profileReads).toEqual([]);
  });

  it("an owner that is not the session's account and device is refused, and the mail is done with", async () => {
    // MUTATION: the owner compared with nothing — Carol's device makes this phone fetch "as" Bob.
    holdBobAt(1);
    const { acked } = await deliver(notice({ ownerUserId: CAROL }));
    expect(acked).toEqual(["notice-1"]);
    await deliver(notice({ ownerDeviceId: "bob-2" }));
    expect(h.profileReads).toEqual([]);
  });

  it("a notice for another device, or of this account's own profile, is refused", async () => {
    holdBobAt(1);
    await deliver(notice({ recipientDeviceId: "dev-me-2" }));
    await deliver(notice({ recipientUserId: CAROL }));
    expect(h.profileReads).toEqual([]);
    expect(() => decodeProfileChanged(new Uint8Array([1, 2, 3]))).toThrow(ProfileGrantError);
  });

  it("everything it reads goes through the take's transaction", async () => {
    // MUTATION: `db.getFresh` for the held version in `receiveChanged` — on a device, the lane hangs 30 s.
    holdBobAt(4);
    h.dbCallsInsideTx.length = 0;
    await deliver(notice());
    expect(h.profileReads).toHaveLength(1);
    expect(h.dbCallsInsideTx).toEqual([]);
  });
});

describe("ProfileSync: `owner-changed` is read even inside a run that already read the owner", () => {
  async function run(reason: "owner-changed" | "profile-screen") {
    h.db.raw
      .prepare(
        `INSERT INTO users (user_id, is_active, status, profile_version, created_at, updated_at)
         VALUES (?, 1, 'OFFLINE', 4, 't', 't')`,
      )
      .run(BOB);
    const fetches: Array<Record<string, number>> = [];
    const jobs: Promise<void>[] = [];
    // The fetch below refers to `sync`: it runs only once the pass has started.
    const sync: ProfileSync = new ProfileSync({
      selfUserId: () => SELF,
      acts: () => true,
      // Nobody here is a contact: every profile is the account plane's.
      readRelationsOf: relationsBy(() => "account"),
      doorProfiles: {
        read: async () => {
          throw new Error("no contact here");
        },
      },
      rpc: {
        invoke: (async (
          op: string,
          payload: { user_ids: string[]; have: Record<string, number> },
        ) => {
          if (op !== "profile.fetch") throw new Error(`unscripted ${op}`);
          fetches.push(payload.have);
          // The notice lands while the first read (of the version before it) is on its way.
          if (fetches.length === 1) sync.request([BOB], reason);
          return { profiles: payload.user_ids.map(id => ({ user_id: id, status: "up_to_date" })) };
        }) as never,
      },
      db: h.db as never,
      keys: h.keys,
      signerKey: async () => null,
      carriedFields: async () => [],
      queueKeyring: async () => undefined,
      run: (_label, work, onFailure) => void jobs.push(work().catch(onFailure)),
      isRunning: () => true,
    });
    sync.request([BOB], "profile-screen");
    sync.start();
    for (let i = 0; i < 5; i++) await Promise.all(jobs.splice(0));
    return fetches.filter(have => BOB in have || Object.keys(have).length === 0);
  }

  it("a notice during the read is read again, with the version held as the hint", async () => {
    // MUTATION: `owner-changed` coalesced like any trigger — the read of the old version is the last.
    const fetches = await run("owner-changed");
    expect(fetches.filter(have => have[BOB] === 4)).toHaveLength(2);
  });

  it("another trigger in the same run is the same question (the coalescing the notice bypasses)", async () => {
    const fetches = await run("profile-screen");
    expect(fetches.filter(have => have[BOB] === 4)).toHaveLength(1);
  });
});
