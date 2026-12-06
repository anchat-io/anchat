/**
 * Answer what this account's correspondents asked to be sent again — from
 * THIS device, on its own judgement.
 *
 * The request arrives as a `retry.request` deposit from the asker; nothing a
 * server holds decides anything for this device. Each request is checked here against what only this device holds:
 *
 *   - who asked: the requesting device's credential, against its account's
 *     roster as verified now (refreshed first); the request's signature,
 *     against that credential; its age (72 hours);
 *   - what was asked: the version this device holds, standing, sent by this
 *     account in that conversation, within 7 days of the time it bears, not
 *     answered to that device before;
 *   - whether the account was entitled to it: the path is chosen by the
 *     conversation this device holds, never by the request's class — a group
 *     message is answered only as a group's (its key, never its text), a
 *     direct one only to a party of that conversation;
 *   - whether the device was entitled to it: it was sealed to it (direct, the
 *     record of who a version was meant for); or it was handed that chain
 *     position (group); or — for a device the sender never sealed to — the
 *     chain says it existed when the message was sent and no recovery stands
 *     between the roster held then and the link that added it
 *     (`chainEntitles`), and, in a group, its account was a member under the
 *     group state the message was sent in.
 *
 * A direct answer is the bound body again, purpose resend-*, sealed to that
 * device alone — over a NEW session when the request says the one it went on
 * is broken and that one is still the active session (once a minute, three a
 * day). A group answer is never the plaintext: the chain step's key, which
 * opens the signed ciphertext the member already holds. A decline says only
 * `superseded` or `unavailable`; the reason stays here, in the log.
 *
 * Only to a party of the conversation, and only where presence goes unless
 * the user acted in that conversation: an answer tells the asker this device
 * is running. A block either way, or an account not in
 * the conversation: nothing is answered, not even a decline.
 *
 * Ages are judged by the later of this device's clock and the server's: the
 * server can move its offset, never make a message younger than it is here.
 */

import { sameKeysHash } from "@/core/use-cases/dm/peerVanished";
import type { SenderCredentialKeys } from "@/infrastructure/delivery/interfaces";
import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";
import { fromBase64 } from "@/data/crypto/utils/encoding";
import { verifyEd25519Strict } from "@/data/crypto/v2/ed25519Strict";
import { encodeBoundBody } from "@/data/crypto/v2/boundPlaintext";
import { requireSessionSuite } from "@/data/crypto/v2/cipherSuite";
import { DM_EVENT_SUITE } from "@/data/crypto/v2/dmEvent";
import { retryRequestBytes, type RetryClass, type RetryItem } from "@/data/crypto/v2/retryRequest";
import { isSealedMessageContent } from "@/data/crypto/v2/secretStore";
import type { SignedRoster } from "@/data/crypto/v2/roster";
import type { AnswerableMessage } from "@/data/repositories/MessageRepository";
import type { RetryAnswerRepository } from "@/data/repositories/MessageRetryRepository";
import type { GroupMessageKeyRow } from "@/data/repositories/RetryRecordRepositories";
import type { DirectMessageCrypto } from "@/infrastructure/crypto/DirectMessageCrypto";
import type { DeclineReason, RetryAnswerQueue } from "@/infrastructure/sync/retryAnswers";
import { entryHoldsKeys, entryValidAt } from "@/data/crypto/v2/roster";

/** A request may be answered this long after its device signed it. */
const RETRY_ANSWER_MAX_AGE_MS = 72 * 60 * 60 * 1000;
/** A request signed further ahead of the server's clock than this is not one. */
const RETRY_REQUEST_FUTURE_SKEW_MS = 10 * 60 * 1000;
/** Nothing older than this, by the time it bears, is sent again. */
const RETRY_RESEND_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** What this device decided for one item. Never sent: only the two words are. */
type ItemVerdict =
  | { kind: "answer"; message: AnswerableMessage; key: GroupMessageKeyRow | null }
  | { kind: "decline"; word: DeclineReason; why: string }
  | { kind: "skip"; why: string };

// ── The delivery plane ──

/**
 * A contact's request, as its `retry.request` deposit carries it
 * (`signRetryRequestDeposit`): the signed wire and the requesting device's credential
 * keys by the hash its roster pins (`keys_hash`) — never the keys, which
 * made a control no control size holds. The keys are the credential the deposit's
 * certificate was verified under (`OpenedDmEvent.senderCredential`).
 */
interface DepositRequest {
  request_id: string;
  sender_device_id: string;
  conversation_id: string;
  sender_user_id: string;
  class: RetryClass;
  items: RetryItem[];
  requested_at: string;
  sig: string;
  keys_hash: string;
}

const RETRY_CLASSES: ReadonlySet<string> = new Set(["prekey", "session", "address"]);

