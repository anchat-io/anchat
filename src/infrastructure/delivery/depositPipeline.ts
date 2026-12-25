/**
 * What becomes of a page of deposits.
 *
 * Network reads first, then one transaction per deposit (inside a transaction
 * the only way to the database is `tx`, and nothing there waits on a socket):
 *
 *   1. OUTER OPEN, every deposit, pure (`openDeposit`). A deposit nobody can
 *      open is not owed: dropped, by name, and settled.
 *   2. THE SENDER'S ROSTER for each, before anything is opened: a certificate is
 *      judged against it, and a handshake cannot be judged without it. An intro
 *      handshake (0x05) is read through its reply door, which must be the
 *      hint's account (`INTRO_REPLY_DOOR_MISMATCH`). Any other deposit from an
 *      account this device holds no roster for, and no door to read one
 *      through, is HELD (`sender-unknown`): the ratchet is not stepped, the
 *      deposit stays on the server (the ack names it `held`), and it
 *      is read back by seq and opens later exactly as it would have now. A page reads no
 *      sender's door: a sender whose held keys are not fresh, with a door to read
 *      them through, is held too (`roster-stale`), woken, and the retry pass reads the door.
 *   3. ONE TRANSACTION per deposit: the open (the session step, written in it
 *      whatever the outcome), then the rules the transport owns — the kind the
 *      event came in (`DEPOSIT_KIND_MISPLACED`), its position's bound
 *      (`POSITION_AHEAD`), an erased conversation (checked AFTER the open: the
 *      session must step to stay in line; the event is then dropped), a replay
 *      (`dm_events_seen`) — and the event's applier. A deposit opened but not
 *      judgeable yet is kept opened, sealed under this device's own key: "land
 *      what you opened".
 *   4. The page answers how far it settled — applied, held, kept opened, or
 *      dropped by name, contiguously from its first deposit. A deposit whose
 *      transaction failed, or whose sender's roster could not be read for want
 *      of the network, ends the page there: it and everything after it come
 *      again, and dedup on the event's id. A held deposit never ends it: what
 *      cannot be judged yet costs this device one row without its bytes, and
 *      the server's mailbox bounds (a door's budget, the retention, the deposits
 *      a mailbox stores) bound it.
 */

import { DoorPoolEmptyError } from "./doorKeeper";
import { DEPOSITS_WAITING } from "@/config/deliveryTiming";
import { HistoryLockedError } from "@/data/crypto/v2/historyVault";
import { REOPEN_JOBS, armReopenJob } from "@/infrastructure/db/historyReopenWork";
import type { RosterProofWire } from "@/data/crypto/v2/rosterProof";
import {
  DEPOSIT_KIND,
  DepositError,
  DepositPadError,
  openDeposit,
  readIntroHandshakeBody,
  readRosterHandshakeBody,
  requireDepositPlacement,
  requireDoorPlacement,
  type DoorKind,
  type OpenedDeposit,
} from "@/data/crypto/v2/deposit";
import type { DeliveryKeyRing } from "@/data/crypto/v2/deliveryKey";
import type { HeldWrapKey } from "@/data/crypto/v2/secretStore";
import type { WrapKeyHold } from "./deliveryWriteBatch";
import { ACCEPT_WINDOW_MS } from "@/data/crypto/v2/senderCert";
import { suiteRefusalVerdict, unhandledSuiteRefusal } from "@/data/crypto/v2/cipherSuite";
import { fromBase64, stringToBytes, toBase64, toHex } from "@/data/crypto/utils/encoding";
import { randomBytes, sha256 } from "@/data/crypto/core";
import type {
  DepositWaitingRepository,
  DepositWaitingRow,
  Filed,
  ReleaseReason,
} from "@/data/repositories/DepositWaitingRepository";
import {
  CONTACT_WAITS_DUE,
  makeRoomForDmPending,
  takeContactSlot,
} from "@/data/repositories/DepositWaitingRepository";
import type { DmEventsSeenRepository } from "@/data/repositories/DmEventsSeenRepository";
import { isConversationClosed } from "@/data/repositories/conversationWipes";
import { conversationClosedIn, DepositStanding } from "@/data/repositories/depositStanding";
import type { Tx, TxOptions } from "@/infrastructure/db";
import { isStackEnd } from "@/infrastructure/infraLifetime";
import { logger } from "@/infrastructure/logger";
import { handshakeSuiteRefusalOf, sessionRefusalOf } from "@/core/use-cases/messages/retryClass";
import { RpcError } from "@/infrastructure/sync/types";
import { DoorSocketError } from "./DoorSocketPool";
import { KEY_WANT_AFTER_MS, type KeyWait } from "./groupKeyWant";
import { MAILBOX_ORIGIN, type MailboxCatchUp } from "./mailboxCatchUp";
import {
  applierOf,
  DoorFormReadOwedError,
  DoorFormReadsSpentError,
  groupApplierOf,
  NotWiredError,
  type CarriedRosterVerdict,
  type DepositOpener,
  type DepositParked,
  type OpenOutcome,
  type OpenedDmEvent,
  type OpenedGroupEvent,
  type OwnSeal,
  type SenderRosters,
} from "./interfaces";

/** One deposit as `mailbox.pull` hands it. */
export interface PulledDeposit {
  seq: number;
  blob: string;
  deposited_min: number;
  /** The kind of door it came through (the server's word; never the sender). */
  door_kind: DoorKind;
  /**
   * The sender's random key for it (32 lowercase hex). Carried past the pipeline for a call's
   * deposit alone: a declined ring is found by it (its ring seal names it). Never logged.
   */
  deposit_id: string;
}

/**
 * Held deposits read again by seq (`mailbox.pull {seqs}`): the deposits the mailbox
 * still holds, the asked seqs it does not (`missing`), its prune line, and whether some found
 * ones were left for the next read (`more`).
 */
export interface HeldRead {
  mailbox_id: string;
  deposits: PulledDeposit[];
  missing: number[];
  pruned_below: number;
  more: boolean;
}

/** Why a held deposit can no longer be read: the retention took it, an ack did, or its mailbox went. */
type HeldLost = "pruned" | "gone" | "moved";

/** A kept event's bytes as JSON: a `Uint8Array` is spelled out, nothing else needs it. */
function keptEventJson(event: OpenedDmEvent | OpenedGroupEvent): string {
  return JSON.stringify(event, (_k, v) => (v instanceof Uint8Array ? { __bytes: toBase64(v) } : v));
}

function keptEventOf<E extends OpenedDmEvent | OpenedGroupEvent = OpenedDmEvent>(json: string): E {
  return JSON.parse(json, (_k, v) =>
    v && typeof v === "object" && typeof (v as { __bytes?: unknown }).__bytes === "string"
      ? fromBase64((v as { __bytes: string }).__bytes)
      : v,
  ) as E;
}

/**
 * The door a kept plaintext came through: null for a row kept before the field (not
 * known, never a kind); anything else that is not a door kind is the device's own defect.
 */
function keptDoorKind(raw: unknown, seq: number): DoorKind | null {
  if (raw === undefined) return null;
  if (raw === "contact" || raw === "intro" || raw === "qr") return raw;
  throw new Error(`kept deposit ${seq} names a door kind that is none`);
}

/**
 * What an open became once landed (`land`): applied by its applier, kept opened (a plaintext or a
 * parked event), dropped by name (a refusal, a transport rule, a replay), released at its filing
 * (a blocked sender, the device's bound), or filed to wait again as a held wait.
 */
type Landed = "applied" | "kept" | "dropped" | "released" | "waited";

/** What an applied event became (`apply` / `applyGroup`): applied, dropped by name, or parked. */
type Applied = "applied" | "dropped" | "parked";

/**
 * What a held deposit read back became (`mailbox.held_retried`): each end by its own name, and a
 * wait filed again with what it waits for — never silent (an own sibling's
 * receipts read back and filed again said nothing, and the log could not tell a wait for a
 * session from a receipt the applier passed over).
 */
type HeldRetried = Landed | "waits-again" | "gone";

/** An applied event's end as a landing: a parked event is kept opened. */
function landedOf(applied: Applied): Landed {
  return applied === "parked" ? "kept" : applied;
}

/** The name an open's outcome carries (a wait's, a refusal's, a kept plaintext's), or none. */
function outcomeWhy(outcome: OpenOutcome): { why?: string; detail?: string } {
  switch (outcome.kind) {
    case "wait":
      return { why: outcome.reason, ...(outcome.detail ? { detail: outcome.detail } : {}) };
    case "refused":
    case "keep":
      return { why: outcome.reason };
    default:
      return {};
  }
}

/** A call's frame kinds: the calling side's inbox opens them. */
const CALL_KINDS: ReadonlySet<number> = new Set([
  DEPOSIT_KIND.CALL_HANDSHAKE,
  DEPOSIT_KIND.CALL_RATCHET,
  DEPOSIT_KIND.CALL_CONFIRM,
]);
const isCallDepositKind = (kind: number): boolean => CALL_KINDS.has(kind);

/**
 * What a retry pass says (`mailbox.retry_pass`): the kept rows it asked, its held reads and their
 * time, and of the held deposits read back how many ended and how many wait again.
 */
interface PassSaid {
  opened: number;
  held_reads: number;
  held_read_ms: number;
  held_settled: number;
  held_waits: number;
  /**
   * Each phase's time (a roster-stale deposit waited ~6 s on a cold wake and
   * the pass said only its held reads). A phase that did not run is null, never 0.
   */
  expire_ms: number | null;
  /** The first pass's sweep that makes every wait for a session due. */
  session_wake_ms: number | null;
  opened_ms: number | null;
  /** The waits for a pin woken by their sender's pin. */
  pinned_ms: number | null;
  prejudge_ms: number | null;
  /** The door reads the prejudge lane made (null: the lane did not run). */
  prejudge_door_reads: number | null;
  /** Their time (null: none was made). */
  prejudge_door_ms: number | null;
  /** The prejudge rows passed over because a read of their sender started at the hold is in flight. */
  prejudge_in_flight: number | null;
  /** The opens of the held rows read back (null: nothing was read). */
  held_open_ms: number | null;
  /**
   * Of the held rows read back: their judgement before the open (the carried
   * proof and the sender), their transactions' waits for the write connection's turn, and the
   * transactions themselves. Null when no held row reached that step, never 0.
   */
  held_judge_ms: number | null;
  held_tx_wait_ms: number | null;
  held_tx_ms: number | null;
  /**
   * The held rows standing once the pass ends, and how long until the next of them is asked (0:
   * one is woken; null: none stands): `held_reads 0` says nothing of what still waits. Null when
   * the pass did not reach its end.
   */
  held_standing: number | null;
  next_due_in_ms: number | null;
}

/** A position's milliseconds: the author clock is `ms × 1024 + counter`. */
const POSITION_COUNTER_SPAN = 1024;

/** The `why` a held wait was filed with, or null (a sender with no roster held). */
function heldWhy(payload: string): string | null {
  const why = (JSON.parse(payload) as { why?: unknown }).why;
  return typeof why === "string" ? why : null;
}

/** The signed prekey name a held wait carries (`{spk}`, null included), or undefined for none. */
function heldSpkOf(payload: string): { spk: string | null } | undefined {
  const p = JSON.parse(payload) as { spk?: unknown };
  if (p.spk === null) return { spk: null };
  return typeof p.spk === "string" ? { spk: p.spk } : undefined;
}

/** An unjudged wait for a session (`awaiting-session`): its own trigger, asked after the rest. */
function isSessionWait(row: DepositWaitingRow): boolean {
  return (
    row.form === "held" &&
    row.reason === "sender-unknown" &&
    heldWhy(row.payload) === "awaiting-session"
  );
}

/**
 * The `why` of a held wait filed before the sender's roster could be read: no roster fresh enough
 * and no contact door of that account here (`no-roster`), its door out of reads
 * (`roster-rate-limited`), or its contact doors unanswering (`roster-unreadable`: a socket that
 * never opened, a door backing off; that sender's fact, never the page's). Nothing of the deposit
 * can change until that changes, so it is asked again without its bytes (`prejudge`, the
 * repository's `prejudgeDue`), an intro handshake and a roster handshake apart (the one's sender
 * is read through the reply door inside it, the other carries its roster).
 */
const WHY_NO_ROSTER = "no-roster";
const WHY_ROSTER_RATE_LIMITED = "roster-rate-limited";
const WHY_ROSTER_UNREADABLE = "roster-unreadable";
/**
 * The held keys of the sender are not fresh enough to judge its device, and the read that would
 * make them so goes through a door: never inside a page, whose deposits from every
 * other sender wait behind it (2.8-3.8 s a page for one or two deposits).
 * Filed woken: the retry pass reads the door (`prejudge`, or `senderJudged` for a deposit read
 * back with its bytes) and the deposit is read back and opened.
 */
const WHY_ROSTER_STALE = "roster-stale";
/**
 * A roster handshake whose carried proof names an account this device never PINNED, with no
 * contact door here to read (and so pin) that account (`anchor-unpinned` at
 * the same seq every pass). A proof carries no key, so no proof of that account can ever be
 * judged here until a pin lands: a door read, a group's roster read. Filed under its own name so
 * it is asked again only when that fact changed — woken when its sender is pinned
 * (`wakePinnedWaits`, read every pass) or a door of it lands (`makeDueFor`), never filling a
 * read (`coverHeld`), and swept only at `DEPOSITS_WAITING.pinWaitEveryMs` (the give-up count of
 * an account nothing here knows).
 * MUTATION: filed `no-roster` — the deposit is read back, its proof refused again, every pass
 *   for the retention, and the sender's message never shows.
 */
const WHY_ANCHOR_UNPINNED = "anchor-unpinned";
/**
 * A roster handshake whose door-form proof names a door whose answer is not remembered, met in a
 * PAGE: a page reads no door, so the deposit is held by this name and the
 * door is read off the page, once per token (`startProofDoorRead`). Not woken: the read's landing
 * wakes it, and the retry pass takes the remembered answer with no socket. A read that did not
 * land leaves it to the sweep, whose retry pass reads the door itself.
 * MUTATION: the door read inline — 7 of 11 such reads answered DOOR_CLOSED while the whole page
 *   waited 17-24 s.
 */
const WHY_PROOF_DOOR_UNREAD = "proof-door-unread";
/** The carried proof's refusal for an unpinned account (`chainRefusalName`, deliveryPorts.ts). */
const UNPINNED_REFUSAL = "anchor-unpinned";

/** A sender's verdict that holds its deposit, unjudged, and the `why` it is filed under. */
type UnjudgedVerdict = "unknown" | "limited" | "unreadable" | "unpinned" | "proofUnread";
const WHY_OF: Record<UnjudgedVerdict, string> = {
  proofUnread: WHY_PROOF_DOOR_UNREAD,
  unknown: WHY_NO_ROSTER,
  limited: WHY_ROSTER_RATE_LIMITED,
  unreadable: WHY_ROSTER_UNREADABLE,
  unpinned: WHY_ANCHOR_UNPINNED,
};

/** When a held wait filed (or asked) now under `verdict` is next reached by the sweep. */
function nextSweepAfter(verdict: UnjudgedVerdict, nowMs: number): number {
  return (
    nowMs +
    (verdict === "unpinned" ? DEPOSITS_WAITING.pinWaitEveryMs : DEPOSITS_WAITING.retryEveryMs)
  );
}

/**
 * The parked reasons (`group-state-ahead`, `group-message-pending`, `contact-pending`,
 * `dm-pending`): local, applied on their own lane.
 */
export const PARKED_REASONS = [
  "group-state-ahead",
  "group-message-pending",
  "contact-pending",
  "dm-pending",
] as const;

/**
 * What a page cost, by step (`mailbox.page_read`): the delivery keys' read, the
 * outer opens, the carried roster proofs, the senders' judgements, the waits for a transaction's
 * turn on the write connection and the transactions themselves, and whether a retry pass was
 * running when the page began. Milliseconds. No statement count: the database handle does not
 * count its statements, and an absent count is never reported as zero.
 */
export interface PageMeasure {
  keys_ms: number;
  open_ms: number;
  proof_ms: number;
  sender_ms: number;
  tx_wait_ms: number;
  tx_ms: number;
  retry_pass_running: boolean;
}

