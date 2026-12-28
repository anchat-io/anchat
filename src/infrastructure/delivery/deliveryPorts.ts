/**
 * Three of the delivery plane's seams (`interfaces.ts`), built from what the
 * other packages already hold:
 *
 * - `DeliveryTargets`: who a row's jobs go to, and the device as `door.keys`
 *   serves it just before one copy is sealed.
 * - `SenderRosters`: the sender's roster before a deposit is opened, read
 *   through a door this device holds (or a first contact's reply door).
 * - `DepositOpener`: one deposit opened in the pipeline's transaction — the
 *   session step, the sealed layer, the sender certificate, the one decode.
 *
 * ONE READ OF A DEVICE'S KEYS. Every `door.keys` answer is judged by C3's
 * `ServedRosterVerifier` (the roster chain under the pinned account key, each
 * device's credential admitted by it) and kept, per account, in
 * `ServedKeysCache`: the targets read it, and the opener judges a certificate
 * against it (the device's credential key, standing). Nothing
 * else is a source of a peer device's identity key on this plane — the roster
 * lists credential hashes, not keys — so a sender is "fresh"
 * only while its keys were read through a door in the last hour. In memory
 * only: after a restart the first deposit of each sender reads its door again.
 *
 * INSIDE THE TRANSACTION, NO NETWORK. The opener runs in the pipeline's
 * per-deposit transaction (the rule: inside a transaction, only `tx`).
 * A certificate minted at a roster this device does not hold yet is KEPT
 * (`roster-ahead`), and `onRosterBehind` asks for a read of that sender's
 * door outside it; the session step it opened commits regardless ("land what
 * you opened"), and the anchor raise the step owes runs after the commit.
 */