function parseDepositRequest(inner: Uint8Array): DepositRequest | null {
  let v: Partial<DepositRequest> & { credential?: unknown };
  try {
    v = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(inner),
    ) as Partial<DepositRequest> & { credential?: unknown };
  } catch {
    return null;
  }
  const str = (x: unknown) => typeof x === "string" && x !== "";
  if (
    !v ||
    !str(v.request_id) ||
    !str(v.sender_device_id) ||
    !str(v.conversation_id) ||
    !str(v.sender_user_id) ||
    !str(v.requested_at) ||
    !str(v.sig) ||
    !str(v.keys_hash) ||
    // An older shape carried the keys: refused, never read.
    // MUTATION: the keys read from the request again — a control no size holds.
    v.credential !== undefined ||
    typeof v.class !== "string" ||
    // The group class is the server's: never asked on this plane.
    !RETRY_CLASSES.has(v.class) ||
    !Array.isArray(v.items) ||
    v.items.length < 1 ||
    v.items.length > MAX_DEPOSIT_ITEMS ||
    !v.items.every(i => str(i?.message_id) && str(i?.version_id))
  ) {
    return null;
  }
  return v as DepositRequest;
}

/** Mirrors `MAX_RETRY_ITEMS`: what one request may name. */
const MAX_DEPOSIT_ITEMS = 200;

/**
 * What answering a contact's request reads and writes — all of it inside the
 * pipeline's transaction (`tx`), none of it on the network: the pipeline has
 * already brought the requester's roster in and proved the
 * requesting device by its certificate (step 3).
 */
export interface AnswerRetryDepositDeps {
  selfUserId: string;
  selfDeviceId: string;
  serverNowMs: () => number;
  /** The requester's roster this device holds verified. */
  heldRoster(userId: string, tx: Tx): Promise<SignedRoster | null>;
  /** A block either way, from the account's records. */
  blockedWith(userId: string, tx: Tx): Promise<boolean>;
  /** Where presence travels (`presenceSharedWith`, read through `tx`). */
  presenceShared(userId: string, tx: Tx): Promise<boolean>;
  isMember(conversationId: string, userId: string, tx: Tx): Promise<boolean>;
  conversationType(conversationId: string, tx: Tx): Promise<string | null>;
  isConversationClosed: (tx: Tx, conversationId: string) => Promise<boolean>;
  messages: { findForAnswer(messageId: string, tx: Tx): Promise<AnswerableMessage | null> };
  /** The devices a version was sealed to, and on which session (`message_addressed_devices`). */
  addressedFor(
    messageId: string,
    versionId: string,
    tx: Tx,
  ): Promise<Array<{ deviceId: string; sessionId: string | null }>>;
  openOwn: DirectMessageCrypto["openOwn"];
  answers: Pick<RetryAnswerRepository, "answered" | "record" | "mayResetSession" | "recordReset">;
  /** The session this device sends on to that device now, or null. */
  activeSessionId(userId: string, deviceId: string, tx: Tx): Promise<string | null>;
  /** Stop sending on it (`RatchetSessionStore.retire`): the next seal starts a handshake. */
  retireSession(userId: string, deviceId: string, tx: Tx): Promise<void>;
  queue: Pick<RetryAnswerQueue, "resendToContact" | "declineToContact">;
}

export type AnswerRetryDepositOutcome =
  | { kind: "judged"; resent: number; declined: number; heldBack: number; replaced: boolean }
  /** The request as a whole is refused: nothing is answered, not even a decline. */
  | { kind: "not-answered"; why: string }
  /** The request was refused as a whole, and each item declined `unavailable`. */
  | { kind: "refused"; why: string; declined: number };

/**
 * Answer a contact's request that came as a deposit — the judgement of
 * `answerRetries` on what only this device holds, minus the envelope step: the
 * answer is the bound body again, queued for that one device and sealed by the
 * scheduler when sent. The rules that differ, and why:
 *
 *   - who asked is the certificate's sender, which the request must name; its
 *     credential is judged against the requester's held roster entry (the keys
 *     it lists, its window), its signature under that credential;
 *   - a device is entitled only to what was sealed to it: on this plane a
 *     device holds a DM row only from a deposit addressed to it, so a device
 *     the message was not sealed to has no row to ask about, and no chain is
 *     read (the address class answers only a device it was meant for);
 *   - a broken session is replaced by retiring the active one (within the same
 *     bounds), so the scheduler's seal starts a new handshake.
 */