/** The deposit kinds whose body is a pairwise handshake (it names a signed prekey). */
export const HANDSHAKE_DEPOSIT_KINDS: readonly number[] = [
  DEPOSIT_KIND.HANDSHAKE,
  DEPOSIT_KIND.INTRO_HANDSHAKE,
  // A roster handshake held before its sender was judged is filed under its own kind.
  DEPOSIT_KIND.ROSTER_HANDSHAKE,
];

/** The names a deposit is dropped under by the pipeline itself. */
export type PipelineDrop =
  | "DEPOSIT_KIND_MISPLACED"
  | "POSITION_AHEAD"
  | "INTRO_REPLY_DOOR_MISMATCH"
  | "conversation-erased"
  | "replay"
  | "POSITION_AHEAD_GROUP"
  | "call-unwired"
  /** A contact-pending event a newer one of its sender and type already replaces. */
  | "contact-pending-superseded"
  /** A kept event of a direct conversation not laid yet, past its sender's bound. */
  | "dm-pending-cap"
  /** A kept event of a direct conversation whose chat was not laid within the retention. */
  | "dm-pending-expired";

export interface DepositPipelineDeps {
  /**
   * Every transaction of the pipeline runs under `MAILBOX_ORIGIN` (`MAILBOX_TX`): what it changes is
   * told as the mailbox's, so a screen holding its re-reads during a catch-up holds those alone,
   * never a person's own act.
   */
  db: { runInTransaction<T>(fn: (tx: Tx) => Promise<T>, opts?: TxOptions): Promise<T> };
  opener: DepositOpener;
  /**
   * The 0x20 deposit's opener (`groupDeposit.ts`): a group deposit has no
   * pairwise session, so it is opened and judged by its own half. Unbuilt, a
   * group deposit is a fault, never a silent drop.
   */
  groupOpener?: Pick<DepositOpener, "open" | "reverify">;
  /**
   * A deposit waits because this device holds no roster of its sender (`sender-unknown`). A
   * private group's co-member that is no contact is learned only through the group's own pair
   * doors, and the deposit that waits is often the very wake that says its box is there
   * (`glog.slot`): the group is asked to reach that sender now, after the wait committed, and the
   * door it adopts makes the deposit due again (`DOORS_CHANGED`). On a phone, a member
   * that accepted last never read the others' boxes, its sender key reached nobody.
   */
  senderUnknown: (senderUserId: string) => void;
  rosters: SenderRosters;
  waiting: DepositWaitingRepository;
  seen: DmEventsSeenRepository;
  /**
   * Seals what a deposit waiting for a group's state keeps: its opened event holds a sender
   * key, which never rests in the clear (`group-state-ahead`).
   */
  ownSeal: OwnSeal;
  /** This device's delivery keys, brought in line with its credential. */
  deliveryKeys: () => Promise<DeliveryKeyRing>;
  /**
   * This account's wrap key for a page (`withWrapKeyHeld`): read once before the page's first
   * transaction, handed to every pairwise open and session save in it, wiped when the page ends.
   * No Keychain read then waits inside a deposit's transaction. Absent: each open reads it.
   */
  holdWrapKey?: WrapKeyHold;
  /**
   * A call's stored frames (0x12-0x14) go to the calling side's inbox
   * (`CallInbox.deposited`): no message row, no transaction, no roster wait — a ring cannot wait.
   * Unwired, a call deposit is dropped by name (`call-unwired`), never a stalled page.
   */
  calls?: {
    deposited(
      opened: OpenedDeposit,
      at: { depositedMin: number; depositId: string },
    ): Promise<"held_for_app" | "settled">;
  };
  now?: () => number;
  /**
   * The clock a sender's keys reads are stamped with (`ServedKeysCache`, the server's clock):
   * "received the page" and "read the keys" are compared on ONE clock. A device clock
   * behind the server's made a read from before the page count as after it.
   * MUTATION: `now` — a slow device clock opens a listed-not-published sibling on stale keys.
   */
  readClock?: () => number;
  /**
   * The held deposits at `seqs` of this device's mailbox, read again from the server
   * (`MailboxPuller.readHeld`). Bound late in the wiring: the puller is built after the pipeline.
   */
  readHeld: (seqs: readonly number[]) => Promise<HeldRead>;
  /** This device's mailbox now (`mailbox_state`), or null before it is registered. */
  currentMailbox: () => Promise<string | null>;
  /**
   * A carried roster proof moved a sender's roster: told as the review it is
   * (`SENDER_TRUST_REVIEWED`, `cause: "refreshed"` with the version now held), so what waited for
   * that sender to be judgeable is asked again. Unbuilt, a proof that moved a roster is a fault
   * (`NotWiredError`).
   */
  rosterReviewed?: (senderUserId: string, rosterVersion: number) => void;
  /**
   * A carried roster proof ADVANCED a sender's roster, after the store committed: a live
   * private group that lists the account reads its log now — the new device's
   * sender key names the `keys` entry its account wrote for it, which this device may not have
   * been told of (the notice goes only over a door). Absent: no group plane in this stack.
   */
  carriedRosterAdvanced?: (senderUserId: string, rosterVersion: number) => void;
  /** The clock a page's cost is measured on (`PageMeasure`); the device's by default. */
  measureNow?: () => number;
  /**
   * Ask what waits again, told as a retry (`wireDelivery`'s `retryWaiting`): a wait filed after a
   * review of its sender already made that sender's rows due is due at once, and the pass is
   * asked for here.
   */
  wake?: () => void;
  /**
   * The signed prekey a pairwise handshake envelope addressed to this device names, read under
   * this device's identity keys (`signedPrekeyNamedByEnvelope`): null when it is no handshake or
   * one these keys cannot open (it never opens, and names nothing). Kept on a HELD handshake's
   * wait (`payload.spk`), whose bytes are on the server, so the signed prekey purge keeps the
   * pair until the handshake is judged (`SignedPrekeyKeeper`). Unbuilt, a held handshake carries
   * no name and the purge keeps every pair while it stands.
   */
  handshakeSignedPrekey?: (envelope: Uint8Array) => Promise<string | null>;
  /**
   * A group message re-filed waiting for its sender's key (`group-key-pending`) for at least
   * `KEY_WANT_AFTER_MS`, or filed behind a held chain: the sender device is asked for it
   * (`queueKeyWant`), in the wait's own transaction; the port bounds it (a verified chain, the
   * sender's answer spacing per chain, once an hour per message number). Absent: no group plane
   * in this stack, nothing asked.
   */
  keyWanted?: (wait: KeyWait, tx: Tx) => Promise<void>;
  /**
   * This account: the stack reads the own roster at its start
   * (`readOwnRoster`), so a sibling's deposit in the first page (a read on another device) is not
   * filed roster-stale behind it. A page settles every deposit in seq order; a sibling's receipt
   * needs no other order since it is a position. Absent, `readOwnRoster` is a fault.
   */
  selfUserId?: string;
  /**
   * The mailbox's catch-up (`mailboxCatchUp.ts`): told, as each retry pass begins, whether woken
   * held rows remain, and that the passes ended. Absent where nothing shows it (a headless pull).
   */
  catchUp?: Pick<MailboxCatchUp, "heldWoken">;
  /**
   * The device's first doors are on their way (a fill in flight or due: `DoorKeeper.doorsComing`).
   * A deposit that takes a door and finds the pool empty then stops its page by its own name,
   * and the doors' landing pulls again (`takeStoppedForDoors`). Nothing waits for it. Absent:
   * none coming.
   */
  doorsComing?: () => boolean;
}

/**
 * Whether opening a deposit of this kind opens or saves a pairwise session (the wrap key's
 * use): not a decoy, a call's frame (the calling side's sessions) or a group deposit.
 */
function opensSession(kind: number): boolean {
  return kind !== DEPOSIT_KIND.DECOY && kind !== DEPOSIT_KIND.GROUP && !isCallDepositKind(kind);
}

/** The bound a position must keep: not after its deposit's minute and the window. */
export function positionAhead(position: number, depositedMin: number): boolean {
  const ms = Math.floor(position / POSITION_COUNTER_SPAN);
  return ms > depositedMin * 60_000 + 60_000 + ACCEPT_WINDOW_MS;
}

/** A refusal of the outer open, by its name; anything else is not one and is thrown. */
function outerRefusalName(err: unknown): string {
  if (err instanceof DepositError) return err.reason ? `${err.code}:${err.reason}` : err.code;
  if (err instanceof DepositPadError) return err.reason;
  const refusal = suiteRefusalVerdict(err);
  if (refusal === null) throw err;
  switch (refusal.kind) {
    case "missing":
      return "no_suite";
    case "unsupported":
      return "unsupported_suite";
    case "wrong-scope":
      return "wrong_scope";
    case "mismatch":
      return "suite_mismatch";
    default:
      return unhandledSuiteRefusal(refusal);
  }
}

/** The opener's name for a session's refusal (`open:` + `DecryptDirectFailure`). */
const RATCHET_REFUSED = "open:ratchet-refused";

/**
 * A handshake refused for what only a fresh fetch repairs — its suite or a
 * signed prekey stored with no advertised set (`prekey-retired`) — and that NOTHING on the
 * deposit plane asks its sender to fetch again: a retry request is keyed on
 * a message this device holds, and a refused handshake left none. Named in the log so the
 * loss is said, never silent; the sender's own evidence replaces the session.
 */
function unaskedHandshakeRefusal(reason: string, detail: string | undefined): string | null {
  if (reason === "open:prekey-retired") return "prekey-retired";
  return reason === "open:bad-envelope" ? handshakeSuiteRefusalOf(detail) : null;
}

/** A network failure, as opposed to an answer: the deposit is tried again later. */
function isTransient(err: unknown): boolean {
  return err instanceof DoorSocketError || (err instanceof RpcError && err.retryable);
}

/**
 * What a sender's verdict says of its deposit (`senderJudged` / `senderReady`). A sender whose
 * held keys are not fresh is read where it is judged, in a page as in a retry: no deposit is
 * held only to be opened again from the network (a roster-stale filing of 1.1.0 is still judged
 * by the prejudge lane).
 */
type SenderVerdict = "ready" | UnjudgedVerdict | "dropped";

/**
 * A deposit after its carried roster proof was taken (`takeRosterProof`): the handshake it
 * carries, whether the proof listed the hinted device, and why it could not be judged —
 * its door unanswering, its reads spent, or its account never pinned here (`unpinned`).
 */
interface CarriedProof {
  opened: OpenedDeposit;
  listed: boolean;
  unreadable?: true;
  limited?: true;
  unpinned?: true;
  /** A page met a door-form proof whose door is not read yet: read it off the page. */
  readOwed?: { senderDeviceId: string; proof: RosterProofWire };
}

/** A transient failure's name for a log line: the socket's failure, or the server's code. */
function failureName(err: unknown): string {
  if (err instanceof DoorSocketError) return err.failure;
  if (err instanceof RpcError) return err.code;
  return "unknown";
}

/**
 * The pairwise events whose erased-conversation rule is the group log's: an invitation to a
 * group this account left, was removed from or declined is a new reading of its log
 * (`GroupLogRuntime.onInvitation` forgets the old one and lifts the erase once it follows).
 * MUTATION: left out — an erased account can never be invited back.
 */
const CHAIN_EVENTS_JUDGED_BY_THE_GROUP: ReadonlySet<string> = new Set(["glog.invite"]);

/**
 * The pairwise events whose erased-conversation rule is their applier's: the requester's own close
 * erased the conversation an accept names when the accept crossed its cancel, and that accept is
 * ANSWERED with the cancel (`applyIncomingAccept`), which drops every other accept of an
 * erased conversation by name.
 * MUTATION: left out — the acceptor holds the friendship active and nothing it sends arrives.
 */
const EVENTS_JUDGED_ON_ERASED: ReadonlySet<string> = new Set([
  ...CHAIN_EVENTS_JUDGED_BY_THE_GROUP,
  "dm.accept",
]);

/**
 * What a wait held for a door-form proof's read names its door by: a digest of the token,
 * never the token (a capability), so the read of one door wakes the deposits that wait for that
 * door and no other — a burst of junk proofs from one account never wakes the genuine one's
 * neighbours into reads of doors not read yet.
 */
export function proofDoorTag(doorToken: string): string {
  return toHex(sha256(stringToBytes(doorToken))).slice(0, 32);
}

/** The single-flight key of a door-form proof's read. */
function proofDoorKey(senderUserId: string, doorToken: string): string {
  return `${senderUserId}\u0000${doorToken}`;
}

/** The pipeline's transactions: told as the mailbox's. */
const MAILBOX_TX: TxOptions = { origin: MAILBOX_ORIGIN };
/**
 * A page's transactions, each logged in a development build (`db.tx_held`) whatever its hold: a
 * page's statements and idle time per deposit are what its cost is counted by.
 */
const PAGE_TX: TxOptions = { ...MAILBOX_TX, logEveryHold: true };

export class DepositPipeline {
  private readonly now: () => number;
  /** A page stopped at a deposit that found the pool empty while the first doors were coming. */
  private stoppedForDoors = false;

  /** Whether a page stopped for the first doors since the last ask; asking clears it. */
  takeStoppedForDoors(): boolean {
    const stopped = this.stoppedForDoors;
    this.stoppedForDoors = false;
    return stopped;
  }

  /** The retry pass running, if any (`retryWaiting`), and whether one more round was asked. */
  private retrying: Promise<void> | null = null;
  private retryAgain = false;
  /** When the running retry pass began (`senderReady`'s "pulled at" for its rows). */
  private retryPassAtMs = 0;
  private readonly readClock: () => number;
  /** Reviews of each sender's roster this process saw (`senderReviewed`): only ever grows. */
  private readonly reviews = new Map<string, number>();
  /** A wait filed in the transaction just run is due at once: ask for a pass after its commit. */
  private dueNowFiled = false;
  /** Whether this process's first pass made every wait for a session due (`retryPass`). */
  private sessionWaitsSwept = false;
  /**
   * When the server last answered this device (a page pulled, a held read): an ask for a sender
   * counts toward giving its wait up only while this is recent (`connected`).
   */
  private lastAnsweredMs = Number.NEGATIVE_INFINITY;
  /**
   * The senders whose contact doors did not answer in the page being settled: their later
   * deposits in it wait by the same name without another socket attempt (an outage of one door
   * costs it one upgrade a page, not one a deposit). Null outside a page.
   */
  /**
   * The senders whose contact doors did not answer in this pull run (`pullRunBegan`): their
   * other deposits are filed by that name with no second wait, in this page and the next.
   * MUTATION: reset per page — a door that times out costs every page of the pull its wait.
   */
  private unreadableInRun = new Set<string>();
  /**
   * The first contacts (by seq) whose reply door served a roster judged current, between that read
   * and their open in the same pass: what the applier vouches for a scanner on. Taken at the open.
   */
  private readonly replyRostersCurrent = new Set<number>();
  /**
   * The door reads this page started (`startPageSenderReads`), by sender: the judge awaits the
   * same read and its outcome, never a second socket for a read that failed.
   * MUTATION: read again at the judge — a door that does not answer is asked twice per page.
   */
  private pageReads = new Map<string, Promise<{ read: boolean } | { err: unknown }>>();
  /**
   * The same for the retry pass running (the door reads are there): a sender whose doors did
   * not answer is asked once a pass, its other waits filed by the same name without a socket.
   * Apart from the page's: a page and a pass run side by side.
   */
  private unreadableInPass: Set<string> | null = null;
  /** The page being settled's cost (`PageMeasure`), and the last settled page's. */
  private pageCost: PageMeasure | null = null;
  private lastPageCost: PageMeasure | null = null;
  private readonly measureNow: () => number;
  /** The parked lane (`applyParked`): its run, and whether one more round was asked. */
  private parking: Promise<void> | null = null;
  private parkAgain = false;
  /** Calls that joined the running retry pass (`mailbox.retry_pass.joined_running`). */
  private joinedRunning = 0;
  /**
   * The reads of a sender's roster started at the hold of its roster-stale deposit, one per sender, in flight. The prejudge lane passes over that sender's rows meanwhile
   * (no try counted: they stay due, so a killed process is healed by the next pass), and the
   * read's landing settles them.
   */
  private readonly senderReads = new Map<string, Promise<void>>();
  /** The running retry pass's account (`mailbox.retry_pass`), or null outside a pass. */
  private passSaid: PassSaid | null = null;
  /** The door reads of door-form proofs a page held, one per (account, token), in flight. */
  private readonly proofDoorReads = new Map<string, Promise<void>>();
  /** The last of each account's proof door reads, which its next one waits for. */
  private readonly proofDoorChains = new Map<string, Promise<void>>();
  /** The stack is stopping (`stop`): a sender read that lands settles nothing. */
  private stopping = false;
  /** `mailbox.sender_read_abandoned_at_stop` is said once. */
  private saidAbandonedAtStop = false;

