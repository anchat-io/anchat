/**
 * Both openers judge a certificate's device by ONE standing rule.
 *
 * After a full recovery a contact holds the roster the new phone's hand-over carried (`ServedKeysCache.putCarried`): no device served, the phone standing by the credential its
 * handshake carried, admitted here (`ServedKeysCache.admit`). The DM opener judged by that
 * (`heldStandingOf`); the group opener judged by the served keys alone, found nothing, called it
 * `removed`, and refused every group message of the new phone SENDER_CERT_DEVICE_NOT_STANDING for
 * good. Now both read `heldStandingOf`, and "no credential held for a device the roster lists" is
 * its own fact (`credential-unheld`): a group deposit waits unopened for it, a pairwise one is kept
 * opened (its session stepped), and both ask for the door read that may serve it. Only a roster at
 * or after the certificate's version that does not list the device (or lists it lapsed, or under
 * other keys) refuses — by name, with the standing verdict as the detail.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  genesis,
  isoPlus,
  ISSUED,
  next,
  SERVER_NOW_MS,
  testAccount,
  testDevice,
} from "../helpers/rosterChain";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import { deliveryKeyFromSecrets } from "@/data/crypto/v2/deliveryKey";
import { DEPOSIT_KIND, DEPOSIT_TELL, openDeposit } from "@/data/crypto/v2/deposit";
import { signDeviceCredential } from "@/data/crypto/v2/deviceIdentity";
import { encodeGroupPayload } from "@/data/crypto/v2/groupEnvelope";
import { encodeGroupMessage } from "@/data/crypto/v2/groupEvent";
import type { SignedRoster } from "@/data/crypto/v2/roster";
import * as dmEvent from "@/data/crypto/v2/dmEvent";
import * as senderCert from "@/data/crypto/v2/senderCert";
import { SenderCertError } from "@/data/crypto/v2/senderCert";
import { DepositWaitingRepository } from "@/data/repositories/DepositWaitingRepository";
import {
  heldStandingOf,
  makeDepositOpener,
  refreshBehindRoster,
  ServedKeysCache,
} from "@/infrastructure/delivery/deliveryPorts";
import { DepositPipeline } from "@/infrastructure/delivery/depositPipeline";
import { DmEventsSeenRepository } from "@/data/repositories/DmEventsSeenRepository";
import { logger } from "@/infrastructure/logger";
import { makeGroupDepositOpener, wrapGroupDeposit } from "@/infrastructure/delivery/groupDeposit";
import type { DepositTarget, GroupMembershipSource } from "@/infrastructure/delivery/interfaces";
import type { VerifiedKeys } from "@/infrastructure/delivery/servedRosterVerifier";
import type { Tx } from "@/infrastructure/db";

const ALICE = "44444444-4444-4444-8444-444444444444";
const CAROL = "55555555-5555-4555-8555-555555555555";
const CAROL_DEVICE = "carol-1";
const GROUP = "33333333-3333-4333-8333-333333333333";
const MAILBOX = "0123456789abcdef0123456789abcdef";
const NOW_MIN = Math.floor(SERVER_NOW_MS / 60_000);
const tx = {} as Tx;
const fill = (n: number, b: number) => new Uint8Array(n).fill(b);
const carolKeys = deliveryKeyFromSecrets(1, fill(32, 0x61), fill(64, 0x62));

const alice = testAccount(ALICE, 7);
const oldPhone = testDevice(alice, "android-old", 0x51);
const newPhone = testDevice(alice, "android-new", 0x52);
const v1 = genesis(alice, oldPhone);
// The full recovery: the 6 words co-sign a link that removes the old phone and lists the new one.
const v2 = next(alice, v1, {
  remove: [oldPhone.deviceId],
  add: [newPhone],
  by: "recovery",
  issuedAt: isoPlus(ISSUED, 60_000),
});
// A later recovery that removes the new phone too.
const thirdPhone = testDevice(alice, "android-third", 0x54);
const v3 = next(alice, v2, {
  remove: [newPhone.deviceId],
  add: [thirdPhone],
  by: "recovery",
  issuedAt: isoPlus(ISSUED, 120_000),
});
const credential = signDeviceCredential(newPhone.credential, alice.identity);

const carolTarget: DepositTarget = {
  userId: CAROL,
  deviceId: CAROL_DEVICE,
  credentialSuite: 1,
  deliveryX25519Pub: carolKeys.x25519Pub,
  deliveryMlkemPub: carolKeys.mlkemPub,
  deliveryKeysHash: carolKeys.hash,
  mailboxId: MAILBOX,
  prekeyBundle: {} as never,
};

/** A door's answer for Alice at `roster`: the new phone served, or named not published. */
function doorKeys(roster: SignedRoster, served: boolean): VerifiedKeys {
  return {
    userId: ALICE,
    rosterVersion: roster.rosterVersion,
    roster,
    accountPublicKey: alice.identity.publicKey,
    devices: served
      ? [
          {
            deviceId: newPhone.deviceId,
            bundle: { credential } as never,
            mailboxId: "f".repeat(32),
          },
        ]
      : [{ deviceId: newPhone.deviceId, notPublished: "no_signed_prekey" }],
    verdict: null,
    identityKeyOf: () => null,
  };
}