import type { Tx } from "@/infrastructure/db";
import type { HeldWrapKey } from "@/data/crypto/v2/secretStore";
import type { DepositStanding } from "@/data/repositories/depositStanding";
import { RpcError } from "@/infrastructure/sync/types";
import { logger } from "@/infrastructure/logger";
import type { JobScope } from "@/infrastructure/infraLifetime";
import { logStepFailure } from "@/infrastructure/sync/failureLog";
import { DEPOSITS_WAITING, DOOR_FORM_PAGE_BUDGET, DOOR_SOCKETS } from "@/config/deliveryTiming";
import { DoorSocketError } from "./DoorSocketPool";
import { constantTimeEqual, fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import { DEPOSIT_KIND, readIntroHandshakeBody } from "@/data/crypto/v2/deposit";
import {
  decodeDmEvent,
  DmEventError,
  openDmEventLayer,
  type DmEventRead,
} from "@/data/crypto/v2/dmEvent";
import { isUnreadableByThisBuild } from "@/data/crypto/v2/boundPlaintext";
import {
  SenderCertError,
  verifySenderCert,
  type SenderNotStanding,
  type SenderStanding,
} from "@/data/crypto/v2/senderCert";
import { verifyDeviceCredential, verifyPrekeyBundle } from "@/data/crypto/v2/prekeyBundle";
import { encodeIntroToken, type IntroToken } from "@/data/crypto/v2/introToken";
import type { RawOpenResult } from "@/infrastructure/crypto/DirectMessageCrypto";
import type { SignedDeviceCredential } from "@/data/crypto/v2/deviceIdentity";
import { decodeCredential, encodeCredential } from "@/data/crypto/v2/credentialWire";
import type {
  PrekeyBundleAnswer,
  PrekeyBundleSource,
  ServedSignedPrekey,
} from "@/core/use-cases/session/establishSession";
import type { RefreshPeerTrustResult } from "@/core/use-cases/peerTrust/refreshPeerTrust";
import { NoSharedConversationError } from "@/core/use-cases/peerTrust/noSharedConversation";
import { directOpenState } from "@/core/use-cases/messages/openVerdict";
import {
  ServedRosterMalformedError,
  ServedRosterRefusedError,
  type ServedRosterVerifier,
  type VerifiedKeys,
} from "./servedRosterVerifier";
import { entryHoldsKeys, entryValidAt, type SignedRoster } from "@/data/crypto/v2/roster";
import { proofLinks, RosterProofMalformedError } from "@/data/crypto/v2/rosterProof";
import type {
  DeliveryDevice,
  DeliveryTargets,
  DepositOpener,
  DepositTarget,
  CarriedRosterVerdict,
  DoorClass,
  DoorPool,
  DoorSource,
  HeldDoor,
  OpenOutcome,
  OpenedDmEvent,
  SenderCredentialKeys,
  OwnSeal,
  PeerVanishVerdict,
  SenderRosters,
} from "./interfaces";
import type { HeldTurn } from "@/shared/turns";
import { DoorFormReadOwedError, DoorFormReadsSpentError } from "./interfaces";

/** A sender's keys read through a door within the hour are fresh enough. */
export const SENDER_KEYS_FRESH_MS = 60 * 60 * 1000;
/**
 * A row's targets are read through `door.keys` only when what is held is older
 * than an hour or than the peer's last hand-over. When every row read them again —
 * ~1.3 s per account per row, and the seal read the same device's keys once more — so one
 * text cost ~4 s and a burst of forty contended for the door sockets and the write lane
 * (Seeker).
 */
export const TARGETS_FRESH_MS = 60 * 60 * 1000;

interface Clock {
  nowMs(): number;
}

/** One account's served keys, as the last unclaimed `door.keys` answer proved them. */
export interface HeldServedKeys {
  keys: VerifiedKeys;
  readAtMs: number;
  /**
   * The door the answer came through. A different door chosen now is a hand-over (or a close)
   * since: the targets read again. Absent: a
   * put that named no door, which never answers a row's targets.
   */
  viaDoorId?: string;
  /**
   * `door`: a `door.keys` answer (its devices served). `carried`: the roster a deposit's proof
   * carried, walked by the one judge and stored — the roster this device now holds
   * for the account, with NO device served (`keys.devices` empty): a device of it is judged by
   * the credential a handshake carried and the initiator judge admitted here (`admitted`).
   */
  source: "door" | "carried";
  /**
   * `carried` only: the credentials of the devices whose handshake opened here against this
   * roster, admitted by the one credential rule. Judged again against the roster at every use.
   */
  admitted: ReadonlyMap<string, SignedDeviceCredential>;
}

/** The served keys of each account, as the last `door.keys` answer proved them. */
export class ServedKeysCache {
  private readonly byUser = new Map<string, HeldServedKeys>();

  /**
   * A door's answer replaces what is held. A credential a handshake carried and this device
   * admitted is kept while the new answer's roster still lists that device under the same keys
   * (and the account key is the same): a door that names the device not published at that read
   * says nothing against the credential its own handshake proved, and it is judged against the
   * new roster at every use all the same.
   * MUTATION: `admitted` dropped — a later door read that names the admitted phone not published
   *   turns its standing to `credential-unheld`, and its deposits wait for nothing.
   */
  put(keys: VerifiedKeys, readAtMs: number, viaDoorId?: string): void {
    const before = this.byUser.get(keys.userId);
    const admitted = new Map<string, SignedDeviceCredential>();
    if (before && constantTimeEqual(before.keys.accountPublicKey, keys.accountPublicKey)) {
      for (const [deviceId, credential] of before.admitted) {
        const entry = keys.roster.devices.find(d => d.deviceId === deviceId);
        if (entry && entryHoldsKeys(entry, credential)) admitted.set(deviceId, credential);
      }
    }
    this.byUser.set(keys.userId, {
      keys,
      readAtMs,
      ...(viaDoorId ? { viaDoorId } : {}),
      source: "door",
      admitted,
    });
  }

  /**
   * A carried proof moved the roster this device holds for `userId` past what is held here (or
   * nothing is): the proof's roster, verified and stored by the judge, is what the freshness rule
   * and the opener judge by from now on — never the older answer of a door, which cannot list a
   * device a later version added (the proof took v3, the cache still held v1
   * and judged the new phone's next deposit unlisted, so it read a dead door). No device is
   * served by it; nothing is replaced by an older roster.
   * MUTATION: not replaced — a recovered contact's second deposit reads a door it cannot have.
   */
  putCarried(
    userId: string,
    roster: SignedRoster,
    accountPublicKey: Uint8Array,
    readAtMs: number,
  ): void {
    const held = this.byUser.get(userId);
    if (held && held.keys.rosterVersion >= roster.rosterVersion) return;
    this.byUser.set(userId, {
      keys: {
        userId,
        rosterVersion: roster.rosterVersion,
        roster,
        accountPublicKey,
        devices: [],
        verdict: null,
        identityKeyOf: () => null,
      },
      readAtMs,
      source: "carried",
      admitted: new Map(),
    });
  }

  /**
   * A handshake from `credential.deviceId` opened against the carried roster held for `userId`,
   * its credential admitted by the initiator judge: the device's later ratchet deposits stand by
   * it (`heldStandingOf`), judged against the roster each time. Only on a carried entry that
   * lists the device by that credential's keys; a door answer serves the device's own credential.
   * MUTATION: not kept — the recovered phone's every ratchet deposit after its handshake is
   *   refused SENDER_CERT_DEVICE_NOT_STANDING ("removed"): no served keys list it.
   */
  admit(userId: string, credential: SignedDeviceCredential, nowMs: number): boolean {
    const held = this.byUser.get(userId);
    if (!held || held.source !== "carried") return false;
    if (credential.userId !== userId) return false;
    const verdict = verifyDeviceCredential(
      credential,
      held.keys.accountPublicKey,
      held.keys.roster,
      nowMs,
    );
    if (!verdict.ok) return false;
    const admitted = new Map(held.admitted);
    admitted.set(credential.deviceId, credential);
    this.byUser.set(userId, { ...held, admitted });
    return true;
  }

  get(userId: string): HeldServedKeys | null {
    return this.byUser.get(userId) ?? null;
  }

  clear(): void {
    this.byUser.clear();
  }
}

/** What reads a door's keys: the pool, the verifier, the cache. Shared by targets and rosters. */
export interface DoorKeysReadDeps {
  /** This account: its own door's answer is judged as its own, never as a peer's. */
  selfUserId: string;
  caller: Pick<DoorPool, "call" | "raise">;
  verifier: Pick<ServedRosterVerifier, "verifyServedKeys">;
  /**
   * This account's own devices as its own door serves them, judged against the
   * roster this device holds verified (`verifyOwnServedKeys`).
   */
  ownKeys(devices: unknown): Promise<VerifiedKeys>;
  /** Run the own roster review (a sibling the held roster does not list yet). */
  refreshOwnRoster(): Promise<void>;
  cache: ServedKeysCache;
  /**
   * The roster version the answer's chain starts after for `userId`: a peer's
   * as the verifier walks it (`heldChainOf().afterVersion`); this account's own,
   * the version its review holds (the own chain is not walked here).
   */
  afterRosterVersion(userId: string): Promise<number>;
  /**
   * The intro token a read through a stranger's intro door shows (`door.keys`
   * takes one there, bound to the door; the deposit shows the same one again
   * within its window). Asked only for a door whose handshake pays one.
   */
  introTokenFor(door: HeldDoor): Promise<IntroToken>;
  /**
   * The server refused the token a read showed (`INTRO_TOKEN_*`: spent, past
   * its window, or past the reads one token buys). Said
   * to the purse so the next read draws a fresh token instead of showing the
   * refused one again until a deposit happens to land.
   */
  introTokenRefused(door: HeldDoor, token: IntroToken, code: string): void;
  clock: Clock;
}

/** The answer named an account other than the door's. */
export class DoorKeysAccountMismatchError extends Error {
  constructor(
    readonly asked: string,
    readonly answered: unknown,
  ) {
    super(`door-keys-account-mismatch: asked ${asked}`);
    this.name = "DoorKeysAccountMismatchError";
  }
}

/**
 * The prekey pool a `door.keys` read serves: "msg" for a DM's sessions, "call"
 * for a call's (the two handshakes draw from separate pools).
 * The server refuses a read that names none — a claim spends a key of the pool
 * it names.
 */
export type DoorKeyPool = "msg" | "call";

async function readDoorKeys(
  deps: DoorKeysReadDeps,
  userId: string,
  door: HeldDoor,
  extra: {
    claim: boolean;
    deviceIds?: string[];
    pool?: DoorKeyPool;
    lane?: "group";
    cls: DoorClass;
    turn?: HeldTurn;
  },
): Promise<VerifiedKeys> {
  const pool = extra.pool ?? "msg";
  const own = userId === deps.selfUserId;
  const payload: Record<string, unknown> = {
    pool,
    claim_prekeys: extra.claim,
    after_roster_version: await deps.afterRosterVersion(userId),
  };
  if (extra.deviceIds) payload.device_ids = extra.deviceIds;
  const paid = door.handshake?.paysIntroToken ? await deps.introTokenFor(door) : null;
  if (paid) payload.intro_token = encodeIntroToken(paid);
  let res: {
    user_id?: unknown;
    roster?: unknown;
    devices?: unknown;
  } | null;
  try {
    res = (await deps.caller.call(door, "door.keys", payload, {
      cls: extra.cls,
      ...(extra.lane ? { lane: extra.lane } : {}),
      ...(extra.turn ? { turn: extra.turn } : {}),
    })) as typeof res;
  } catch (err) {
    // MUTATION: a refused token kept — every later read of the door shows it
    // again and is refused until a deposit lands.
    if (paid && err instanceof RpcError && err.code.startsWith("INTRO_TOKEN")) {
      deps.introTokenRefused(door, paid, err.code);
    }
    throw err;
  }
  // MUTATION: the account not checked — a door that answers another account's
  // keys gets this device sealing to that account's devices.
  if (res?.user_id !== userId) throw new DoorKeysAccountMismatchError(userId, res?.user_id);
  const keys = own
    ? await deps.ownKeys(res.devices)
    : await deps.verifier.verifyServedKeys(userId, res.roster, res.devices);
  // A claim names one device; the account's whole device list is the
  // unclaimed read's, so only that one refreshes what the opener judges by
  // (and only a read of the message pool: the cache is the DM opener's).
  if (!extra.deviceIds && pool === "msg") deps.cache.put(keys, deps.clock.nowMs(), door.doorId);
  return keys;
}

/**
 * The keys held for `userId` when they may stand for a read through `door` now:
 * read through that very door (a hand-over or a close since picks another), within
 * `TARGETS_FRESH_MS`, and not behind the roster this device holds verified for the account
 * (a newer roster reached it by another read: the device list may have changed). A door that
 * pays an intro token is never answered from what is held: a first contact reads afresh.
 * Null: read the door.
 */
async function heldKeysFor(
  deps: DoorKeysReadDeps,
  userId: string,
  door: HeldDoor,
): Promise<VerifiedKeys | null> {
  if (door.handshake?.paysIntroToken) return null;
  const held = deps.cache.get(userId);
  if (!held || held.viaDoorId !== door.doorId) return null;
  if (deps.clock.nowMs() - held.readAtMs >= TARGETS_FRESH_MS) return null;
  // MUTATION: the version not compared — a device the peer added is not sealed to for an hour.
  if ((await deps.afterRosterVersion(userId)) > held.keys.rosterVersion) return null;
  return held.keys;
}

// ── DeliveryTargets ─────────────────────────────────────────────────────────

export function makeDeliveryTargets(deps: DoorKeysReadDeps): DeliveryTargets {
  /**
   * The unclaimed reads in flight, joined by an identical one (same account, door, lane) and
   * forgotten the moment they settle: a burst of rows to one contact asks its door once, not
   * once per row, whatever each row is for — a second frame for the person's row would let the
   * server count what the person does. Not a cache — what outlives the read is `deps.cache`,
   * under `heldKeysFor`. A joiner of a higher class holds the door as its own while the read
   * waits (`DoorPool.raise`): the one read is opened in the person's place, never behind.
   */
  const inFlight = new Map<string, { read: Promise<VerifiedKeys>; cls: DoorClass }>();
  const rank: Record<DoorClass, number> = { background: 0, arrival: 1, interactive: 2 };
  const readWhole = (
    userId: string,
    door: HeldDoor,
    opts: { lane?: "group"; cls: DoorClass; turn?: HeldTurn },
    fresh: boolean,
  ): Promise<VerifiedKeys> => {
    const { lane, cls, turn } = opts;
    // MUTATION: the class in the key — the person's row and a background row send two frames.
    const key = `${userId}\u0000${door.doorId}\u0000${lane ?? ""}`;
    // A `fresh` read (a mailbox the door refused) never joins one in flight: that one began
    // before the refusal and may answer the very keys the refusal disproved. Later reads join it.
    // MUTATION: joined — the refused mailbox is answered again and the copy fails a second time.
    const joined = fresh ? undefined : inFlight.get(key);
    if (joined) {
      // MUTATION: not raised — the person's row waits behind the background read's place.
      if (rank[cls] > rank[joined.cls]) {
        joined.cls = cls;
        const release = deps.caller.raise?.(door);
        if (release) void joined.read.finally(release).catch(() => undefined);
      }
      // A joiner does no work while the read it joined runs: its turn is given back meanwhile.
      return turn ? turn.aside(joined.read) : joined.read;
    }
    const read: Promise<VerifiedKeys> = readDoorKeys(deps, userId, door, {
      claim: false,
      lane,
      cls,
      turn,
    }).finally(() => {
      if (inFlight.get(key)?.read === read) inFlight.delete(key);
    });
    inFlight.set(key, { read, cls });
    return read;
  };
  return {
    async devicesOf(userId, door, opts): Promise<DeliveryDevice[]> {
      // No open door: the devices the last door read proved, however old (the
      // copies wait for a door anyway, and their mailbox is read again at the
      // seal). None read: nothing this device can name as a target. A door: what
      // is held when it may stand for a read now, else the door read;
      // `fresh` (a mailbox the door refused) always reads.
      // MUTATION: always read — every row pays a door.keys round trip per account.
      const keys = door
        ? ((!opts?.fresh ? await heldKeysFor(deps, userId, door) : null) ??
          (await readWhole(userId, door, opts, opts?.fresh === true)))
        : deps.cache.get(userId)?.keys;
      if (!keys) return [];
      return keys.devices.map(d =>
        "notPublished" in d
          ? { deviceId: d.deviceId, notPublished: d.notPublished }
          : { deviceId: d.deviceId, mailboxId: d.mailboxId },
      );
    },

    async targetOf(userId, deviceId, door, opts) {
      const claim = opts.claim ?? true;
      // A copy that opens no session claims nothing: the keys the plan just held stand for the
      // device, and the seal asks the door only for a one-time prekey.
      // MUTATION: always read — every seal pays a second door.keys round trip.
      const keys =
        (!claim ? await heldKeysFor(deps, userId, door) : null) ??
        (await readDoorKeys(deps, userId, door, {
          // A group copy claims no prekey: it opens no session.
          claim,
          deviceIds: [deviceId],
          lane: opts.lane,
          cls: opts.cls,
          turn: opts.turn,
        }));
      const entry = keys.devices.find(d => d.deviceId === deviceId);
      if (!entry) return { deviceId, notPublished: "not-served" };
      if ("notPublished" in entry) return { deviceId, notPublished: entry.notPublished };
      // The bundle judged as a handshake will judge it (roster, credential,
      // signed prekey, delivery keys): a target nothing may be sealed to is
      // named here, before a session is stepped for it.
      const verdict = verifyPrekeyBundle(
        entry.bundle,
        keys.accountPublicKey,
        keys.roster,
        deps.clock.nowMs(),
      );
      if (!verdict.ok) {
        // MUTATION: a substituted credential's delivery keys sealed to.
        return { deviceId, notPublished: `bundle-refused:${verdict.reason}` };
      }
      const cred = entry.bundle.credential;
      const target: DepositTarget = {
        userId,
        deviceId,
        credentialSuite: cred.suite,
        deliveryX25519Pub: entry.bundle.deliveryKeys.x25519Pub,
        deliveryMlkemPub: entry.bundle.deliveryKeys.mlkemPub,
        deliveryKeysHash: cred.deliveryKeysHash,
        mailboxId: entry.mailboxId,
        prekeyBundle: entry.bundle,
      };
      return target;
    },
  };
}

// ── A call's prekey bundles ─────────────────────────────────────────────────

/** A call to an account this device holds no open door of: nothing to read its keys through. */
export class NoDoorForCallError extends Error {
  readonly code = "NO_DOOR_FOR_CALL";
  constructor(readonly peerUserId: string) {
    super("NO_DOOR_FOR_CALL");
    this.name = "NoDoorForCallError";
  }
}

/**
 * A call's bundle source: the device's bundle of the pool
 * the handshake asks (the call pool), claimed through the contact's door —
 * the same door a DM deposits through. The account plane's `prekeys.fetch`
 * would tell the server who calls whom; every party of a 1:1 or a group call
 * is a contact (a group call adds friends only), so a door is held for each.
 * No open door is said by name (`NoDoorForCallError`), never read as a device
 * that has not published.
 */
export function makeDoorPrekeyBundle(
  deps: DoorKeysReadDeps & { doors: Pick<DoorSource, "openDoorFor"> },
): PrekeyBundleSource {
  return async (peerUserId, peerDeviceId, domain) => {
    const door = await deps.doors.openDoorFor(peerUserId);
    // MUTATION: no door read as "not published" — a call to a contact whose
    // door lapsed fails quietly as a device with no keys.
    if (!door) throw new NoDoorForCallError(peerUserId);
    // A call's handshake: the person is placing or answering it.
    return claimThroughDoor(deps, door, peerUserId, peerDeviceId, domain, "interactive");
  };
}

/** The detail a device's bundle answer carries when its contact has no door to read through. */
export const NO_OPEN_DOOR = "no-open-door";

/**
 * A door this device may READ a contact's keys through outside a first
 * contact: an open CONTACT door. An intro token pays for a request; a
 * badge, a trust refresh or a hand-over never spends one, and a friend QR's
 * door is minted for handshakes alone, so a contact reachable only by its
 * intro or QR door has no door for these reads (`openDoorFor` hands a contact
 * door first whenever one is open).
 */
export async function readableDoorFor(
  doors: Pick<DoorSource, "openDoorFor">,
  userId: string,
): Promise<HeldDoor | null> {
  const door = await doors.openDoorFor(userId);
  // MUTATION: an intro or QR door read through — every trust refresh of a requested
  // contact spends one of the day's intro tokens, or meets a door the gateway refuses.
  return door && door.handshake === null ? door : null;
}

/** What a keys read through a contact's door needs to record a door the contact closed. */
export interface ContactDoorReadDeps {
  doors: Pick<DoorSource, "openDoorFor">;
  /**
   * Records a contact door that answered DOOR_CLOSED as closed, in its own transaction
   * (`DoorKeeper.markClosedNow`, the keeper's one rule, as a deposit's and a profile read's).
   */
  closeDoorNow: (peerUserId: string, doorId: string) => Promise<void>;
}

/**
 * A read of a contact's keys through its readable door (`readableDoorFor`), with the one rule
 * for a door the contact closed (a Forget, a removal, a rotation): `DOOR_CLOSED` records that
 * door closed, says so once at info (`closedTag`), and the next open contact door is read.
 * None left is `null`: nothing was read, and each reader answers its own "no open door". Any
 * other answer, `ACCOUNT_VANISHED` and a timeout included, is the read's own and thrown as it
 * came.
 */
async function readThroughContactDoor<T>(
  deps: ContactDoorReadDeps,
  userId: string,
  closedTag: string,
  read: (door: HeldDoor) => Promise<T>,
): Promise<{ value: T } | null> {
  const tried = new Set<string>();
  for (;;) {
    const door = await readableDoorFor(deps.doors, userId);
    if (!door) return null;
    if (tried.has(door.doorId)) {
      // The keeper did not record the close: nothing here can heal it.
      throw new Error(`doors: door ${door.doorId} was closed and handed out again`);
    }
    tried.add(door.doorId);
    try {
      return { value: await read(door) };
    } catch (err) {
      // MUTATION: rethrown — the closed door is read again on every read, for good.
      if (!(err instanceof RpcError) || err.code !== "DOOR_CLOSED") throw err;
      logger.info(closedTag, {});
      await deps.closeDoorNow(userId, door.doorId);
    }
  }
}

/**
 * A CONTACT's bundle for a seal that is not a deposit: a
 * sender-key or archive hand-over, a retry's answer, a call's control frame —
 * to an account `relationOf` names `delivery`. Claimed through the contact's
 * door, as a call's is; the account plane's `prekeys.fetch` would name the
 * pair. No readable door is that DEVICE not sealed to now (`not-published`,
 * detail `no-open-door`): the seal goes on for the others, and whoever queued
 * it asks again when a door arrives — never a failure of the whole seal. A door
 * the contact closed is recorded closed and the next one read (`readThroughContactDoor`).
 */
export function makeDoorSealBundle(
  deps: DoorKeysReadDeps & ContactDoorReadDeps,
): PrekeyBundleSource {
  return async (peerUserId, peerDeviceId, domain) => {
    const read = await readThroughContactDoor(
      deps,
      peerUserId,
      "doors.seal_bundle_door_closed",
      door => claimThroughDoor(deps, door, peerUserId, peerDeviceId, domain, "background"),
    );
    return read ? read.value : { ok: false, reason: "not-published", detail: NO_OPEN_DOOR };
  };
}

/**
 * The signed prekey a CONTACT's device serves now (the evidence an unanswered
 * session is replaced on, and the advertisement a session's suite is
 * compared with), from its door: one unclaimed read. No
 * readable door is `unknown`, by name — never `prekeys.fetch`, which would
 * name the pair. A door the contact closed is recorded closed and the next one read.
 */
export function makeDoorServedSignedPrekey(
  deps: DoorKeysReadDeps & ContactDoorReadDeps,
): (userId: string, deviceId: string) => Promise<ServedSignedPrekey> {
  const of = (keys: VerifiedKeys, deviceId: string): ServedSignedPrekey | null => {
    const entry = keys.devices.find(d => d.deviceId === deviceId);
    if (!entry) return null;
    if ("notPublished" in entry) return { kind: "unknown", detail: entry.notPublished };
    // The whole bundle: its session-suite advertisement is judged once the send
    // verified it against the contact's roster.
    return { kind: "advertised", spkId: entry.bundle.signedPrekey.spkId, bundle: entry.bundle };
  };
  return async (userId, deviceId) => {
    const read = await readThroughContactDoor(
      deps,
      userId,
      "doors.served_prekey_door_closed",
      door => readDoorKeys(deps, userId, door, { claim: false, cls: "background" }),
    );
    if (!read) return { kind: "unknown", detail: NO_OPEN_DOOR };
    return of(read.value, deviceId) ?? { kind: "unknown", detail: "not-served" };
  };
}

/**
 * A CONTACT's roster, refreshed through its door: what
 * `roster.chain` answers a group co-member, `door.keys`' roster section
 * answers a contact, walked by the same judge (`judgeServedChain`), so the
 * verdict is the one a refresh on the account plane returns — a refused chain
 * included (a substituted key, a rollback), which the door read throws and
 * this hands back as the verdict it is. No readable door is the named
 * `no-open-door`: nothing was asked, on either plane.
 */
export function makeDoorRosterRefresh(
  deps: DoorKeysReadDeps & ContactDoorReadDeps,
): (userId: string) => Promise<RefreshPeerTrustResult> {
  return async userId => {
    // A door the contact closed (a Forget, a removal, a rotation) is the same fact it is to a
    // deposit: recorded closed and the next open contact door asked. None left is
    // `no-open-door`, which the trust refresher waits on until a door arrives (the closed door was logged as a failed refresh and asked again after every
    // cooldown, on a door that opens nothing).
    const read = await readThroughContactDoor(
      deps,
      userId,
      "doors.roster_read_door_closed",
      async door => {
        try {
          const keys = await readDoorKeys(deps, userId, door, { claim: false, cls: "background" });
          if (!keys.verdict) throw new Error("door roster refresh: a peer's keys carry no verdict");
          return keys.verdict;
        } catch (err) {
          if (err instanceof ServedRosterRefusedError) return err.verdict;
          throw err;
        }
      },
    );
    // MUTATION: no door answered as "unchanged" — a contact whose roster was
    // never read is reported as read and current.
    if (!read) throw new NoSharedConversationError(userId, "no-open-door");
    return read.value;
  };
}

async function claimThroughDoor(
  deps: DoorKeysReadDeps,
  door: HeldDoor,
  peerUserId: string,
  peerDeviceId: string,
  domain: DoorKeyPool,
  cls: DoorClass,
): Promise<PrekeyBundleAnswer> {
  const keys = await readDoorKeys(deps, peerUserId, door, {
    claim: true,
    deviceIds: [peerDeviceId],
    pool: domain,
    cls,
  });
  const entry = keys.devices.find(d => d.deviceId === peerDeviceId);
  if (!entry) return { ok: false, reason: "not-published", detail: "not-served" };
  if ("notPublished" in entry) {
    return { ok: false, reason: "not-published", detail: entry.notPublished };
  }
  // Judged again by establishSession (roster, credential, signed prekey),
  // whatever the source: the door served it, and the door is distrusted.
  return { ok: true, bundle: entry.bundle };
}

/** What one claim-only read of a contact's door told; nothing it served is kept. */
export type DoorClaimOnly =
  /** The server spent one one-time prekey of the pool on the named device. */
  | { kind: "claimed" }
  /** The server had no one-time prekey of the pool left to spend (`opk_exhausted`). */
  | { kind: "exhausted" }
  /** The device serves no bundle (`not_published`: no_credential, lapsed, …). */
  | { kind: "not-published"; detail: string }
  /** No door this device may read the contact's keys through (`readableDoorFor`). */
  | { kind: "no-open-door" };

/** A `door.keys` claim answer that does not have the shape the server writes. */
export class DoorClaimMalformedError extends Error {
  constructor(what: string) {
    super(`door-claim-malformed: ${what}`);
    this.name = "DoorClaimMalformedError";
  }
}

/**
 * ONE one-time prekey of `pool` claimed from a contact's device through its
 * door, and nothing kept: the development build's prekey drain. The
 * server's claim is `oh.ClaimOneTimePrekey`, the one a sender's `door.keys`
 * claim and the account plane's `prekeys.fetch` share, and it owes the
 * low-water wake in its own commit; a claim nobody follows is the shape the
 * drain tests.
 *
 * The LOWEST layer of the door read, on purpose: the door source and the
 * socket pool, never `readDoorKeys`, whose verifier walks the roster chain and
 * holds what it judged, and whose cache the deposit opener reads. The answer is
 * read for the account it names and the asked device's one fact (claimed,
 * exhausted, not published), and dropped.
 */
export function makeDoorPrekeyClaimOnly(deps: {
  caller: Pick<DoorPool, "call">;
  doors: Pick<DoorSource, "openDoorFor">;
}): (peerUserId: string, deviceId: string, pool: DoorKeyPool) => Promise<DoorClaimOnly> {
  return async (peerUserId, deviceId, pool) => {
    // MUTATION: an intro door read through — the drain would spend intro tokens.
    const door = await readableDoorFor(deps.doors, peerUserId);
    if (!door) return { kind: "no-open-door" };
    const res = (await deps.caller.call(
      door,
      "door.keys",
      { pool, claim_prekeys: true, device_ids: [deviceId] },
      { cls: "background" },
    )) as { user_id?: unknown; devices?: unknown } | null;
    if (res?.user_id !== peerUserId)
      throw new DoorKeysAccountMismatchError(peerUserId, res?.user_id);
    const devices = Array.isArray(res.devices)
      ? (res.devices as Array<Record<string, unknown>>)
      : [];
    const entry = devices.find(d => d?.device_id === deviceId);
    if (!entry) throw new DoorClaimMalformedError("the asked device is not in the answer");
    if (typeof entry.not_published === "string") {
      return { kind: "not-published", detail: entry.not_published };
    }
    // MUTATION: a bundle with no opk read as claimed — an empty pool would be
    // counted as keys spent.
    if (entry.opk_exhausted === true) return { kind: "exhausted" };
    if (entry.opk_exhausted === false && entry.opk && typeof entry.opk === "object") {
      return { kind: "claimed" };
    }
    throw new DoorClaimMalformedError("a claimed device with neither a key nor opk_exhausted");
  };
}

/** What a contact's door says of the device that signed its profile. */
export type DoorSignerKey =
  | { kind: "key"; ed25519Pub: Uint8Array }
  /** Listed and not published yet: its key is coming. */
  | { kind: "not-published"; detail: string }
  /** Not served, refused, or no door and nothing read: no key to name. */
  | { kind: "none"; reason: string };

/**
 * The key a CONTACT's device signs its profile with, read through the
 * contact's door. The account plane's `prekeys.fetch` answers a
 * contact `no_shared_conversation` (the server holds no DM relation, which is
 * the point of the sealed delivery design), so a contact's profile blob, read through its door, could
 * never be opened: a request arrived with its grant and still showed no name. The credential is the one `door.keys` served, judged as
 * a handshake judges it (roster, credential, expiry); nothing is claimed.
 *
 * The devices the last door read proved are asked first; a device they do not
 * list is read through the door once (the reader rule's "fetched once").
 */
export function makeDoorSignerKey(
  deps: DoorKeysReadDeps & ContactDoorReadDeps,
): (userId: string, deviceId: string) => Promise<DoorSignerKey> {
  const judge = (keys: VerifiedKeys, deviceId: string): DoorSignerKey | null => {
    const entry = keys.devices.find(d => d.deviceId === deviceId);
    if (!entry) return null;
    if ("notPublished" in entry) return { kind: "not-published", detail: entry.notPublished };
    const verdict = verifyPrekeyBundle(
      entry.bundle,
      keys.accountPublicKey,
      keys.roster,
      deps.clock.nowMs(),
    );
    // MUTATION: the bundle not judged — a credential the roster does not
    // commit to signs a contact's name and picture.
    if (!verdict.ok) return { kind: "none", reason: `bundle-refused:${verdict.reason}` };
    return { kind: "key", ed25519Pub: entry.bundle.credential.ed25519Pub };
  };
  return async (userId, deviceId) => {
    const held = deps.cache.get(userId)?.keys;
    const fromHeld = held ? judge(held, deviceId) : null;
    if (fromHeld?.kind === "key") return fromHeld;
    // A roster read: through a contact door only. A door the contact closed is recorded
    // closed and the next one read; none left is no key to name, never a failure of the
    // profile pass that asked.
    const read = await readThroughContactDoor(deps, userId, "doors.signer_key_door_closed", door =>
      readDoorKeys(deps, userId, door, { claim: false, cls: "background" }),
    );
    if (!read) return fromHeld ?? { kind: "none", reason: "no-open-door" };
    return judge(read.value, deviceId) ?? { kind: "none", reason: "not-served" };
  };
}

// ── SenderRosters ───────────────────────────────────────────────────────────

export interface SenderRostersDeps extends DoorKeysReadDeps {
  /**
   * A roster read goes through a CONTACT door only (`contactDoorsFor`): never an intro door
   * (an intro token spent on a check) nor a friend QR's, so `openDoorFor` is not here at all.
   */
  doors: Pick<
    DoorSource,
    | "contactDoorsFor"
    | "closedDoorIssuers"
    | "closedDoorToken"
    | "ownDoor"
    | "awaitsHandover"
    | "closeDoorsOfUnlistedIssuers"
  >;
  /**
   * A door that answered DOOR_CLOSED (or whose upgrades failed `DOOR_SOCKETS.deadAfterUnopened`
   * times in a row while another contact door of the peer opened), recorded closed in a
   * transaction of its own (the keeper's `markClosedNow`, the one rule).
   */
  closeDoorNow(peerUserId: string, doorId: string): Promise<void>;
  tokens: Pick<DoorPool, "callWithToken">;
  /** The verifier, with the judge of a chain segment a deposit carried. */
  verifier: Pick<ServedRosterVerifier, "verifyServedKeys" | "acceptCarried" | "isPinned">;
  /**
   * A contact door answered `ACCOUNT_VANISHED { proof }` to a sender's roster read: the
   * proof judged as every door's is (`PeerVanished.vanished`, the erase only when it verifies,
   * never on the code alone). Absent: the answer is a refusal only.
   */
  accountVanished?: (userId: string, proof: unknown) => Promise<PeerVanishVerdict>;
}

/** A chain verdict that read a roster this device can judge a device by: accepted or unchanged. */
const readARoster = (r: RefreshPeerTrustResult): boolean =>
  r.roster === "accepted" || r.roster === "unchanged";

/** A refused chain's name: what part of the rule, or the anchor, said no. */
function chainRefusalName(r: RefreshPeerTrustResult): string {
  if (r.anchor === "substituted" || r.anchor === "purged" || r.anchor === "unpinned") {
    return `anchor-${r.anchor}`;
  }
  return `roster-${r.roster}${r.refusal ? `:${r.refusal}` : ""}`;
}

/** The device stands in the roster the read verified (listed, whatever its window). */
function rosterListsDevice(keys: VerifiedKeys, deviceId: string): boolean {
  return keys.roster.devices.some(d => d.deviceId === deviceId);
}

/** What a door-form proof's read proved, kept per (account, held version). */
type DoorFormAnswer =
  | { refused: string }
  | { proved: { rosterVersion: number; listed: ReadonlySet<string> }; advanced: boolean };

function verdictOfDoorForm(
  a: DoorFormAnswer,
  deviceId: string,
  advanced: boolean,
): CarriedRosterVerdict {
  if ("refused" in a) return { kind: "refused", reason: a.refused };
  return {
    kind: a.proved.listed.has(deviceId) ? "listed" : "not-listed",
    rosterVersion: a.proved.rosterVersion,
    advanced,
  };
}

/**
 * How many door-form proofs `makeSenderRosters` keeps: each is one (account, roster version,
 * door) a contact proved through; a recovery proves one per contact, so a few hundred covers an
 * address book's worth of recovered contacts while a flood of distinct tokens cannot grow it.
 */
export const DOOR_FORM_PROOFS_KEPT = 256;

/**
 * The refused door-form reads one hinted account may cost inside a page (the
 * window and its justification in `DOOR_FORM_PAGE_BUDGET`). Kept as a name for the count.
 */
export const DOOR_FORM_REFUSED_READS_PER_PERIOD = DOOR_FORM_PAGE_BUDGET.refusedReads;

export function makeSenderRosters(deps: SenderRostersDeps): SenderRosters {
  /**
   * The door-form reads already ANSWERED, per (account, roster version held, door token): one
   * `door.keys` read each. A proof's answer is stored (a roster that moved moves the key), so a
   * second deposit naming the same door at the same held version would read the same thing again
   * — a contact's flood of `0x06` would cost a door read per deposit. A refusal is kept the same
   * way and speaks for THAT TOKEN alone: a dead door stays dead and another account's
   * door stays another's, so a retried junk deposit costs no read again, while a genuine door,
   * another token, is never answered by it. Keyed without the token, one forged 0x06 refused
   * every real door-form proof of the account until a restart. Bounded
   * (`DOOR_FORM_PROOFS_KEPT`, oldest first out); in memory: a restart may read once more.
   * MUTATION: the token left out of the key — a forged 0x06 naming a dead door poisons the
   *   account's door-form proofs.
   * MUTATION: a refusal not kept — every retry pass reads each held junk deposit's door again.
   *
   * An answer stands for `SENDER_KEYS_FRESH_MS` from its read (`readAtMs`), as the keys a proof
   * stored do: past that, the same door is read again. A retry of a deposit after the
   * held keys went stale was answered "listed" from the memo while nothing refreshed the keys, and
   * a peer holding no contact door of ours could never be judged again.
   * MUTATION: no age — a retry past the hour answers from the memo, and the sender waits for good.
   */
  type RememberedAnswer = DoorFormAnswer & { readAtMs: number };
  const doorFormRead = new Map<string, RememberedAnswer>();
  /**
   * When each hinted account's door-form reads came back refused INSIDE A PAGE, within the last
   * `DOOR_FORM_PAGE_BUDGET.windowMs`. The hint is unauthenticated, so spending
   * it only moves that account's next unread proof out of the page to the retry pass, which reads
   * it unbudgeted: anyone may delay a genuine proof by one retry period, nobody may hold it back.
   * MUTATION: the retry pass budgeted too — a stream of forged 0x06 naming an account keeps that
   *   account's genuine hand-over waiting for good.
   * MUTATION: no budget — a flood of 0x06 naming junk doors costs a `door.keys` read each, inside
   *   the page.
   */
  const refusedReads = new Map<string, number[]>();
  const refusedInWindow = (userId: string): number[] => {
    const since = deps.clock.nowMs() - DOOR_FORM_PAGE_BUDGET.windowMs;
    const kept = (refusedReads.get(userId) ?? []).filter(at => at > since);
    if (kept.length > 0) refusedReads.set(userId, kept);
    else refusedReads.delete(userId);
    return kept;
  };
  const countRefusedRead = (userId: string): void => {
    refusedReads.set(userId, [...refusedInWindow(userId), deps.clock.nowMs()]);
  };
  const rememberAnswer = (key: string, answer: RememberedAnswer): void => {
    doorFormRead.delete(key);
    doorFormRead.set(key, answer);
    while (doorFormRead.size > DOOR_FORM_PROOFS_KEPT) {
      doorFormRead.delete(doorFormRead.keys().next().value as string);
    }
  };
  /** A door-form read's answer, judged and stored (the account compared, the chain walked). */
  const judgeDoorFormAnswer = async (
    userId: string,
    res: { user_id?: unknown; roster?: unknown; devices?: unknown } | null,
  ): Promise<DoorFormAnswer> => {
    // MUTATION: the account not compared — a deposit hinting A names B's door, and B's roster
    // is stored as what judges A's device.
    if (res?.user_id !== userId) return { refused: "ROSTER_PROOF_DOOR_MISMATCH" };
    let keys: VerifiedKeys;
    try {
      keys = await deps.verifier.verifyServedKeys(userId, res.roster, res.devices);
    } catch (err) {
      if (err instanceof ServedRosterRefusedError)
        return { refused: chainRefusalName(err.verdict) };
      if (err instanceof ServedRosterMalformedError) return { refused: "ROSTER_PROOF_MALFORMED" };
      throw err;
    }
    deps.cache.put(keys, deps.clock.nowMs());
    return {
      proved: {
        rosterVersion: keys.rosterVersion,
        listed: new Set(keys.roster.devices.map(d => d.deviceId)),
      },
      advanced: keys.verdict?.roster === "accepted",
    };
  };
  /**
   * The peer's keys read through its contact doors, newest first (the one roster read of a
   * sender): "read", or "no-contact-door" when none is held or every one answered
   * DOOR_CLOSED (each marked closed as it answered). A door that failed with nothing answered
   * (a socket fact, `RATE_LIMITED`) passes to the next; one whose upgrades failed
   * `deadAfterUnopened` times in a row is marked closed once a sibling opens (the network is up,
   * only that capability is refused). None opened: the first such failure is thrown, the
   * sender's own fact (its deposits wait; no other sender's do).
   * MUTATION: the first door only — a dead door ahead of a live one holds the sender for good.
   */
  /**
   * A contact door's `ACCOUNT_VANISHED { proof }`, judged (`SenderRostersDeps.accountVanished`).
   * A judgement that fails is said by name and never replaces the door's answer.
   */
  const judgeAccountVanished = async (userId: string, err: RpcError): Promise<void> => {
    try {
      const verdict = await deps.accountVanished!(userId, err.details?.proof);
      logger.info("delivery.sender_account_vanished", { verdict });
    } catch (judgeErr) {
      logger.error(
        "delivery.sender_account_vanished_failed",
        judgeErr instanceof Error ? judgeErr : new Error(String(judgeErr)),
      );
    }
  };
  const readThroughContactDoors = async (userId: string): Promise<"read" | "no-contact-door"> => {
    // A door whose issuer the roster held verified no longer lists died with that device: closed
    // first, with no socket, under the hand-over's `listed_in` guard (a door listed in a roster
    // newer than the one held is still tried). Asked through, it cost an upgrade that could not
    // open before the live door's turn.
    // MUTATION: not closed — a removed device's door is asked first at every read.
    const closed = await deps.doors.closeDoorsOfUnlistedIssuers(userId);
    if (closed > 0) logger.info("delivery.sender_doors_of_unlisted_issuers_closed", { closed });
    const doors = await deps.doors.contactDoorsFor(userId);
    const failing: Array<{ doorId: string; attempts: number }> = [];
    let unanswered: unknown = null;
    for (const door of doors) {
      // MUTATION: an intro or QR door read — a roster check spends an intro token, or meets a
      //   door the gateway refuses (a dead intro door, seen on a phone).
      if (door.handshake !== null) {
        throw new Error(`doors: contactDoorsFor handed a first-contact door (${door.doorId})`);
      }
      try {
        await readDoorKeys(deps, userId, door, { claim: false, cls: "arrival" });
      } catch (err) {
        // A door of a device the account removed (a full recovery's old doors) opens nothing.
        if (err instanceof RpcError && err.code === "DOOR_CLOSED") {
          logger.info("delivery.sender_door_closed", {});
          await deps.closeDoorNow(userId, door.doorId);
          continue;
        }
        if (err instanceof DoorSocketError || (err instanceof RpcError && err.retryable)) {
          // Only an upgrade attempted in this walk counts: a door inside its backoff was not
          // tried now, and its stored count may be an outage's.
          // MUTATION: `backing_off` counted — a healthy door still backing off after an outage is
          //   closed for good when a sibling opens.
          if (err instanceof DoorSocketError && err.upgrade && err.failure !== "backing_off") {
            failing.push({ doorId: door.doorId, attempts: err.upgrade.attempts });
          }
          unanswered ??= err;
          continue;
        }
        // The account erased itself: its door answers with the proof. A held deposit of
        // theirs (their `account.vanishing` among them) is judged after the erase on the server
        // as a rule, the vanish going once the deposits are deposited, so this read is where
        // that vanish reaches this device: the proof is judged here as every door's is
        // (`PeerVanished`: the erase only when it verifies), and the refusal goes on as before.
        // MUTATION: the proof dropped — a contact whose stack was cold when the notice arrived
        //   holds the vanished account until some other door is asked.
        if (err instanceof RpcError && err.code === "ACCOUNT_VANISHED" && deps.accountVanished) {
          await judgeAccountVanished(userId, err);
        }
        throw err;
      }
      for (const f of failing) {
        if (f.attempts < DOOR_SOCKETS.deadAfterUnopened) continue;
        logger.warn("delivery.sender_door_dead_upgrades", {
          door_id: f.doorId,
          attempts: f.attempts,
        });
        await deps.closeDoorNow(userId, f.doorId);
      }
      return "read";
    }
    if (unanswered !== null) throw unanswered;
    logger.info("delivery.sender_no_contact_door", {});
    return "no-contact-door";
  };
  /**
   * The roster reads in flight, one per account: a read started at a held
   * deposit's filing and a retry pass's prejudge of the same sender share one read, never two
   * sockets. Dropped when it settles, so the next asker reads afresh.
   */
  const reading = new Map<string, Promise<boolean>>();
  const refreshViaHeldDoorOnce = async (userId: string): Promise<boolean> => {
    if (userId !== deps.selfUserId) {
      // MUTATION: a DOOR_CLOSED rethrown — the hand-over carrying the new door is dropped.
      return (await readThroughContactDoors(userId)) === "read";
    }
    const door = await deps.doors.ownDoor();
    // MUTATION: true with no door — the deposit opens against keys never read.
    if (!door) return false;
    // A sibling: the own roster is reviewed first (it lists what the copies
    // are judged by), then its devices read through the own door.
    await deps.refreshOwnRoster();
    await readDoorKeys(deps, userId, door, { claim: false, cls: "arrival" });
    return true;
  };
  return {
    async isFresh(userId, sender) {
      const held = deps.cache.get(userId);
      if (held === null || deps.clock.nowMs() - held.readAtMs > SENDER_KEYS_FRESH_MS) return false;
      if (!sender) return true;
      if (held.source === "carried") {
        // The roster a proof carried, verified and stored: a device it lists stands by the
        // credential its own handshake carried, admitted here against that roster. A device
        // whose handshake this device has not opened (no credential to judge it by), or a roster
        // that moved past the carried one by another road, is read through a door.
        // MUTATION: listed alone — a ratchet deposit of a device with no credential held is
        //   opened and refused "removed" for good.
        return (
          rosterListsDevice(held.keys, sender.deviceId) &&
          held.admitted.has(sender.deviceId) &&
          held.keys.rosterVersion >= (await deps.afterRosterVersion(userId))
        );
      }
      const entry = held.keys.devices.find(d => d.deviceId === sender.deviceId);
      // Served AND listed by the roster the same read verified: that roster is what the opener
      // judges the device by (the held verified roster, which the read just stored), so the
      // verdict comes from one fact. SERVED is not ADMITTED: `door.keys` serves every bundle
      // the server holds for the account, a device it published before its roster version was
      // read included (a contact's new phone served while the read's roster
      // was v5 and the phone came in v6 — "ready", then refused `not in roster v5` for good).
      // MUTATION: `return true` for any served device — a sender the held roster does not list
      // is opened against it and judged unverified by a read that could not have seen it.
      if (entry && !("notPublished" in entry)) {
        if (rosterListsDevice(held.keys, sender.deviceId)) return true;
        // Served, not listed by the read's roster: only a read after this page's arrival can
        // be the verdict (its roster is then the newest this device could have) — and only a
        // read whose roster is not behind the one this device holds verified: the opener judges
        // by the held roster, the certificate by the read's, and a read behind it lets the
        // session step before the certificate is refused `removed`.
        // MUTATION: the time alone — a roster that moved by another road (a group co-member's
        // chain) after the read opens the device, steps the session, then refuses it.
        return (
          held.readAtMs >= sender.pulledAtMs &&
          held.keys.rosterVersion >= (await deps.afterRosterVersion(userId))
        );
      }
      // A device the read does not list at all: only a read older than the roster this device
      // holds verified can be wrong about it (a sibling the review recorded since). Otherwise
      // the verdict stands, however many deposits hint it, until the roster moves.
      // MUTATION: read again for every unlisted hint — a contact spends the door's reads with
      // random device ids and the mailbox stalls for an hour.
      if (!entry) return held.keys.rosterVersion >= (await deps.afterRosterVersion(userId));
      // Listed, not published when read: a read made before this device received the deposit's
      // page may predate the device's own publication (a sibling just admitted). Read again, once a page: a read after the page's arrival is the verdict. Never
      // judged by the deposit's minute, which is the server's word.
      // MUTATION: `return true` — a sibling sealing before the admitting device re-read its own
      // keys is refused SENDER_CERT_DEVICE_NOT_STANDING, and its ask is never answered.
      // The same roster bound as above.
      return (
        held.readAtMs >= sender.pulledAtMs &&
        held.keys.rosterVersion >= (await deps.afterRosterVersion(userId))
      );
    },

    refreshViaHeldDoor(userId) {
      // MUTATION: no single flight — the hold's read and a pass's prejudge open two sockets.
      const inFlight = reading.get(userId);
      if (inFlight) return inFlight;
      const read = refreshViaHeldDoorOnce(userId).finally(() => reading.delete(userId));
      reading.set(userId, read);
      return read;
    },

    async holdsReadDoor(userId) {
      // The doors `refreshViaHeldDoor` would read, with no socket.
      if (userId !== deps.selfUserId) return (await deps.doors.contactDoorsFor(userId)).length > 0;
      return (await deps.doors.ownDoor()) !== null;
    },

    async acceptCarried(userId, deviceId, proof, opts): Promise<CarriedRosterVerdict> {
      // MUTATION: this account's own deposits judged by a carried proof — a sibling's roster is
      // the own review's (`verifyOwnServedKeys`), never a peer row.
      if (userId === deps.selfUserId) return { kind: "refused", reason: "own-account" };
      if (proof.form === "links") {
        let links: SignedRoster[];
        try {
          links = proofLinks(proof, userId);
        } catch (err) {
          if (err instanceof RosterProofMalformedError)
            return { kind: "refused", reason: err.code };
          throw err;
        }
        const before = await deps.afterRosterVersion(userId);
        const { result, roster, accountPublicKey } = await deps.verifier.acceptCarried(
          userId,
          links,
        );
        // Links before a refused one were genuine and are kept by the judge; the deposit is
        // still judged by what is held, and the refusal named — with the version that part
        // moved the held roster to, whose review is owed all the same.
        // MUTATION: `advancedTo` left out — what waited for that sender is not asked again.
        if (!readARoster(result) || !roster) {
          const after = await deps.afterRosterVersion(userId);
          return {
            kind: "refused",
            reason: chainRefusalName(result),
            ...(after > before ? { advancedTo: after } : {}),
          };
        }
        // The proof's roster is the roster: what the freshness rule and the opener judge by.
        if (!accountPublicKey) throw new Error("a carried roster read with no account key");
        deps.cache.putCarried(userId, roster, accountPublicKey, deps.clock.nowMs());
        return {
          kind: roster.devices.some(d => d.deviceId === deviceId) ? "listed" : "not-listed",
          rosterVersion: roster.rosterVersion,
          advanced: result.roster === "accepted",
        };
      }
      // The door form: the segment did not fit the deposit, so the deposit names a door of the
      // account the contact holds (the one its hand-over carries), read from the held version.
      // Only for an account already pinned and in a relation a hand-over comes from — the links
      // form's own bounds: a door read pins on first use, and anyone could otherwise make this
      // device pin and store an arbitrary account, a door read per deposit before any trust check.
      // MUTATION: read for any account — a stranger's 0x06 pins a key of its choosing.
      if (!(await deps.verifier.isPinned(userId))) {
        return { kind: "refused", reason: "anchor-unpinned" };
      }
      if (!(await deps.doors.awaitsHandover(userId))) {
        return { kind: "refused", reason: "door-form-not-a-contact" };
      }
      const where = opts?.where ?? "page-read";
      // A door whose issuer the held roster no longer lists, or one recorded closed: refused before
      // any socket (7 of 11 door-form reads answered DOOR_CLOSED). The
      // one rule the hand-over's merge and a roster read close by (`closeDoorsOfUnlistedIssuers`).
      // MUTATION: not asked — a removed device's door costs the page an upgrade to its DOOR_CLOSED.
      await deps.doors.closeDoorsOfUnlistedIssuers(userId);
      if (await deps.doors.closedDoorToken(userId, proof.doorToken)) {
        return { kind: "refused", reason: "door-form-door-closed" };
      }
      const held = await deps.afterRosterVersion(userId);
      const readKey = `${userId}\u0000${held}\u0000${proof.doorToken}`;
      // What the read answered is kept and answered again (the deposit retried, or a second one
      // at the same held version): never "already read" — a retry after the held keys went
      // stale would then never be judged listed.
      // MUTATION: no memo — every 0x06 of a contact costs a door.keys read.
      const remembered = doorFormRead.get(readKey);
      if (remembered && deps.clock.nowMs() - remembered.readAtMs < SENDER_KEYS_FRESH_MS) {
        return verdictOfDoorForm(remembered, deviceId, false);
      }
      // The page's budget alone: the retry pass reads whatever it holds.
      if (
        where !== "retry" &&
        refusedInWindow(userId).length >= DOOR_FORM_PAGE_BUDGET.refusedReads
      ) {
        logger.warn("mailbox.door_form_reads_spent", {
          window_ms: DOOR_FORM_PAGE_BUDGET.windowMs,
        });
        throw new DoorFormReadsSpentError();
      }
      // A page reads no door: the deposit is held and this read is made off the page.
      // MUTATION: read here in the page — every other sender's deposits wait behind one door.
      if (where === "page") throw new DoorFormReadOwedError();
      let res: { user_id?: unknown; roster?: unknown; devices?: unknown } | null;
      try {
        // What a received message waits on; a door a deposit named is counted as it always was.
        res = (await deps.tokens.callWithToken(
          proof.doorToken,
          "door.keys",
          { pool: "msg", claim_prekeys: false, after_roster_version: held },
          { cls: "arrival", door: "carried" },
        )) as typeof res;
      } catch (err) {
        // A door that answered no for good is that proof refused; the network is the page's.
        if (err instanceof RpcError && !err.retryable && err.code !== "RATE_LIMITED") {
          const refused = { refused: `door:${err.code}` };
          rememberAnswer(readKey, { ...refused, readAtMs: deps.clock.nowMs() });
          if (where !== "retry") countRefusedRead(userId);
          return verdictOfDoorForm(refused, deviceId, false);
        }
        throw err;
      }
      const readAtMs = deps.clock.nowMs();
      const answer = await judgeDoorFormAnswer(userId, res);
      rememberAnswer(readKey, { ...answer, readAtMs });
      // A read that moved the held roster is remembered at the version it moved it to as well:
      // the retry pass that takes a page's off-page read asks at that version, and a key of
      // the old one alone sent it to the door again.
      // MUTATION: the old version alone — every advancing proof costs a second door read.
      const after = await deps.afterRosterVersion(userId);
      if (after !== held) {
        rememberAnswer(`${userId}\u0000${after}\u0000${proof.doorToken}`, {
          ...answer,
          readAtMs,
        });
      }
      if (!("proved" in answer) && where !== "retry") countRefusedRead(userId);
      return verdictOfDoorForm(answer, deviceId, "proved" in answer && answer.advanced);
    },

    async issuedClosedDoor(userId, deviceId) {
      return (await deps.doors.closedDoorIssuers(userId)).has(deviceId);
    },

    async readReplyDoor(replyDoorToken, how) {
      // A reply door is a contact door of the sender's: no intro token.
      const res = (await deps.tokens.callWithToken(
        replyDoorToken,
        "door.keys",
        { pool: "msg", claim_prekeys: false },
        how,
      )) as { user_id?: unknown; roster?: unknown; devices?: unknown } | null;
      if (typeof res?.user_id !== "string" || res.user_id === "") {
        throw new DoorKeysAccountMismatchError("(reply door)", res?.user_id);
      }
      // First contact: nothing held, the chain walked from genesis and its key
      // pinned on first use (TOFU, verified later by the safety number).
      const keys = await deps.verifier.verifyServedKeys(res.user_id, res.roster, res.devices);
      deps.cache.put(keys, deps.clock.nowMs());
      // Whether a verification may rest on it: a chain refused, rolled back or with a second
      // history pins nothing new and must vouch for no one.
      // MUTATION: always current — a stale or refused chain is recorded verified.
      return {
        userId: res.user_id,
        rosterCurrent: keys.verdict ? readARoster(keys.verdict) : false,
      };
    },
  };
}

// ── DepositOpener ───────────────────────────────────────────────────────────

export interface DepositOpenerDeps {
  selfUserId: string;
  /** This device's roster id (the certificate is bound to it). */
  selfDeviceId: string;
  /**
   * The pairwise open (`DirectMessageCryptoAdapter.openEnvelopeRaw`), in `tx`, with the wrap key
   * the page holds when it holds one.
   */
  openEnvelope(input: {
    envelope: Uint8Array;
    senderUserId: string;
    nowMs: number;
    tx: Tx;
    held?: HeldWrapKey;
    /** The facts the deposit's transaction reads once (`DepositStanding`, bound to `tx`). */
    standing?: DepositStanding;
  }): Promise<RawOpenResult>;
  cache: ServedKeysCache;
  /**
   * The sender's roster version this device holds, read through `tx` (own or a peer's); through
   * the deposit's standing when one is handed (`DepositStanding.heldRoster`): the row its
   * open's judge of the sending device read.
   */
  heldRosterVersion(userId: string, tx: Tx, standing?: DepositStanding): Promise<number | null>;
  /** The sender's roster is behind its certificate: read its door again, outside this transaction. */
  onRosterBehind(userId: string): void;
  /** Run `work` once `tx` has committed (never if it rolls back). */
  afterCommit(tx: Tx, work: () => Promise<void>): void;
  ownSeal: OwnSeal;
  clock: Clock;
}

/** What a kept plaintext carries beside the bytes: who the hint and the session named. */
interface KeptPlaintext {
  /** The deposit's hint device. */
  h: string;
  /** The session's peer device. */
  s: string;
  /** The opened plaintext, base64. */
  p: string;
  /**
   * The suite of the session that opened it. Absent in a plaintext kept
   * before the field: every session that existed then was suite 1's.
   */
  u?: number;
  /**
   * A handshake's carried credential (`initiatorCredential`, `encodeCredential`, base64): what
   * its device stood by at the open, kept so the judgement again (`reverify`) stands it the same
   * way. Absent for a ratchet open, whose standing is the served credential's.
   * MUTATION: not kept — a recovered device's handshake kept for an update throws "no served
   *   keys held" on every retry.
   */
  c?: string;
}

interface Judged {
  plaintext: Uint8Array;
  senderUserId: string;
  hintDeviceId: string;
  sessionDeviceId: string;
  /**
   * The suite of the session that opened it ("a mixed pair"): what the
   * DM-event reader compares the body's own suite with.
   */
  sessionSuite: number;
  mailboxSeq: number;
  depositedMin: number;
  depositKind: number;
  /**
   * The credential a handshake carried, admitted in this open by the initiator judge
   * (`authenticateInitiator`: the one credential rule, against the roster held): the device's
   * standing for a HANDSHAKE. Absent on a ratchet open and on a kept plaintext, whose
   * standing is the served credential's.
   */
  initiatorCredential?: SignedDeviceCredential;
  /** The facts the deposit's transaction reads once (`DepositStanding`), for a deposit read now. */
  standing?: DepositStanding;
}

/** The standing of a sender device by its served credential, at open. */
/** The credential keys a served answer holds for `deviceId`, or undefined when it holds none. */
function servedCredentialOf(
  keys: VerifiedKeys | null,
  deviceId: string,
): SenderCredentialKeys | undefined {
  const entry = keys?.devices.find(d => d.deviceId === deviceId);
  if (!entry || "notPublished" in entry) return undefined;
  const c = entry.bundle.credential;
  return {
    deviceId: c.deviceId,
    suite: c.suite,
    ed25519Pub: c.ed25519Pub,
    x25519Pub: c.x25519Pub,
    mlkemPub: c.mlkemPub,
  };
}

/**
 * The standing of a sender device by what is held for its account, THE one rule both openers
 * judge a certificate's device by (the DM opener and the group opener): the credential a door
 * served (`standingOf`), or — where the roster held is one a deposit carried — the credential its
 * own handshake carried, admitted here (`ServedKeysCache.admit`), judged against that roster now.
 * Null: nothing is held.
 * MUTATION: the group opener judged by the served keys alone — after a full recovery a contact
 *   holds the carried roster (no device served) and the new phone's credential admitted by its
 *   handshake: every group message of the phone is refused SENDER_CERT_DEVICE_NOT_STANDING
 *   ("removed") for good.
 */
export function heldStandingOf(
  held: HeldServedKeys | null,
  deviceId: string,
  nowMs: number,
): SenderStanding | null {
  if (!held) return null;
  const admitted = held.admitted.get(deviceId);
  if (!admitted) return standingOf(held.keys, deviceId, nowMs);
  return credentialStanding(admitted, held.keys, nowMs);
}

/**
 * A sender's roster is behind a certificate (`SENDER_CERT_ROSTER_AHEAD`): read it again through
 * a held door, outside the deposit's transaction. Answers whether what is held for the account
 * MOVED — nothing was held and now is, or the roster version held advanced — the one case in
 * which what waited for it can open now (the caller raises `DOORS_CHANGED`). A read that answered
 * the same roster changes nothing, and saying it did woke every wait of the sender, which asked
 * again, met the same roster, and asked for the same read: a loop bounded only by the door's
 * reads running out.
 * MUTATION: true for any read that answered — the waits of the sender spin on their door.
 */
export async function refreshBehindRoster(
  userId: string,
  rosters: Pick<SenderRosters, "refreshViaHeldDoor">,
  cache: Pick<ServedKeysCache, "get">,
): Promise<boolean> {
  const before = cache.get(userId)?.keys.rosterVersion ?? null;
  if (!(await rosters.refreshViaHeldDoor(userId))) return false;
  const after = cache.get(userId)?.keys.rosterVersion ?? null;
  return after !== null && (before === null || after > before);
}

/** `servedCredentialOf`, or the admitted credential of a carried roster's device. */
function heldCredentialOf(
  held: HeldServedKeys | null,
  deviceId: string,
): SenderCredentialKeys | undefined {
  const admitted = held?.admitted.get(deviceId);
  if (!admitted) return servedCredentialOf(held?.keys ?? null, deviceId);
  return {
    deviceId: admitted.deviceId,
    suite: admitted.suite,
    ed25519Pub: admitted.ed25519Pub,
    x25519Pub: admitted.x25519Pub,
    mlkemPub: admitted.mlkemPub,
  };
}

/** One credential judged against the roster held (the one credential rule). */
function credentialStanding(
  credential: Parameters<typeof verifyDeviceCredential>[0],
  keys: VerifiedKeys,
  nowMs: number,
): SenderStanding {
  const verdict = verifyDeviceCredential(credential, keys.accountPublicKey, keys.roster, nowMs);
  if (verdict.ok) return { standing: true, ed25519Pub: credential.ed25519Pub };
  const reason: SenderNotStanding =
    verdict.reason === "credential-expired"
      ? "lapsed"
      : verdict.reason === "device-revoked" || verdict.reason === "device-not-in-roster"
        ? "removed"
        : "credential-mismatch";
  return { standing: false, reason };
}

/**
 * The standing of a device by the credential the held answer served for it, or — none served (not
 * in the answer, or named not published: no credential, no signed prekey, no mailbox, an entry
 * that did not read) — by the roster held alone, which is at or after the certificate's version
 * (check 6 ran first). Not listed by it (revoked, or never) is `removed`; listed past its window
 * is `lapsed`; listed and in its window is `credential-unheld`: nothing here judges the device
 * either way yet, so its deposit waits for a credential (a door read serving it, its handshake
 * admitting it). The server's `not_published` is not a verdict: the roster is.
 * MUTATION: no served credential read as `removed` — a listed device's message whose bundle the
 *   door did not serve at that read is refused for good.
 */
function standingOf(keys: VerifiedKeys, deviceId: string, nowMs: number): SenderStanding {
  const entry = keys.devices.find(d => d.deviceId === deviceId);
  if (entry && !("notPublished" in entry)) {
    return credentialStanding(entry.bundle.credential, keys, nowMs);
  }
  // Revocation first, as `verifyDeviceCredential` reads it: a roster naming the device both
  // listed and revoked says removed.
  if (keys.roster.revoked.some(r => r.deviceId === deviceId)) {
    return { standing: false, reason: "removed" };
  }
  const listed = keys.roster.devices.find(d => d.deviceId === deviceId);
  if (!listed) return { standing: false, reason: "removed" };
  if (!entryValidAt(listed, nowMs)) return { standing: false, reason: "lapsed" };
  return { standing: false, reason: "credential-unheld" };
}

/** The author position an event carries, for the transport's bound. */
function positionOf(read: DmEventRead): number | undefined {
  switch (read.type) {
    case "message.new":
    case "message.edited":
      return read.bound.body.position ?? undefined;
    case "message.deleted":
      return read.event.position;
    case "reaction.set":
    case "pin.set":
      return read.event.setAt;
    case "receipt":
      return read.event.readThrough;
    default:
      return undefined;
  }
}

/** A content event's id is its version; a control's is its own (or its deposit's). */
function eventIdOf(read: DmEventRead, mailboxSeq: number): string {
  if ("bound" in read) return `${read.bound.fields.messageId}:${read.bound.fields.versionId}`;
  if ("event" in read) return read.event.eventId;
  // A control that kept its earlier label (`session.confirm`) carries no id:
  // its deposit's place names it, so a redelivered deposit is still a replay.
  return read.eventId ?? `seq:${mailboxSeq}`;
}

function conversationOf(read: DmEventRead): string | undefined {
  if ("bound" in read) return read.bound.fields.conversationId;
  if ("event" in read) return read.event.conversationId;
  return read.conversationId ?? undefined;
}

export function makeDepositOpener(deps: DepositOpenerDeps): DepositOpener {
  const keep = async (
    j: Judged,
    reason: "roster-ahead" | "update-required" | "sender-credential-pending",
  ): Promise<OpenOutcome> => {
    const kept: KeptPlaintext = {
      h: j.hintDeviceId,
      s: j.sessionDeviceId,
      p: toBase64(j.plaintext),
      u: j.sessionSuite,
      ...(j.initiatorCredential ? { c: toBase64(encodeCredential(j.initiatorCredential)) } : {}),
    };
    return {
      kind: "keep",
      reason,
      senderUserId: j.senderUserId,
      senderDeviceId: j.hintDeviceId,
      sealedPlaintext: await deps.ownSeal.seal(new TextEncoder().encode(JSON.stringify(kept))),
    };
  };

  /** The layer, the certificate, the decode: no session is stepped here. */
  const judge = async (j: Judged, tx: Tx): Promise<OpenOutcome> => {
    let extensions: { senderCert?: Uint8Array; sealedAtMs?: number };
    try {
      extensions = openDmEventLayer(j.plaintext).extensions;
    } catch (err) {
      // MUTATION: a layer of a newer build refused — the message is lost to
      // this device instead of kept for the update.
      if (isUnreadableByThisBuild(err)) return keep(j, "update-required");
      return {
        kind: "refused",
        reason: err instanceof DmEventError ? err.code : "DM_EVENT_MALFORMED",
      };
    }
    let sender: { senderUserId: string; senderDeviceId: string };
    // The credential the certificate's device stood under: carried on the event, so a
    // control naming it by hash is judged with these keys.
    let senderCredential: SenderCredentialKeys | undefined;
    try {
      sender = await verifySenderCert({
        extensions,
        hint: { senderUserId: j.senderUserId, senderDeviceId: j.hintDeviceId },
        session: { peerUserId: j.senderUserId, peerDeviceId: j.sessionDeviceId },
        self: { userId: deps.selfUserId, deviceId: deps.selfDeviceId },
        depositedMin: j.depositedMin,
        senderRoster: {
          heldVersion: () => deps.heldRosterVersion(j.senderUserId, tx, j.standing),
          // No network inside the transaction: a roster behind the certificate
          // is read outside it, and the plaintext kept meanwhile.
          refresh: async () => undefined,
        },
        senderStanding: async () => {
          // A handshake's device stands by the credential it carried, which the initiator judge
          // admitted in this very open against the roster held: the same rule as a served
          // credential's (`verifyDeviceCredential`), on the copy the session was made with. A
          // full recovery's new device has no served keys anywhere yet — its door is in the
          // hand-over this handshake carries, and its roster in the deposit's proof.
          // MUTATION: the served keys asked for a handshake — the hand-over that opens the door
          //   is refused SENDER_CERT_DEVICE_NOT_STANDING (or throws "no served keys"), and the
          //   contact can never be reached again.
          const carried = j.initiatorCredential;
          if (carried && carried.deviceId === j.sessionDeviceId) {
            senderCredential = {
              deviceId: carried.deviceId,
              suite: carried.suite,
              ed25519Pub: carried.ed25519Pub,
              x25519Pub: carried.x25519Pub,
              mlkemPub: carried.mlkemPub,
            };
            return { standing: true, ed25519Pub: carried.ed25519Pub };
          }
          const held = deps.cache.get(j.senderUserId);
          const standing = heldStandingOf(held, j.sessionDeviceId, deps.clock.nowMs());
          if (standing?.standing) {
            senderCredential = heldCredentialOf(held, j.sessionDeviceId);
          }
          if (!standing) {
            // The pipeline reads a sender's keys before it opens:
            // reaching here without them is a fault of the wiring, not a verdict.
            throw new Error(
              `delivery: no served keys held for the sender of deposit ${j.mailboxSeq}`,
            );
          }
          return standing;
        },
      });
    } catch (err) {
      if (err instanceof SenderCertError) {
        if (err.code === "SENDER_CERT_ROSTER_AHEAD") {
          deps.onRosterBehind(j.senderUserId);
          // MUTATION: refused instead — the opened bytes are lost while the
          // session already stepped past them.
          return keep(j, "roster-ahead");
        }
        // A device the roster held lists with no credential of it here: the session stepped,
        // so the opened bytes are kept (never waited: there is no second copy to open), judged
        // again when its handshake admits the credential (the session's wake), a door of the
        // sender changes, or the sweep's turn comes. No read is asked from here: the sender step
        // that ran before this open (the pipeline's `isFresh` / `refreshViaHeldDoor`) already
        // judged the keys held current for this deposit, so another read answers the same.
        // MUTATION: refused — the message is lost while nothing judged its device.
        // MUTATION: a read asked here — each read wakes the kept row, which asks again: a loop.
        if (err.standing === "credential-unheld") return keep(j, "sender-credential-pending");
        // Which standing verdict refused it (`removed`, `lapsed`, `credential-mismatch`).
        return {
          kind: "refused",
          reason: err.code,
          ...(err.standing ? { detail: err.standing } : {}),
        };
      }
      if (isUnreadableByThisBuild(err)) return keep(j, "update-required");
      throw err;
    }
    // The handshake's credential, admitted and its certificate verified by it: where the roster
    // held is one a deposit carried (no door served the device), the device's later ratchet
    // deposits stand by it (`ServedKeysCache.admit`). Kept in memory beside that roster, never in
    // the transaction: a rollback leaves a credential the account signed and the roster lists.
    if (j.initiatorCredential && j.initiatorCredential.deviceId === j.sessionDeviceId) {
      deps.cache.admit(j.senderUserId, j.initiatorCredential, deps.clock.nowMs());
    }
    let body: DmEventRead;
    try {
      // Against the suite of the session that opened it.
      body = decodeDmEvent(j.plaintext, j.sessionSuite);
    } catch (err) {
      if (isUnreadableByThisBuild(err)) return keep(j, "update-required");
      if (err instanceof DmEventError) return { kind: "refused", reason: err.code };
      throw err;
    }
    const conversationId = conversationOf(body);
    const position = positionOf(body);
    const event: OpenedDmEvent = {
      type: body.type,
      eventId: eventIdOf(body, j.mailboxSeq),
      ...(conversationId !== undefined ? { conversationId } : {}),
      ...(position !== undefined ? { position } : {}),
      body,
      // The certificate's sender, never the hint alone.
      sender: { userId: sender.senderUserId, deviceId: sender.senderDeviceId },
      ...(senderCredential ? { senderCredential } : {}),
      depositedMin: j.depositedMin,
      mailboxSeq: j.mailboxSeq,
      depositKind: j.depositKind,
    };
    return { kind: "event", event };
  };

  return {
    async open({ deposit, mailboxSeq, depositedMin, held, standing }, tx) {
      let envelope = deposit.body;
      if (deposit.kind === DEPOSIT_KIND.INTRO_HANDSHAKE) {
        envelope = readIntroHandshakeBody(deposit.body).envelope;
      }
      const opened = await deps.openEnvelope({
        envelope,
        senderUserId: deposit.senderUserId,
        nowMs: deps.clock.nowMs(),
        tx,
        ...(held ? { held } : {}),
        ...(standing ? { standing } : {}),
      });
      if (!opened.ok) {
        // The failed confirmation's recovery, in the same transaction: a dead session is dropped so
        // the next send re-handshakes.
        if (opened.recover) await opened.recover(tx);
        // A sender this device cannot judge YET (a device its held roster does not list, or no
        // roster held): not a refusal. Nothing was derived or stepped, so the deposit waits
        // unopened and opens exactly as it would have now once the roster is reviewed — the
        // judge asked for that review (`SenderTrustRefresher`), whose reopen makes it due. One
        // mapping for both stores (`directOpenState`: a stored row reads `awaiting-sender`).
        // A revoked device is `sender-device-revoked`, a verdict, and stays refused.
        // MUTATION: refused like every other failure — the deposit is acked and a contact's
        // new phone's first message (a profile grant) is lost for good.
        const state = directOpenState(opened.reason);
        if (state === "awaiting-sender") {
          return {
            kind: "wait",
            reason:
              opened.reason === "initiator-unlisted" ? "sender-unlisted" : "sender-unverified",
            senderUserId: deposit.senderUserId,
            // The roster this device judged it by: only a newer one can list the device, so a
            // review that read the same version does not open it again.
            rosterVersion: (await deps.heldRosterVersion(deposit.senderUserId, tx, standing)) ?? 0,
            ...(opened.detail ? { detail: opened.detail } : {}),
          };
        }
        // A ratchet envelope no session here recognises: most often written after a handshake
        // this device has not taken in yet — the new phone's first message, waiting above for
        // its sender to be judged, and every later message rides the session it creates. Nothing
        // was stepped, so it waits unopened for that session to land (the session's wake makes
        // it due) and opens after its handshake, in mailbox order. A dead session or a refused
        // step (`ratchet-refused`, `session-evicted`) and bad bytes (`bad-envelope`) are
        // verdicts and stay refused. A wait nothing ever answers stays on the server (the held
        // deposit), is asked again by the sweep, a bounded share of each pass (local
        // 0267), and expires with the retention.
        // MUTATION: refused — a contact's new phone's second and later messages, in the page
        // behind its waiting first, are acked and lost for good.
        if (state === "awaiting-session") {
          return {
            kind: "wait",
            reason: "awaiting-session",
            senderUserId: deposit.senderUserId,
            ...(opened.detail ? { detail: opened.detail } : {}),
          };
        }
        return {
          kind: "refused",
          reason: `open:${opened.reason}`,
          ...(opened.detail ? { detail: opened.detail } : {}),
          // Whether the peer wrote a session's refusal: the pipeline logs it
          // as `attributable`; absent when the opener did not say.
          ...(opened.authenticated !== undefined ? { authenticated: opened.authenticated } : {}),
        };
      }
      // The step is written whatever the event turns out to be ("land what you
      // opened"); the anchor raise it owes runs after the commit.
      const raise = await opened.commit(tx);
      deps.afterCommit(tx, raise);
      return judge(
        {
          plaintext: opened.plaintext,
          senderUserId: deposit.senderUserId,
          hintDeviceId: deposit.senderDeviceId,
          sessionDeviceId: opened.senderDeviceId,
          sessionSuite: opened.suite,
          mailboxSeq,
          depositedMin,
          depositKind: deposit.kind,
          ...(opened.initiatorCredential
            ? { initiatorCredential: opened.initiatorCredential }
            : {}),
          ...(standing ? { standing } : {}),
        },
        tx,
      );
    },

    async reverify({ sealedPlaintext, senderUserId, mailboxSeq, depositedMin, depositKind }, tx) {
      const kept = JSON.parse(
        new TextDecoder().decode(await deps.ownSeal.open(sealedPlaintext)),
      ) as KeptPlaintext;
      return judge(
        {
          plaintext: fromBase64(kept.p),
          senderUserId,
          hintDeviceId: kept.h,
          sessionDeviceId: kept.s,
          // A plaintext kept before the field was opened when only suite-1
          // sessions existed (no build before this one stored another).
          sessionSuite: kept.u ?? 1,
          mailboxSeq,
          depositedMin,
          depositKind,
          ...(kept.c !== undefined
            ? { initiatorCredential: decodeCredential(fromBase64(kept.c)) }
            : {}),
        },
        tx,
      );
    },
  };
}

/**
 * Work run after a transaction commits: a declared command topic emitted in the
 * transaction (`tx.emit` fires only after COMMIT, and a command is dispatched
 * with its payload even inside a coalescing batch). A rolled-back transaction
 * never emits, so its work never runs; what it left is dropped by age.
 */
export const DELIVERY_AFTER_COMMIT = "delivery_after_commit";
const PENDING_DROP_MS = 10 * 60 * 1000;

/**
 * Queue `work` to run once `tx` commits. `label` names the job: a job's failure is said as
 * `after_commit.failed { label }` (`logStepFailure`), so a follow, a raise and a key ask that
 * fail are told apart (a group log follow that failed was logged as an anchor
 * raise).
 */
export type AfterCommit = (tx: Tx, work: () => Promise<void>, label: string) => void;

/**
 * The after-commit port of one stack. Every job is a job of the stack's lifetime (`scope`,
 * `InfraLifetime`): its quiesce waits for it before the database closes, none starts once the
 * stack closes (`infra.job_not_started`), one ended by the close or by this device's stop is
 * said as that (`infra.job_ended_by_shutdown`, `infra.job_ended_by_device_stop`), and any other
 * failure is `after_commit.failed` (run beside the lifetime, a logout's jobs met the
 * closed LocalDb as an ERROR and nothing waited for them).
 */
export function makeAfterCommit(
  emitter: {
    declareCommand(topic: string): void;
    on(topic: string, handler: (payload: unknown) => void): () => void;
  },
  scope: JobScope & { readonly closing: boolean },
): {
  afterCommit: AfterCommit;
  /** The port for one caller whose every job is the same kind (a deposit opener's anchor raise). */
  labelled(label: string): DepositOpenerDeps["afterCommit"];
  dispose(): void;
} {
  emitter.declareCommand(DELIVERY_AFTER_COMMIT);
  const pending = new Map<string, { work: () => Promise<void>; label: string; at: number }>();
  let serial = 0;
  const off = emitter.on(DELIVERY_AFTER_COMMIT, payload => {
    const id = (payload as { id?: unknown } | undefined)?.id;
    if (typeof id !== "string") return;
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    // A job the closing stack will not start is said in every build, by its label:
    // the lifetime's own line is development-only (teardownLog), and a dropped job must never
    // be silent. Each label's next-boot re-derivation is held by after-commit-rederive.test.ts.
    // MUTATION: left to the lifetime — a production build drops the job without a word.
    if (scope.closing) {
      logger.info("after_commit.not_started", { label: entry.label, why: "stack_closing" });
      return;
    }
    scope.run(entry.label, entry.work, err =>
      logStepFailure("after_commit.failed", err, { label: entry.label }),
    );
  });
  const afterCommit: AfterCommit = (tx, work, label) => {
    const now = Date.now();
    for (const [id, e] of pending) {
      if (now - e.at <= PENDING_DROP_MS) continue;
      // A transaction that never emitted (rolled back) — or one whose emit never came.
      pending.delete(id);
      logger.info("after_commit.not_started", { label: e.label, why: "never_emitted" });
    }
    const id = `ac-${++serial}`;
    pending.set(id, { work, label, at: now });
    tx.emit(DELIVERY_AFTER_COMMIT, { id });
  };
  return {
    afterCommit,
    labelled: label => (tx, work) => afterCommit(tx, work, label),
    dispose() {
      off();
      // Committed (or rolled back) and not dispatched before the stack stopped: said by label.
      for (const e of pending.values()) {
        logger.info("after_commit.not_started", { label: e.label, why: "disposed" });
      }
      pending.clear();
    },
  };
}
