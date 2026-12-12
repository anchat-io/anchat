/**
 * A full recovery's new device reaches its contacts again.
 *
 * Alice lost every device. Her new phone, admitted by recovery with the 6 words, is listed by
 * her roster v2 (a recovery link removing the old phone). Carol holds Alice's roster v1 and only
 * doors of Alice's that died with the old phone. Before this change the circle was closed: the
 * new phone's hand-over waited `sender-unverified` ("not in roster v1"), the roster refresh it
 * asked for needed a door of Alice's (`no-open-door`), and the door was inside the hand-over.
 *
 * Now the hand-over's handshake carries Alice's chain segment after the version Carol last said
 * she holds (`holds_roster` → `peer_holds_roster`): Carol walks it under the key she pinned,
 * stores v2, judges the new phone by it, applies the hand-over (the door merges), and what
 * waited for Alice drains. A forged or rolled-back segment is refused by name and stores
 * nothing; a segment past the deposit's classes goes as the door to read it through.
 */
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { FakeMailboxServer, type ServedDeposit } from "../helpers/fakeMailboxServer";
import {
  genesis,
  isoPlus,
  ISSUED,
  next,
  nextFields,
  renewed,
  SERVER_NOW,
  serverClockAt,
  testAccount,
  testDevice,
  wireOf,
  type TestAccount,
  type TestDevice,
} from "../helpers/rosterChain";
import { deliveryKeyFromSecrets } from "@/data/crypto/v2/deliveryKey";
import {
  DEPOSIT_KIND,
  DEPOSIT_TELL,
  readRosterHandshakeBody,
  sealDeposit,
} from "@/data/crypto/v2/deposit";
import { ENVELOPE_HANDSHAKE } from "@/data/crypto/v2/directEnvelope";
import { signDeviceCredential } from "@/data/crypto/v2/deviceIdentity";
import { parseRosterBlob } from "@/data/crypto/v2/rosterWire";
import { signRoster, type SignedRoster } from "@/data/crypto/v2/roster";
import { proofLinks, readRosterProof } from "@/data/crypto/v2/rosterProof";
import { parseCanonical } from "@/data/crypto/v2/canonical";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { DepositWaitingRepository } from "@/data/repositories/DepositWaitingRepository";
import { DmEventsSeenRepository } from "@/data/repositories/DmEventsSeenRepository";
import { heldChainOf } from "@/core/use-cases/peerTrust/refreshPeerTrust";
import { NoSharedConversationError } from "@/core/use-cases/peerTrust/noSharedConversation";
import { DepositPipeline } from "@/infrastructure/delivery/depositPipeline";
import { makeGroupDepositOpener, wrapGroupDeposit } from "@/infrastructure/delivery/groupDeposit";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import { encodeGroupPayload } from "@/data/crypto/v2/groupEnvelope";
import { encodeGroupMessage } from "@/data/crypto/v2/groupEvent";
import {
  heldStandingOf,
  makeDepositOpener,
  makeDoorRosterRefresh,
  makeSenderRosters,
  DOOR_FORM_REFUSED_READS_PER_PERIOD,
  ServedKeysCache,
} from "@/infrastructure/delivery/deliveryPorts";
import * as dmEvent from "@/data/crypto/v2/dmEvent";
import * as senderCert from "@/data/crypto/v2/senderCert";
import {
  registerDmEvent,
  registerGroupEvent,
  resetDeliveryRegistry,
  type HeldDoor,
  type OpenOutcome,
} from "@/infrastructure/delivery/interfaces";
import { ServedRosterVerifier } from "@/infrastructure/delivery/servedRosterVerifier";
import {
  makeRosterProofSource,
  rosterHandshakeOf,
  handedDoorProof,
} from "@/infrastructure/delivery/rosterProofSource";
import type { ContactBody } from "@/infrastructure/delivery/doorKeeper";
import { SenderTrustRefresher } from "@/infrastructure/sync/SenderTrustRefresher";
import { logger } from "@/infrastructure/logger";
import { RpcError } from "@/infrastructure/sync/types";
import { DoorSocketError } from "@/infrastructure/delivery/DoorSocketPool";
import { DEPOSITS_WAITING, DOOR_FORM_PAGE_BUDGET } from "@/config/deliveryTiming";
import { DoorFormReadsSpentError } from "@/infrastructure/delivery/interfaces";

const ALICE = "44444444-4444-4444-8444-444444444444";
const CAROL = "55555555-5555-4555-8555-555555555555";
const MAILBOX = "0123456789abcdef0123456789abcdef";
const fill = (n: number, b: number) => new Uint8Array(n).fill(b);
const carolKeys = deliveryKeyFromSecrets(1, fill(32, 0x61), fill(64, 0x62));
const NOW_MIN = Math.floor(Date.now() / 60_000);

const alice = testAccount(ALICE, 7);
const oldPhone = testDevice(alice, "android-old", 0x51);
const newPhone = testDevice(alice, "android-new", 0x52);
const v1 = genesis(alice, oldPhone);
// The full recovery: the 6 words (R) co-sign a link that removes every old device and lists the
// new phone.
const v2 = next(alice, v1, {
  remove: [oldPhone.deviceId],
  add: [newPhone],
  by: "recovery",
  issuedAt: isoPlus(ISSUED, 60_000),
});

/** What `door.keys` serves for an account after a version (the roster.chain answer object). */
const servedRoster = (links: SignedRoster[], latest: number, key: TestAccount = alice) => ({
  links: links.map(l => ({ roster_version: l.rosterVersion, ...wireOf(l) })),
  latest_version: latest,
  account_public_key: toBase64(key.identity.publicKey),
  succession_version: 1,
});
/** One device as `door.keys` serves it (the shape `served-roster-verifier.test.ts` pins). */
const servedDevice = (d: TestDevice) => {
  const c = signDeviceCredential(d.credential, alice.identity);
  return {
    device_id: d.deviceId,
    mailbox_id: "f".repeat(32),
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

/** Carol's peer trust, in memory: the pin and the roster row the judge reads and writes. */
function carolTrust() {
  const state = {
    anchor: null as Record<string, unknown> | null,
    roster: null as { roster_version: number; roster_blob: string; account_sig: string } | null,
    advanced: 0,
    advancedPayloads: [] as unknown[],
  };
  const peerTrust = {
    findAccountIdentity: async () => state.anchor,
    findRoster: async () => state.roster,
    pinAccountIdentity: async (row: Record<string, unknown>) => {
      state.anchor = { ...row };
    },
    pinChainRoot: async () => undefined,
    acceptRoster: async (row: never) => {
      state.roster = row;
      return true;
    },
  } as never;
  const verifier = new ServedRosterVerifier({
    selfUserId: CAROL,
    db: {
      runInTransaction: async <T>(fn: (tx: never) => Promise<T>) =>
        fn({
          emit: (topic: string, payload?: unknown) => {
            if (topic === "peer_roster_advanced") {
              state.advanced += 1;
              state.advancedPayloads.push(payload);
            }
          },
          get: async () => null,
          // The judge's own writes beside the roster (a recovery link owed to the group log).
          execute: async () => undefined,
        } as never),
    },
    peerTrust,
    clock: serverClockAt(SERVER_NOW),
    revokedIds: { list: async () => new Set<string>(), addAll: async () => undefined },
    sessions: { deleteForPeerExcept: async () => 0 },
  });
  const heldRoster = (): SignedRoster | null =>
    state.roster
      ? parseRosterBlob(
          state.roster.roster_blob,
          state.roster.account_sig,
          (state.roster as { cosig?: string }).cosig ?? null,
        )
      : null;
  return { state, peerTrust, verifier, heldRoster };
}

/** Alice's record of Carol, as the new phone reads it after the recovery. */
function contactOfCarol(over: Partial<ContactBody> = {}): ContactBody {
  return {
    conversation_id: "dm-carol",
    generation: 1,
    state: "active",
    state_at: 0,
    doors_from_peer: [],
    doors_to_peer: [
      {
        door_id: "a".repeat(32),
        token: "new-phone-door.mac",
        expires_min: NOW_MIN + 7 * 24 * 60,
        issued_by_device: newPhone.deviceId,
        handed_at: Date.now(),
      },
    ],
    exempt: { ghost_trail: false, wallet_cloak: false, voice_mask: false, set_at: 0 },
    // Carol's last hand-over to Alice's old phone said she holds v1.
    peer_holds_roster: 1,
    ...over,
  };
}
const recordsOf = (contact: ContactBody | null) => ({
  get: async <T>() => (contact ? { body: JSON.stringify(contact), deleted: 0 } : null) as T | null,
});

/** The handshake envelope (its bytes are the opener double's, never opened here). */
const ENVELOPE = new Uint8Array([ENVELOPE_HANDSHAKE, 1, 2, 3, 4]);

function deposit(kind: number, body: Uint8Array, device = newPhone.deviceId): string {
  return toBase64(
    sealDeposit({
      suite: 1,
      mailboxId: MAILBOX,
      recipient: {
        x25519Pub: carolKeys.x25519Pub,
        mlkemPub: carolKeys.mlkemPub,
        deliveryKeysHash: carolKeys.hash,
      },
      kind,
      senderUserId: ALICE,
      senderDeviceId: device,
      body,
      tell: DEPOSIT_TELL.NOTHING,
    }),
  );
}

const GROUP = "33333333-3333-4333-8333-333333333333";

/**
 * The new phone's message in a private group it shares with Carol: its real sender
 * certificate, signed by the phone and minted at Alice's roster `rosterVersion`.
 */
function groupDepositBlob(rosterVersion: number): string {
  const nowMs = Date.now();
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
    target: {
      userId: CAROL,
      deviceId: "carol-1",
      credentialSuite: 1,
      deliveryX25519Pub: carolKeys.x25519Pub,
      deliveryMlkemPub: carolKeys.mlkemPub,
      deliveryKeysHash: carolKeys.hash,
      mailboxId: MAILBOX,
      prekeyBundle: {} as never,
    },
    self: {
      deviceSigningKey: newPhone.secretKey,
      ownRosterVersion: rosterVersion,
      serverNowMs: nowMs,
    },
    sender: { userId: ALICE, deviceId: newPhone.deviceId },
    told: DEPOSIT_TELL.MESSAGE,
  });
  return toBase64(blob);
}

/** What the group's chain opens the payload to (the chain itself is C3's, scripted here). */
const groupPlaintext = () =>
  encodeGroupMessage(
    {
      suite: CURRENT_SUITE.id,
      senderUserId: ALICE,
      conversationId: GROUP,
      messageId: "m-group",
      versionId: "b".repeat(32),
      purpose: "message",
      sentAtMs: Date.now(),
      addressed: [],
      rosterVersions: [],
    },
    {
      text: "back in the group",
      position: Date.now() * 1024,
      meta: { contentType: "TEXT", replyToMessageId: null, metadata: null },
    },
  );