/** The new phone's group message to Carol, minted at Alice's roster `rosterVersion`. */
function groupDeposit(rosterVersion: number) {
  const payload = new TextEncoder().encode(
    encodeGroupPayload({
      context: {
        suite: CURRENT_SUITE.id,
        groupId: GROUP,
        epoch: 1,
        senderUserId: ALICE,
        senderDeviceId: newPhone.deviceId,
        messageNumber: 0,
      },
      ciphertext: fill(48, 5),
      signature: fill(64, 6),
    }),
  );
  const { blob } = wrapGroupDeposit({
    payload,
    target: carolTarget,
    self: {
      deviceSigningKey: newPhone.secretKey,
      ownRosterVersion: rosterVersion,
      serverNowMs: SERVER_NOW_MS,
    },
    sender: { userId: ALICE, deviceId: newPhone.deviceId },
    told: DEPOSIT_TELL.MESSAGE,
  });
  return openDeposit(blob, MAILBOX, { current: carolKeys, previous: null });
}

const plaintext = () =>
  encodeGroupMessage(
    {
      suite: CURRENT_SUITE.id,
      senderUserId: ALICE,
      conversationId: GROUP,
      messageId: "m-1",
      versionId: "a".repeat(32),
      purpose: "message",
      sentAtMs: SERVER_NOW_MS,
      addressed: [],
      rosterVersions: [],
    },
    {
      text: "back",
      position: SERVER_NOW_MS * 1024,
      meta: { contentType: "TEXT", replyToMessageId: null, metadata: null },
    },
  );

const membership: GroupMembershipSource = {
  head: async () => ({
    members: [
      { userId: ALICE, accepted: true, role: "MEMBER" as const, joinedAtSeq: 1 },
      { userId: CAROL, accepted: true, role: "MEMBER" as const, joinedAtSeq: 1 },
    ],
  }),
  removedAtMs: async () => null,
  knownBehind: async () => false,
  behindOnDepartures: async () => false,
  followUpReach: async () => ({ kind: "unknown" as const }),
  position: async () => ({ rev: 1, entryHash: new Uint8Array(32) }),
};

function groupOpener(cache: ServedKeysCache, heldVersion: number) {
  const behind: string[] = [];
  const chainOpens = { n: 0 };
  const opener = makeGroupDepositOpener({
    selfUserId: CAROL,
    selfDeviceId: CAROL_DEVICE,
    groups: {
      sealer: {} as never,
      opener: {
        open: async () => {
          chainOpens.n += 1;
          return { kind: "opened", plaintext: plaintext() };
        },
      },
      membership,
    },
    servedKeys: cache,
    clock: { nowMs: () => SERVER_NOW_MS },
    heldRosterVersion: async () => heldVersion,
    onRosterBehind: id => void behind.push(id),
    ownSeal: { seal: async () => "s", open: async () => new Uint8Array() },
  });
  const open = (rosterVersion = 2) =>
    opener.open(
      { deposit: groupDeposit(rosterVersion), mailboxSeq: 31, depositedMin: NOW_MIN },
      tx,
    );
  return { open, behind, chainOpens };
}