  constructor(private readonly deps: DepositPipelineDeps) {
    this.now = deps.now ?? Date.now;
    this.readClock = deps.readClock ?? this.now;
    this.measureNow = deps.measureNow ?? Date.now;
  }

  /** The last page's cost (`mailbox.page_read`), or null before any page. */
  lastPageMeasure(): PageMeasure | null {
    return this.lastPageCost;
  }

  /** Whether a retry pass is running now. */
  retryPassRunning(): boolean {
    return this.retrying !== null;
  }

  /** Whether a sender read started at a hold is in flight. */
  senderReadsInFlight(): boolean {
    return this.senderReads.size > 0;
  }

  /** Every sender read started at a hold has landed (and settled its rows). */
  async senderReadsSettled(): Promise<void> {
    while (this.senderReads.size > 0) await Promise.allSettled([...this.senderReads.values()]);
  }

  /** A step of the page, timed into `field` of its cost. */
  private async timed<T>(
    field: "open_ms" | "proof_ms" | "sender_ms",
    work: () => Promise<T>,
  ): Promise<T> {
    const at = this.measureNow();
    try {
      return await work();
    } finally {
      if (this.pageCost) this.pageCost[field] += this.measureNow() - at;
    }
  }

  /** A transaction of the page: its wait for the write connection's turn, and its own time. */
  private async pageTx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const asked = this.measureNow();
    let began: number | null = null;
    try {
      return await this.deps.db.runInTransaction(tx => {
        began = this.measureNow();
        return fn(tx);
      }, PAGE_TX);
    } finally {
      const cost = this.pageCost;
      if (cost) {
        const end = this.measureNow();
        const start = began ?? end;
        cost.tx_wait_ms += start - asked;
        cost.tx_ms += end - start;
      }
    }
  }

  /**
   * A review of `senderUserId`'s roster (or a session of theirs) is about to make their rows due.
   * Counted BEFORE the rows are made due: a deposit judged before it and filed after it (its
   * wait committed after the review's update ran) sees the count moved and is filed due now —
   * the update could not see it.
   */
  senderReviewed(senderUserId: string): void {
    this.reviews.set(senderUserId, (this.reviews.get(senderUserId) ?? 0) + 1);
  }

  private reviewMark(senderUserId: string): number {
    return this.reviews.get(senderUserId) ?? 0;
  }

  /**
   * When an unjudged wait filed now is woken: now when a review of its sender ran since it was
   * judged (the review's wake could not see it), else not woken (the sweep reaches it).
   */
  private wokenNow(senderUserId: string, mark: number): number | null {
    if (this.reviewMark(senderUserId) !== mark) {
      this.dueNowFiled = true;
      return this.now();
    }
    return null;
  }

  /** A wait filed now that is due at once: a pass is asked for after its commit. */
  private dueNow(): number {
    this.dueNowFiled = true;
    return this.now();
  }

  /**
   * The server answered this device now (`mailbox.pull`, a page or an empty one). Told by the
   * puller; a held read says it itself.
   */
  serverAnswered(): void {
    this.lastAnsweredMs = this.now();
  }

  /** Whether an ask made now is an ask made while connected. */
  private connected(): boolean {
    return this.now() - this.lastAnsweredMs <= DEPOSITS_WAITING.connectedWithinMs;
  }

  /** After a commit that filed a wait due now: one more round, or a pass. */
  private askForDueNow(): void {
    if (!this.dueNowFiled) return;
    this.dueNowFiled = false;
    if (this.retrying) this.retryAgain = true;
    else this.deps.wake?.();
  }

  /**
   * Settle a page of `mailboxId`'s deposits, in order. Answers the highest seq
   * settled with every one before it, or null when the first was not.
   */
  async processPage(mailboxId: string, page: readonly PulledDeposit[]): Promise<number | null> {
    this.serverAnswered();
    const cost: PageMeasure = {
      keys_ms: 0,
      open_ms: 0,
      proof_ms: 0,
      sender_ms: 0,
      tx_wait_ms: 0,
      tx_ms: 0,
      retry_pass_running: this.retrying !== null,
    };
    const keysAt = this.measureNow();
    const keys = await this.deps.deliveryKeys();
    cost.keys_ms = this.measureNow() - keysAt;
    this.pageCost = cost;
    // When this device received the page: a sender's keys read after it could see every deposit
    // in it (never the deposit's minute, which the server states).
    const pulledAtMs = this.readClock();
    // A sender whose roster cannot be read holds its own deposits, by name, and the page goes on
    // (one recovered contact's unreadable roster stopped every page, its own
    // hand-overs behind it). Only a fault stops the page here.
    // MUTATION: a page stop for an unreadable sender — every other sender queues behind it.
    // Every deposit's outer layer first (local), then every not-fresh sender's door read started
    // at once, so their waits overlap; the page then settles in seq order, each deposit's judge
    // joining its sender's read (`refreshViaHeldDoor` is single flight).
    const openedPage = page.map(d => ({ d, opened: this.outerOpen(mailboxId, keys, d) }));
    await this.startPageSenderReads(openedPage, pulledAtMs);
    let settledThrough: number | null = null;
    const settlePage = async (held?: HeldWrapKey): Promise<void> => {
      for (const { d, opened } of openedPage) {
        try {
          if (opened !== null) await this.settleOpened(mailboxId, opened, d, pulledAtMs, held);
        } catch (err) {
          // The stack's own end (a seam of the closed stack, the door pool stopped) refused this
          // deposit: its transaction rolled back, nothing is acknowledged past the deposit before
          // it, and the next stack's pull reads it again. An end by shutdown, never an ERROR.
          // MUTATION: judged as a fault — `mailbox.deposit_failed` ERROR at every teardown.
          if (isStackEnd(err)) {
            logger.info("mailbox.page_ended_by_shutdown", {
              seq: d.seq,
              error: err instanceof Error ? err.message : String(err),
            });
          } else if (err instanceof DoorPoolEmptyError && this.deps.doorsComing?.()) {
            // The account's first doors are on their way: the page stops here, as for any
            // failed deposit, by its own name, and their landing pulls again at once
            // (`takeStoppedForDoors`) instead of at the next wake.
            // MUTATION: not remembered — the deposit and the page behind it wait for the next
            //   pull, a minute or a wake away.
            this.stoppedForDoors = true;
            logger.info("mailbox.page_waits_for_doors", { seq: d.seq });
          } else {
            logger.error(
              "mailbox.deposit_failed",
              err instanceof Error ? err : new Error(String(err)),
            );
          }
          break;
        }
        settledThrough = d.seq;
      }
    };
    try {
      // The wrap key read once, before the page's first transaction, when a deposit of it opens a
      // pairwise session; wiped when the page ends. A key that cannot be read stops the page
      // before its first deposit, as that deposit's own read would have.
      // MUTATION: read per open — every deposit waits on the Keychain twice inside its
      //   transaction, holding the write connection.
      const hold = this.deps.holdWrapKey;
      if (hold && openedPage.some(({ opened }) => opened !== null && opensSession(opened.kind))) {
        let read = false;
        try {
          await hold(held => {
            read = true;
            return settlePage(held);
          });
        } catch (err) {
          if (read) throw err;
          logger.error(
            "mailbox.deposit_failed",
            err instanceof Error ? err : new Error(String(err)),
          );
        }
      } else {
        await settlePage();
      }
    } finally {
      this.pageReads = new Map();
      this.pageCost = null;
      this.lastPageCost = cost;
    }
    return settledThrough;
  }

  /**
   * A pull run begins (`MailboxPuller.pullAll`): the senders whose doors did not answer in the
   * last run may answer now.
   */
  pullRunBegan(): void {
    this.unreadableInRun = new Set();
  }

  /**
   * The door reads a page will wait for, started together before any is awaited: one per
   * distinct sender of a deposit judged by its held roster (not a decoy, a call's frame, an
   * introduction or a roster handshake) whose held keys are not fresh and who is read through a held door. Each
   * failure is left to the judge, which reads again by the same single-flight read and names it.
   * MUTATION: not started — the page waits for each sender's door in turn.
   */
  private async startPageSenderReads(
    openedPage: ReadonlyArray<{ opened: OpenedDeposit | null }>,
    pulledAtMs: number,
  ): Promise<void> {
    const started = new Set<string>();
    for (const { opened } of openedPage) {
      if (opened === null) continue;
      // A roster handshake is judged by the proof it carries first (a door-form proof's door is
      // read off the page): its sender's read, when owed, is made at its judge.
      if (
        opened.kind === DEPOSIT_KIND.DECOY ||
        opened.kind === DEPOSIT_KIND.INTRO_HANDSHAKE ||
        opened.kind === DEPOSIT_KIND.ROSTER_HANDSHAKE
      ) {
        continue;
      }
      if (isCallDepositKind(opened.kind)) continue;
      const userId = opened.senderUserId;
      if (started.has(userId) || this.unreadableInRun.has(userId)) continue;
      started.add(userId);
      try {
        const sender = { deviceId: opened.senderDeviceId, pulledAtMs };
        if (await this.deps.rosters.isFresh(userId, sender)) continue;
        if (!(await this.readsADoor(userId))) continue;
      } catch {
        continue;
      }
      // Never rejects: the judge awaits it (`readSender`) and names its failure.
      this.pageReads.set(
        userId,
        this.deps.rosters.refreshViaHeldDoor(userId).then(
          read => ({ read }),
          (err: unknown) => ({ err }),
        ),
      );
    }
  }

  /**
   * The stack's start reads this account's own roster through its own door: a sibling's deposit in the first page is then judged by a fresh own roster, not filed
   * roster-stale behind a read the page would start. The read of `startSenderRead`, single flight
   * with the one a hold would start; its landing settles what was filed meanwhile.
   */
  readOwnRoster(): void {
    if (!this.deps.selfUserId) throw new NotWiredError("DepositPipeline.selfUserId");
    this.startSenderRead(this.deps.selfUserId);
  }

  /** The outer open of a page's deposit, timed; null when it does not open (said by name). */
  private outerOpen(
    mailboxId: string,
    keys: DeliveryKeyRing,
    d: PulledDeposit,
  ): OpenedDeposit | null {
    const openAt = this.measureNow();
    try {
      return openDeposit(fromBase64(d.blob), mailboxId, keys);
    } catch (err) {
      logger.warn("mailbox.deposit_unopenable", { seq: d.seq, refusal: outerRefusalName(err) });
      return null;
    } finally {
      if (this.pageCost) this.pageCost.open_ms += this.measureNow() - openAt;
    }
  }

  /** The half that opens a deposit of this kind: the pairwise session's, or the group chain's. */
  private openerFor(kind: number): Pick<DepositOpener, "open" | "reverify"> {
    if (kind !== DEPOSIT_KIND.GROUP) return this.deps.opener;
    if (!this.deps.groupOpener) throw new NotWiredError("the group deposit opener");
    return this.deps.groupOpener;
  }

  private async settleOpened(
    mailboxId: string,
    outerOpened: OpenedDeposit,
    d: PulledDeposit,
    pulledAtMs: number,
    held?: HeldWrapKey,
  ): Promise<void> {
    // 1. The outer open (`outerOpen`, before the page's order was chosen).
    let opened = outerOpened;
    if (opened.kind === DEPOSIT_KIND.DECOY) return;
    try {
      requireDoorPlacement(opened.kind, d.door_kind);
    } catch (err) {
      if (!(err instanceof DepositError)) throw err;
      this.drop(d.seq, "DEPOSIT_KIND_MISPLACED");
      return;
    }
    // A call's frame: the calling side's, whose sessions live with the call.
    // MUTATION: left to the pairwise opener — a ring fails as a message envelope and never rings.
    if (isCallDepositKind(opened.kind)) {
      if (!this.deps.calls) {
        this.drop(d.seq, "call-unwired");
        return;
      }
      // Settled whatever the verdict: a headless stack keeps a ring that may be live for the app
      // in the database, so a call's deposit never stops the page. A failure to
      // keep it throws, and the page stops unsettled there.
      await this.deps.calls.deposited(opened, {
        depositedMin: d.deposited_min,
        depositId: d.deposit_id,
      });
      return;
    }

    // 2. The sender's roster, before anything is opened: a roster proof the deposit carried
    //    first, then what is held or a door read.
    const mark = this.reviewMark(opened.senderUserId);
    // Filed under the kind it came as: a held roster handshake is judged again with its bytes.
    const outerKind = opened.kind;
    const carried = await this.timed("proof_ms", () => this.takeRosterProof(opened, d.seq, "page"));
    opened = carried.opened;
    const sender =
      carried.readOwed !== undefined
        ? "proofUnread"
        : carried.unreadable === true
          ? "unreadable"
          : carried.limited === true
            ? "limited"
            : await this.timed("sender_ms", () =>
                this.senderJudged(opened, carried.listed, d.seq, pulledAtMs, "page", d.door_kind),
              );
    if (sender === "dropped") return;
    if (
      sender === "unknown" ||
      sender === "limited" ||
      sender === "unreadable" ||
      sender === "proofUnread"
    ) {
      // HELD: the deposit stays on the server; nothing of it but its seq is kept here. Its filing
      // is its first ask (`tries` 1), and its `why` says it is judged again from its sender alone.
      // MUTATION: the blob stored — a flood from one contact costs this device its storage.
      const held = this.unpinnedOr(sender, carried, d.seq, "page");
      const why = WHY_OF[held];
      const payload = JSON.stringify({
        deposit_kind: outerKind,
        why,
        // The door it waits for, by a tag of its token (never the token): its read wakes it alone.
        ...(carried.readOwed?.proof.form === "door"
          ? { proof_door: proofDoorTag(carried.readOwed.proof.doorToken) }
          : {}),
        ...(await this.signedPrekeyOf(opened)),
      });
      const filed = await this.pageTx(tx =>
        this.deps.waiting.insert(tx, {
          wait_id: toHex(randomBytes(16)),
          mailbox_seq: d.seq,
          deposited_min: d.deposited_min,
          form: "held",
          mailbox_id: mailboxId,
          payload,
          sender_user_id: opened.senderUserId,
          reason: "sender-unknown",
          next_try_ms: nextSweepAfter(held, this.now()),
          woken_ms: this.wokenNow(opened.senderUserId, mark),
          tries: 1,
          created_ms: this.now(),
        }),
      );
      this.askForDueNow();
      this.saidFiled(filed, d.seq, "sender-unknown", why);
      // A sender whose door is out of reads is known; only an unknown one is asked for.
      if (sender === "unknown" && filed === "filed") this.deps.senderUnknown(opened.senderUserId);
      // The proof's door is read NOW, after the commit, off the page: once per token.
      if (held === "proofUnread" && filed === "filed" && carried.readOwed) {
        this.startProofDoorRead(opened.senderUserId, carried.readOwed);
      }
      return;
    }

    // 3. One transaction: the open, the transport's rules, the applier. The deposit's standing
    //    facts (its conversation closed, its sender purged) are read once in it and handed down,
    //    never kept for the next deposit: a wipe may commit between the two.
    // MUTATION: one standing for the page — a deposit after a wipe writes its rows back.
    const landed = await this.pageTx(async tx => {
      const standing = new DepositStanding(tx);
      const outcome = await this.openerFor(opened.kind).open(
        { deposit: opened, mailboxSeq: d.seq, depositedMin: d.deposited_min, held, standing },
        tx,
      );
      return this.land(
        outcome,
        {
          seq: d.seq,
          depositedMin: d.deposited_min,
          kind: opened.kind,
          outerKind,
          doorKind: d.door_kind,
          held: { mailboxId, tries: 1 },
          reviewMark: mark,
          standing,
        },
        tx,
      );
    });
    if (landed === "waited") await this.nameHeldHandshake(mailboxId, d.seq, opened);
    this.askForDueNow();
  }

  /**
   * A handshake that waits HELD names the signed prekey it opens under (`payload.spk`), so the
   * signed prekey purge keeps that pair until it is judged (`SignedPrekeyKeeper`). Read only for a
   * handshake that waits, after its commit (never for one that opened at once): the
   * read reaches the database, which nothing inside the open's transaction may. Until it is
   * named the wait counts as naming any pair, and the purge keeps them all — the safe side. A
   * read that fails is said and leaves it so.
   * MUTATION: read before every handshake's open — a wrap-key read, an ML-KEM keygen and an extra
   *   open for every handshake that opens at once.
   */
  private async nameHeldHandshake(
    mailboxId: string,
    seq: number,
    opened: OpenedDeposit,
  ): Promise<void> {
    if (!HANDSHAKE_DEPOSIT_KINDS.includes(opened.kind) || !this.deps.handshakeSignedPrekey) return;
    try {
      const named = await this.signedPrekeyOf(opened);
      if (named.spk === undefined) return;
      await this.deps.waiting.nameSignedPrekey(mailboxId, seq, named.spk);
    } catch (err) {
      logger.error(
        "mailbox.held_handshake_unnamed",
        err instanceof Error ? err : new Error(String(err)),
      );
    }
  }

  /**
   * A `0x06` deposit's roster proof, taken before its sender is judged: walked and
   * stored by the door read's judge (`SenderRosters.acceptCarried`: the chain rule under the key
   * pinned for the account), its review told when the roster moved (`rosterReviewed`: what
   * waited for that sender is asked again), and the deposit handed on as the handshake (0x04)
   * it carries. `listed`: the roster now held lists the hinted device, so the sender is judged
   * by it with no door read — a full recovery's new device has no door of its account open
   * anywhere. A refused proof is said by name and the handshake judged by what is held (it then
   * waits, as any sender this device cannot judge yet). Every other kind passes untouched.
   * MUTATION: the proof skipped — the hand-over waits `sender-unverified` behind a roster only a
   *   door it carries could read, for good.
   */
  private async takeRosterProof(
    opened: OpenedDeposit,
    seq: number,
    where: "page" | "retry",
  ): Promise<CarriedProof> {
    if (opened.kind !== DEPOSIT_KIND.ROSTER_HANDSHAKE) return { opened, listed: false };
    // Read at the outer open already (`openDeposit`): its shape stands.
    const { proof, envelope } = readRosterHandshakeBody(opened.body);
    const handshake: OpenedDeposit = { ...opened, kind: DEPOSIT_KIND.HANDSHAKE, body: envelope };
    if (!this.deps.rosters.acceptCarried) throw new NotWiredError("SenderRosters.acceptCarried");
    // The page's read of this proof's door is in flight: the retry pass waits for it and takes its
    // remembered answer, never a second socket on the same token.
    if (where === "retry" && proof.form === "door") {
      const inFlight = this.proofDoorReads.get(proofDoorKey(opened.senderUserId, proof.doorToken));
      if (inFlight) await inFlight;
    }
    let verdict: CarriedRosterVerdict;
    try {
      verdict = await this.deps.rosters.acceptCarried(
        opened.senderUserId,
        opened.senderDeviceId,
        proof,
        { where },
      );
    } catch (err) {
      // The door form reads a door: out of reads is the door's (the deposit is judged by what is
      // held, as `senderReady` would), the network the page's.
      if (err instanceof RpcError && err.code === "RATE_LIMITED") {
        logger.warn("mailbox.roster_proof_rate_limited", { seq });
        return { opened: handshake, listed: false };
      }
      // The hinted account's refused door-form reads are spent for the page's window: the deposit waits by that name and the retry pass reads it unbudgeted —
      // never refused for it.
      // MUTATION: judged by what is held — a genuine proof behind a burst of junk ones is refiled
      //   `sender-unknown` and asked for, when only waiting was owed.
      if (err instanceof DoorFormReadsSpentError)
        return { opened: handshake, listed: false, limited: true };
      // A page reads no door: held by name, the door read off the page after the hold.
      if (err instanceof DoorFormReadOwedError) {
        return {
          opened: handshake,
          listed: false,
          readOwed: { senderDeviceId: opened.senderDeviceId, proof },
        };
      }
      // The door the proof names did not answer: the sender's fact, its deposit waits by name.
      if (isTransient(err)) {
        logger.warn("mailbox.roster_proof_unreadable", { seq, failure: failureName(err) });
        return { opened: handshake, listed: false, unreadable: true };
      }
      throw err;
    }
    if (verdict.kind === "refused") {
      logger.warn("mailbox.roster_proof_refused", {
        seq,
        form: proof.form,
        reason: verdict.reason,
        ...(verdict.advancedTo !== undefined ? { advanced_to: verdict.advancedTo } : {}),
      });
      this.carriedMoved(opened.senderUserId, verdict);
      // MUTATION: not named — a sender with no door here files `no-roster` and is read back,
      //   its proof refused again, every pass.
      if (verdict.reason === UNPINNED_REFUSAL) {
        return { opened: handshake, listed: false, unpinned: true };
      }
      return { opened: handshake, listed: false };
    }
    logger.info("mailbox.roster_proof_taken", {
      seq,
      form: proof.form,
      roster_version: verdict.rosterVersion,
      advanced: verdict.advanced,
      listed: verdict.kind === "listed",
    });
    this.carriedMoved(opened.senderUserId, verdict);
    return { opened: handshake, listed: verdict.kind === "listed" };
  }

  /**
   * A carried proof moved the sender's roster: its review is told (what waited for that sender is
   * asked again) — the whole proof's advance, or the part before a refused link.
   */
  private carriedMoved(senderUserId: string, verdict: CarriedRosterVerdict): void {
    const movedTo =
      verdict.kind === "refused"
        ? verdict.advancedTo
        : verdict.advanced
          ? verdict.rosterVersion
          : undefined;
    if (movedTo === undefined) return;
    if (!this.deps.rosterReviewed) throw new NotWiredError("DepositPipeline.rosterReviewed");
    this.deps.rosterReviewed(senderUserId, movedTo);
    // MUTATION: not told — the new device's sender key parks behind a log entry nobody reads.
    this.deps.carriedRosterAdvanced?.(senderUserId, movedTo);
  }

  /**
   * The door a page's door-form proof names, read off the page, once per (account, token):
   * the answer is remembered by the port (`acceptCarried`'s memo), and a proof it settled — read,
   * or refused for good — wakes the deposits held `proof-door-unread` for that sender, which the
   * retry pass then judges by the remembered answer with no socket. A read that did not land (the
   * network, the page budget spent) wakes nothing: the sweep's retry pass reads the door itself.
   * A roster the read moved is told as the review it is, here: the remembered answer says it once.
   */
  private startProofDoorRead(
    senderUserId: string,
    owed: { senderDeviceId: string; proof: RosterProofWire },
  ): void {
    if (owed.proof.form !== "door") return;
    const proof = owed.proof;
    const key = proofDoorKey(senderUserId, proof.doorToken);
    if (this.proofDoorReads.has(key)) return;
    const acceptCarried = this.deps.rosters.acceptCarried;
    if (!acceptCarried) throw new NotWiredError("SenderRosters.acceptCarried");
    // One account's reads one after another: the page's budget of refused door-form reads
    // (`DOOR_FORM_PAGE_BUDGET`) is counted as each read answers, so reads side by side would all
    // pass it — a burst of junk proofs must not open a socket each at once.
    // MUTATION: started side by side — sixty-four junk proofs in a page open sixty-four sockets.
    // Chained on the previous read's settling, never its outcome: a read never rejects (each step
    // below says its own failure by name), and a rejection here would leave the next read unrun,
    // its key held for good, and `proofDoorReadsSettled` (dispose, `passesSettled`) waiting for ever.
    // MUTATION: chained on `before` with the pass ask outside the try — a throwing wake hangs the
    //   teardown and the account's next read never runs.
    const before = (this.proofDoorChains.get(senderUserId) ?? Promise.resolve()).catch(
      () => undefined,
    );
    const read: Promise<void> = before.then(async () => {
      let settled = false;
      try {
        const verdict = await acceptCarried(senderUserId, owed.senderDeviceId, proof, {
          where: "page-read",
        });
        settled = true;
        if (!this.stopping) this.carriedMoved(senderUserId, verdict);
        logger.info("mailbox.proof_door_read", { kind: verdict.kind });
      } catch (err) {
        if (err instanceof DoorFormReadsSpentError || isTransient(err)) {
          logger.warn("mailbox.proof_door_unread", {
            failure: err instanceof DoorFormReadsSpentError ? "reads-spent" : failureName(err),
          });
        } else {
          logger.error(
            "mailbox.proof_door_read_failed",
            err instanceof Error ? err : new Error(String(err)),
          );
        }
      }
      try {
        if (!this.stopping && settled) {
          const woken = await this.deps.waiting.wakeProofDoorWaits(
            senderUserId,
            proofDoorTag(proof.doorToken),
            this.now(),
          );
          if (woken > 0) this.dueNowFiled = true;
        }
      } catch (err) {
        logger.error(
          "mailbox.proof_door_wake_failed",
          err instanceof Error ? err : new Error(String(err)),
        );
      } finally {
        // Released before the pass asked for here: the pass takes the remembered answer.
        this.proofDoorReads.delete(key);
        if (this.proofDoorChains.get(senderUserId) === read) {
          this.proofDoorChains.delete(senderUserId);
        }
      }
      if (this.stopping) return;
      try {
        this.askForDueNow();
      } catch (err) {
        logger.error(
          "mailbox.proof_door_pass_ask_failed",
          err instanceof Error ? err : new Error(String(err)),
        );
      }
    });
    this.proofDoorReads.set(key, read);
    this.proofDoorChains.set(senderUserId, read);
  }

  /** A held row's step, added to the running pass's cost (null until a row reaches it). */
  private addHeldCost(field: "held_judge_ms" | "held_tx_wait_ms" | "held_tx_ms", ms: number): void {
    const said = this.passSaid;
    if (!said) return;
    said[field] = (said[field] ?? 0) + ms;
  }

  /** Whether a door read a page's proof started is in flight. */
  proofDoorReadsInFlight(): boolean {
    return this.proofDoorReads.size > 0;
  }

  /** Every door read a page's proof started has landed (and woken what it held). */
  async proofDoorReadsSettled(): Promise<void> {
    while (this.proofDoorReads.size > 0) {
      await Promise.allSettled([...this.proofDoorReads.values()]);
    }
  }

  /**
   * The verdict a held deposit is filed under: a sender with no roster to judge by ("unknown")
   * whose carried proof was refused for want of a pin waits for that pin (`anchor-unpinned`),
   * said by name. A stale sender keeps "stale" — the retry pass reads its door, which pins.
   */
  private unpinnedOr<V extends UnjudgedVerdict>(
    sender: V,
    carried: CarriedProof,
    seq: number,
    where: "page" | "retry",
  ): V | "unpinned" {
    if (sender !== "unknown" || carried.unpinned !== true) return sender;
    logger.info("mailbox.held_waits_pin", { seq, where });
    return "unpinned";
  }

  /**
   * The sender judged after its carried proof. A proof that lists the hinted device stands
   * in for the freshness read ONLY where there is none to make: no open CONTACT door of the
   * account here (a full recovery's contacts, whose held doors were the old devices': each
   * DOOR_CLOSED is marked and the next asked). Otherwise the held keys' freshness and the door
   * read decide: a proof ending at the version this device holds says nothing of a removal after
   * it (a device removed at N+1 carries genuine links ending at N, where it was listed).
   * MUTATION: `listed` alone answers "ready" — a removed device's handshake opens on its old
   *   credential with no freshness read.
   *
   * `where`: a page and a retry both read a not-fresh sender's door where it is judged; the page
   * started its senders' reads together (`startPageSenderReads`), and a door that does not answer
   * holds that sender's deposits only, by name, for the rest of the pull run.
   */
  private async senderJudged(
    opened: OpenedDeposit,
    carriedListed: boolean,
    seq: number,
    pulledAtMs: number,
    where: "page" | "retry",
    doorKind: DoorKind,
  ): Promise<SenderVerdict> {
    if (!carriedListed) return this.senderReady(opened, seq, pulledAtMs, where, doorKind);
    try {
      const sender = { deviceId: opened.senderDeviceId, pulledAtMs };
      if (await this.deps.rosters.isFresh(opened.senderUserId, sender)) return "ready";
      // Its contact doors did not answer earlier in this run: it waits by that name again.
      if (this.unreadableIn(where)?.has(opened.senderUserId)) return "unreadable";
      // Read where it is judged, in a page as in a retry (the page started it already).
      // MUTATION: held "stale" in a page — the deposit is opened again from the network later,
      //   and a long catch-up draws every state on its way.
      // With no door held there is nothing to read (as before): the page asks for none.
      const noDoor = where === "page" && !(await this.readsADoor(opened.senderUserId));
      if (!noDoor && (await this.readSender(opened.senderUserId, where))) return "ready";
      // Read through a contact door: what it serves is what the opener judges by. The doors the
      // contact still holds may all be the old devices' (closed, each marked and the next asked);
      // none left, the carried proof stands — it is the one fact of the account here — but only
      // for a device that issued none of the closed doors: the server ended THAT device's
      // capabilities, so its genuine links ending where it was listed are no verdict on it (a
      // stolen phone after the owner's recovery, its own doors answering DOOR_CLOSED / 4403).
      // MUTATION: the closed doors' issuers not asked — the revoked phone's hand-over is taken.
      if (await this.deps.rosters.issuedClosedDoor(opened.senderUserId, opened.senderDeviceId)) {
        logger.warn("mailbox.roster_proof_device_doors_closed", { seq });
        return "unknown";
      }
      return "ready";
    } catch (err) {
      if (err instanceof RpcError && err.code === "RATE_LIMITED") {
        logger.warn("mailbox.sender_roster_rate_limited", { seq });
        return "limited";
      }
      if (isTransient(err)) return this.unreadable(opened.senderUserId, seq, err, where);
      if (err instanceof RpcError) {
        // A contact door that answered no for good otherwise: the proof stands, never "dropped"
        // (that is the unlisted sender's).
        // MUTATION: "dropped" — a recovered contact's hand-over is lost to a dead door's answer.
        logger.warn("mailbox.sender_roster_refused_proof_stands", { seq, code: err.code });
        return "ready";
      }
      throw err;
    }
  }

  /**
   * The sender step of a kept plaintext (`retryOpened`): the held keys judged for the device its
   * deposit hinted, as `senderReady` judges a pairwise deposit, read through a held door when they
   * could not judge it. Never "dropped": the session stepped, so a door's final no leaves the
   * kept bytes to wait (and the retention), never to be lost.
   */
  private async keptSenderReady(
    row: DepositWaitingRow,
    deviceId: string,
  ): Promise<"ready" | UnjudgedVerdict> {
    const userId = row.sender_user_id;
    try {
      const sender = { deviceId, pulledAtMs: this.retryPassAtMs };
      if (await this.deps.rosters.isFresh(userId, sender)) return "ready";
      if (this.unreadableInPass?.has(userId)) return "unreadable";
      return (await this.deps.rosters.refreshViaHeldDoor(userId)) ? "ready" : "unknown";
    } catch (err) {
      if (err instanceof RpcError && err.code === "RATE_LIMITED") {
        logger.warn("mailbox.sender_roster_rate_limited", { seq: row.mailbox_seq });
        return "limited";
      }
      if (isTransient(err)) return this.unreadable(userId, row.mailbox_seq, err, "retry");
      if (err instanceof RpcError) {
        logger.warn("mailbox.sender_roster_refused", { seq: row.mailbox_seq, code: err.code });
        return "unknown";
      }
      throw err;
    }
  }

  /**
   * Whether the sender's not-fresh keys would be read through a door (`holdsReadDoor`, local): a
   * page leaves that read to the retry pass. With none, nothing would be read and the
   * sender is judged in the page as before. Unbuilt: a door is assumed, so the page reads none.
   */
  private async readsADoor(senderUserId: string): Promise<boolean> {
    const holds = this.deps.rosters.holdsReadDoor;
    return holds ? holds(senderUserId) : true;
  }

  /**
   * A not-fresh sender's roster read through a held door: in a page, the read the page started
   * for it (its outcome, a failure rethrown), else a read now. True: read; false: no door.
   */
  private async readSender(senderUserId: string, where: "page" | "retry"): Promise<boolean> {
    const started = where === "page" ? this.pageReads.get(senderUserId) : undefined;
    if (!started) return this.deps.rosters.refreshViaHeldDoor(senderUserId);
    const outcome = await started;
    if ("err" in outcome) throw outcome.err;
    return outcome.read;
  }

  /** The senders whose doors did not answer in this pull run, or in this retry pass. */
  private unreadableIn(where: "page" | "retry"): Set<string> | null {
    return where === "page" ? this.unreadableInRun : this.unreadableInPass;
  }

  /** A sender whose contact doors did not answer: said by name, remembered for the page or pass. */
  private unreadable(
    senderUserId: string,
    seq: number,
    err: unknown,
    where: "page" | "retry",
  ): "unreadable" {
    this.unreadableIn(where)?.add(senderUserId);
    logger.warn("mailbox.sender_roster_unreadable", { seq, failure: failureName(err) });
    return "unreadable";
  }

  /**
   * Whether the sender's roster is held to judge the deposit by: "ready", or "unknown" (no contact
   * door: held), "limited" (its door out of reads: held), "unreadable" (its doors did not answer:
   * held), or "dropped" (refused by name).
   */
  private async senderReady(
    opened: OpenedDeposit,
    seq: number,
    pulledAtMs: number,
    where: "page" | "retry",
    doorKind: DoorKind,
  ): Promise<SenderVerdict> {
    try {
      if (opened.kind === DEPOSIT_KIND.INTRO_HANDSHAKE) {
        const { replyDoorToken } = readIntroHandshakeBody(opened.body);
        // Through this account's friend code (the server's word on the deposit): the person who
        // showed it is waiting on its screen. Through the intro door the request card waits anyway.
        // MUTATION: always background — the friend code's answer waits behind every other read.
        const door = await this.deps.rosters.readReplyDoor(replyDoorToken, {
          cls: doorKind === "qr" ? "interactive" : "background",
          door: "carried",
        });
        if (door.userId !== opened.senderUserId) {
          this.drop(seq, "INTRO_REPLY_DOOR_MISMATCH");
          return "dropped";
        }
        // Carried to the applier on this deposit's event: a scanner is vouched for only over a
        // roster judged current.
        if (door.rosterCurrent) this.replyRostersCurrent.add(seq);
        else this.replyRostersCurrent.delete(seq);
        return "ready";
      }
      // The hinted device is untrusted here; it only decides whether the held keys could have
      // seen it. The certificate is judged against what the read proves, never against the hint.
      const sender = { deviceId: opened.senderDeviceId, pulledAtMs };
      if (await this.deps.rosters.isFresh(opened.senderUserId, sender)) return "ready";
      if (this.unreadableIn(where)?.has(opened.senderUserId)) return "unreadable";
      // Not fresh: read where it is judged (the page started it already). No contact door: the
      // named fact, no socket asked (the read says it); the deposit waits.
      if (where === "page" && !(await this.readsADoor(opened.senderUserId))) return "unknown";
      return (await this.readSender(opened.senderUserId, where)) ? "ready" : "unknown";
    } catch (err) {
      // One sender's door out of reads must not hold the mailbox: the deposit is
      // held, the page goes on.
      // MUTATION: a page stop — a contact that spends its door's reads stalls every sender.
      if (err instanceof RpcError && err.code === "RATE_LIMITED") {
        logger.warn("mailbox.sender_roster_rate_limited", { seq });
        return "limited";
      }
      // One sender's doors unanswering hold that sender's deposits, never the page.
      if (isTransient(err)) return this.unreadable(opened.senderUserId, seq, err, where);
      if (err instanceof RpcError) {
        // The reply door, or the sender's door, answered no for good.
        logger.warn("mailbox.sender_roster_refused", { seq, code: err.code });
        return "dropped";
      }
      throw err;
    }
  }

  /**
   * What an open became, landed in its transaction. Answers "waited" when the deposit was filed to
   * wait again as a HELD wait (or a held wait for it already stands), and every other end by its
   * name (`Landed`): applied, kept opened, dropped, released at its filing (a
   * held wait filed again is not settled, and a pass counts only what ended).
   */
  private async land(
    outcome: OpenOutcome,
    at: {
      seq: number;
      depositedMin: number;
      kind: number;
      /**
       * The kind the deposit CAME as (a roster handshake opens as the handshake it carries): what
       * a held wait is filed under, so a held 0x06 is judged again with its bytes, its proof taken
       * again, never prejudged without them (`PREJUDGED_SQL`).
       */
      outerKind: number;
      /**
       * The door the deposit came through, as `mailbox.pull` stated it, or null when not known
       * (a plaintext kept by an earlier build): carried on the opened event and on a kept
       * plaintext, so a friend QR's request is told from an intro door's however it lands.
       */
      doorKind: DoorKind | null;
      createdMs?: number;
      /**
       * Where a held wait's deposit lives (the server keeps it), how many times it was asked with
       * this one (1 at its filing), and the signed prekey a handshake names (`signedPrekeyOf`).
       */
      held?: { mailboxId: string; tries: number; spk?: { spk?: string | null } };
      /** The sender's review count when this deposit was judged (`reviewMark`). */
      reviewMark?: number;
      /**
       * A kept plaintext's word, as it was kept, on whether its reply door's chain was current.
       * Absent for a deposit read now: this pass's own reply-door read says it.
       */
      replyRosterCurrent?: boolean;
      /** The facts this deposit's transaction already read (`DepositStanding`), for the applier. */
      standing?: DepositStanding;
    },
    tx: Tx,
  ): Promise<Landed> {
    // Taken whatever the outcome: kept, it is persisted with the plaintext (the same answer after
    // a restart); dropped or held, it is gone, and a later read says it afresh.
    // MUTATION: taken in the event case alone — a kept plaintext re-landed in this process is
    //   vouched for, the same one after a restart is not.
    const fromRead = this.replyRostersCurrent.delete(at.seq);
    const replyCurrent = at.replyRosterCurrent ?? fromRead;
    switch (outcome.kind) {
      case "wait": {
        if (!at.held) throw new Error("a deposit is held with no mailbox to read it from");
        // A key not arrived is its own fact (`group-key-pending`, local 0214), not "the sender
        // is unknown". A roster behind or a newer build before the open still files under
        // `sender-unknown` (the table ties held to those reasons) and says its own in `why`, as
        // does a pairwise sender not judgeable yet (`sender-unverified` / `sender-unlisted`,
        // with the roster version it was judged by) and a message behind a handshake not taken
        // in (`awaiting-session`).
        const reason =
          outcome.reason === "awaiting-key"
            ? "group-key-pending"
            : outcome.reason === "member-pending"
              ? "group-member-pending"
              : "sender-unknown";
        // Nothing of the deposit itself: it stays on the server. A group's wait names
        // its group, so leaving or deleting it releases the wait.
        const keyChain = reason === "group-key-pending" ? outcome.keyChain : undefined;
        const payload = JSON.stringify({
          deposit_kind: at.outerKind,
          why: outcome.reason,
          ...(outcome.rosterVersion !== undefined ? { roster_version: outcome.rosterVersion } : {}),
          ...(outcome.groupId !== undefined ? { group_id: outcome.groupId } : {}),
          // The chain a key wait waits for and its number on it: what a key want names.
          ...(keyChain
            ? {
                sender_device_id: keyChain.senderDeviceId,
                epoch: keyChain.epoch,
                message_number: keyChain.messageNumber,
              }
            : {}),
          ...(at.held.spk ?? {}),
        });
        const unjudged = reason === "sender-unknown";
        const filed = await this.deps.waiting.insert(tx, {
          wait_id: toHex(randomBytes(16)),
          mailbox_seq: at.seq,
          deposited_min: at.depositedMin,
          form: "held",
          mailbox_id: at.held.mailboxId,
          payload,
          sender_user_id: outcome.senderUserId,
          reason,
          // Asked again by the sweep in its turn, or by the event that can change it; a review
          // that ran since it was judged woke nothing that could see it, so it is woken now.
          // A key wait's first ask comes after `KEY_WANT_AFTER_MS`: the ask that may ask the
          // sender for the key, not ten minutes on.
          // MUTATION: ten minutes — a lost key is asked for no sooner than the round.
          next_try_ms:
            this.now() +
            (keyChain && at.held.tries <= 1 ? KEY_WANT_AFTER_MS : DEPOSITS_WAITING.retryEveryMs),
          woken_ms:
            unjudged && at.reviewMark !== undefined
              ? this.wokenNow(outcome.senderUserId, at.reviewMark)
              : null,
          tries: at.held.tries,
          created_ms: at.createdMs ?? this.now(),
        });
        // Said when it first waits, not at every retry for a month: the expiry
        // names it again with what it waited for.
        if (at.createdMs === undefined || filed === "blocked" || filed === "capped") {
          this.saidFiled(filed, at.seq, outcome.reason, outcome.detail);
        }
        // A key wait re-filed after waiting `KEY_WANT_AFTER_MS`: the sender device is asked for
        // the key it holds as paid, in this transaction (the port bounds it durably). A
        // message behind a HELD chain is asked for at its filing, the first included: the chain
        // is verified and past it, and nothing else will bring its key. The port's
        // spacing coalesces a pass of such filings into one want.
        // MUTATION: never asked — a key lost on receipt is lost until the sender's next epoch.
        // MUTATION: `behind` not read — a message behind the chain waits two minutes, then ten,
        //   before its number is asked for.
        const askNow =
          keyChain?.behind === true ||
          (at.held.tries > 1 &&
            at.createdMs !== undefined &&
            this.now() - at.createdMs >= KEY_WANT_AFTER_MS);
        if (
          keyChain &&
          outcome.groupId !== undefined &&
          (filed === "filed" || filed === "standing") &&
          askNow &&
          this.deps.keyWanted
        ) {
          await this.deps.keyWanted(
            {
              groupId: outcome.groupId,
              senderUserId: outcome.senderUserId,
              senderDeviceId: keyChain.senderDeviceId,
              epoch: keyChain.epoch,
            },
            tx,
          );
        }
        // A wait that ended at its filing (a block, the device's bound) is settled.
        return filed === "blocked" || filed === "capped" ? "released" : "waited";
      }
      case "groupEvent":
        return landedOf(await this.applyGroup(outcome.event, tx));
      case "refused": {
        // Every refusal is final and settles here: it is acked by name, never held, and the
        // page goes on past it. A session's refusal (`RefusalReasonS2`) is refused the
        // same way on every redelivery (nothing moved), so holding it would only ask
        // it again. Its log says which one and whether the peer wrote it (`attributable`; null when the opener did not say — absent is not "no").
        // MUTATION: a session refusal returned as "waited" (or thrown) — a forged header
        // under a stale header key stops every page behind it.
        const session =
          outcome.reason === RATCHET_REFUSED ? sessionRefusalOf(outcome.detail) : null;
        // MUTATION: not named — a handshake the sender should fetch again for is acked and
        // lost with nothing saying the sender was never asked.
        const unasked = unaskedHandshakeRefusal(outcome.reason, outcome.detail);
        logger.warn("mailbox.deposit_refused", {
          seq: at.seq,
          reason: outcome.reason,
          ...(outcome.detail ? { detail: outcome.detail } : {}),
          ...(session
            ? { session_refusal: session, attributable: outcome.authenticated ?? null }
            : {}),
          ...(unasked ? { unasked_handshake_refusal: unasked } : {}),
        });
        return "dropped";
      }
      case "keep":
        await this.deps.waiting.insert(tx, {
          wait_id: toHex(randomBytes(16)),
          mailbox_seq: at.seq,
          deposited_min: at.depositedMin,
          form: "opened",
          mailbox_id: null,
          payload: JSON.stringify({
            sealed_plaintext: outcome.sealedPlaintext,
            deposit_kind: at.kind,
            sender_device_id: outcome.senderDeviceId,
            // MUTATION: not kept — a friend QR's request kept for its sender lands as if it came
            //   through an intro door, and a Premium's own scanned friend waits for a tier check.
            ...(at.doorKind !== null ? { door_kind: at.doorKind } : {}),
            // MUTATION: not kept — a friend kept for its roster is never verified once opened.
            ...(replyCurrent ? { reply_roster_current: true } : {}),
          }),
          sender_user_id: outcome.senderUserId,
          reason: outcome.reason,
          next_try_ms: this.now() + DEPOSITS_WAITING.retryEveryMs,
          // A deposit kept again keeps its age: the retention counts from its arrival.
          created_ms: at.createdMs ?? this.now(),
        });
        if (at.createdMs === undefined) {
          logger.info("mailbox.deposit_waits", { seq: at.seq, reason: outcome.reason });
        }
        return "kept";
      case "event": {
        // The server's word on the door, on the event its applier reads.
        // MUTATION: not set — every friend QR's request is judged by the contact rule.
        const event =
          at.doorKind !== null ? { ...outcome.event, doorKind: at.doorKind } : outcome.event;
        // MUTATION: not carried — the showing side vouches for a scanner over any chain.
        return landedOf(
          await this.apply(
            replyCurrent ? { ...event, replyRosterCurrent: true } : event,
            tx,
            at.createdMs,
            at.standing,
          ),
        );
      }
    }
  }

  /**
   * A held filing, said: a new wait once, a wait already standing for the seq (a page read again
   * after a kill) and a blocked sender's deposit by their own names.
   */
  private saidFiled(filed: Filed, seq: number, reason: string, detail?: string): void {
    if (filed === "blocked") {
      logger.info("mailbox.held_released", { why: "blocked", count: 1 });
      return;
    }
    if (filed === "standing") {
      logger.info("mailbox.deposit_wait_standing", { seq });
      return;
    }
    if (filed === "capped") {
      // Released at its filing by the device's bound (an unknown hint at a total held by known
      // senders): its window's ack deletes it. `keepHeldBound` said the release.
      logger.info("mailbox.held_not_kept", { seq, reason });
      return;
    }
    logger.info("mailbox.deposit_waits", { seq, reason, ...(detail ? { detail } : {}) });
  }

  /**
   * The signed prekey a pairwise handshake deposit names, for its held wait (`payload.spk`):
   * nothing for another kind, `spk: null` for a handshake this device's keys cannot open, and
   * nothing when the reader is not built (the purge then keeps every pair while it stands).
   */
  private async signedPrekeyOf(opened: OpenedDeposit): Promise<{ spk?: string | null }> {
    const read = this.deps.handshakeSignedPrekey;
    if (!read) return {};
    if (opened.kind === DEPOSIT_KIND.HANDSHAKE) return { spk: await read(opened.body) };
    if (opened.kind !== DEPOSIT_KIND.INTRO_HANDSHAKE) return {};
    let envelope: Uint8Array;
    try {
      envelope = readIntroHandshakeBody(opened.body).envelope;
    } catch (err) {
      // A body that does not frame never opens: it names nothing.
      if (err instanceof DepositError) return { spk: null };
      throw err;
    }
    return { spk: await read(envelope) };
  }

  /**
   * The transport's rules over an opened, proved event, then its applier. Answers whether the
   * applier took it, or it was dropped by name, or parked again.
   */
  private async apply(
    event: OpenedDmEvent,
    tx: Tx,
    createdMs?: number,
    standing?: DepositStanding,
  ): Promise<Applied> {
    try {
      requireDepositPlacement(event.depositKind, event.type);
    } catch (err) {
      if (err instanceof DepositError) {
        this.drop(event.mailboxSeq, "DEPOSIT_KIND_MISPLACED", event.type);
        return "dropped";
      }
      throw err;
    }
    if (event.position !== undefined && positionAhead(event.position, event.depositedMin)) {
      this.drop(event.mailboxSeq, "POSITION_AHEAD", event.type);
      return "dropped";
    }
    // A private group's chain is the one thing that may OPEN an erased group again: an
    // invitation, and the links its inviter answers with, go to the group applier, which owns
    // that rule (`reInvites`) and says "closed" by name for anything else (a cancelled or declined invitee's next invitation was dropped here and never shown).
    // MUTATION: dropped here — an erased group can never be joined again.
    if (
      event.conversationId &&
      !EVENTS_JUDGED_ON_ERASED.has(event.type) &&
      (await conversationClosedIn(tx, event.conversationId, standing))
    ) {
      this.drop(event.mailboxSeq, "conversation-erased", event.type);
      return "dropped";
    }
    if (!(await this.deps.seen.markSeen(tx, event.eventId, this.now()))) {
      this.drop(event.mailboxSeq, "replay", event.type);
      return "dropped";
    }
    const result = await applierOf(event.type).apply(event, tx, standing);
    if (result?.park) {
      if (result.park === "contact-pending") {
        // One kept event per sender and type (`takeContactSlot`): a newer one kept already
        // makes this one moot, dropped by name.
        if (!result.contactSlot) throw new Error(`a contact-pending ${event.type} names no slot`);
        const slot = await takeContactSlot(
          tx,
          event.sender.userId,
          result.contactSlot,
          event.mailboxSeq,
        );
        if (slot === "superseded") {
          this.drop(event.mailboxSeq, "contact-pending-superseded", event.type);
          return "dropped";
        }
      }
      if (result.park === "dm-pending") {
        if (!result.dmConversation) throw new Error(`a dm-pending ${event.type} names no chat`);
        for (const seq of await makeRoomForDmPending(
          tx,
          event.sender.userId,
          DEPOSITS_WAITING.dmPendingPerSender,
        )) {
          // The dropped row is an older event of this sender, of a type not read here.
          this.drop(seq, "dm-pending-cap");
        }
      }
      await this.parkAhead(
        event,
        result.park,
        tx,
        createdMs,
        result.noStateKey,
        result.contactSlot,
        result.dmConversation,
        result.dueNow === true,
      );
      return "parked";
    }
    return "applied";
  }

  /**
   * An event that names a group state the chain has not reached is kept, not dropped
   * (`group-state-ahead`, local 0215): its session already stepped, so the opened event is
   * the only copy there is. It is kept sealed under this device's own key and applied again
   * when a link moves the head. Its replay mark is taken back (nothing was applied), and its
   * age is the first arrival's, so the retention bounds the wait however often it comes round.
   */
  private async parkAhead(
    event: OpenedDmEvent,
    reason: DepositParked["park"],
    tx: Tx,
    createdMs?: number,
    noStateKey?: DepositParked["noStateKey"],
    contactSlot?: DepositParked["contactSlot"],
    dmConversation?: DepositParked["dmConversation"],
    dueNow = false,
  ): Promise<void> {
    const firstMs = createdMs ?? this.now();
    // Due with the kept events of its chat ahead of it, never before them: the parked lane runs
    // the due rows by time, then by mailbox position.
    // MUTATION: due at this moment — it can sort ahead of the kept message it edits or deletes.
    const dueAt =
      reason === "dm-pending" && dueNow && dmConversation
        ? Math.max(
            this.now(),
            (
              await tx.get<{ at: number | null }>(
                `SELECT MAX(next_try_ms) AS at FROM deposits_waiting
                  WHERE form = 'opened' AND reason = 'dm-pending'
                    AND json_extract(payload, '$.dm_conversation') = ? AND mailbox_seq < ?`,
                [dmConversation, event.mailboxSeq],
              )
            )?.at ?? 0,
          )
        : null;
    // A kept event past its retention is not kept again: the parked lane would only take it
    // round once more, and nothing could ever lay its chat in time.
    if (reason === "dm-pending" && firstMs + DEPOSITS_WAITING.expireAfterMs <= this.now()) {
      this.drop(event.mailboxSeq, "dm-pending-expired", event.type);
      return;
    }
    await this.deps.seen.forget(tx, event.eventId);
    await this.deps.waiting.insert(tx, {
      wait_id: toHex(randomBytes(16)),
      mailbox_seq: event.mailboxSeq,
      deposited_min: event.depositedMin,
      form: "opened",
      mailbox_id: null,
      payload: JSON.stringify({
        sealed_event: await this.deps.ownSeal.seal(new TextEncoder().encode(keptEventJson(event))),
        deposit_kind: event.depositKind,
        // The slot a key parked with no state read fills (one per sender device and
        // conversation, counted per sender): in the clear, the rest stays sealed.
        ...(noStateKey
          ? {
              no_state_key: {
                conversation_id: noStateKey.conversationId,
                sender_device_id: noStateKey.senderDeviceId,
                epoch: noStateKey.epoch,
              },
            }
          : {}),
        // The slot a contact-pending event fills (`takeContactSlot`): its type and version.
        ...(contactSlot
          ? { contact_slot: { type: contactSlot.type, version: contactSlot.version } }
          : {}),
        // The conversation a dm-pending event waits for (`releaseDmWaits`): in the clear, as
        // `no_state_key` carries its conversation; the event stays sealed.
        ...(dmConversation ? { dm_conversation: dmConversation } : {}),
      }),
      sender_user_id: event.sender.userId,
      reason,
      // A dm-pending event is never due by the clock: only the laying of its conversation makes
      // it due; at the retention it is removed like every wait.
      // MUTATION: the ten-minute round — every kept message is opened and sealed again each round.
      next_try_ms:
        reason !== "dm-pending"
          ? this.now() + DEPOSITS_WAITING.retryEveryMs
          : (dueAt ?? firstMs + DEPOSITS_WAITING.expireAfterMs),
      created_ms: firstMs,
    });
    logger.info("mailbox.deposit_waits", { seq: event.mailboxSeq, reason, type: event.type });
    // Kept for the unlock: the vault's next opening makes it due.
    if (reason === "history-locked") armReopenJob(REOPEN_JOBS.keptDeliveries);
    // Due at once behind the kept events of its chat: the parked lane takes it after them.
    if (reason === "dm-pending" && dueNow) tx.emit(CONTACT_WAITS_DUE);
  }

  /**
   * The transport's rules over an opened group content event, then its
   * applier. The same four as a DM's, in the same order: the kind it came in,
   * its position's bound, an erased conversation (after the open: the chain
   * had to step), a replay.
   */
  private async applyGroup(event: OpenedGroupEvent, tx: Tx, createdMs?: number): Promise<Applied> {
    try {
      requireDepositPlacement(event.depositKind, event.type);
    } catch (err) {
      if (err instanceof DepositError) {
        this.drop(event.mailboxSeq, "DEPOSIT_KIND_MISPLACED", event.type);
        return "dropped";
      }
      throw err;
    }
    if (positionAhead(event.position, event.depositedMin)) {
      this.drop(event.mailboxSeq, "POSITION_AHEAD", event.type);
      return "dropped";
    }
    if (await isConversationClosed(tx, event.conversationId)) {
      this.drop(event.mailboxSeq, "conversation-erased", event.type);
      return "dropped";
    }
    if (!(await this.deps.seen.markSeen(tx, event.eventId, this.now()))) {
      this.drop(event.mailboxSeq, "replay", event.type);
      return "dropped";
    }
    const result = await groupApplierOf(event.type).apply(event, tx);
    if (result?.park) {
      await this.parkGroup(event, result.park, tx, createdMs);
      return "parked";
    }
    return "applied";
  }

  /**
   * A group event that names a message this device does not hold yet (an edit that overtook its
   * original) is kept, not dropped (`group-message-pending`, local 0221): the chain stepped, so
   * the opened event is the only copy. Kept sealed under this device's own key, applied again
   * when the message lands. Its replay mark is taken back (nothing was applied) and its age is
   * the first arrival's, so the retention bounds the wait however often it comes round.
   */
  private async parkGroup(
    event: OpenedGroupEvent,
    reason: "group-message-pending",
    tx: Tx,
    createdMs?: number,
  ): Promise<void> {
    await this.deps.seen.forget(tx, event.eventId);
    await this.deps.waiting.insert(tx, {
      wait_id: toHex(randomBytes(16)),
      mailbox_seq: event.mailboxSeq,
      deposited_min: event.depositedMin,
      form: "opened",
      mailbox_id: null,
      payload: JSON.stringify({
        sealed_event: await this.deps.ownSeal.seal(new TextEncoder().encode(keptEventJson(event))),
        deposit_kind: event.depositKind,
      }),
      sender_user_id: event.sender.userId,
      reason,
      next_try_ms: this.now() + DEPOSITS_WAITING.retryEveryMs,
      created_ms: createdMs ?? this.now(),
    });
    logger.info("mailbox.deposit_waits", { seq: event.mailboxSeq, reason, type: event.type });
  }

  private drop(seq: number, why: PipelineDrop, type?: string): void {
    logger.info("mailbox.event_dropped", { seq, why, ...(type ? { type } : {}) });
  }

  // ── Waiting deposits ──────────────────────────────────────────────────────

  /**
   * Ask again what waits. A row past the retention is dropped, by name.
   *
   * ONE PASS AT A TIME, AND A PASS TAKES WHAT ITS OWN KEYS MADE DUE. The
   * opened rows are asked first: a parked sender key applied there wakes its sender's
   * `group-key-pending` rows in its own transaction (`retryStateAhead`), and the held lanes read
   * after it take them, so the message behind the key opens in the SAME pass. A call while a pass
   * runs joins it and asks for one more round, so two passes never take the same row.
   *
   * THE HELD WAITS ARE ASKED FAIRLY, AND BOUNDED. The sender a held wait names is the deposit's
   * outer hint, which nothing authenticates, so nothing may trust it for priority:
   *
   *   - the woken lane (an event that can change the wait woke it) takes the woken senders IN
   *     TURN, half the pass's reads; the sweep takes every held wait least recently asked first,
   *     the other half; each takes what the other left (`DEPOSITS_WAITING.heldReads*`);
   *   - a wait filed before its sender's roster could be read is judged again from its sender
   *     alone, without a read (`prejudge`), and released by name (`unjudgeable`) only when its
   *     sender is an account this device has no record of, asked while connected over a day
   *     (`waitedUnjudged`): a flood naming accounts nobody knows takes no read from anyone;
   *   - every ask counts (`tries`), and a pass asks for one more round only when a held wait it
   *     READ ended — never for one that waited again — or when the opened rows were cut.
   */
  async retryWaiting(): Promise<void> {
    // MUTATION: no single flight — two wakes side by side both take the waiting message.
    if (this.retrying) {
      this.retryAgain = true;
      this.joinedRunning += 1;
      return this.retrying;
    }
    const run = async (): Promise<void> => {
      try {
        do {
          this.retryAgain = false;
          // Woken held rows of senders now readable: the mailbox is still catching up.
          // MUTATION: not told — a backlog behind a roster read lands with nothing on screen.
          if (this.deps.catchUp) {
            this.deps.catchUp.heldWoken((await this.deps.waiting.wokenHeldCount()) > 0);
          }
          await this.retryPass();
          // A wake that came during the pass: one more round, so what it made due is not left
          // to the ten-minute timer.
        } while (this.retryAgain);
      } finally {
        this.retrying = null;
        this.deps.catchUp?.heldWoken(false);
      }
    };
    this.retrying = run();
    return this.retrying;
  }

  private async retryPass(): Promise<void> {
    const startedAt = this.measureNow();
    this.joinedRunning = 0;
    const said: PassSaid = {
      opened: 0,
      held_reads: 0,
      held_read_ms: 0,
      held_settled: 0,
      held_waits: 0,
      expire_ms: null,
      session_wake_ms: null,
      opened_ms: null,
      pinned_ms: null,
      prejudge_ms: null,
      prejudge_door_reads: null,
      prejudge_door_ms: null,
      prejudge_in_flight: null,
      held_open_ms: null,
      held_judge_ms: null,
      held_tx_wait_ms: null,
      held_tx_ms: null,
      held_standing: null,
      next_due_in_ms: null,
    };
    this.passSaid = said;
    this.unreadableInPass = new Set();
    try {
      await this.retryPassSteps(said);
    } finally {
      this.unreadableInPass = null;
      this.passSaid = null;
      // What the pass cost and what it waited on: a parked key that waited 8 s
      // behind held reads says so here.
      logger.info("mailbox.retry_pass", {
        ...said,
        ms: this.measureNow() - startedAt,
        joined_running: this.joinedRunning,
      });
    }
  }

  private async retryPassSteps(said: PassSaid): Promise<void> {
    // The pass's start stands for "the page received" of every row it retries.
    this.retryPassAtMs = this.readClock();
    this.askedForSenders.clear();
    const expireAt = this.measureNow();
    const expired = await this.deps.db.runInTransaction(
      tx => this.deps.waiting.expire(tx, this.now() - DEPOSITS_WAITING.expireAfterMs, this.now()),
      MAILBOX_TX,
    );
    said.expire_ms = this.measureNow() - expireAt;
    for (const row of expired) {
      // What it waited for, by the row's own name (`sender-unverified`, `awaiting-session`, …),
      // not only the table's. A held one is released on the server.
      const waitedFor = row.form === "held" ? heldWhy(row.payload) : null;
      logger.warn("mailbox.deposit_waiting_expired", {
        seq: row.mailbox_seq,
        reason: row.reason,
        form: row.form,
        ...(waitedFor ? { waitedFor } : {}),
        why: "deposit-waiting-expired",
      });
    }
    // A session's wake is in memory, so the first pass of a process wakes every wait for one: a
    // session that landed as the app was killed is answered now, not when the sweep comes round.
    // MUTATION: not swept — a session that landed as the app was killed leaves its messages
    //   waiting for the sweep.
    if (!this.sessionWaitsSwept) {
      const sweptAt = this.measureNow();
      await this.deps.waiting.makeAllSessionWaitsDue(this.now());
      this.sessionWaitsSwept = true;
      said.session_wake_ms = this.measureNow() - sweptAt;
    }

    // 1. The opened rows: local, asked when due, a bounded number a round.
    const openedAt = this.measureNow();
    const opened = await this.deps.waiting.dueOpened(this.now(), DEPOSITS_WAITING.openedPerPass);
    said.opened = opened.length;
    for (const row of opened) {
      try {
        await this.retryOpened(row);
      } catch (err) {
        // The kept event is history, sealed in the account's vault: while
        // the device is locked it waits, named, and every row behind it would wait the same.
        // The unlock runs the pass again (`historyUnlocked`).
        if (err instanceof HistoryLockedError) {
          logger.info("mailbox.waiting_locked", { lane: "retry", rows: opened.length });
          armReopenJob(REOPEN_JOBS.keptDeliveries);
          break;
        }
        logger.error(
          "mailbox.waiting_retry_failed",
          err instanceof Error ? err : new Error(String(err)),
        );
        await this.deps.waiting.reschedule(row.wait_id, this.now() + DEPOSITS_WAITING.retryEveryMs);
      }
    }
    said.opened_ms = this.measureNow() - openedAt;
    // Every opened row asked moved on (applied, or kept again a round later): the rest are taken
    // by one more round.
    if (opened.length >= DEPOSITS_WAITING.openedPerPass) this.retryAgain = true;

    // 2. The held rows: the lanes, the reads, the opens.
    const held = await this.retryHeldPass(said);
    // Rows left that only a read reaches: one more round when a read of this pass ENDED a held
    // wait (a session or a key landed with it, so what waits behind it may open now), never for
    // waits that waited again — the rounds end — and never after a read failed.
    // MUTATION: a round asked for a wait filed again — a group whose key never comes re-reads its
    //   whole backlog every ten minutes, round after round.
    if (held.left) {
      logger.info("mailbox.held_reads_spent", { reads: held.reads });
      if (held.endedByRead && !held.readFailed) this.retryAgain = true;
    }
    // What the pass leaves standing, and when the next of it is asked.
    // MUTATION: not said — a pass with no held reads hides rows waiting out the sweep.
    const standing = await this.deps.waiting.heldStanding(this.now());
    said.held_standing = standing.standing;
    said.next_due_in_ms = standing.nextDueInMs;
  }

  /** The senders asked for this pass (`senderUnknown`), each once. */
  private readonly askedForSenders = new Set<string>();

  private askForSender(senderUserId: string): void {
    if (this.askedForSenders.has(senderUserId)) return;
    this.askedForSenders.add(senderUserId);
    this.deps.senderUnknown(senderUserId);
  }

  /**
   * One pass over the held waits. PICK from the two lanes — the woken (senders in turn) up to half
   * the pass's reads, the sweep (least recently asked) up to the rest, the woken again for what the
   * sweep left — judging a wait filed before its sender's roster without a read on the way; FILL
   * the last read with held rows least recently asked (a read never names one
   * sender's deposits alone); READ them by seq, sorted, 16 a read, each read on its own (one that
   * fails final costs its own rows a try); OPEN them, the waits for a session after
   * the rest.
   */
  private async retryHeldPass(said: PassSaid): Promise<{
    left: boolean;
    endedByRead: boolean;
    readFailed: boolean;
    reads: number;
  }> {
    const out = { left: false, endedByRead: false, readFailed: false, reads: 0 };
    const mailboxId = await this.deps.currentMailbox();
    // Not registered (yet): nothing can be read, and nothing is lost.
    if (mailboxId === null) return out;
    const batch = DEPOSITS_WAITING.heldReadBatch;
    const capacity = DEPOSITS_WAITING.heldReadsPerPass * batch;
    const share = Math.floor(capacity / 2);
    const now = this.now();

    // The waits for a pin whose sender is pinned now: woken by that fact, read every pass, so a
    // pin from any road (a door read, a group's roster read) — or one whose event died with the
    // process — is answered at the next pass, never at the pin wait's long sweep.
    // MUTATION: not asked — a sender pinned by a group's roster read waits a day.
    const pinnedAt = this.measureNow();
    const pinned = await this.deps.waiting.wakePinnedWaits(now);
    said.pinned_ms = this.measureNow() - pinnedAt;
    if (pinned > 0) logger.info("mailbox.held_pin_landed", { count: pinned });
    // The waits filed before their sender was known here whose sender's contact record, laid
    // since, holds an open door: woken by that fact, read every pass, so the record's
    // `DOORS_CHANGED` lost with the process (or never raised) is answered at the next pass.
    // MUTATION: not asked — after a restart the new contact's first message waits the sweep.
    const doorLaid = await this.deps.waiting.wakeContactDoorWaits(now);
    if (doorLaid > 0) logger.info("mailbox.held_door_laid", { count: doorLaid });

    // 0. The waits filed before their sender's roster could be read: judged from the sender
    // alone, no read, a lane of their own. One whose sender can be judged now joins the woken.
    const prejudgeAt = this.measureNow();
    said.prejudge_door_reads = 0;
    said.prejudge_in_flight = 0;
    const prejudge = await this.deps.waiting.prejudgeDue(now, DEPOSITS_WAITING.prejudgePerPass);
    if (prejudge.length >= DEPOSITS_WAITING.prejudgePerPass) out.left = true;
    for (const row of prejudge) {
      if (row.mailbox_id !== mailboxId) {
        // Its mailbox was replaced: its deposits went with it, nothing to read.
        await this.heldLost(row, "moved");
        continue;
      }
      await this.prejudge(row, said);
    }
    said.prejudge_ms = this.measureNow() - prejudgeAt;

    // 1. The lanes of the waits that need their bytes.
    const lanes = [
      { rows: await this.deps.waiting.wokenHeld(capacity * 4), limit: capacity * 4, at: 0 },
      { rows: await this.deps.waiting.sweepHeld(now, capacity * 2), limit: capacity * 2, at: 0 },
    ];
    const picks: DepositWaitingRow[] = [];
    const fill = async (lane: (typeof lanes)[number], until: number): Promise<void> => {
      while (lane.at < lane.rows.length && picks.length < until) {
        const row = lane.rows[lane.at++];
        if (row.mailbox_id !== mailboxId) {
          await this.heldLost(row, "moved");
          continue;
        }
        picks.push(row);
      }
    };
    // MUTATION: the sweep's half not kept — woken rows a contact can wake at will take every
    //   read, and a wait whose event was lost is never asked again.
    await fill(lanes[0], share);
    await fill(lanes[1], capacity);
    await fill(lanes[0], capacity);
    for (const lane of lanes) {
      if (lane.at < lane.rows.length || lane.rows.length >= lane.limit) out.left = true;
    }
    if (picks.length === 0) return out;
    const short = picks.length % batch;
    if (short !== 0 && picks.length < capacity) {
      picks.push(
        ...(await this.deps.waiting.coverHeld(
          mailboxId,
          picks.map(p => p.wait_id),
          now,
          batch - short,
        )),
      );
    }

    // The reads: by seq, mixed across the lanes, each one on its own.
    picks.sort((a, b) => a.mailbox_seq - b.mailbox_seq);
    const read = new Map<string, PulledDeposit | HeldLost>();
    for (let i = 0; i < picks.length; i += batch) {
      const rows = picks.slice(i, i + batch);
      const seqs = rows.map(r => r.mailbox_seq);
      out.reads++;
      said.held_reads++;
      let answer: HeldRead;
      const readAt = this.measureNow();
      try {
        answer = await this.deps.readHeld(seqs);
        said.held_read_ms += this.measureNow() - readAt;
        this.serverAnswered();
      } catch (err) {
        said.held_read_ms += this.measureNow() - readAt;
        if (isTransient(err)) {
          // The network: no later read would fare better this pass. Its rows stay as they are.
          logger.warn("mailbox.held_read_failed", {
            seqs: seqs.length,
            error: err instanceof Error ? err.message : String(err),
          });
          out.readFailed = true;
          out.left = true;
          break;
        }
        // An answer that is not one (a refusal, a malformed page): said, its rows asked again a
        // round later — counted, behind the rest — and the other reads go on.
        // MUTATION: the pass's reads ended — the same first read fails every pass and no held
        //   deposit is ever read again.
        logger.error(
          "mailbox.held_read_failed",
          err instanceof Error ? err : new Error(String(err)),
        );
        for (const row of rows) {
          await this.deps.waiting.tried(row.wait_id, this.now() + DEPOSITS_WAITING.retryEveryMs);
        }
        continue;
      }
      if (answer.mailbox_id !== mailboxId) {
        // Replaced between the local read and the server's: every asked seq went with the old one.
        for (const row of rows) read.set(row.wait_id, "moved");
        continue;
      }
      const found = new Map(answer.deposits.map(d => [d.seq, d]));
      const missing = new Set(answer.missing);
      for (const row of rows) {
        const d = found.get(row.mailbox_seq);
        if (d) read.set(row.wait_id, d);
        else if (missing.has(row.mailbox_seq)) {
          read.set(row.wait_id, row.mailbox_seq < answer.pruned_below ? "pruned" : "gone");
        } else {
          // Left by the page's byte bound: the next round or pass takes it, untouched.
          out.left = true;
        }
      }
    }

    // The opens: the rows read, the waits for a session after the rest (a handshake before the
    // messages that ride the session it creates), each in mailbox order.
    const order = picks
      .filter(r => read.has(r.wait_id))
      .sort((a, b) => Number(isSessionWait(a)) - Number(isSessionWait(b)));
    let keys: DeliveryKeyRing | null = null;
    const opensAt = this.measureNow();
    for (const row of order) {
      const got = read.get(row.wait_id)!;
      try {
        if (typeof got === "string") {
          await this.heldLost(row, got);
          out.endedByRead = true;
          said.held_settled++;
          continue;
        }
        keys ??= await this.deps.deliveryKeys();
        const result = await this.retryHeld(row, got, keys);
        if (result === "settled") out.endedByRead = true;
        // Every held deposit read back is counted by what became of it: a wait filed again apart
        // from one that ended (`opened` counted only the kept plaintexts).
        // MUTATION: not counted — a pass that refiles every read says `opened: 0` and nothing else.
        if (result === "waits") said.held_waits++;
        else if (result !== "gone") said.held_settled++;
      } catch (err) {
        logger.error(
          "mailbox.waiting_retry_failed",
          err instanceof Error ? err : new Error(String(err)),
        );
        await this.deps.waiting.tried(row.wait_id, this.now() + DEPOSITS_WAITING.retryEveryMs);
      }
    }
    if (order.length > 0) said.held_open_ms = this.measureNow() - opensAt;
    return out;
  }

  /**
   * A held wait filed before its sender's roster could be read, judged again from its sender
   * alone: "ready" (a roster or a door of that account is here now — it joins the woken, to be
   * read in its sender's turn), "waits"
   * (counted, behind the rest, released by name once it is unjudgeable, or its doors did not
   * answer: that sender's fact, the lane goes on), or "ended" (the sender's door refused for
   * good). No read: nothing of the deposit can change until its sender can be judged.
   * MUTATION: read every time — a flood naming random accounts takes every read of every pass.
   */
  private async prejudge(
    row: DepositWaitingRow,
    said: PassSaid,
  ): Promise<"ready" | "waits" | "ended"> {
    // Its sender's roster is being read already, from the hold (`startSenderRead`): no second
    // read, and no try counted — the row stays due, and the read's landing settles it.
    // MUTATION: read again — a pass during the hold's read opens a second socket for the sender.
    if (this.senderReads.has(row.sender_user_id)) {
      said.prejudge_in_flight = (said.prejudge_in_flight ?? 0) + 1;
      return "waits";
    }
    let ready: boolean;
    try {
      const fresh = await this.deps.rosters.isFresh(row.sender_user_id);
      // Its doors did not answer earlier in this pass: no second socket for its next wait.
      // MUTATION: asked again — an outage of one door costs a socket per held deposit a pass.
      if (!fresh && this.unreadableInPass?.has(row.sender_user_id)) {
        await this.waitedUnjudged(row, "unreadable");
        return "waits";
      }
      if (fresh) ready = true;
      else {
        const readAt = this.measureNow();
        said.prejudge_door_reads = (said.prejudge_door_reads ?? 0) + 1;
        try {
          ready = await this.deps.rosters.refreshViaHeldDoor(row.sender_user_id);
        } finally {
          said.prejudge_door_ms = (said.prejudge_door_ms ?? 0) + this.measureNow() - readAt;
        }
      }
    } catch (err) {
      return this.prejudgeFailed(row, err);
    }
    return this.prejudgeRead(row, ready);
  }

  /** A prejudged wait after its sender's roster read answered: ready, or still not judgeable. */
  private async prejudgeRead(
    row: DepositWaitingRow,
    ready: boolean,
  ): Promise<"ready" | "waits" | "ended"> {
    if (ready) {
      // Its sender can be judged now: read it, in its sender's turn among the woken.
      await this.deps.waiting.senderKnown(row.wait_id, this.now());
      return "ready";
    }
    this.askForSender(row.sender_user_id);
    return (await this.waitedUnjudged(row, "unknown")) === "released" ? "ended" : "waits";
  }

  /** A prejudged wait whose sender's roster read failed: what the failure says of it. */
  private async prejudgeFailed(row: DepositWaitingRow, err: unknown): Promise<"waits" | "ended"> {
    if (err instanceof RpcError && err.code === "RATE_LIMITED") {
      await this.waitedUnjudged(row, "limited");
      return "waits";
    }
    // That sender's doors did not answer: it waits by that name; the others are still asked.
    // MUTATION: "unreachable" — one dead door ends the whole prejudge lane every pass.
    if (isTransient(err)) {
      this.unreadable(row.sender_user_id, row.mailbox_seq, err, "retry");
      await this.waitedUnjudged(row, "unreadable");
      return "waits";
    }
    if (err instanceof RpcError) {
      logger.warn("mailbox.sender_roster_refused", { seq: row.mailbox_seq, code: err.code });
      await this.releaseIfStands(row, "settled");
      return "ended";
    }
    throw err;
  }

  /**
   * Read a stale sender's roster now, from the hold of its deposit, without the page waiting. One read per sender (`senderReads`; `refreshViaHeldDoor` is single
   * flight itself). On landing, the sender's prejudged waits are settled as the prejudge lane
   * would settle them (ready: read in its sender's turn; a failure: by the same names), and a
   * pass is asked for. A read that fails in a way the lane would throw is said by name, and the
   * rows wait for the next pass.
   */
  private startSenderRead(senderUserId: string): void {
    if (this.senderReads.has(senderUserId)) return;
    const read = (async () => {
      let outcome: { ready: boolean } | { err: unknown };
      try {
        outcome = { ready: await this.deps.rosters.refreshViaHeldDoor(senderUserId) };
      } catch (err) {
        outcome = { err };
      }
      // The stack is stopping: a read that landed on the closed sockets says nothing of the
      // sender. Its rows are left as they are (woken and due), for the next boot's pass, and no
      // pass is asked of a stopped stack.
      // MUTATION: settled anyway — every row of the sender spends a try on the teardown, and a
      //   stopped stack is woken.
      if (this.stopping) {
        if (!this.saidAbandonedAtStop) {
          this.saidAbandonedAtStop = true;
          logger.info("mailbox.sender_read_abandoned_at_stop", {});
        }
        this.senderReads.delete(senderUserId);
        return;
      }
      try {
        // Its doors did not answer: the pull run files its later deposits by that name, with no
        // second socket (`unreadableInRun`, as a read in the page does); and `prejudgeFailed`
        // records it for a retry pass running beside this (`unreadableInPass`).
        if ("err" in outcome && isTransient(outcome.err)) this.unreadableInRun.add(senderUserId);
        // Only the rows the lane itself would judge now (due or woken): one in backoff keeps it.
        // MUTATION: every row of the sender — a row in backoff spends a try, and a refusal
        //   releases rows the lane would not have judged yet.
        const rows = await this.deps.waiting.prejudgedOf(
          senderUserId,
          this.now(),
          DEPOSITS_WAITING.prejudgePerPass,
        );
        for (const row of rows) {
          if ("err" in outcome) await this.prejudgeFailed(row, outcome.err);
          else await this.prejudgeRead(row, outcome.ready);
        }
        logger.info("mailbox.sender_read_landed", {
          rows: rows.length,
          ready: "ready" in outcome ? outcome.ready : null,
          failure: "err" in outcome ? failureName(outcome.err) : null,
        });
      } catch (err) {
        logger.error(
          "mailbox.sender_read_failed",
          err instanceof Error ? err : new Error(String(err)),
        );
        // Its rows stay as they were; the next pass judges them.
        this.senderReads.delete(senderUserId);
        return;
      }
      // Held until its rows are settled: a pass running beside the settle passes them over
      // (`prejudge`), so no row is judged twice. Released before the pass asked for here.
      // MUTATION: released before the settle — a running pass judges the same rows, two tries.
      this.senderReads.delete(senderUserId);
      this.dueNowFiled = true;
      this.askForDueNow();
    })();
    this.senderReads.set(senderUserId, read);
  }

  /**
   * The stack is being torn down (`wireDelivery`'s dispose, before its sockets close): a sender
   * read that lands from now on settles nothing and asks for no pass (`startSenderRead`).
   */
  stop(): void {
    this.stopping = true;
  }

  /**
   * A held wait asked and still not judgeable for want of its sender's roster: counted and put
   * behind the rest. It is given up by name (`unjudgeable`) only when its sender is an account
   * this device has NO RECORD OF AT ALL (`accountOnRecord`: no contact, no conversation or group
   * naming it, no roster or identity ever read, no profile), asked `unknownSenderGiveUpAsks` times
   * WHILE CONNECTED (`connected`: an ask with no network proves nothing), and older than
   * `unknownSenderGiveUpAfterMs`. Every road that could judge such a deposit (a
   * door, a roster, a group reaching the sender) starts from a record this device would hold. A
   * door out of reads (`limited`), a known contact without an open door, a co-member whose group
   * has not reached it yet, and an ask offline or failed on the network never count.
   * MUTATION: never released — a flood naming random accounts stays on the server for the
   *   retention, and on this device as rows the sweep keeps asking.
   * MUTATION: counted offline — a co-member's first deposit, pulled before a day offline, is given
   *   up after two openings of the app with no network.
   * MUTATION: released for "no fresh keys and no open door" — a contact back after a week with
   *   only expired doors loses every message that carries the renewed ones.
   */
  private async waitedUnjudged(
    row: DepositWaitingRow,
    verdict: UnjudgedVerdict,
  ): Promise<"waits" | "released"> {
    const unknownAsk =
      (verdict === "unknown" || verdict === "unpinned") &&
      this.connected() &&
      !(await this.deps.waiting.accountOnRecord(row.sender_user_id));
    // What it waits for now: its sender's roster (judged without its bytes from here on).
    const { unknownAsks } = await this.deps.waiting.tried(
      row.wait_id,
      nextSweepAfter(verdict, this.now()),
      WHY_OF[verdict],
      unknownAsk,
    );
    if (
      unknownAsk &&
      unknownAsks >= DEPOSITS_WAITING.unknownSenderGiveUpAsks &&
      this.now() - row.created_ms >= DEPOSITS_WAITING.unknownSenderGiveUpAfterMs
    ) {
      if (await this.releaseIfStands(row, "unjudgeable")) {
        logger.warn("mailbox.held_unjudgeable", { seq: row.mailbox_seq, asks: unknownAsks });
      }
      return "released";
    }
    return "waits";
  }

  /** A held wait released in its own transaction, only while it still stands. */
  private async releaseIfStands(row: DepositWaitingRow, reason: ReleaseReason): Promise<boolean> {
    return this.deps.db.runInTransaction(async tx => {
      if (!(await this.deps.waiting.stands(tx, row.wait_id))) return false;
      await this.deps.waiting.release(tx, row, reason, this.now());
      return true;
    }, MAILBOX_TX);
  }

  /**
   * A held deposit the server no longer holds: the wait ends, by name, with nothing to release.
   * Pruned is the retention's (it waited past 30 days on the server), moved is a mailbox replaced
   * (its deposits went with it), gone is a contract break: no ack names a held seq.
   * MUTATION: removed in silence — a deposit the retention took reads as never sent.
   */
  private async heldLost(row: DepositWaitingRow, lost: HeldLost): Promise<void> {
    await this.deps.db.runInTransaction(
      tx => this.deps.waiting.remove(tx, row.wait_id),
      MAILBOX_TX,
    );
    const fields = {
      seq: row.mailbox_seq,
      reason: row.reason,
      ...(heldWhy(row.payload) ? { waitedFor: heldWhy(row.payload) } : {}),
    };
    if (lost === "gone") {
      logger.error(
        "mailbox.held_deposit_gone",
        new Error(`held deposit ${row.mailbox_seq} is not on the server and was not pruned`),
      );
    } else {
      logger.warn(
        lost === "pruned" ? "mailbox.held_deposit_pruned" : "mailbox.held_mailbox_moved",
        fields,
      );
    }
  }

  /**
   * What a held deposit read back became, said by name (`mailbox.held_retried`): its seq, the end
   * or the wait filed again, and its why (a wait's reason and the opener's words, a refusal's
   * name, the sender's unjudged verdict). No more than the filing's own line carries.
   */
  private saidRetried(
    row: DepositWaitingRow,
    outcome: HeldRetried,
    named: { why?: string; detail?: string },
  ): void {
    logger.info("mailbox.held_retried", {
      seq: row.mailbox_seq,
      outcome,
      tries: row.tries + 1,
      ...(named.why ? { why: named.why } : {}),
      ...(named.detail ? { detail: named.detail } : {}),
    });
  }

  /**
   * A held deposit read back, judged again. Answers "settled" when its wait ended (opened and
   * applied, dropped by name, kept opened, unopenable), "waits" when it waits again (filed again,
   * or its sender still unknown), "released" when it was given up by name, "gone" when the row
   * was released meanwhile (a block or a purge after this pass read its queue):
   * nothing is done for a row that no longer stands.
   */
  private async retryHeld(
    row: DepositWaitingRow,
    deposit: PulledDeposit,
    keys: DeliveryKeyRing,
  ): Promise<"settled" | "waits" | "released" | "gone"> {
    if (row.mailbox_id === null) throw new Error("a held wait names no mailbox");
    const mailboxId = row.mailbox_id;
    let opened: OpenedDeposit;
    try {
      opened = openDeposit(fromBase64(deposit.blob), mailboxId, keys);
    } catch (err) {
      // Its key retired since (a renewal past the retention): nobody can open it now.
      logger.warn("mailbox.deposit_unopenable", {
        seq: row.mailbox_seq,
        refusal: outerRefusalName(err),
      });
      const ended = await this.releaseIfStands(row, "unopenable");
      this.saidRetried(row, ended ? "dropped" : "gone", { why: "unopenable" });
      return ended ? "settled" : "gone";
    }
    const mark = this.reviewMark(opened.senderUserId);
    const outerKind = opened.kind;
    const judgeAt = this.measureNow();
    const carried = await this.takeRosterProof(opened, row.mailbox_seq, "retry");
    opened = carried.opened;
    // A proof whose door did not answer waits by that name, as at its first filing (`settleOpened`).
    // MUTATION: judged anyway — the held 0x06 is opened unjudged and refiled `sender-unlisted`.
    const sender =
      carried.unreadable === true
        ? "unreadable"
        : carried.limited === true
          ? "limited"
          : await this.senderJudged(
              opened,
              carried.listed,
              row.mailbox_seq,
              this.retryPassAtMs,
              "retry",
              deposit.door_kind,
            );
    this.addHeldCost("held_judge_ms", this.measureNow() - judgeAt);
    if (sender === "unreadable" || sender === "unknown" || sender === "limited") {
      // Still unknown: counted (every ask is), and the group asked again.
      // MUTATION: rescheduled uncounted — the wait sorts first for ever.
      if (sender === "unknown") this.askForSender(opened.senderUserId);
      const held = this.unpinnedOr(sender, carried, row.mailbox_seq, "retry");
      const unjudged = await this.waitedUnjudged(row, held);
      this.saidRetried(row, unjudged === "released" ? "released" : "waits-again", {
        why: WHY_OF[held],
      });
      return unjudged;
    }
    // The name a held handshake carries already (`nameHeldHandshake` at its filing), kept on the
    // wait filed again; one filed without it is named after the commit.
    const spk = heldSpkOf(row.payload);
    const txAsked = this.measureNow();
    let txBegan: number | null = null;
    let retried: { landed: HeldRetried; why?: string; detail?: string };
    // The wrap key read before the transaction, as a page's is, when the open steps a session.
    // MUTATION: no hold — a held deposit's open reads the Keychain inside its transaction.
    const hold = this.deps.holdWrapKey;
    const withKey = <T>(work: (held?: HeldWrapKey) => Promise<T>): Promise<T> =>
      hold && opensSession(opened.kind) ? hold(held => work(held)) : work();
    try {
      retried = await withKey(held =>
        this.deps.db.runInTransaction(
          async (tx): Promise<{ landed: HeldRetried; why?: string; detail?: string }> => {
            txBegan = this.measureNow();
            // A block or a purge released it after this pass read its queue: nothing more to do, and
            // above all no wait filed again that would take the release back.
            // MUTATION: not asked — a stale row filed again cancels the block's release.
            if (!(await this.deps.waiting.stands(tx, row.wait_id))) return { landed: "gone" };
            // Released first: a wait filed again below (the same seq, still held) takes it back.
            await this.deps.waiting.release(tx, row, "settled", this.now());
            if (sender === "dropped") return { landed: "dropped", why: "sender-refused" };
            // Its standing facts read once in this transaction, as a page's deposit's are.
            // MUTATION: none handed — the open and the applier read each fact again at each layer.
            const standing = new DepositStanding(tx);
            const outcome = await this.openerFor(opened.kind).open(
              {
                deposit: opened,
                mailboxSeq: row.mailbox_seq,
                depositedMin: row.deposited_min,
                held,
                standing,
              },
              tx,
            );
            const landed = await this.land(
              outcome,
              {
                seq: row.mailbox_seq,
                depositedMin: row.deposited_min,
                kind: opened.kind,
                outerKind,
                doorKind: deposit.door_kind,
                createdMs: row.created_ms,
                held: { mailboxId, tries: row.tries + 1, spk },
                reviewMark: mark,
                standing,
              },
              tx,
            );
            return { landed: landed === "waited" ? "waits-again" : landed, ...outcomeWhy(outcome) };
          },
          MAILBOX_TX,
        ),
      );
    } finally {
      const end = this.measureNow();
      const began = txBegan ?? end;
      this.addHeldCost("held_tx_wait_ms", began - txAsked);
      this.addHeldCost("held_tx_ms", end - began);
    }
    // Said after its commit, whatever it became: a wait filed again is a fact as much as an end.
    // MUTATION: said only for a first filing — an own sibling's receipts refiled for a session
    //   that never comes leave nothing in the log but `retry_pass {opened: 0}`.
    this.saidRetried(row, retried.landed, retried);
    const result =
      retried.landed === "gone" ? "gone" : retried.landed === "waits-again" ? "waits" : "settled";
    if (result === "waits" && spk === undefined) {
      await this.nameHeldHandshake(mailboxId, row.mailbox_seq, opened);
    }
    this.askForDueNow();
    return result;
  }

  /**
   * THE PARKED LANE. The parked opened events — a sender key that named a log rev
   * this device had not read (`group-state-ahead`), an edit ahead of its message
   * (`group-message-pending`) — are local: applying one needs no network. They used to be applied
   * only by the retry pass, which is single-flight and may be busy in its held reads for seconds
   * (a parked key made due by the log's head move waited ~8 s behind three
   * held reads, the first message behind it). So the head move and a message landing apply them
   * here, on a lane of their own, at once.
   *
   * One run at a time, and a call while one runs asks for one more round. The retry pass's opened
   * rows may take the same row side by side: each apply asks, in its own transaction, whether the
   * row still stands (`retryStateAhead`), so a row is applied once. A key that landed here makes
   * its sender's `group-key-pending` held waits due in that transaction; the retry pass reads
   * them (`wake`: a round more of the running pass, or a pass).
   * MUTATION: the head move tells the retry pass — the key waits behind held reads that never end.
   */
  /**
   * The device was unlocked: the kept events that waited to be opened
   * are due now, on both lanes.
   */
  historyUnlocked(): void {
    void this.applyParked().catch(err =>
      logger.error(
        "mailbox.parked_apply_failed",
        err instanceof Error ? err : new Error(String(err)),
      ),
    );
    // What was kept for the unlock is due now; then the retry pass takes it.
    void this.deps.waiting.makeDueForReason("history-locked", this.now()).then(
      () => {
        if (this.retrying) this.retryAgain = true;
        else this.deps.wake?.();
      },
      err =>
        logger.error(
          "mailbox.waiting_wake_failed",
          err instanceof Error ? err : new Error(String(err)),
        ),
    );
  }

  async applyParked(): Promise<void> {
    if (this.parking) {
      this.parkAgain = true;
      return this.parking;
    }
    const run = async (): Promise<void> => {
      try {
        do {
          this.parkAgain = false;
          await this.parkedRound();
        } while (this.parkAgain);
      } finally {
        this.parking = null;
      }
    };
    this.parking = run();
    return this.parking;
  }

  private async parkedRound(): Promise<void> {
    const rows = await this.deps.waiting.dueParked(this.now(), DEPOSITS_WAITING.openedPerPass);
    let keysLanded = 0;
    for (const row of rows) {
      try {
        if ((await this.retryOpened(row)) !== null) keysLanded++;
      } catch (err) {
        // As the retry pass: locked, the parked lane waits for the unlock, named.
        if (err instanceof HistoryLockedError) {
          logger.info("mailbox.waiting_locked", { lane: "parked", rows: rows.length });
          armReopenJob(REOPEN_JOBS.keptDeliveries);
          break;
        }
        logger.error(
          "mailbox.parked_apply_failed",
          err instanceof Error ? err : new Error(String(err)),
        );
        await this.deps.waiting.reschedule(row.wait_id, this.now() + DEPOSITS_WAITING.retryEveryMs);
      }
    }
    if (rows.length >= DEPOSITS_WAITING.openedPerPass) this.parkAgain = true;
    logger.info("mailbox.parked_applied", {
      rows: rows.length,
      keys_landed: keysLanded,
      retry_pass_running: this.retrying !== null,
    });
    // The messages behind a landed key are held: only a read reaches them.
    if (keysLanded > 0) {
      if (this.retrying) this.retryAgain = true;
      else this.deps.wake?.();
    }
  }

  /**
   * The event kept for a state it named: applied again (it parks again if the chain is still
   * short). Answers the sender whose key landed, or null. Taken only while its row stands: the
   * parked lane and the retry pass may both hold it.
   */
  private async retryStateAhead(row: DepositWaitingRow): Promise<string | null> {
    const stored = JSON.parse(row.payload) as { sealed_event: string };
    const event = keptEventOf(
      new TextDecoder().decode(await this.deps.ownSeal.open(stored.sealed_event)),
    );
    return this.deps.db.runInTransaction(async tx => {
      // MUTATION: not asked — two lanes apply the same kept key, the second as a replay.
      if (!(await this.deps.waiting.stands(tx, row.wait_id))) return null;
      await this.deps.waiting.remove(tx, row.wait_id);
      // The state it waited for is here and the key landed: what its sender sealed under it
      // and parked for want of it is due in this transaction (a pass that dies after the
      // commit leaves it due for the next one), and taken next by this pass.
      if ((await this.apply(event, tx, row.created_ms)) !== "applied") return null;
      await this.deps.waiting.makeKeyWaitsDue(tx, event.sender.userId, this.now());
      return event.sender.userId;
    }, MAILBOX_TX);
  }

  /**
   * The event kept while the device was locked, a contact's event kept until
   * its accept (`contact-pending`), or a direct message kept until its conversation is laid
   * (`dm-pending`): applied again now (it parks again if what it waits for is still not here; a
   * relation that ended refuses it by name in its applier). Its kept copy
   * opens only unlocked (`HistoryLockedError` otherwise: the row stays for the next unlock).
   */
  private async retryKept(row: DepositWaitingRow): Promise<void> {
    const stored = JSON.parse(row.payload) as { sealed_event: string };
    const event = keptEventOf(
      new TextDecoder().decode(await this.deps.ownSeal.open(stored.sealed_event)),
    );
    await this.deps.db.runInTransaction(async tx => {
      if (!(await this.deps.waiting.stands(tx, row.wait_id))) return;
      await this.deps.waiting.remove(tx, row.wait_id);
      await this.apply(event, tx, row.created_ms);
    }, MAILBOX_TX);
  }

  /** The group event kept for a message it named: applied again (it parks again if still absent). */
  private async retryMessagePending(row: DepositWaitingRow): Promise<void> {
    const stored = JSON.parse(row.payload) as { sealed_event: string };
    const event = keptEventOf<OpenedGroupEvent>(
      new TextDecoder().decode(await this.deps.ownSeal.open(stored.sealed_event)),
    );
    await this.deps.db.runInTransaction(async tx => {
      if (!(await this.deps.waiting.stands(tx, row.wait_id))) return;
      await this.deps.waiting.remove(tx, row.wait_id);
      await this.applyGroup(event, tx, row.created_ms);
    }, MAILBOX_TX);
  }

  /** A kept opened event, applied again. Answers the sender whose parked key landed, or null. */
  private async retryOpened(row: DepositWaitingRow): Promise<string | null> {
    if (row.reason === "group-state-ahead") return this.retryStateAhead(row);
    if (row.reason === "group-message-pending") {
      await this.retryMessagePending(row);
      return null;
    }
    // MUTATION: `contact-pending` or `dm-pending` left out — the kept event is reverified as a
    //   plaintext and throws, failing every pass until the retention drops it.
    if (
      row.reason === "history-locked" ||
      row.reason === "contact-pending" ||
      row.reason === "dm-pending"
    ) {
      await this.retryKept(row);
      return null;
    }
    const stored = JSON.parse(row.payload) as {
      sealed_plaintext: string;
      deposit_kind: number;
      sender_device_id?: unknown;
      door_kind?: unknown;
      reply_roster_current?: unknown;
    };
    // A pairwise plaintext is judged again by its certificate, against the keys held for its
    // sender: the same sender step a held deposit takes first (`retryHeld`). What is held is in
    // memory, so after a restart nothing is: judged without the step, the opener threw "no served
    // keys held", the pass logged an error and rolled back every ten minutes, and nothing ever
    // read the sender's keys. Not judgeable yet: rescheduled by
    // name. A group's kept content is past its certificate and needs no step.
    // MUTATION: the step skipped — a kept message after a restart fails every pass for good.
    if (stored.deposit_kind !== DEPOSIT_KIND.GROUP) {
      if (typeof stored.sender_device_id !== "string" || stored.sender_device_id === "") {
        throw new Error(`kept deposit ${row.mailbox_seq} names no sender device`);
      }
      const sender = await this.keptSenderReady(row, stored.sender_device_id);
      if (sender !== "ready") {
        if (sender === "unknown") this.askForSender(row.sender_user_id);
        await this.deps.waiting.reschedule(row.wait_id, this.now() + DEPOSITS_WAITING.retryEveryMs);
        logger.info("mailbox.kept_sender_unjudged", {
          seq: row.mailbox_seq,
          reason: row.reason,
          why: WHY_OF[sender],
        });
        return null;
      }
    }
    await this.deps.db.runInTransaction(async tx => {
      await this.deps.waiting.remove(tx, row.wait_id);
      const outcome = await this.openerFor(stored.deposit_kind).reverify(
        {
          sealedPlaintext: stored.sealed_plaintext,
          senderUserId: row.sender_user_id,
          mailboxSeq: row.mailbox_seq,
          depositedMin: row.deposited_min,
          depositKind: stored.deposit_kind,
        },
        tx,
      );
      await this.land(
        outcome,
        {
          seq: row.mailbox_seq,
          depositedMin: row.deposited_min,
          kind: stored.deposit_kind,
          // A kept plaintext is never filed held again (no mailbox to read it from).
          outerKind: stored.deposit_kind,
          doorKind: keptDoorKind(stored.door_kind, row.mailbox_seq),
          createdMs: row.created_ms,
          replyRosterCurrent: stored.reply_roster_current === true,
        },
        tx,
      );
    }, MAILBOX_TX);
    return null;
  }
}