let f: LocalDbFixture;
let server: FakeMailboxServer;

beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});
beforeEach(async () => {
  f = await makeLocalDb();
  server = new FakeMailboxServer(MAILBOX);
});
afterEach(async () => {
  resetDeliveryRegistry();
  jest.restoreAllMocks();
  await f.close();
});

/** Carol's receiving side: the real roster judge, the real sender rosters, the real pipeline. */
async function carol(
  opts: {
    held?: SignedRoster[];
    /**
     * The opener as `makeDepositOpener` is: a handshake's carried credential admitted against the
     * roster held (`ServedKeysCache.admit`), and a ratchet deposit's device judged by what is held
     * for its account (`heldStandingOf`) — refused when it does not stand, as the real one is.
     */
    realStanding?: boolean;
    /** What a door named by its token answers (a door-form proof's door); default Alice's keys. */
    tokenCall?: (token: string, payload: Record<string, unknown>) => Promise<unknown>;
    /** Carol's database was re-created: she never pinned Alice. */
    unpinned?: boolean;
    /** The pipeline's ask for a pass (`wireDelivery`'s `retryWaiting`). */
    wake?: () => void;
  } = {},
) {
  const trust = carolTrust();
  // Carol met Alice when the old phone was her only one: v1 pinned and held (TOFU).
  const held = opts.held ?? [v1];
  if (!opts.unpinned) {
    await trust.verifier.verifyServed(
      ALICE,
      servedRoster(held, held[held.length - 1].rosterVersion),
      [],
    );
  }
  // Only what happens from here is counted.
  trust.state.advanced = 0;
  // `relation`: Carol's record of Alice is one a hand-over is merged from (`awaitsHandover`).
  const doorsOfAlice = {
    open: null as HeldDoor | null,
    relation: true,
    // Doors the server answers DOOR_CLOSED (a removed device's), in the order held, and the
    // closes Carol recorded.
    dead: [] as HeldDoor[],
    marked: [] as string[],
    /** The Alice device that issued each door (a door not named here: the old phone's). */
    issuers: new Map<string, string>(),
  };
  const doorReads: Array<Record<string, unknown>> = [];
  let contactListings = 0;
  // What Alice's doors serve: her chain and devices as the server holds them now.
  const servedNow = { chain: [v1, v2], devices: [newPhone] };
  const doorKeysAnswer = async (payload: Record<string, unknown>) => {
    doorReads.push(payload);
    const after = payload.after_roster_version as number;
    return {
      user_id: ALICE,
      roster: servedRoster(
        servedNow.chain.filter(l => l.rosterVersion > after),
        servedNow.chain[servedNow.chain.length - 1].rosterVersion,
      ),
      devices: servedNow.devices.map(servedDevice),
    };
  };
  const cache = new ServedKeysCache();
  const keys = {
    selfUserId: CAROL,
    caller: {
      call: async (d: HeldDoor, _op: string, p: Record<string, unknown>) => {
        if (doorsOfAlice.dead.some(x => x.doorId === d.doorId)) {
          doorReads.push({ dead: d.doorId });
          throw new RpcError({ code: "DOOR_CLOSED", message: "closed", retryable: false });
        }
        return doorKeysAnswer(p);
      },
    },
    verifier: trust.verifier,
    ownKeys: async () => {
      throw new Error("no own read here");
    },
    refreshOwnRoster: async () => undefined,
    cache,
    afterRosterVersion: async (u: string) =>
      (await heldChainOf(u, { peerTrust: trust.peerTrust })).afterVersion,
    introTokenFor: async () => {
      throw new Error("a contact door pays no intro token");
    },
    introTokenRefused: () => undefined,
    clock: { nowMs: () => Date.parse(SERVER_NOW) },
  };
  const doors = {
    openDoorFor: async () =>
      doorsOfAlice.dead.find(d => !doorsOfAlice.marked.includes(d.doorId)) ?? doorsOfAlice.open,
    // The contact doors alone, as the keeper lists them: the dead ones not marked yet, then the
    // open one when it is a contact door (never the intro door).
    contactDoorsFor: async () => {
      contactListings += 1;
      return [
        ...doorsOfAlice.dead.filter(d => !doorsOfAlice.marked.includes(d.doorId)),
        ...(doorsOfAlice.open && doorsOfAlice.open.handshake === null ? [doorsOfAlice.open] : []),
      ];
    },
    // The issuers of the doors recorded closed, as the keeper reads them.
    closeDoorsOfUnlistedIssuers: async () => 0,
    // A door named by its token, recorded closed.
    closedDoorToken: async (_u: string, token: string) =>
      doorsOfAlice.dead.some(d => d.token === token && doorsOfAlice.marked.includes(d.doorId)),
    closedDoorIssuers: async () =>
      new Set(doorsOfAlice.marked.map(id => doorsOfAlice.issuers.get(id) ?? oldPhone.deviceId)),
    ownDoor: async () => null,
    awaitsHandover: async () => doorsOfAlice.relation,
  };
  const closeDoorNow = async (_u: string, doorId: string) => void doorsOfAlice.marked.push(doorId);
  const rosters = makeSenderRosters({
    ...keys,
    doors,
    closeDoorNow,
    tokens: {
      callWithToken: async (t, _op, p) =>
        opts.tokenCall ? opts.tokenCall(t, p) : doorKeysAnswer(p),
    },
  });
  const waiting = new DepositWaitingRepository(f.db as never);
  // What the opener sees (the kind and body it is handed), and its judge: the roster Carol holds
  // must list the hinted device (the initiator judge, `authenticateInitiator`).
  const opened: Array<{ seq: number; kind: number; body: Uint8Array; listed: boolean }> = [];
  const typeOf = new Map<number, string>();
  const opener = {
    open: async ({
      deposit: d,
      mailboxSeq,
      depositedMin,
    }: {
      deposit: { kind: number; body: Uint8Array; senderDeviceId: string };
      mailboxSeq: number;
      depositedMin: number;
    }): Promise<OpenOutcome> => {
      const roster = trust.heldRoster();
      const listed = !!roster?.devices.some(x => x.deviceId === d.senderDeviceId);
      opened.push({ seq: mailboxSeq, kind: d.kind, body: d.body, listed });
      if (opts.realStanding && listed) {
        const nowMs = Date.parse(SERVER_NOW);
        if (d.kind === DEPOSIT_KIND.HANDSHAKE) {
          const device = [newPhone, oldPhone].find(x => x.deviceId === d.senderDeviceId)!;
          cache.admit(ALICE, signDeviceCredential(device.credential, alice.identity), nowMs);
        } else {
          const standing = heldStandingOf(cache.get(ALICE), d.senderDeviceId, nowMs);
          if (!standing) throw new Error("delivery: no served keys held for the sender");
          if (!standing.standing) {
            return { kind: "refused", reason: "SENDER_CERT_DEVICE_NOT_STANDING" };
          }
        }
      }
      if (!listed) {
        return {
          kind: "wait",
          reason: "sender-unverified",
          senderUserId: ALICE,
          rosterVersion: roster?.rosterVersion ?? 0,
          detail: `${d.senderDeviceId}: not in roster v${roster?.rosterVersion ?? 0}`,
        };
      }
      return {
        kind: "event",
        event: {
          type: typeOf.get(mailboxSeq) as never,
          eventId: `e-${mailboxSeq}`,
          body: {} as never,
          sender: { userId: ALICE, deviceId: d.senderDeviceId },
          depositedMin,
          mailboxSeq,
          depositKind: d.kind,
        },
      };
    },
    reverify: async () => {
      throw new Error("nothing is kept opened here");
    },
  };
  const applied: Array<{ seq: number; type: string }> = [];
  const reviewed: Array<{ userId: string; rosterVersion: number }> = [];
  /** The advances told to the group plane. */
  const advanced: Array<{ userId: string; rosterVersion: number }> = [];
  let pipeline: DepositPipeline | null = null;
  // The real group opener, judging the certificate's device by what this cache holds for Alice.
  const groupOpener = makeGroupDepositOpener({
    selfUserId: CAROL,
    selfDeviceId: "carol-1",
    groups: {
      sealer: {} as never,
      opener: { open: async () => ({ kind: "opened", plaintext: groupPlaintext() }) },
      membership: {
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
      },
    },
    servedKeys: cache,
    clock: { nowMs: () => Date.parse(SERVER_NOW) },
    heldRosterVersion: async () => trust.heldRoster()?.rosterVersion ?? null,
    onRosterBehind: () => undefined,
    ownSeal: { seal: async () => "s", open: async () => new Uint8Array() },
  });
  pipeline = new DepositPipeline({
    db: f.db,
    opener: opener as never,
    groupOpener,
    senderUnknown: () => undefined,
    rosters,
    waiting,
    seen: new DmEventsSeenRepository(f.db as never),
    ownSeal: { seal: async () => "s", open: async () => new Uint8Array() },
    deliveryKeys: async () => ({ current: carolKeys, previous: null }),
    readClock: () => Date.parse(SERVER_NOW),
    readHeld: async seqs => server.handle("mailbox.pull", { seqs: [...seqs] }) as never,
    currentMailbox: async () => MAILBOX,
    // The review as wireDelivery tells it (`SENDER_TRUST_REVIEWED`, cause "refreshed").
    rosterReviewed: (userId, rosterVersion) => {
      reviewed.push({ userId, rosterVersion });
      pipeline!.senderReviewed(userId);
      void waiting.makeDueAfterReview(userId, rosterVersion, Date.now());
    },
    carriedRosterAdvanced: (userId, rosterVersion) => void advanced.push({ userId, rosterVersion }),
    wake: opts.wake,
  });
  // The hand-over's applier merges its door (the DoorKeeper's `mergeHandover`, DOORS_CHANGED).
  registerDmEvent("door.handover", {
    apply: async e => {
      applied.push({ seq: e.mailboxSeq, type: "door.handover" });
      doorsOfAlice.open = {
        doorId: "a".repeat(32),
        token: "new-phone-door.mac",
        expiresMin: NOW_MIN + 1000,
        handshake: null,
      };
    },
  });
  registerDmEvent("message.new", {
    apply: async e => void applied.push({ seq: e.mailboxSeq, type: "message.new" }),
  });
  registerGroupEvent("group.message.new", {
    apply: async e => void applied.push({ seq: e.mailboxSeq, type: "group.message.new" }),
  });
  const page = (deposits: Array<ServedDeposit & { type: string }>) => {
    for (const d of deposits) typeOf.set(d.seq, d.type);
    const served = deposits.map(({ type: _t, ...d }) => d);
    server.deposits.push(...served);
    return pipeline!.processPage(MAILBOX, served as never);
  };
  return {
    trust,
    rosters,
    keys,
    doors,
    contactListings: () => contactListings,
    doorsOfAlice,
    doorReads,
    servedNow,
    cache,
    waiting,
    opened,
    applied,
    reviewed,
    advanced,
    pipeline,
    page,
    /** The retry pass: where a door read the page left is made. */
    retry: () => pipeline!.retryWaiting(),
    /** The held waits' `why`, by seq. */
    heldWhys: () =>
      f.raw
        .prepare(
          `SELECT mailbox_seq AS seq, json_extract(payload, '$.why') AS why FROM deposits_waiting
            ORDER BY mailbox_seq`,
        )
        .all(),
  };
}