describe("the group opener judges a recovered contact's new phone as the DM opener does", () => {
  it("carried roster + the handshake's admitted credential: the new phone's group message opens", async () => {
    const cache = new ServedKeysCache();
    cache.putCarried(ALICE, v2, alice.identity.publicKey, SERVER_NOW_MS);
    expect(cache.admit(ALICE, credential, SERVER_NOW_MS)).toBe(true);
    const g = groupOpener(cache, 2);
    // MUTATION (the group opener judged by the served keys alone, `standingOf(keys)`): refused
    //   SENDER_CERT_DEVICE_NOT_STANDING "removed" — every group message lost, as seen on phones.
    expect(await g.open()).toMatchObject({
      kind: "groupEvent",
      event: { sender: { userId: ALICE, deviceId: newPhone.deviceId }, conversationId: GROUP },
    });
    expect(g.behind).toEqual([]);
  });

  it("listed with no credential held: waits unopened, asks for no read, then opens once a door serves it", async () => {
    const cache = new ServedKeysCache();
    cache.putCarried(ALICE, v2, alice.identity.publicKey, SERVER_NOW_MS);
    const g = groupOpener(cache, 2);
    // MUTATION (`credential-unheld` final): refused for good before anything judged the device.
    expect(await g.open()).toEqual({
      kind: "wait",
      reason: "sender-credential-pending",
      senderUserId: ALICE,
    });
    // Nothing stepped: the chain is opened after the certificate.
    expect(g.chainOpens.n).toBe(0);
    // No read asked: the sender step before the open judged the keys held current, and a read
    // asked here woke the wait, which asked again — a loop.
    // MUTATION (`onRosterBehind` asked): a second read for an answer that cannot change.
    expect(g.behind).toEqual([]);
    // A door read that names the device not published still holds no credential: it waits again.
    cache.put(doorKeys(v2, false), SERVER_NOW_MS);
    expect(await g.open()).toMatchObject({ kind: "wait", reason: "sender-credential-pending" });
    // The door read that serves the credential: it opens.
    cache.put(doorKeys(v2, true), SERVER_NOW_MS);
    expect(await g.open()).toMatchObject({ kind: "groupEvent" });
    expect(g.chainOpens.n).toBe(1);
  });

  it("a roster at or after the certificate's version that does not list the device refuses, by name, with the verdict", async () => {
    const cache = new ServedKeysCache();
    cache.putCarried(ALICE, v3, alice.identity.publicKey, SERVER_NOW_MS);
    const g = groupOpener(cache, 3);
    expect(await g.open(2)).toEqual({
      kind: "refused",
      reason: "SENDER_CERT_DEVICE_NOT_STANDING",
      detail: "removed",
    });
    expect(g.behind).toEqual([]);
    // Served at v3 by a door too: the credential is judged against that roster — removed.
    cache.put(doorKeys(v3, true), SERVER_NOW_MS);
    expect(await g.open(2)).toMatchObject({ kind: "refused", detail: "removed" });
  });
});

describe("heldStandingOf: the one rule, three-valued", () => {
  it("served, admitted, listed-unheld, not listed, lapsed", () => {
    const cache = new ServedKeysCache();
    expect(heldStandingOf(cache.get(ALICE), newPhone.deviceId, SERVER_NOW_MS)).toBeNull();
    cache.putCarried(ALICE, v2, alice.identity.publicKey, SERVER_NOW_MS);
    expect(heldStandingOf(cache.get(ALICE), newPhone.deviceId, SERVER_NOW_MS)).toEqual({
      standing: false,
      reason: "credential-unheld",
    });
    // The old phone, removed by v2: a verdict.
    expect(heldStandingOf(cache.get(ALICE), oldPhone.deviceId, SERVER_NOW_MS)).toEqual({
      standing: false,
      reason: "removed",
    });
    cache.admit(ALICE, credential, SERVER_NOW_MS);
    expect(heldStandingOf(cache.get(ALICE), newPhone.deviceId, SERVER_NOW_MS)).toEqual({
      standing: true,
      ed25519Pub: credential.ed25519Pub,
    });
    // Listed past its window, no credential held: lapsed, a verdict.
    cache.put(doorKeys(v2, false), SERVER_NOW_MS);
    const pastWindow = Date.parse(credential.expiresAt) + 60_000;
    expect(heldStandingOf(cache.get(ALICE), newPhone.deviceId, pastWindow)).toEqual({
      standing: false,
      reason: "lapsed",
    });
  });
});