export async function answerRetryDeposit(
  tx: Tx,
  e: {
    inner: Uint8Array;
    sender: { userId: string; deviceId: string };
    /** The credential the deposit's certificate was verified under; absent: none proved. */
    senderCredential?: SenderCredentialKeys;
  },
  input: { nowIso: string; nowMs: number },
  deps: AnswerRetryDepositDeps,
): Promise<AnswerRetryDepositOutcome> {
  const req = parseDepositRequest(e.inner);
  if (!req) return { kind: "not-answered", why: "malformed" };
  const requester = e.sender.userId;
  // MUTATION: no check — a device asks in another device's name.
  if (req.sender_device_id !== e.sender.deviceId)
    return { kind: "not-answered", why: "not-its-device" };
  if (req.sender_user_id !== deps.selfUserId)
    return { kind: "not-answered", why: "not-asked-of-us" };
  if (requester !== deps.selfUserId) {
    if (await deps.blockedWith(requester, tx)) return { kind: "not-answered", why: "blocked" };
    if (!(await deps.isMember(req.conversation_id, requester, tx))) {
      return { kind: "not-answered", why: "not-a-party" };
    }
    if (!(await deps.presenceShared(requester, tx)))
      return { kind: "not-answered", why: "presence" };
  }

  const roster = await deps.heldRoster(requester, tx);
  const refusal = roster
    ? depositRequestRefusal(req, requester, e.senderCredential, roster, input, deps)
    : "requester-not-listed";
  const declineAll = async (why: string): Promise<AnswerRetryDepositOutcome> => {
    for (const item of req.items)
      await declineDeposit(tx, req, requester, item, "unavailable", input, deps);
    return { kind: "refused", why, declined: req.items.length };
  };
  if (refusal || !roster) return declineAll(refusal ?? "requester-not-listed");

  const counts = { resent: 0, declined: 0, heldBack: 0, replaced: false };
  for (const item of req.items) {
    const verdict = await judgeDepositItem(tx, req, item, requester, input, deps);
    if (verdict.kind === "skip") {
      counts.heldBack++;
      continue;
    }
    if (verdict.kind === "decline") {
      logger.info("retry.declined", {
        message_id: item.message_id,
        why: verdict.why,
        via: "deposit",
      });
      await declineDeposit(tx, req, requester, item, verdict.word, input, deps);
      counts.declined++;
      continue;
    }
    const m = verdict.message;
    const body = await deps.openOwn(m.encrypted_content);
    const plaintext = encodeBoundBody(
      {
        suite: DM_EVENT_SUITE,
        senderUserId: deps.selfUserId,
        conversationId: req.conversation_id,
        messageId: item.message_id,
        versionId: item.version_id,
        purpose: m.edited_at ? "resend-edit" : "resend-message",
        sentAtMs: Date.parse(m.edited_at ?? m.sent_at),
        addressed: [req.sender_device_id],
        rosterVersions: [{ userId: requester, version: roster.rosterVersion }],
      },
      body,
      // A resend is a DM event: its plan form names `DM_EVENT_SUITE`, its seal the
      // suite of the session it is sealed in (`withSenderExtensions`).
      requireSessionSuite,
    );
    if (!counts.replaced && (await replaceBrokenSession(tx, req, item, requester, input, deps))) {
      counts.replaced = true;
    }
    await deps.queue.resendToContact(tx, req.conversation_id, {
      message_id: item.message_id,
      version_id: item.version_id,
      requester_user_id: requester,
      requester_device_id: req.sender_device_id,
      plaintext,
    });
    await deps.answers.record(
      depositAnswerRecord(req, requester, item, "resend"),
      input.nowIso,
      tx,
    );
    counts.resent++;
  }
  return { kind: "judged", ...counts };
}

/** `requestRefusal` for a request that came as a deposit. */
function depositRequestRefusal(
  req: DepositRequest,
  requester: string,
  proven: SenderCredentialKeys | undefined,
  roster: SignedRoster,
  input: { nowMs: number },
  deps: Pick<AnswerRetryDepositDeps, "serverNowMs">,
): string | null {
  const now = Math.max(input.nowMs, deps.serverNowMs());
  // The keys the request names by hash are the credential its certificate proved, or the
  // request names a credential this device does not hold for that device, by name.
  // MUTATION: the hash not compared — a request names any keys and is judged under the
  // certificate's.
  if (!proven || proven.deviceId !== req.sender_device_id || !sameKeysHash(proven, req.keys_hash)) {
    return "credential-unknown";
  }
  const credential = proven;
  // The roster's entry for that device lists exactly these keys, and its
  // window — not the presented copy's — says whether the device may act now.
  const entry = roster.devices.find(d => d.deviceId === req.sender_device_id);
  if (!entry || !entryHoldsKeys(entry, credential)) return "credential:not-listed";
  if (!entryValidAt(entry, now)) return "credential:lapsed";
  const signed = retryRequestBytes({
    suite: credential.suite,
    requestId: req.request_id,
    userId: requester,
    deviceId: req.sender_device_id,
    conversationId: req.conversation_id,
    senderUserId: req.sender_user_id,
    retryClass: req.class,
    items: req.items,
    requestedAt: req.requested_at,
  });
  // MUTATION: no signature check — the request is believed on the deposit alone.
  if (!verifyEd25519Strict(fromBase64(req.sig), signed, credential.ed25519Pub)) return "signature";
  const requestedAt = Date.parse(req.requested_at);
  if (!Number.isFinite(requestedAt)) return "requested-at";
  if (now - requestedAt > RETRY_ANSWER_MAX_AGE_MS) return "too-old";
  if (requestedAt - now > RETRY_REQUEST_FUTURE_SKEW_MS) return "from-the-future";
  return null;
}