describe("the full recovery, end to end", () => {
  it("the new phone's hand-over carries v2; Carol stores it, judges the phone by it, merges the door, and what waited drains", async () => {
    const c = await carol();
    // The new phone's FIRST message, before its hand-over (a plain handshake, as before this
    // change): Carol holds v1 and no open door — it waits, held.
    expect(
      await c.page([
        {
          seq: 1,
          blob: deposit(DEPOSIT_KIND.HANDSHAKE, ENVELOPE),
          deposited_min: NOW_MIN,
          door_kind: "contact",
          type: "message.new",
        },
      ]),
    ).toBe(1);
    expect(c.applied).toEqual([]);
    expect(f.raw.prepare(`SELECT COUNT(*) AS n FROM deposits_waiting`).get()).toEqual({ n: 1 });
    // And the roster refresh it would ask for meets the closed circle, by name.
    await expect(
      makeDoorRosterRefresh({ ...c.keys, doors: c.doors, closeDoorNow: async () => undefined })(
        ALICE,
      ),
    ).rejects.toBeInstanceOf(NoSharedConversationError);

    // Alice's new phone: what it proves to Carol, from her record (Carol said v1).
    const proof = await makeRosterProofSource({
      records: recordsOf(contactOfCarol()),
      ownChain: async () => [v1, v2],
      nowMin: () => NOW_MIN,
    }).rosterProofFor(CAROL);
    expect(proof).toMatchObject({ floor: 1, head: 2, doorToken: "new-phone-door.mac" });
    expect(proof!.links.map(l => l.rosterVersion)).toEqual([2]);
    const sealed = rosterHandshakeOf(proof!, ENVELOPE, ALICE, newPhone.deviceId);
    expect(sealed.kind).toBe(DEPOSIT_KIND.ROSTER_HANDSHAKE);

    // The hand-over arrives.
    expect(
      await c.page([
        {
          seq: 2,
          blob: deposit(sealed.kind, sealed.body),
          deposited_min: NOW_MIN,
          door_kind: "contact",
          type: "door.handover",
        },
      ]),
    ).toBe(2);
    // Carol's trust moved: v2 held under the key she pinned, its review emitted and told.
    expect(c.trust.state.roster?.roster_version).toBe(2);
    expect(c.trust.state.advanced).toBe(1);
    expect(c.reviewed).toEqual([{ userId: ALICE, rosterVersion: 2 }]);
    // The opener was handed the handshake the proof rode beside, and judged the phone listed.
    // MUTATION: the proof skipped — the hand-over waits "not in roster v1" for good.
    const last = c.opened[c.opened.length - 1];
    expect(last).toMatchObject({ seq: 2, kind: DEPOSIT_KIND.HANDSHAKE, listed: true });
    expect(last.body).toEqual(ENVELOPE);
    expect(c.applied).toEqual([{ seq: 2, type: "door.handover" }]);
    // No door of Alice's was read to judge it: there was none.
    expect(c.doorReads).toEqual([]);

    // What waited for Alice (the first message) drains now: the door is open.
    await c.pipeline.retryWaiting();
    expect(c.applied).toEqual([
      { seq: 2, type: "door.handover" },
      { seq: 1, type: "message.new" },
    ]);
    expect(f.raw.prepare(`SELECT COUNT(*) AS n FROM deposits_waiting`).get()).toEqual({ n: 0 });
  });

  it("a forged segment (a co-signature by no device of v1 and not by R) is refused by name and stores nothing", async () => {
    const warn = jest.spyOn(logger, "warn");
    const c = await carol();
    const forged = next(alice, v1, {
      remove: [oldPhone.deviceId],
      add: [newPhone],
      by: "recovery",
      issuedAt: isoPlus(ISSUED, 60_000),
      // A seed holder without the 6 words: the account signature genuine, R's co-signature not.
      cosignWith: newPhone.secretKey,
    });
    const sealed = rosterHandshakeOf(
      { links: [forged], doorToken: null, floor: 1, head: 2 },
      ENVELOPE,
      ALICE,
      newPhone.deviceId,
    );
    await c.page([
      {
        seq: 3,
        blob: deposit(sealed.kind, sealed.body),
        deposited_min: NOW_MIN,
        door_kind: "contact",
        type: "door.handover",
      },
    ]);
    // MUTATION: a refused walk read as accepted — the forged phone is judged listed.
    expect(c.trust.state.roster?.roster_version).toBe(1);
    expect(c.applied).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      "mailbox.roster_proof_refused",
      expect.objectContaining({
        seq: 3,
        form: "links",
        reason: expect.stringMatching(/^roster-refused/),
      }),
    );
  });

  it("a segment under ANOTHER account key (a substituted key) is refused: the pin decides, never the proof", async () => {
    const warn = jest.spyOn(logger, "warn");
    const c = await carol();
    const impostor = testAccount(ALICE, 9);
    // R genuine (the 6 words leaked), the account signature by a key Carol never pinned.
    const fakeV2 = signRoster(
      nextFields(v1, {
        remove: [oldPhone.deviceId],
        add: [newPhone],
        by: "recovery",
        issuedAt: isoPlus(ISSUED, 60_000),
      }),
      impostor.identity,
      { secretKey: alice.recovery.secretKey },
    );
    const sealed = rosterHandshakeOf(
      { links: [fakeV2], doorToken: null, floor: 1, head: 2 },
      ENVELOPE,
      ALICE,
      newPhone.deviceId,
    );
    await c.page([
      {
        seq: 4,
        blob: deposit(sealed.kind, sealed.body),
        deposited_min: NOW_MIN,
        door_kind: "contact",
        type: "door.handover",
      },
    ]);
    expect(c.trust.state.roster?.roster_version).toBe(1);
    expect(c.applied).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      "mailbox.roster_proof_refused",
      expect.objectContaining({ seq: 4, reason: expect.stringMatching(/^roster-refused/) }),
    );
  });

  it("a rolled-back segment (ending below what Carol holds) and a second history at her version are refused by name", async () => {
    const warn = jest.spyOn(logger, "warn");
    const c = await carol({ held: [v1, v2] });
    expect(c.trust.state.roster?.roster_version).toBe(2);
    const v3 = next(alice, v2, {
      renew: renewed(newPhone, isoPlus(ISSUED, 120_000)),
      by: newPhone,
      issuedAt: isoPlus(ISSUED, 120_000),
    });
    // v1 alone: a replay of an old proof.
    const old = rosterHandshakeOf(
      { links: [v1], doorToken: null, floor: 0, head: 1 },
      ENVELOPE,
      ALICE,
      newPhone.deviceId,
    );
    // Another v2 (an equivocation at the version Carol holds), then a v3 on top of it.
    const otherPhone = testDevice(alice, "android-other", 0x53);
    const v2b = next(alice, v1, {
      remove: [oldPhone.deviceId],
      add: [otherPhone],
      by: "recovery",
      issuedAt: isoPlus(ISSUED, 60_000),
    });
    const fork = rosterHandshakeOf(
      { links: [v2b, v3], doorToken: null, floor: 1, head: 3 },
      ENVELOPE,
      ALICE,
      newPhone.deviceId,
    );
    await c.page([
      {
        seq: 5,
        blob: deposit(old.kind, old.body),
        deposited_min: NOW_MIN,
        door_kind: "contact",
        type: "message.new",
      },
      {
        seq: 6,
        blob: deposit(fork.kind, fork.body),
        deposited_min: NOW_MIN,
        door_kind: "contact",
        type: "message.new",
      },
    ]);
    const refused = warn.mock.calls
      .filter(([name]) => name === "mailbox.roster_proof_refused")
      .map(([, fields]) => fields as { seq: number; reason: string });
    // MUTATION: the old links walked — the rollback stops the walk and reads as "nothing new".
    expect(refused).toEqual([
      expect.objectContaining({ seq: 5, reason: "roster-rolled-back" }),
      expect.objectContaining({ seq: 6, reason: "roster-equivocation" }),
    ]);
    expect(c.trust.state.roster?.roster_version).toBe(2);
    // Judged by what Carol holds: no served keys of Alice's and no door, so both wait, held.
    expect(c.opened).toEqual([]);
    expect(f.raw.prepare(`SELECT COUNT(*) AS n FROM deposits_waiting`).get()).toEqual({ n: 2 });
  });

  it("a proof for an account Carol never pinned stores nothing (`anchor-unpinned`)", async () => {
    const trust = carolTrust();
    const { result, roster } = await trust.verifier.acceptCarried(ALICE, [v1, v2]);
    expect(roster).toBeNull();
    expect(result).toMatchObject({ anchor: "unpinned", roster: "skipped" });
    expect(trust.state.anchor).toBeNull();
  });
});