describe("the DM opener: the same rule, its opened bytes kept", () => {
  afterEach(() => jest.restoreAllMocks());

  function dmOpener(cache: ServedKeysCache) {
    const behind: string[] = [];
    jest
      .spyOn(dmEvent, "openDmEventLayer")
      .mockReturnValue({ content: new Uint8Array(), extensions: {} });
    // The certificate's check 7 as the real one makes it: the standing the opener hands it.
    jest.spyOn(senderCert, "verifySenderCert").mockImplementation(async input => {
      const s = await input.senderStanding();
      if (!s.standing) {
        throw new SenderCertError("SENDER_CERT_DEVICE_NOT_STANDING", "does not stand", s.reason);
      }
      return {
        senderUserId: ALICE,
        senderDeviceId: newPhone.deviceId,
        rosterVersion: 2,
        sealedAtMs: 1,
      };
    });
    jest.spyOn(dmEvent, "decodeDmEvent").mockReturnValue({
      type: "receipt",
      event: { eventId: "e", conversationId: "c", readThrough: 1 },
    } as never);
    const opener = makeDepositOpener({
      selfUserId: CAROL,
      selfDeviceId: CAROL_DEVICE,
      openEnvelope: async () => ({
        ok: true as const,
        plaintext: new Uint8Array([1]),
        senderDeviceId: newPhone.deviceId,
        suite: 1,
        confirmed: false,
        commit: async () => async () => undefined,
      }),
      cache,
      heldRosterVersion: async () => 2,
      onRosterBehind: (id: string) => void behind.push(id),
      afterCommit: () => undefined,
      ownSeal: { seal: async () => "sealed", open: async () => new Uint8Array() },
      clock: { nowMs: () => SERVER_NOW_MS },
    } as never);
    const dep = {
      deposit: {
        kind: DEPOSIT_KIND.RATCHET,
        senderUserId: ALICE,
        senderDeviceId: newPhone.deviceId,
        body: new Uint8Array([1]),
        tell: DEPOSIT_TELL.NOTHING,
      },
      mailboxSeq: 41,
      depositedMin: NOW_MIN,
    };
    return { open: () => opener.open(dep as never, tx), behind };
  }

  it("listed with no credential held: kept opened under its own name and its hinted device, no read asked", async () => {
    const cache = new ServedKeysCache();
    cache.putCarried(ALICE, v2, alice.identity.publicKey, SERVER_NOW_MS);
    const d = dmOpener(cache);
    // MUTATION (refused): the session stepped past the message and it is lost.
    expect(await d.open()).toEqual({
      kind: "keep",
      reason: "sender-credential-pending",
      senderUserId: ALICE,
      senderDeviceId: newPhone.deviceId,
      sealedPlaintext: "sealed",
    });
    expect(d.behind).toEqual([]);
  });

  it("not listed by the roster held: refused with the verdict as its detail", async () => {
    const cache = new ServedKeysCache();
    cache.putCarried(ALICE, v3, alice.identity.publicKey, SERVER_NOW_MS);
    const d = dmOpener(cache);
    expect(await d.open()).toEqual({
      kind: "refused",
      reason: "SENDER_CERT_DEVICE_NOT_STANDING",
      detail: "removed",
    });
    expect(d.behind).toEqual([]);
  });
});