async function judgeDepositItem(
  tx: Tx,
  req: DepositRequest,
  item: RetryItem,
  requester: string,
  input: { nowMs: number },
  deps: AnswerRetryDepositDeps,
): Promise<ItemVerdict> {
  if (await deps.answers.answered(item.message_id, item.version_id, req.sender_device_id, tx)) {
    return { kind: "skip", why: "answered" };
  }
  const m = await deps.messages.findForAnswer(item.message_id, tx);
  if (!m) return { kind: "decline", word: "unavailable", why: "not-held" };
  if (m.version_id !== item.version_id)
    return { kind: "decline", word: "superseded", why: "superseded" };
  if (m.deleted_at) return { kind: "decline", word: "unavailable", why: "deleted" };
  if (m.sender_id !== deps.selfUserId || m.conversation_id !== req.conversation_id) {
    return { kind: "decline", word: "unavailable", why: "not-this-accounts" };
  }
  if (await deps.isConversationClosed(tx, req.conversation_id)) {
    return { kind: "decline", word: "unavailable", why: "erased-here" };
  }
  if ((await deps.conversationType(req.conversation_id, tx)) !== "DIRECT") {
    return { kind: "decline", word: "unavailable", why: "not-a-dm" };
  }
  const sentAtMs = Date.parse(m.edited_at ?? m.sent_at);
  if (Math.max(input.nowMs, deps.serverNowMs()) - sentAtMs > RETRY_RESEND_MAX_AGE_MS) {
    return { kind: "decline", word: "unavailable", why: "too-old" };
  }
  if (!isSealedMessageContent(m.encrypted_content)) {
    return { kind: "decline", word: "unavailable", why: "not-opened-here" };
  }
  const addressed = await deps.addressedFor(item.message_id, item.version_id, tx);
  // MUTATION: answer any device of theirs — a device the message was never
  // sealed to reads it.
  if (!addressed.some(a => a.deviceId === req.sender_device_id)) {
    return { kind: "decline", word: "unavailable", why: "not-addressed" };
  }
  return { kind: "answer", message: m, key: null };
}

/**
 * For the classes that say the session is broken: when the session the message
 * went on is still the one this device sends on, retire it (within the reset
 * bounds), so the answer's seal starts a new handshake. Only the
 * device that sealed it records a session, so only it repairs.
 */
async function replaceBrokenSession(
  tx: Tx,
  req: DepositRequest,
  item: RetryItem,
  requester: string,
  input: { nowIso: string; nowMs: number },
  deps: AnswerRetryDepositDeps,
): Promise<boolean> {
  if (req.class !== "prekey" && req.class !== "session") return false;
  const wentOn = (await deps.addressedFor(item.message_id, item.version_id, tx)).find(
    a => a.deviceId === req.sender_device_id,
  )?.sessionId;
  if (!wentOn) return false;
  if ((await deps.activeSessionId(requester, req.sender_device_id, tx)) !== wentOn) return false;
  if (!(await deps.answers.mayResetSession(requester, req.sender_device_id, input.nowMs, tx)))
    return false;
  await deps.retireSession(requester, req.sender_device_id, tx);
  await deps.answers.recordReset(requester, req.sender_device_id, input.nowIso, tx);
  return true;
}

async function declineDeposit(
  tx: Tx,
  req: DepositRequest,
  requester: string,
  item: RetryItem,
  word: DeclineReason,
  input: { nowIso: string },
  deps: AnswerRetryDepositDeps,
): Promise<void> {
  if (await deps.answers.answered(item.message_id, item.version_id, req.sender_device_id, tx))
    return;
  await deps.queue.declineToContact(tx, req.conversation_id, word, {
    message_id: item.message_id,
    version_id: item.version_id,
    requester_device_id: req.sender_device_id,
    requester_user_id: requester,
  });
  await deps.answers.record(depositAnswerRecord(req, requester, item, "decline"), input.nowIso, tx);
}

function depositAnswerRecord(
  req: DepositRequest,
  requester: string,
  item: RetryItem,
  kind: "resend" | "decline",
) {
  return {
    messageId: item.message_id,
    versionId: item.version_id,
    requesterDeviceId: req.sender_device_id,
    requesterUserId: requester,
    requestId: req.request_id,
    kind,
  };
}