describe("a segment past the deposit's classes", () => {
  /** Alice's chain after many renewals: every link a few KiB, more than eight classes hold. */
  function longChain(): SignedRoster[] {
    const links = [v1, v2];
    let dev = newPhone;
    for (let i = 1; i <= 16; i++) {
      const at = isoPlus(ISSUED, 60_000 + i * 60_000);
      dev = renewed(dev, at);
      links.push(next(alice, links[links.length - 1], { renew: dev, by: dev, issuedAt: at }));
    }
    return links;
  }

  it("goes as the door to read it through, and Carol reads it there from the version she holds", async () => {
    const chain = longChain();
    const proof = await makeRosterProofSource({
      records: recordsOf(contactOfCarol()),
      ownChain: async () => chain,
      nowMin: () => NOW_MIN,
    }).rosterProofFor(CAROL);
    expect(proof!.links).toHaveLength(chain.length - 1);
    const sealed = rosterHandshakeOf(proof!, ENVELOPE, ALICE, newPhone.deviceId);
    // MUTATION: the links cut to what fits — Carol's walk meets a gap and refuses it.
    expect(sealed.kind).toBe(DEPOSIT_KIND.ROSTER_HANDSHAKE);
    expect(readRosterHandshakeBody(sealed.body).proof).toEqual({
      form: "door",
      doorToken: "new-phone-door.mac",
    });

    // Carol reads the door (the chain after v1, the new phone served) and judges the phone.
    const c = await carol();
    const verdict = await c.rosters.acceptCarried!(ALICE, newPhone.deviceId, {
      form: "door",
      doorToken: "new-phone-door.mac",
    });
    expect(verdict).toEqual({ kind: "listed", rosterVersion: 2, advanced: true });
    expect(c.doorReads).toEqual([{ pool: "msg", claim_prekeys: false, after_roster_version: 1 }]);
    expect(c.cache.get(ALICE)?.keys.rosterVersion).toBe(2);
  });

  it("with no door of ours handed to them either: the handshake goes as it is, said by name — never truncated", async () => {
    const warn = jest.spyOn(logger, "warn");
    const chain = longChain();
    const proof = await makeRosterProofSource({
      records: recordsOf(contactOfCarol({ doors_to_peer: [] })),
      ownChain: async () => chain,
      nowMin: () => NOW_MIN,
    }).rosterProofFor(CAROL);
    expect(proof!.doorToken).toBeNull();
    const sealed = rosterHandshakeOf(proof!, ENVELOPE, ALICE, newPhone.deviceId);
    expect(sealed).toEqual({ kind: DEPOSIT_KIND.HANDSHAKE, body: ENVELOPE });
    expect(warn).toHaveBeenCalledWith(
      "delivery.roster_proof_unsent",
      expect.objectContaining({ reason: "too-large-and-no-door", links: chain.length - 1 }),
    );
  });

  it("a door that answers for another account is refused by name", async () => {
    const c = await carol();
    const rosters = makeSenderRosters({
      ...c.keys,
      doors: c.doors,
      closeDoorNow: async () => undefined,
      tokens: { callWithToken: async () => ({ user_id: CAROL, roster: {}, devices: [] }) },
    });
    // MUTATION: the account not compared — another account's roster judges Alice's phone.
    expect(
      await rosters.acceptCarried!(ALICE, newPhone.deviceId, { form: "door", doorToken: "x.y" }),
    ).toEqual({ kind: "refused", reason: "ROSTER_PROOF_DOOR_MISMATCH" });
  });
});

describe("refused door-form reads in a page are bounded per hinted account; past the bound the deposit waits for the retry pass, which reads it", () => {
  it("four refused reads in a window; the fifth 0x06 of that account waits `roster-rate-limited`, never refused; the retry pass and the next window read", async () => {
    const c = await carol();
    let now = Date.parse(SERVER_NOW);
    const reads: string[] = [];
    const rosters = makeSenderRosters({
      ...c.keys,
      clock: { nowMs: () => now },
      doors: c.doors,
      closeDoorNow: async () => undefined,
      tokens: {
        callWithToken: async (t: string, _op: string, p: Record<string, unknown>) => {
          reads.push(t);
          if (t.startsWith("junk")) {
            throw new RpcError({ code: "DOOR_CLOSED", message: "no door", retryable: false });
          }
          return (await c.doors.awaitsHandover())
            ? {
                user_id: ALICE,
                roster: servedRoster(
                  [v1, v2].filter(l => l.rosterVersion > (p.after_roster_version as number)),
                  2,
                ),
                devices: [newPhone].map(servedDevice),
              }
            : null;
        },
      } as never,
    });
    const junk = (n: number) => ({ form: "door" as const, doorToken: `junk-${n}.mac` });
    for (let i = 0; i < DOOR_FORM_REFUSED_READS_PER_PERIOD; i++) {
      expect(await rosters.acceptCarried!(ALICE, newPhone.deviceId, junk(i))).toEqual({
        kind: "refused",
        reason: "door:DOOR_CLOSED",
      });
    }
    // MUTATION (no budget): a fifth door.keys read for a fifth junk token.
    await expect(rosters.acceptCarried!(ALICE, newPhone.deviceId, junk(9))).rejects.toThrow(
      DoorFormReadsSpentError,
    );
    // The genuine proof of the same account waits with it (the sender is unproved before the open).
    await expect(
      rosters.acceptCarried!(ALICE, newPhone.deviceId, { form: "door", doorToken: "good.mac" }),
    ).rejects.toThrow(DoorFormReadsSpentError);
    expect(reads).toHaveLength(DOOR_FORM_REFUSED_READS_PER_PERIOD);
    // A junk token already refused is answered from the memo: no read, nothing spent.
    // MUTATION (a refusal not kept): every retry pass reads each held junk deposit's door again.
    expect(await rosters.acceptCarried!(ALICE, newPhone.deviceId, junk(0))).toEqual({
      kind: "refused",
      reason: "door:DOOR_CLOSED",
    });
    expect(reads).toHaveLength(DOOR_FORM_REFUSED_READS_PER_PERIOD);
    // The retry pass is never budgeted: the hint is unauthenticated, so a forger
    // may move a genuine proof out of the page, never keep it from being read.
    // MUTATION (the retry pass budgeted too): a stream of forged 0x06 starves the genuine one.
    expect(
      await rosters.acceptCarried!(
        ALICE,
        newPhone.deviceId,
        { form: "door", doorToken: "good.mac" },
        { where: "retry" },
      ),
    ).toMatchObject({ kind: "listed", rosterVersion: 2 });
    expect(reads).toHaveLength(DOOR_FORM_REFUSED_READS_PER_PERIOD + 1);
    // The page's window is shorter than the retry period: past it, the page reads again.
    now += DOOR_FORM_PAGE_BUDGET.windowMs + 1;
    expect(DOOR_FORM_PAGE_BUDGET.windowMs).toBeLessThan(DEPOSITS_WAITING.retryEveryMs);
    expect(
      await rosters.acceptCarried!(ALICE, newPhone.deviceId, {
        form: "door",
        doorToken: "good.mac",
      }),
    ).toMatchObject({ kind: "listed", rosterVersion: 2 });
  });

  it("in the page: the spent budget files the 0x06 as `roster-rate-limited`", async () => {
    // The doors answer only once released: reads made side by side would all be in flight at once.
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    let sockets = 0;
    const c = await carol({
      tokenCall: async () => {
        sockets += 1;
        await gate;
        throw new RpcError({ code: "DOOR_CLOSED", message: "no door", retryable: false });
      },
    });
    const deposits = Array.from({ length: DOOR_FORM_REFUSED_READS_PER_PERIOD + 1 }, (_, i) => {
      const sealed = rosterHandshakeOf(
        handedDoorProof(null, `junk-${i}.mac`, 1),
        ENVELOPE,
        ALICE,
        newPhone.deviceId,
      );
      return {
        seq: 60 + i,
        blob: deposit(sealed.kind, sealed.body),
        deposited_min: NOW_MIN,
        door_kind: "contact" as const,
        type: "door.handover",
      };
    });
    await c.page(deposits);
    // A page reads no door: every 0x06 is held for its proof's door, and the doors are read
    // off the page one after another, so the budget counts each answer before the next read.
    release();
    await c.pipeline.proofDoorReadsSettled();
    // Four refused reads, then the budget: the fifth door is not read.
    expect(sockets).toBe(DOOR_FORM_REFUSED_READS_PER_PERIOD);
    const woken = (seq: number) =>
      (
        f.raw.prepare(`SELECT woken_ms FROM deposits_waiting WHERE mailbox_seq = ?`).get(seq) as {
          woken_ms: number | null;
        }
      ).woken_ms;
    const last = c.heldWhys().find(w => w.seq === 60 + DOOR_FORM_REFUSED_READS_PER_PERIOD);
    expect(last).toEqual({
      seq: 60 + DOOR_FORM_REFUSED_READS_PER_PERIOD,
      why: "proof-door-unread",
    });
    // The four refused reads were answered (remembered) and woke their own deposits; past the
    // budget the fifth door is not read and its deposit is not woken: the sweep's retry pass reads
    // it, unbudgeted.
    // MUTATION (wakeProofDoorWaits by sender alone, not by the door's tag): the fifth is woken by
    // the others' reads, and the retry pass reads its door unbudgeted.
    expect(woken(60 + DOOR_FORM_REFUSED_READS_PER_PERIOD)).toBeNull();
    for (let i = 0; i < DOOR_FORM_REFUSED_READS_PER_PERIOD; i++) {
      expect(woken(60 + i)).not.toBeNull();
    }
  });
});

describe("the proof source: from the version the contact said, nothing when it holds our head", () => {
  const source = (contact: ContactBody | null) =>
    makeRosterProofSource({
      records: recordsOf(contact),
      ownChain: async () => [v1, v2],
      nowMin: () => NOW_MIN,
    });

  it("nothing for a contact that holds our head, or for no contact at all", async () => {
    expect(await source(contactOfCarol({ peer_holds_roster: 2 })).rosterProofFor(CAROL)).toBeNull();
    expect(await source(null).rosterProofFor(CAROL)).toBeNull();
  });

  it("from genesis for a contact that never said what it holds; the newest live door beside it", async () => {
    const proof = await source(
      contactOfCarol({
        peer_holds_roster: undefined,
        doors_to_peer: [
          { ...contactOfCarol().doors_to_peer[0], token: "older.mac", expires_min: NOW_MIN + 10 },
          { ...contactOfCarol().doors_to_peer[0], token: "dead.mac", expires_min: NOW_MIN - 1 },
          { ...contactOfCarol().doors_to_peer[0], token: "newest.mac", expires_min: NOW_MIN + 99 },
        ],
      }),
    ).rosterProofFor(CAROL);
    expect(proof!.links.map(l => l.rosterVersion)).toEqual([1, 2]);
    expect(proof!.doorToken).toBe("newest.mac");
    // The links the proof carries are the chain's, parsed back exactly.
    const body = rosterHandshakeOf(proof!, ENVELOPE, ALICE, newPhone.deviceId).body;
    const wire = readRosterProof(parseCanonical(body)[0]);
    if (wire.form !== "links") throw new Error("not links");
    expect(proofLinks(wire, ALICE).map(l => l.rosterVersion)).toEqual([1, 2]);
  });
});