describe("a credential wait is woken by what can answer it, and bounded by the retention", () => {
  let f: LocalDbFixture;
  let waiting: DepositWaitingRepository;
  beforeEach(async () => {
    f = await makeLocalDb();
    waiting = new DepositWaitingRepository(f.db as never);
  });
  afterEach(async () => {
    await f.close();
  });

  const file = () =>
    f.db.runInTransaction(async t => {
      // The group deposit: held, `sender-unknown`, its own `why`.
      await waiting.insert(t, {
        wait_id: "w-group",
        mailbox_seq: 31,
        deposited_min: NOW_MIN,
        form: "held",
        mailbox_id: MAILBOX,
        payload: JSON.stringify({
          deposit_kind: DEPOSIT_KIND.GROUP,
          why: "sender-credential-pending",
        }),
        sender_user_id: ALICE,
        reason: "sender-unknown",
        next_try_ms: Date.now() + 600_000,
        created_ms: 1_000,
      });
      // The pairwise one: opened, under the table's own reason (local 0295).
      await waiting.insert(t, {
        wait_id: "w-dm",
        mailbox_seq: 41,
        deposited_min: NOW_MIN,
        form: "opened",
        mailbox_id: null,
        payload: JSON.stringify({
          sealed_plaintext: "sealed",
          deposit_kind: DEPOSIT_KIND.RATCHET,
          sender_device_id: newPhone.deviceId,
        }),
        sender_user_id: ALICE,
        reason: "sender-credential-pending",
        next_try_ms: Date.now() + 600_000,
        created_ms: 1_000,
      });
    });

  it("a session landing (its handshake admits the credential) wakes both", async () => {
    await file();
    // MUTATION (only `awaiting-session` woken): the message ahead of its handshake waits out
    //   the ten-minute round.
    expect(await waiting.makeSessionWaitsDue(ALICE, Date.now())).toBe(2);
  });

  it("a process start wakes both, as it wakes the waits for a session", async () => {
    await file();
    // MUTATION (only `awaiting-session` woken at start): they wait out the sweep.
    expect(await waiting.makeAllSessionWaitsDue(Date.now())).toBe(2);
  });

  it("a session landing wakes a group message filed again with no roster judgeable", async () => {
    await f.db.runInTransaction(t =>
      waiting.insert(t, {
        wait_id: "w-no-roster",
        mailbox_seq: 61,
        deposited_min: NOW_MIN,
        form: "held",
        mailbox_id: MAILBOX,
        payload: JSON.stringify({ deposit_kind: DEPOSIT_KIND.GROUP, why: "no-roster" }),
        sender_user_id: ALICE,
        reason: "sender-unknown",
        next_try_ms: Date.now() + 600_000,
        created_ms: 1_000,
      }),
    );
    // MUTATION (`no-roster` left out of the session's wake): it waits out the ten-minute round.
    expect(await waiting.makeSessionWaitsDue(ALICE, Date.now())).toBe(1);
  });

  it("a roster review (a door read) wakes both", async () => {
    await file();
    expect(await waiting.makeDueAfterReview(ALICE, 2, Date.now())).toBe(2);
  });

  it("an opened row may not be held under the reason, and the retention takes both", async () => {
    await file();
    await expect(
      f.db.runInTransaction(t =>
        waiting.insert(t, {
          wait_id: "w-bad",
          mailbox_seq: 51,
          deposited_min: NOW_MIN,
          form: "held",
          mailbox_id: MAILBOX,
          payload: "{}",
          sender_user_id: ALICE,
          reason: "sender-credential-pending",
          next_try_ms: 0,
          created_ms: 1_000,
        }),
      ),
    ).rejects.toThrow(/CHECK/);
    const expired = await f.db.runInTransaction(t => waiting.expire(t, 2_000, Date.now()));
    expect(expired.map(r => r.wait_id).sort()).toEqual(["w-dm", "w-group"]);
  });
});

describe("a read for a roster behind a certificate wakes only when what is held moved", () => {
  function rig(answer: () => SignedRoster | null) {
    const cache = new ServedKeysCache();
    const reads = { n: 0 };
    const rosters = {
      refreshViaHeldDoor: async () => {
        reads.n += 1;
        const roster = answer();
        if (!roster) return false;
        cache.put(doorKeys(roster, false), SERVER_NOW_MS);
        return true;
      },
    };
    return { cache, reads, refresh: () => refreshBehindRoster(ALICE, rosters, cache) };
  }

  it("an unchanged answer moves nothing; a newer roster, or the first one held, does", async () => {
    let roster: SignedRoster | null = v2;
    const r = rig(() => roster);
    // Nothing held: the read gave the account's keys — a move.
    expect(await r.refresh()).toBe(true);
    // The same roster again: no move, so no DOORS_CHANGED, no wake, no second ask.
    // MUTATION (true for any read that answered): every wait of the sender spins on its door.
    expect(await r.refresh()).toBe(false);
    roster = v3;
    expect(await r.refresh()).toBe(true);
    roster = null;
    expect(await r.refresh()).toBe(false);
    expect(r.reads.n).toBe(4);
  });
});

describe("what is held keeps what it proved", () => {
  it("a door read keeps an admitted credential while its roster lists the device under the same keys", () => {
    const cache = new ServedKeysCache();
    cache.putCarried(ALICE, v2, alice.identity.publicKey, SERVER_NOW_MS);
    cache.admit(ALICE, credential, SERVER_NOW_MS);
    // A door answer naming the phone not published says nothing against its handshake's credential.
    // MUTATION (`admitted` dropped by `put`): `credential-unheld`, and its deposits wait for nothing.
    cache.put(doorKeys(v2, false), SERVER_NOW_MS);
    expect(heldStandingOf(cache.get(ALICE), newPhone.deviceId, SERVER_NOW_MS)).toMatchObject({
      standing: true,
    });
    // A roster that no longer lists it: the credential goes.
    cache.put(doorKeys(v3, false), SERVER_NOW_MS);
    expect(cache.get(ALICE)?.admitted.size).toBe(0);
    expect(heldStandingOf(cache.get(ALICE), newPhone.deviceId, SERVER_NOW_MS)).toEqual({
      standing: false,
      reason: "removed",
    });
  });

  it("a roster that names the device both listed and revoked reads removed", () => {
    const cache = new ServedKeysCache();
    const contradictory = { ...v2, revoked: [{ deviceId: newPhone.deviceId }] } as never;
    cache.put(doorKeys(contradictory, false), SERVER_NOW_MS);
    // MUTATION (devices read before revoked): `credential-unheld`, a wait for a revoked device.
    expect(heldStandingOf(cache.get(ALICE), newPhone.deviceId, SERVER_NOW_MS)).toEqual({
      standing: false,
      reason: "removed",
    });
  });
});