describe("a refresh that found no door is asked again when a door merges", () => {
  it("is remembered, not dropped: a merged door asks again, and so does a reconnect", async () => {
    jest.useFakeTimers();
    try {
      let door = false;
      const refreshes: string[] = [];
      const refresher = new SenderTrustRefresher({
        refresh: async userId => {
          refreshes.push(userId);
          if (!door) throw new NoSharedConversationError(userId, "no-open-door");
          return { readRoster: true };
        },
        reopen: async () => undefined,
        now: () => Date.now(),
      });
      refresher.unknown(ALICE, newPhone.deviceId, "not in roster v1");
      await jest.advanceTimersByTimeAsync(1);
      expect(refreshes).toEqual([ALICE]);
      // A door of someone else's merging asks nothing.
      refresher.doorArrived(CAROL);
      await jest.advanceTimersByTimeAsync(31_000);
      expect(refreshes).toEqual([ALICE]);
      // Alice's hand-over merges her door: asked again (after the cooldown), and it reads.
      door = true;
      refresher.doorArrived(ALICE);
      await jest.advanceTimersByTimeAsync(31_000);
      // MUTATION: `no-open-door` dropped like a refusal — nothing asks again.
      expect(refreshes).toEqual([ALICE, ALICE]);
      // Read: nothing is remembered any more, and a reconnect asks nothing.
      refresher.reconnected();
      await jest.advanceTimersByTimeAsync(31_000);
      expect(refreshes).toEqual([ALICE, ALICE]);

      // Remembered again, a reconnect asks again.
      door = false;
      refresher.request(ALICE);
      await jest.advanceTimersByTimeAsync(31_000);
      expect(refreshes).toHaveLength(3);
      refresher.reconnected();
      await jest.advanceTimersByTimeAsync(31_000);
      expect(refreshes).toHaveLength(4);
      await refresher.stop();
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("what a carried proof may stand in for", () => {
  const thirdPhone = testDevice(alice, "android-third", 0x54);
  // Alice removes the new phone at v3 (the 6 words again), listing a third phone.
  const v3 = next(alice, v2, {
    remove: [newPhone.deviceId],
    add: [thirdPhone],
    by: "recovery",
    issuedAt: isoPlus(ISSUED, 120_000),
  });
  const proofOf = (links: SignedRoster[], floor: number) =>
    rosterHandshakeOf(
      { links, doorToken: null, floor, head: links[links.length - 1].rosterVersion },
      ENVELOPE,
      ALICE,
      newPhone.deviceId,
    );

  it("a device removed after the version Carol holds is read through her open door, never stood on its old proof", async () => {
    const c = await carol({ held: [v1, v2] });
    // The server holds v3 now; Carol holds v2 and an open door of Alice's.
    c.servedNow.chain = [v1, v2, v3];
    c.servedNow.devices = [thirdPhone];
    c.doorsOfAlice.open = {
      doorId: "b".repeat(32),
      token: "live-door.mac",
      expiresMin: NOW_MIN + 1000,
      handshake: null,
    };
    // The removed phone carries genuine links ending at v2, where it is listed.
    const sealed = proofOf([v2], 1);
    await c.page([
      {
        seq: 20,
        blob: deposit(sealed.kind, sealed.body),
        deposited_min: NOW_MIN,
        door_kind: "contact",
        type: "door.handover",
      },
    ]);
    // The page reads her door where it judges the deposit: nothing is held to be read again.
    // MUTATION (held "stale" in the page): no read here, the deposit opened again later.
    // MUTATION: `listed` alone answers "ready" — no door read, the phone opened against v2.
    expect(c.doorReads).toHaveLength(1);
    // Judged by what the read served: the removed phone is not listed at v3, and its deposit waits
    // as unverified (never opened on its old proof).
    expect(c.heldWhys()).toEqual([{ seq: 20, why: "sender-unverified" }]);
    expect(c.trust.state.roster?.roster_version).toBe(3);
    expect(c.opened.at(-1)).toMatchObject({ seq: 20, listed: false });
    expect(c.applied).toEqual([]);
  });

  it("Carol still holds the old phone's doors: each DOOR_CLOSED is marked, no intro door is read, and the proof stands", async () => {
    const c = await carol();
    const old = (n: string): HeldDoor => ({
      doorId: n.repeat(32),
      token: `old-${n}.mac`,
      expiresMin: NOW_MIN + 1000,
      handshake: null,
    });
    c.doorsOfAlice.dead = [old("1"), old("2")];
    // After the dead doors: only Alice's intro door, which a freshness check never reads.
    c.doorsOfAlice.open = {
      doorId: "9".repeat(32),
      token: "intro.mac",
      expiresMin: NOW_MIN + 1000,
      handshake: {
        replyDoorToken: "r",
        replyDoorId: "8".repeat(32),
        replyDoorExpiresAtMin: NOW_MIN + 1000,
        paysIntroToken: true,
      },
    };
    const proof = await makeRosterProofSource({
      records: recordsOf(contactOfCarol()),
      ownChain: async () => [v1, v2],
      nowMin: () => NOW_MIN,
    }).rosterProofFor(CAROL);
    const sealed = rosterHandshakeOf(proof!, ENVELOPE, ALICE, newPhone.deviceId);
    await c.page([
      {
        seq: 30,
        blob: deposit(sealed.kind, sealed.body),
        deposited_min: NOW_MIN,
        door_kind: "contact",
        type: "door.handover",
      },
    ]);
    // Read in the page, where the deposit is judged: no retry pass is needed.
    // MUTATION: DOOR_CLOSED rethrown — the hand-over carrying the new door is dropped.
    expect(c.doorsOfAlice.marked).toEqual(["1".repeat(32), "2".repeat(32)]);
    expect(c.doorReads).toEqual([{ dead: "1".repeat(32) }, { dead: "2".repeat(32) }]);
    expect(c.applied).toEqual([{ seq: 30, type: "door.handover" }]);
  });

  it("the door form reads only for a pinned contact, once per roster version held", async () => {
    // Never pinned: refused by name, no door read.
    const fresh = carolTrust();
    const unpinned = makeSenderRosters({
      selfUserId: CAROL,
      caller: { call: async () => ({}) },
      verifier: fresh.verifier,
      ownKeys: async () => {
        throw new Error("no own read");
      },
      refreshOwnRoster: async () => undefined,
      cache: new ServedKeysCache(),
      afterRosterVersion: async () => 0,
      introTokenFor: async () => {
        throw new Error("no intro");
      },
      introTokenRefused: () => undefined,
      clock: { nowMs: () => Date.parse(SERVER_NOW) },
      doors: {
        contactDoorsFor: async () => [],
        closeDoorsOfUnlistedIssuers: async () => 0,
        closedDoorToken: async () => false,
        closedDoorIssuers: async () => new Set<string>(),
        ownDoor: async () => null,
        awaitsHandover: async () => true,
      },
      closeDoorNow: async () => undefined,
      tokens: {
        callWithToken: async () => {
          throw new Error("an unpinned account's door is never read");
        },
      },
    } as never);
    // MUTATION: read for any account — a stranger's 0x06 pins a key of its choosing.
    expect(
      await unpinned.acceptCarried!(ALICE, newPhone.deviceId, { form: "door", doorToken: "x.y" }),
    ).toEqual({ kind: "refused", reason: "anchor-unpinned" });
    expect(fresh.state.anchor).toBeNull();

    // Pinned, but not a relation a hand-over comes from: refused, no read.
    const c = await carol();
    c.doorsOfAlice.relation = false;
    expect(
      await c.rosters.acceptCarried!(ALICE, newPhone.deviceId, { form: "door", doorToken: "x.y" }),
    ).toEqual({ kind: "refused", reason: "door-form-not-a-contact" });
    expect(c.doorReads).toEqual([]);

    // A contact: one read, remembered at the version held when asked (v1) and at the version it
    // moved the roster to (v2): asked again at v2, the answer is the remembered one.
    c.doorsOfAlice.relation = true;
    const form = { form: "door" as const, doorToken: "new-phone-door.mac" };
    expect(await c.rosters.acceptCarried!(ALICE, newPhone.deviceId, form)).toMatchObject({
      kind: "listed",
      rosterVersion: 2,
    });
    expect(await c.rosters.acceptCarried!(ALICE, newPhone.deviceId, form)).toMatchObject({
      kind: "listed",
      rosterVersion: 2,
    });
    // The third, with the held keys gone stale, is answered from what the read proved:
    // listed, never "already read".
    c.cache.clear();
    // MUTATION: no memo — every 0x06 of a contact costs a door.keys read.
    expect(await c.rosters.acceptCarried!(ALICE, newPhone.deviceId, form)).toEqual({
      kind: "listed",
      rosterVersion: 2,
      advanced: false,
    });
    expect(c.doorReads).toHaveLength(1);
  });

  it("a segment refused at a later link still reviews the part that moved the roster", async () => {
    const c = await carol();
    const forgedV3 = next(alice, v2, {
      remove: [newPhone.deviceId],
      add: [thirdPhone],
      by: "recovery",
      issuedAt: isoPlus(ISSUED, 120_000),
      cosignWith: thirdPhone.secretKey,
    });
    const sealed = proofOf([v2, forgedV3], 1);
    await c.page([
      {
        seq: 21,
        blob: deposit(sealed.kind, sealed.body),
        deposited_min: NOW_MIN,
        door_kind: "contact",
        type: "message.new",
      },
    ]);
    // v2 was genuine and is stored; the forged v3 refused.
    expect(c.trust.state.roster?.roster_version).toBe(2);
    // MUTATION: `advancedTo` left out — what waited for Alice is not asked again.
    expect(c.reviewed).toEqual([{ userId: ALICE, rosterVersion: 2 }]);
  });
});

describe("The recovered phone's next deposit, after the proof it carried", () => {
  /** A door of the old phone's that served Carol v1, and Alice's intro door the server refuses. */
  const oldContactDoor: HeldDoor = {
    doorId: "c".repeat(32),
    token: "old-contact.mac",
    expiresMin: NOW_MIN + 1000,
    handshake: null,
  };
  const deadIntroDoor: HeldDoor = {
    doorId: "9".repeat(32),
    token: "intro.mac",
    expiresMin: NOW_MIN + 1000,
    handshake: {
      replyDoorToken: "r",
      replyDoorId: "8".repeat(32),
      replyDoorExpiresAtMin: NOW_MIN + 1000,
      paysIntroToken: true,
    },
  };

  it("seq 23 takes v2 from the proof; seq 24 (a ratchet, no proof) from the same phone is judged listed by it: no door read, nothing held, applied", async () => {
    const info = jest.spyOn(logger, "info");
    const c = await carol({ realStanding: true });
    // Carol read Alice's keys through the old phone's contact door within the hour: v1 cached.
    c.servedNow.chain = [v1];
    c.servedNow.devices = [oldPhone];
    c.doorsOfAlice.open = oldContactDoor;
    expect(await c.rosters.refreshViaHeldDoor(ALICE)).toBe(true);
    expect(c.cache.get(ALICE)?.keys.rosterVersion).toBe(1);
    c.doorReads.length = 0;
    const listingsBefore = c.contactListings();
    // Then the old contact doors were closed; only the intro door (dead at the gateway) is left.
    c.doorsOfAlice.open = deadIntroDoor;
    const sealed = rosterHandshakeOf(
      { links: [v2], doorToken: null, floor: 1, head: 2 },
      ENVELOPE,
      ALICE,
      newPhone.deviceId,
    );
    expect(
      await c.page([
        {
          seq: 23,
          blob: deposit(sealed.kind, sealed.body),
          deposited_min: NOW_MIN,
          door_kind: "contact",
          type: "message.new",
        },
        {
          seq: 24,
          blob: deposit(DEPOSIT_KIND.RATCHET, new Uint8Array([2, 9, 9])),
          deposited_min: NOW_MIN,
          door_kind: "contact",
          type: "message.new",
        },
      ]),
    ).toBe(24);
    expect(info).toHaveBeenCalledWith(
      "mailbox.roster_proof_taken",
      expect.objectContaining({ seq: 23, roster_version: 2, advanced: true, listed: true }),
    );
    // The advance is told to the group plane: the groups listing Alice read their logs.
    // MUTATION (not told): the new phone's first group key parks behind an unread entry.
    expect(c.advanced).toEqual([{ userId: ALICE, rosterVersion: 2 }]);
    // The proof's roster is the roster: the cache judges by v2, the phone's credential admitted.
    expect(c.cache.get(ALICE)).toMatchObject({ source: "carried", keys: { rosterVersion: 2 } });
    // MUTATION (the cache left at v1): seq 24 is judged unlisted by v1, its door read asked for,
    //   and it waits held — never applied.
    expect(c.applied).toEqual([
      { seq: 23, type: "message.new" },
      { seq: 24, type: "message.new" },
    ]);
    expect(c.doorReads).toEqual([]);
    // Seq 23's freshness check listed the contact doors (none); seq 24 asked for no read at all.
    expect(c.contactListings() - listingsBefore).toBe(1);
    expect(f.raw.prepare(`SELECT COUNT(*) AS n FROM deposits_waiting`).get()).toEqual({ n: 0 });

    // After the hand-over, the phone's message in a group it shares with Carol: its certificate's
    // device is judged by the same rule as its ratchet deposits — the credential its handshake
    // carried, admitted against the carried v2.
    // MUTATION (the group opener judged by the served keys alone): refused
    //   SENDER_CERT_DEVICE_NOT_STANDING "removed" — none are served for a carried roster.
    const warn = jest.spyOn(logger, "warn");
    expect(
      await c.page([
        {
          seq: 25,
          blob: groupDepositBlob(2),
          deposited_min: NOW_MIN,
          door_kind: "contact",
          type: "group.message.new",
        },
      ]),
    ).toBe(25);
    expect(warn).not.toHaveBeenCalledWith("mailbox.deposit_refused", expect.anything());
    expect(c.applied).toContainEqual({ seq: 25, type: "group.message.new" });
    expect(c.doorReads).toEqual([]);
    expect(f.raw.prepare(`SELECT COUNT(*) AS n FROM deposits_waiting`).get()).toEqual({ n: 0 });
  });

  it("the real opener: the handshake's credential, admitted against the carried roster, stands the phone's ratchet deposits; a phone the roster removed stands by nothing", async () => {
    jest
      .spyOn(dmEvent, "openDmEventLayer")
      .mockReturnValue({ content: new Uint8Array(), extensions: {} });
    const standings: unknown[] = [];
    jest.spyOn(senderCert, "verifySenderCert").mockImplementation(async input => {
      standings.push(await input.senderStanding());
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
    const cache = new ServedKeysCache();
    cache.putCarried(ALICE, v2, alice.identity.publicKey, Date.parse(SERVER_NOW));
    const credential = signDeviceCredential(newPhone.credential, alice.identity);
    let handshake = true;
    const opener = makeDepositOpener({
      selfUserId: CAROL,
      selfDeviceId: "carol-1",
      openEnvelope: async () => ({
        ok: true as const,
        plaintext: new Uint8Array([1]),
        senderDeviceId: newPhone.deviceId,
        suite: 1,
        confirmed: false,
        ...(handshake ? { initiatorCredential: credential } : {}),
        commit: async () => async () => undefined,
      }),
      cache,
      heldRosterVersion: async () => 2,
      onRosterBehind: () => undefined,
      afterCommit: () => undefined,
      ownSeal: { seal: async () => "s", open: async () => new Uint8Array() },
      clock: { nowMs: () => Date.parse(SERVER_NOW) },
    } as never);
    const dep = (kind: number) => ({
      deposit: {
        kind,
        senderUserId: ALICE,
        senderDeviceId: newPhone.deviceId,
        body: new Uint8Array([1]),
        tell: DEPOSIT_TELL.NOTHING,
      },
      mailboxSeq: 23,
      depositedMin: NOW_MIN,
    });
    expect(await opener.open(dep(DEPOSIT_KIND.HANDSHAKE), {} as never)).toMatchObject({
      kind: "event",
    });
    handshake = false;
    // MUTATION (`admit` not called): the ratchet is judged by served keys that list nothing —
    //   refused "removed" for good.
    expect(await opener.open(dep(DEPOSIT_KIND.RATCHET), {} as never)).toMatchObject({
      kind: "event",
      event: { senderCredential: { deviceId: newPhone.deviceId } },
    });
    expect(standings).toEqual([
      { standing: true, ed25519Pub: credential.ed25519Pub },
      { standing: true, ed25519Pub: credential.ed25519Pub },
    ]);
    // A later roster that removes the phone (v3, read through a door) stands it by nothing.
    const thirdPhone = testDevice(alice, "android-third", 0x54);
    const v3 = next(alice, v2, {
      remove: [newPhone.deviceId],
      add: [thirdPhone],
      by: "recovery",
      issuedAt: isoPlus(ISSUED, 120_000),
    });
    cache.putCarried(ALICE, v3, alice.identity.publicKey, Date.parse(SERVER_NOW));
    expect(heldStandingOf(cache.get(ALICE), newPhone.deviceId, Date.parse(SERVER_NOW))).toEqual({
      standing: false,
      reason: "removed",
    });
  });
});

describe("A revoked device's carried proof never stands for it", () => {
  // The stolen old phone, removed by the owner's recovery at v2, carries genuine links ending at
  // v1 (where it was listed). Carol holds v1, and her only contact doors of Alice's were the
  // stolen phone's: each answers DOOR_CLOSED (or the gateway closes it 4403).
  const stolenDoor = (n: string): HeldDoor => ({
    doorId: n.repeat(32),
    token: `stolen-${n}.mac`,
    expiresMin: NOW_MIN + 1000,
    handshake: null,
  });
  const sealedByStolen = () =>
    rosterHandshakeOf(
      { links: [v1], doorToken: null, floor: 0, head: 1 },
      ENVELOPE,
      ALICE,
      oldPhone.deviceId,
    );

  it("its own doors closed in the walk: held, its hand-over not taken", async () => {
    const warn = jest.spyOn(logger, "warn");
    const c = await carol();
    c.doorsOfAlice.dead = [stolenDoor("1"), stolenDoor("2")];
    for (const d of c.doorsOfAlice.dead) c.doorsOfAlice.issuers.set(d.doorId, oldPhone.deviceId);
    const sealed = sealedByStolen();
    expect(
      await c.page([
        {
          seq: 40,
          blob: deposit(sealed.kind, sealed.body, oldPhone.deviceId),
          deposited_min: NOW_MIN,
          door_kind: "contact",
          type: "door.handover",
        },
      ]),
    ).toBe(40);
    // Its doors are walked where the deposit is judged, in the page.
    expect(c.doorsOfAlice.marked).toEqual(["1".repeat(32), "2".repeat(32)]);
    // MUTATION (the closed doors' issuers not asked): the stolen phone's hand-over is taken.
    expect(c.applied).toEqual([]);
    expect(c.opened).toEqual([]);
    expect(warn).toHaveBeenCalledWith("mailbox.roster_proof_device_doors_closed", { seq: 40 });
    expect(
      f.raw.prepare(`SELECT json_extract(payload, '$.why') AS why FROM deposits_waiting`).all(),
    ).toEqual([{ why: "no-roster" }]);
  });

  it("its doors closed by an earlier walk (none left to list): still held", async () => {
    const c = await carol();
    c.doorsOfAlice.marked = ["1".repeat(32)];
    c.doorsOfAlice.issuers.set("1".repeat(32), oldPhone.deviceId);
    const sealed = sealedByStolen();
    await c.page([
      {
        seq: 41,
        blob: deposit(sealed.kind, sealed.body, oldPhone.deviceId),
        deposited_min: NOW_MIN,
        door_kind: "contact",
        type: "door.handover",
      },
    ]);
    expect(c.doorReads).toEqual([]);
    expect(c.applied).toEqual([]);
  });

  it("a device that issued none of the closed doors (the recovered phone) is still judged by its proof", async () => {
    const c = await carol();
    c.doorsOfAlice.marked = ["1".repeat(32)];
    c.doorsOfAlice.issuers.set("1".repeat(32), oldPhone.deviceId);
    const sealed = rosterHandshakeOf(
      { links: [v2], doorToken: null, floor: 1, head: 2 },
      ENVELOPE,
      ALICE,
      newPhone.deviceId,
    );
    await c.page([
      {
        seq: 42,
        blob: deposit(sealed.kind, sealed.body),
        deposited_min: NOW_MIN,
        door_kind: "contact",
        type: "door.handover",
      },
    ]);
    expect(c.applied).toEqual([{ seq: 42, type: "door.handover" }]);
  });
});

describe("door-form proofs, removed devices, a held proof retried", () => {
  it("a 0x06 naming a dead door, or a door of another account, refuses that deposit only: the genuine door-form proof after it is read and listed", async () => {
    const c = await carol({
      tokenCall: async (token, payload) => {
        if (token === "dead.mac") {
          throw new RpcError({ code: "DOOR_CLOSED", message: "closed", retryable: false });
        }
        if (token === "bob.mac") return { user_id: CAROL, roster: {}, devices: [] };
        return {
          user_id: ALICE,
          roster: servedRoster(
            [v1, v2].filter(l => l.rosterVersion > (payload.after_roster_version as number)),
            2,
          ),
          devices: [servedDevice(newPhone)],
        };
      },
    });
    expect(
      await c.rosters.acceptCarried!(ALICE, newPhone.deviceId, {
        form: "door",
        doorToken: "dead.mac",
      }),
    ).toEqual({ kind: "refused", reason: "door:DOOR_CLOSED" });
    expect(
      await c.rosters.acceptCarried!(ALICE, newPhone.deviceId, {
        form: "door",
        doorToken: "bob.mac",
      }),
    ).toEqual({ kind: "refused", reason: "ROSTER_PROOF_DOOR_MISMATCH" });
    // MUTATION (refusals kept, or the token out of the key): refused "door:DOOR_CLOSED" again.
    expect(
      await c.rosters.acceptCarried!(ALICE, newPhone.deviceId, {
        form: "door",
        doorToken: "new-phone-door.mac",
      }),
    ).toEqual({ kind: "listed", rosterVersion: 2, advanced: true });
  });

  it("a held 0x06 whose proof door does not answer is asked again by that name, never opened unjudged", async () => {
    const c = await carol({
      tokenCall: async () => {
        throw new DoorSocketError("unopened", "the socket failed", { attempts: 1, retryAtMs: 0 });
      },
    });
    const sealed = rosterHandshakeOf(
      { links: [], doorToken: "new-phone-door.mac", floor: 1, head: 2 },
      ENVELOPE,
      ALICE,
      newPhone.deviceId,
    );
    expect(sealed.kind).toBe(DEPOSIT_KIND.ROSTER_HANDSHAKE);
    await c.page([
      {
        seq: 51,
        blob: deposit(sealed.kind, sealed.body),
        deposited_min: NOW_MIN,
        door_kind: "contact",
        type: "door.handover",
      },
    ]);
    const why = () =>
      f.raw
        .prepare(
          `SELECT json_extract(payload, '$.why') AS why, json_extract(payload, '$.deposit_kind') AS kind
             FROM deposits_waiting`,
        )
        .all();
    // A page reads no door: held for the proof's door, read off the page; a read that did not
    // answer wakes nothing.
    await c.pipeline.proofDoorReadsSettled();
    expect(why()).toEqual([{ why: "proof-door-unread", kind: DEPOSIT_KIND.ROSTER_HANDSHAKE }]);
    await c.waiting.makeDueFor(ALICE, Date.now());
    await c.pipeline.retryWaiting();
    // MUTATION (`carried.unreadable` ignored on retry): judged by what is held, refiled "no-roster".
    expect(why()).toEqual([{ why: "roster-unreadable", kind: DEPOSIT_KIND.ROSTER_HANDSHAKE }]);
    expect(c.opened).toEqual([]);
  });
});

describe("the seal-time proof: a hand-over whose peer stated no other door carries its own door, whatever Carol holds", () => {
  const thirdPhone = testDevice(alice, "android-third", 0x55);
  // Alice removes the new phone at v3 and lists a third phone.
  const v3 = next(alice, v2, {
    remove: [newPhone.deviceId],
    add: [thirdPhone],
    by: "recovery",
    issuedAt: isoPlus(ISSUED, 120_000),
  });
  const deadDoor = (n: string): HeldDoor => ({
    doorId: n.repeat(32),
    token: `old-${n}.mac`,
    expiresMin: NOW_MIN + 1000,
    handshake: null,
  });

  it("Carol at Alice's head, every door of Alice's she held revoked by the rotation: the 0x06 door form is read under the pin, the live phone ready, the hand-over applied", async () => {
    // Carol holds v2 (Alice's head): `rosterProofFor` has nothing to carry.
    const c = await carol({ held: [v1, v2] });
    expect(
      await makeRosterProofSource({
        records: recordsOf(contactOfCarol({ peer_holds_roster: 2 })),
        ownChain: async () => [v1, v2],
        nowMin: () => NOW_MIN,
      }).rosterProofFor(CAROL),
    ).toBeNull();
    // The rotation revoked every door Alice had handed her: each answers DOOR_CLOSED.
    c.doorsOfAlice.dead = [deadDoor("1"), deadDoor("2")];
    for (const d of c.doorsOfAlice.dead) c.doorsOfAlice.issuers.set(d.doorId, newPhone.deviceId);
    const sealed = rosterHandshakeOf(
      handedDoorProof(null, "rotated-door.mac", 2),
      ENVELOPE,
      ALICE,
      newPhone.deviceId,
    );
    // MUTATION (null at the head): a bare ratchet, and Carol holds no live door to judge it by.
    expect(sealed.kind).toBe(DEPOSIT_KIND.ROSTER_HANDSHAKE);
    expect(readRosterHandshakeBody(sealed.body).proof).toEqual({
      form: "door",
      doorToken: "rotated-door.mac",
    });
    await c.page([
      {
        seq: 40,
        blob: deposit(sealed.kind, sealed.body),
        deposited_min: NOW_MIN,
        door_kind: "contact",
        type: "door.handover",
      },
    ]);
    await c.retry();
    // One read: the proof's own door, from the version Carol holds. No dead door asked.
    expect(c.doorReads).toEqual([{ pool: "msg", claim_prekeys: false, after_roster_version: 2 }]);
    expect(c.opened.at(-1)).toMatchObject({ seq: 40, kind: DEPOSIT_KIND.HANDSHAKE, listed: true });
    expect(c.applied).toEqual([{ seq: 40, type: "door.handover" }]);
  });

  it("a revoked phone naming a sibling's live door is refused: the door's answer is the head, which does not list it", async () => {
    const c = await carol({ held: [v1, v2] });
    c.servedNow.chain = [v1, v2, v3];
    c.servedNow.devices = [thirdPhone];
    c.doorsOfAlice.dead = [deadDoor("3")];
    for (const d of c.doorsOfAlice.dead) c.doorsOfAlice.issuers.set(d.doorId, newPhone.deviceId);
    // The removed new phone copies the third phone's door into its own 0x06.
    const sealed = rosterHandshakeOf(
      handedDoorProof(null, "third-phone-door.mac", 2),
      ENVELOPE,
      ALICE,
      newPhone.deviceId,
    );
    const verdict = await c.rosters.acceptCarried!(ALICE, newPhone.deviceId, {
      form: "door",
      doorToken: "third-phone-door.mac",
    });
    // MUTATION (a door's answer believed for any device): "listed", and the stolen phone in.
    expect(verdict).toMatchObject({ kind: "not-listed", rosterVersion: 3 });
    await c.page([
      {
        seq: 41,
        blob: deposit(sealed.kind, sealed.body),
        deposited_min: NOW_MIN,
        door_kind: "contact",
        type: "door.handover",
      },
    ]);
    await c.retry();
    expect(c.trust.state.roster?.roster_version).toBe(3);
    expect(c.applied).toEqual([]);
  });
});

describe("A proof of an account this device never pinned (`anchor-unpinned`)", () => {
  /** Alice's new phone's hand-over, proving v2 from the v1 Carol's OLD database said it held. */
  async function handoverFromV1(): Promise<string> {
    const proof = await makeRosterProofSource({
      records: recordsOf(contactOfCarol()),
      ownChain: async () => [v1, v2],
      nowMin: () => NOW_MIN,
    }).rosterProofFor(CAROL);
    const sealed = rosterHandshakeOf(proof!, ENVELOPE, ALICE, newPhone.deviceId);
    return deposit(sealed.kind, sealed.body);
  }
  const SEQ = 17;
  const pinWait = () =>
    f.raw
      .prepare(
        `SELECT json_extract(payload, '$.why') AS why, next_try_ms, woken_ms FROM deposits_waiting
          WHERE mailbox_seq = ?`,
      )
      .get(SEQ) as { why: string; next_try_ms: number; woken_ms: number | null } | undefined;
  /** A pin of Alice landing by another road (a group's roster read): the table, and the judge's. */
  async function pinAlice(c: Awaited<ReturnType<typeof carol>>): Promise<void> {
    await c.trust.verifier.verifyServed(ALICE, servedRoster([v1], 1), []);
    f.raw
      .prepare(
        `INSERT INTO peer_account_identities
           (peer_user_id, account_public_key, succession_version, first_seen_at, updated_at)
         VALUES (?, 'k', 0, '2026-11-27', '2026-11-27')`,
      )
      .run(ALICE);
  }

  it("with no door of Alice's: filed under its own name, swept only at the pin wait's round, said by name", async () => {
    const info = jest.spyOn(logger, "info");
    const c = await carol({ unpinned: true });
    const before = Date.now();
    await c.page([
      {
        seq: SEQ,
        blob: await handoverFromV1(),
        deposited_min: NOW_MIN,
        door_kind: "contact",
        type: "door.handover",
      },
    ]);
    expect(c.applied).toEqual([]);
    // MUTATION: the refusal not named — filed `no-roster`, swept every ten minutes for good.
    const row = pinWait()!;
    expect(row.why).toBe("anchor-unpinned");
    expect(row.woken_ms).toBeNull();
    expect(row.next_try_ms).toBeGreaterThanOrEqual(before + DEPOSITS_WAITING.pinWaitEveryMs);
    expect(info).toHaveBeenCalledWith("mailbox.held_waits_pin", { seq: SEQ, where: "page" });
    info.mockRestore();
  });

  it("a read the retry pass fills never takes the pin wait (`coverHeld`): its proof is not refused again every pass", async () => {
    const warn = jest.spyOn(logger, "warn");
    const c = await carol({ unpinned: true });
    await c.page([
      {
        seq: SEQ,
        blob: await handoverFromV1(),
        deposited_min: NOW_MIN,
        door_kind: "contact",
        type: "door.handover",
      },
    ]);
    // Another held wait the pass reads (a woken one): its read would be filled with held rows.
    await f.db.runInTransaction(tx =>
      c.waiting.insert(tx, {
        wait_id: "other",
        mailbox_seq: 30,
        deposited_min: NOW_MIN,
        form: "held",
        mailbox_id: MAILBOX,
        payload: JSON.stringify({ deposit_kind: DEPOSIT_KIND.HANDSHAKE, why: "sender-known" }),
        sender_user_id: "66666666-6666-4666-8666-666666666666",
        reason: "sender-unknown",
        next_try_ms: Date.now() + DEPOSITS_WAITING.retryEveryMs,
        woken_ms: Date.now(),
        tries: 1,
        created_ms: Date.now(),
      }),
    );
    const handle = jest.spyOn(server, "handle");
    warn.mockClear();
    await c.retry();
    const reads = handle.mock.calls
      .filter(([op]) => op === "mailbox.pull")
      .map(([, p]) => (p as { seqs?: number[] }).seqs ?? []);
    expect(reads.length).toBeGreaterThan(0);
    // MUTATION: pin waits in `coverHeld` — seq 17 is read back and refused again.
    expect(reads.flat()).not.toContain(SEQ);
    expect(warn).not.toHaveBeenCalledWith("mailbox.roster_proof_refused", expect.anything());
    expect(pinWait()!.why).toBe("anchor-unpinned");
    warn.mockRestore();
    handle.mockRestore();
  });

  it("the pin landing by another road wakes it at the next pass: the proof is taken and the hand-over applied", async () => {
    const info = jest.spyOn(logger, "info");
    const c = await carol({ unpinned: true });
    await c.page([
      {
        seq: SEQ,
        blob: await handoverFromV1(),
        deposited_min: NOW_MIN,
        door_kind: "contact",
        type: "door.handover",
      },
    ]);
    await pinAlice(c);
    await c.retry();
    // MUTATION: no `wakePinnedWaits` — the wait sleeps out its day-long round.
    expect(info).toHaveBeenCalledWith("mailbox.held_pin_landed", { count: 1 });
    expect(c.applied).toEqual([{ seq: SEQ, type: "door.handover" }]);
    expect(c.trust.state.roster?.roster_version).toBe(2);
    expect(pinWait()).toBeUndefined();
    info.mockRestore();
  });

  it("an account on the vanish tombstone wakes nothing (its kept pin is no pin)", async () => {
    const c = await carol({ unpinned: true });
    await c.page([
      {
        seq: SEQ,
        blob: await handoverFromV1(),
        deposited_min: NOW_MIN,
        door_kind: "contact",
        type: "door.handover",
      },
    ]);
    await pinAlice(c);
    f.raw.prepare(`INSERT INTO purged_users (user_id, purged_at) VALUES (?, 'x')`).run(ALICE);
    // MUTATION: the purge filter dropped — the wait is woken.
    expect(await c.waiting.wakePinnedWaits(Date.now())).toBe(0);
  });

  it("with a contact door of Alice's: the page reads it (which pins), and the hand-over opens — no pin wait", async () => {
    const c = await carol({ unpinned: true });
    c.doorsOfAlice.open = {
      doorId: "d".repeat(32),
      token: "old-door.mac",
      expiresMin: NOW_MIN + 1000,
      handshake: null,
    };
    await c.page([
      {
        seq: SEQ,
        blob: await handoverFromV1(),
        deposited_min: NOW_MIN,
        door_kind: "contact",
        type: "door.handover",
      },
    ]);
    // Read where it is judged: nothing held, no retry pass needed.
    // MUTATION (held "stale" in the page): a roster-stale wait, opened again later.
    expect(c.trust.state.anchor).not.toBeNull();
    expect(c.applied).toEqual([{ seq: SEQ, type: "door.handover" }]);
    expect(pinWait()).toBeUndefined();
  });
});

describe("a page reads no door for a door-form proof", () => {
  const doorFormDeposit = (seq: number, token: string) => {
    const sealed = rosterHandshakeOf(
      { links: [], doorToken: token, floor: 1, head: 2 },
      ENVELOPE,
      ALICE,
      newPhone.deviceId,
    );
    return {
      seq,
      blob: deposit(sealed.kind, sealed.body),
      deposited_min: NOW_MIN,
      door_kind: "contact" as const,
      type: "door.handover",
    };
  };
  const linksDeposit = (seq: number) => {
    const sealed = rosterHandshakeOf(
      { links: [v2], doorToken: null, floor: 1, head: 2 },
      ENVELOPE,
      ALICE,
      newPhone.deviceId,
    );
    return {
      seq,
      blob: deposit(sealed.kind, sealed.body),
      deposited_min: NOW_MIN,
      door_kind: "contact" as const,
      type: "door.handover",
    };
  };

  it("a page of 64 with ten door-form proofs settles with zero socket calls; the reads land off the page, once per door", async () => {
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    const sockets: string[] = [];
    // Carol holds v2 already: the links-form proofs beside move nothing, and every door read is
    // remembered at the version the retry pass holds too.
    const c = await carol({
      held: [v1, v2],
      tokenCall: async (token, payload) => {
        sockets.push(token);
        // A door that does not answer until released: a page that read it inline would hang.
        await gate;
        return {
          user_id: ALICE,
          roster: servedRoster(
            [v1, v2].filter(l => l.rosterVersion > (payload.after_roster_version as number)),
            2,
          ),
          devices: [servedDevice(newPhone)],
        };
      },
    });
    // How many of the account's off-page reads are in flight at once.
    const inner = c.rosters.acceptCarried!;
    let inFlight = 0;
    let mostInFlight = 0;
    c.rosters.acceptCarried = async (u, d, p, o) => {
      if (o?.where !== "page-read") return inner(u, d, p, o);
      inFlight += 1;
      mostInFlight = Math.max(mostInFlight, inFlight);
      try {
        return await inner(u, d, p, o);
      } finally {
        inFlight -= 1;
      }
    };
    // Ten door-form proofs naming five doors (two each), among fifty-four links-form proofs.
    const deposits = Array.from({ length: 64 }, (_, i) =>
      i % 6 === 0 && i < 60
        ? doorFormDeposit(100 + i, `door-${(i / 6) % 5}.mac`)
        : linksDeposit(100 + i),
    );
    expect(deposits.filter(d => d.type === "door.handover").length).toBe(64);
    const settled = await Promise.race([
      c.page(deposits),
      new Promise<"hung">(r => setTimeout(() => r("hung"), 2_000)),
    ]);
    // MUTATION (the page passing `where: "page-read"`, the read inline): "hung" — the page waits
    // on the first door that does not answer, every other deposit behind it.
    expect(settled).toBe(163);
    // The door-form ones wait by name, for their door's read.
    const owed = (c.heldWhys() as Array<{ seq: number; why: string }>).filter(
      w => w.why === "proof-door-unread",
    );
    expect(owed.map(w => w.seq)).toEqual([100, 106, 112, 118, 124, 130, 136, 142, 148, 154]);
    release();
    await c.pipeline!.proofDoorReadsSettled();
    // The account's reads one after another, so the page budget counts each answer.
    // MUTATION (startProofDoorRead: reads side by side): five in flight at once.
    expect(mostInFlight).toBe(1);
    // One socket per door, never one per deposit (single flight per token).
    expect([...sockets].sort()).toEqual([
      "door-0.mac",
      "door-1.mac",
      "door-2.mac",
      "door-3.mac",
      "door-4.mac",
    ]);
    // Their landing woke what they held; the retry pass judges them by the remembered answer,
    // with no socket of its own.
    await c.retry();
    expect(sockets).toHaveLength(5);
    expect(c.heldWhys()).toEqual([]);
  });

  it("a remembered answer is taken inline in the page", async () => {
    const sockets: string[] = [];
    const c = await carol({
      held: [v1, v2],
      tokenCall: async (token, payload) => {
        sockets.push(token);
        return {
          user_id: ALICE,
          roster: servedRoster(
            [v1, v2].filter(l => l.rosterVersion > (payload.after_roster_version as number)),
            2,
          ),
          devices: [servedDevice(newPhone)],
        };
      },
    });
    await c.page([doorFormDeposit(200, "door-a.mac")]);
    await c.pipeline!.proofDoorReadsSettled();
    await c.retry();
    expect(sockets).toEqual(["door-a.mac"]);
    // A second proof naming the same door at the same held version: no hold, no socket.
    await c.page([doorFormDeposit(201, "door-a.mac")]);
    expect(sockets).toEqual(["door-a.mac"]);
    expect(c.applied.map(a => a.seq)).toEqual([200, 201]);
    expect(c.heldWhys()).toEqual([]);
  });

  it("a read that advances the held roster is remembered at the version it reached: the retry pass reads no door", async () => {
    const sockets: string[] = [];
    // Carol holds v1: the door's answer moves her to v2.
    const c = await carol({
      tokenCall: async (token, payload) => {
        sockets.push(token);
        return {
          user_id: ALICE,
          roster: servedRoster(
            [v1, v2].filter(l => l.rosterVersion > (payload.after_roster_version as number)),
            2,
          ),
          devices: [servedDevice(newPhone)],
        };
      },
    });
    await c.page([doorFormDeposit(300, "door-v.mac")]);
    await c.pipeline!.proofDoorReadsSettled();
    await c.retry();
    // MUTATION (deliveryPorts: the answer kept at the old version alone): two sockets.
    expect(sockets).toEqual(["door-v.mac"]);
    expect(c.applied.map(a => a.seq)).toEqual([300]);
    expect(c.reviewed).toContainEqual({ userId: ALICE, rosterVersion: 2 });
  });

  it("a pass ask that throws neither hangs the teardown nor stops the account's next read", async () => {
    const sockets: string[] = [];
    const errors = jest.spyOn(logger, "error").mockImplementation(() => undefined);
    const c = await carol({
      held: [v1, v2],
      wake: () => {
        throw new Error("the pass could not be asked");
      },
      tokenCall: async (token, payload) => {
        sockets.push(token);
        return {
          user_id: ALICE,
          roster: servedRoster(
            [v1, v2].filter(l => l.rosterVersion > (payload.after_roster_version as number)),
            2,
          ),
          devices: [servedDevice(newPhone)],
        };
      },
    });
    await c.page([doorFormDeposit(400, "door-x.mac"), doorFormDeposit(401, "door-y.mac")]);
    // MUTATION (chained on `before`, the ask outside the try): the first read rejects, the second
    // never runs, and this waits for ever.
    const settled = await Promise.race([
      c.pipeline!.proofDoorReadsSettled().then(() => "settled"),
      new Promise<"hung">(r => setTimeout(() => r("hung"), 2_000)),
    ]);
    expect(settled).toBe("settled");
    expect(sockets).toEqual(["door-x.mac", "door-y.mac"]);
    expect(errors.mock.calls.map(([name]) => name)).toContain("mailbox.proof_door_pass_ask_failed");
  });

  it("a door recorded closed is refused before any socket, in the page and off it", async () => {
    const sockets: string[] = [];
    const c = await carol({
      tokenCall: async token => {
        sockets.push(token);
        throw new RpcError({ code: "DOOR_CLOSED", message: "closed", retryable: false });
      },
    });
    const dead: HeldDoor = {
      doorId: "d".repeat(32),
      token: "dead-door.mac",
      expiresMin: NOW_MIN + 1000,
      handshake: null,
    };
    c.doorsOfAlice.dead.push(dead);
    c.doorsOfAlice.marked.push(dead.doorId);
    for (const where of ["page", "page-read", "retry"] as const) {
      // MUTATION (acceptCarried: the closed door not asked): the page owes a read, and the read
      // costs a socket to its DOOR_CLOSED.
      expect(
        await c.rosters.acceptCarried!(
          ALICE,
          newPhone.deviceId,
          { form: "door", doorToken: "dead-door.mac" },
          { where },
        ),
      ).toEqual({ kind: "refused", reason: "door-form-door-closed" });
    }
    expect(sockets).toEqual([]);
  });
});