describe("a kept plaintext is judged again only behind the sender step", () => {
  let f: LocalDbFixture;
  afterEach(async () => {
    await f.close();
  });

  async function rig(fresh: boolean) {
    f = await makeLocalDb();
    const waiting = new DepositWaitingRepository(f.db as never);
    await f.db.runInTransaction(t =>
      waiting.insert(t, {
        wait_id: "w-kept",
        mailbox_seq: 41,
        deposited_min: NOW_MIN,
        form: "opened",
        mailbox_id: null,
        payload: JSON.stringify({
          sealed_plaintext: "sealed",
          deposit_kind: DEPOSIT_KIND.RATCHET,
          sender_device_id: newPhone.deviceId,
        }),
        sender_user_id: ALICE,
        reason: "sender-credential-pending",
        next_try_ms: 0,
        created_ms: Date.now(),
      }),
    );
    const reverify = jest.fn(async () => {
      // What the real opener does with nothing held for the sender (a restart emptied the cache).
      throw new Error("delivery: no served keys held for the sender of deposit 41");
    });
    const asked: string[] = [];
    const reads = { n: 0 };
    const pipeline = new DepositPipeline({
      db: f.db,
      opener: { open: async () => ({}) as never, reverify } as never,
      senderUnknown: (id: string) => void asked.push(id),
      rosters: {
        isFresh: async () => fresh,
        refreshViaHeldDoor: async () => {
          reads.n += 1;
          return false;
        },
      } as never,
      waiting,
      seen: new DmEventsSeenRepository(f.db as never),
      ownSeal: { seal: async () => "s", open: async () => new Uint8Array() },
      deliveryKeys: async () => ({ current: carolKeys, previous: null }),
      readHeld: async () => ({ deposits: [], pruned_through: 0 }) as never,
      currentMailbox: async () => MAILBOX,
    } as never);
    return { pipeline, reverify, asked, reads };
  }

  it("nothing held after a restart, no door: rescheduled by name, never judged, never thrown", async () => {
    const error = jest.spyOn(logger, "error");
    const r = await rig(false);
    await r.pipeline.retryWaiting();
    // MUTATION (no sender step): the opener throws "no served keys held", the pass logs
    //   mailbox.waiting_retry_failed and rolls back, every ten minutes, for good.
    expect(r.reverify).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalledWith("mailbox.waiting_retry_failed", expect.anything());
    expect(r.reads.n).toBe(1);
    expect(r.asked).toEqual([ALICE]);
    expect(
      f.raw.prepare(`SELECT wait_id, next_try_ms > 0 AS later FROM deposits_waiting`).all(),
    ).toEqual([{ wait_id: "w-kept", later: 1 }]);
    error.mockRestore();
  });

  it("keys held and fresh: judged again", async () => {
    const r = await rig(true);
    r.reverify.mockResolvedValueOnce({ kind: "refused", reason: "x" } as never);
    await r.pipeline.retryWaiting();
    expect(r.reverify).toHaveBeenCalledTimes(1);
    expect(r.reads.n).toBe(0);
  });
});

describe("one standing rule, in one place", () => {
  const read = (p: string) => readFileSync(join(__dirname, "../..", p), "utf8");
  it("standingOf is deliveryPorts' own; the group opener and the composition root never name it", () => {
    // MUTATION (`standingOf` exported and wired again): the group opener can judge by the served
    //   keys alone, the refusal seen on phones.
    expect(read("src/infrastructure/delivery/deliveryPorts.ts")).not.toMatch(
      /export function standingOf\b/,
    );
    expect(read("src/infrastructure/delivery/groupDeposit.ts")).toMatch(/heldStandingOf\(/);
    for (const p of [
      "src/infrastructure/delivery/groupDeposit.ts",
      "src/infrastructure/CompositionRoot.ts",
    ]) {
      expect(read(p)).not.toMatch(/\bstandingOf\(/);
    }
  });
});
