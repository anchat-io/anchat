/**
 * This device's mail (migration 0113): pairwise envelopes
 * addressed to it alone, taken on every connect and on the `device-mail.new`
 * wake.
 *
 * TODAY ONE KIND: `session.confirm` — a responder's content-free ratchet
 * message carrying its confirmation proof. Opening it is what settles the session on
 * this side: the proof checks, and this device stops putting its handshake in
 * front of every message to that device. It goes through the one opener every
 * pairwise envelope goes through (`openDirectEnvelope`), and its session is
 * saved in the transaction that opened it.
 *
 * WHAT IS ACKNOWLEDGED. Mail that opened, and mail that never will — a session
 * that is gone, an envelope that does not authenticate — is acknowledged and
 * deleted on the server, each named in the log. Mail from a sending device
 * this device cannot judge YET (`initiator-unverified`, `-unlisted`) stays: a
 * roster refresh may list it, and the next fetch opens it then. Each such take
 * is said at info with its outcome and why (`device_mail.waiting`), and the
 * first fetch after a connect asks once more about a sender left unlisted
 * (`SenderTrustRefresher.recheck`): a mail that waits for
 * a verdict nothing asks about again would wait on the server for good.
 *
 * WHO OPENS A WAITING MAIL AGAIN. Both waiting reasons are facts about the sender (its
 * roster, its session), so a follow-up of one sender's trust opens that sender's mail only,
 * and fetches nothing when none of it waits. A connect and the wake open everything.
 */
import type { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { logger } from "@/infrastructure/logger";
import { historyDeviceId } from "@/data/crypto/v2/deviceInstallId";
import { fromBase64 } from "@/data/crypto/utils/encoding";
import { ENVELOPE_CONFIRM, envelopeKind } from "@/data/crypto/v2/directEnvelope";
import {
  isSessionConfirmPlaintext,
  SESSION_CONFIRM_KIND,
} from "@/core/use-cases/session/sessionConfirm";
import { isProfileMailKind, openMailPlaintext } from "@/infrastructure/profile/profileMail";
import type { HeldWrapKey } from "@/data/crypto/v2/secretStore";
import type { TxOptions } from "@/infrastructure/db";

type Infra = ReturnType<typeof getLocalFirstInfra>;

/** The wake `device-mail-send` publishes on the recipient's account topic. */
export const DEVICE_MAIL_WAKE = "device-mail.new";

const PAGE_LIMIT = 50;

/**
 * The drain's transactions, by name (`db.tx_held`, `db.lane_summary`): a background writer, never
 * the mailbox's or the sync's origin.
 */
export const DEVICE_MAIL_ORIGIN = "device-mail";
const DEVICE_MAIL_TX: TxOptions = { origin: DEVICE_MAIL_ORIGIN, logEveryHold: true };

/** Refusals that may heal on their own — kept for the next fetch. */
const WAITS = new Set(["initiator-unverified", "initiator-unlisted"]);

interface MailRow {
  mail_id: string;
  sender_user_id: string;
  sender_device_id: string;
  kind: string;
  envelope: string;
}

/** What a drain does for the connection that asked for it. */
export interface DrainOnConnect {
  /** Ask again about a sender whose mail waits "unlisted" (once per connection). */
  recheckSender: (userId: string) => void;
}

/** The senders whose mail waited this round, by why. */
interface Waits {
  unlisted: Set<string>;
  /** Every sender with a mail left waiting, whatever the reason. */
  any: Set<string>;
}

/** Which mail a round opens: all of it, or only these senders'. */
type MailScope = "all" | Set<string>;

const drains = new WeakMap<
  object,
  {
    rerun: boolean;
    running: Promise<void>;
    shouldContinue: () => boolean;
    /** A connect asked, and the round that serves it has not started yet. */
    onConnect: DrainOnConnect | null;
    /** What the next round opens: the union of what the calls meanwhile asked. */
    next: MailScope;
  }
>();

/**
 * Per stack (in memory only): the senders whose mail a round left waiting, once a whole round
 * has ended. Before that it is unknown, and a sender's follow-up fetches to find out.
 */
const waitingSenders = new WeakMap<object, Set<string>>();

function widen(a: MailScope, b: MailScope): MailScope {
  if (a === "all" || b === "all") return "all";
  return new Set([...a, ...b]);
}

/**
 * Single-flight per infra, like the owed drain: a call while one runs asks for one more round.
 * A call `onConnect` makes the next round, and only that one, ask again about the senders left
 * unlisted — once per connection, never on a timer.
 */
export function drainDeviceMail(
  infra: Infra,
  shouldContinue: () => boolean = () => true,
  opts: { onConnect?: DrainOnConnect; sender?: string } = {},
): Promise<void> {
  const scope: MailScope = opts.sender === undefined ? "all" : new Set([opts.sender]);
  const inFlight = drains.get(infra);
  if (inFlight) {
    inFlight.rerun = true;
    inFlight.next = widen(inFlight.next, scope);
    if (opts.onConnect) inFlight.onConnect = opts.onConnect;
    const before = inFlight.shouldContinue;
    inFlight.shouldContinue = () => before() && shouldContinue();
    return inFlight.running;
  }
  const state = {
    rerun: false,
    running: Promise.resolve(),
    shouldContinue,
    onConnect: opts.onConnect ?? null,
    next: scope,
  };
  state.running = (async () => {
    try {
      do {
        state.rerun = false;
        const onConnect = state.onConnect;
        state.onConnect = null;
        const round = state.next;
        state.next = new Set();
        await drainOnce(infra, () => state.shouldContinue(), onConnect, round);
      } while (state.rerun && state.shouldContinue());
    } finally {
      drains.delete(infra);
    }
  })();
  drains.set(infra, state);
  return state.running;
}

async function drainOnce(
  infra: Infra,
  shouldContinue: () => boolean,
  onConnect: DrainOnConnect | null,
  scope: MailScope,
): Promise<void> {
  const known = waitingSenders.get(infra);
  if (scope !== "all") {
    // A sender's follow-up when none of its mail waits: nothing to fetch. Unknown before the
    // first whole round: fetched, to find out.
    // MUTATION: the whole drain — every follow-up of any sender reopens every waiting mail.
    if (known) scope = new Set([...scope].filter(sender => known.has(sender)));
    if (scope.size === 0) return;
  }
  const deviceId = await historyDeviceId(infra.devicePrekeySecretRepo);
  // Not provisioned: no session was ever made with this device.
  if (!deviceId) return;
  const waits: Waits = { unlisted: new Set(), any: new Set() };
  const whole = await pullPages(infra, deviceId, shouldContinue, waits, scope);
  if (scope === "all") {
    // A whole round names every sender still waiting; one cut short names none for sure.
    if (whole) waitingSenders.set(infra, waits.any);
    else waitingSenders.delete(infra);
  } else if (known) {
    if (whole) {
      for (const sender of scope) known.delete(sender);
      for (const sender of waits.any) known.add(sender);
    } else {
      // Cut short: what still waits is not known for sure, so every follow-up fetches again.
      // MUTATION: the sender forgotten anyway — its mail waits for the next connect.
      waitingSenders.delete(infra);
    }
  }
  // After the pages, once: a sender this process judged "unlisted" gets one fresh roster
  // refresh per connection, so a device its account listed since is heard.
  // The refresh's follow-up takes the waiting mail again; it asks nothing more by itself.
  if (onConnect && shouldContinue()) {
    for (const userId of waits.unlisted) onConnect.recheckSender(userId);
  }
}

/** True when the pages ended on their own (not cut short by `shouldContinue` or a key). */
async function pullPages(
  infra: Infra,
  deviceId: string,
  shouldContinue: () => boolean,
  waits: Waits,
  scope: MailScope,
): Promise<boolean> {
  for (;;) {
    if (!shouldContinue()) return false;
    const page = await infra.rpc.invoke<
      { device_id: string; limit: number },
      { mail?: MailRow[]; has_more?: boolean }
    >("device-mail.fetch", { device_id: deviceId, limit: PAGE_LIMIT });
    const mail = page.mail ?? [];
    if (mail.length === 0) return true;
    if (!shouldContinue()) return false;

    // The wrap key read once for the page, before its first transaction, and wiped after it:
    // every envelope of the page opens and saves its session with it.
    // MUTATION: read per mail — each take waits on the Keychain inside its transaction.
    // A key that cannot be read takes nothing of the page, as each take's own read would not
    // have: said once, and the next fetch asks again.
    const taken: string[] = [];
    let read = false;
    try {
      await infra.holdWrapKey(async held => {
        read = true;
        for (const row of mail) {
          if (!shouldContinue()) break;
          // Another sender's mail, in a round for one sender: left as it is, still waiting.
          if (scope !== "all" && !scope.has(row.sender_user_id)) {
            waits.any.add(row.sender_user_id);
            continue;
          }
          if (await takeOne(infra, row, deviceId, waits, held)) taken.push(row.mail_id);
          // Left on the server, whatever the reason: its sender's follow-up may still open it.
          else waits.any.add(row.sender_user_id);
        }
      });
    } catch (err) {
      if (read) throw err;
      logger.warn("device_mail.key_unreadable", { error: message(err) });
      return false;
    }
    if (taken.length > 0) {
      await infra.rpc.invoke("device-mail.ack", { device_id: deviceId, mail_ids: taken });
    }
    // A page of mail that all waits would be fetched again unchanged: the
    // next round is the next connect, or the roster refresh that heals it.
    // Whole only when the server said there is no more: a page left all waiting with more
    // behind it hides senders this round never saw.
    if (!page.has_more) return shouldContinue();
    if (taken.length === 0) return false;
  }
}

/** Open one envelope; true when it is done with (taken, or never to be). */
async function takeOne(
  infra: Infra,
  row: MailRow,
  selfDeviceId: string,
  waits: Waits,
  held: HeldWrapKey,
): Promise<boolean> {
  if (isProfileMailKind(row.kind))
    return takeProfileMail(infra, row, row.kind, selfDeviceId, waits, held);
  if (row.kind !== SESSION_CONFIRM_KIND) {
    // The server takes only the kinds it knows; one this build does not is a
    // newer sender's. Not ours to open, and it would come back forever.
    logger.warn("device_mail.unknown_kind", { mailId: row.mail_id, kind: row.kind });
    return true;
  }
  let envelope: Uint8Array;
  try {
    envelope = fromBase64(row.envelope);
    // A confirm is a CONFIRM envelope and nothing else: a
    // handshake mailed here would be answered outside every guard a
    // conversation gives, spending a one-time prekey; a plain ratchet
    // message would step a chain for content nobody shows.
    if (envelopeKind(envelope) !== ENVELOPE_CONFIRM) {
      logger.warn("device_mail.not_a_confirm", { mailId: row.mail_id, kind: envelope[0] });
      return true;
    }
  } catch (err) {
    logger.warn("device_mail.unreadable", { mailId: row.mail_id, error: message(err) });
    return true;
  }

  // ONE MAIL'S FAILURE IS ITS OWN. A throw here (a row that will not open, a
  // judgement that failed) is logged by name and leaves that one mail for the
  // next fetch; the rest of the page is still taken and acknowledged.
  let raise: (() => Promise<void>) | null = null;
  let outcome = "";
  try {
    await infra.db.runInTransaction(async tx => {
      const opened = await infra.directCrypto.openEnvelopeRaw({
        envelope,
        senderUserId: row.sender_user_id,
        nowMs: Date.now(),
        tx,
        held,
      });
      if (!opened.ok) {
        if (opened.recover) await opened.recover(tx);
        outcome = opened.reason;
        if (WAITS.has(opened.reason)) {
          sayWaiting(row, row.kind, opened.reason, opened.detail, waits);
        } else {
          logger.warn("device_mail.confirm_refused", {
            mailId: row.mail_id,
            senderDeviceId: row.sender_device_id,
            reason: opened.reason,
            detail: opened.detail ?? null,
          });
        }
        return;
      }
      if (!opened.confirmed) {
        // It opened, but no session of ours was waiting for its proof: nothing
        // to settle, so nothing is saved — the chain is not stepped for a
        // message whose content is shown nowhere.
        outcome = "confirm-not-owed";
        logger.warn("device_mail.confirm_not_owed", {
          mailId: row.mail_id,
          senderDeviceId: row.sender_device_id,
        });
        return;
      }
      if (!isSessionConfirmPlaintext(opened.plaintext, opened.suite)) {
        // A confirm carries the confirm label and nothing else. Anything else
        // is not one, whatever proof rode with it: nothing is committed, and
        // the initiator goes on carrying until a real reply.
        outcome = "not-a-confirm";
        logger.warn("device_mail.not_a_confirm_plaintext", { mailId: row.mail_id });
        return;
      }
      raise = await opened.commit(tx);
      outcome = "opened";
    }, DEVICE_MAIL_TX);
  } catch (err) {
    logger.warn("device_mail.take_failed", { mailId: row.mail_id, error: message(err) });
    return false;
  }
  // After the commit, and still this mail's own: a failed raise is named, and
  // the mail — whose session step committed — is still taken, so the rest of
  // the page goes on (the rollback guard's load check catches an anchor left behind).
  if (raise) {
    try {
      await (raise as () => Promise<void>)();
    } catch (err) {
      logger.warn("device_mail.anchor_raise_failed", { mailId: row.mail_id, error: message(err) });
    }
  }
  logger.info("device_mail.taken", { mailId: row.mail_id, outcome });
  return !WAITS.has(outcome);
}

/**
 * A profile grant, want or key bundle. Unlike a confirm it
 * is an ordinary pairwise message — a ratchet envelope, or a handshake when no
 * session with the sender exists yet — and it opens through the same opener, in
 * the same transaction as everything it changes: the session it stepped, the key
 * it stores. What the session PROVES (`senderDeviceId`) is the identity the
 * grant is judged against, never what the payload says.
 *
 * The server only mails an account a sender may reach (`AckIfNoKeyAccess`), and a
 * mail that cannot be judged yet (the sender's roster is behind) stays for the
 * next fetch, as a confirm's does.
 */
async function takeProfileMail(
  infra: Infra,
  row: MailRow,
  kind: Parameters<typeof openMailPlaintext>[0],
  /** Resolved before the take's transaction: inside it only `tx` reaches the database. */
  selfDeviceId: string,
  waits: Waits,
  /** The page's wrap key, read before this transaction. */
  held: HeldWrapKey,
): Promise<boolean> {
  let envelope: Uint8Array;
  try {
    envelope = fromBase64(row.envelope);
    // A profile mail is any pairwise message: a handshake where no session
    // exists yet, a ratchet message, or — the responder's FIRST message back on
    // a session the other device opened — a confirm envelope, the confirmation proof in
    // front of the ratchet message. The opener reads all three. Refusing the
    // third dropped the grant that answers a want for good (a want arrived as a handshake, its grant came back as a confirm, and the
    // request card stayed on "Waiting for their profile"). `envelopeKind`
    // throws on any other first byte: that mail is unreadable, below.
    envelopeKind(envelope);
  } catch (err) {
    logger.warn("device_mail.unreadable", { mailId: row.mail_id, error: message(err) });
    return true;
  }

  let raise: (() => Promise<void>) | null = null;
  let after: (() => void) | null = null;
  let outcome = "";
  try {
    await infra.db.runInTransaction(async tx => {
      const opened = await infra.directCrypto.openEnvelopeRaw({
        envelope,
        senderUserId: row.sender_user_id,
        nowMs: Date.now(),
        tx,
        held,
      });
      if (!opened.ok) {
        if (opened.recover) await opened.recover(tx);
        outcome = opened.reason;
        if (WAITS.has(opened.reason)) {
          sayWaiting(row, kind, opened.reason, opened.detail, waits);
        } else {
          logger.warn("device_mail.profile_refused", {
            mailId: row.mail_id,
            senderDeviceId: row.sender_device_id,
            kind,
            reason: opened.reason,
            detail: opened.detail ?? null,
          });
        }
        return;
      }
      let bytes: Uint8Array;
      try {
        bytes = openMailPlaintext(kind, opened.plaintext, opened.suite);
      } catch {
        // Opened, but sealed as something else: nothing is committed.
        outcome = "not-this-kind";
        logger.warn("device_mail.profile_wrong_label", { mailId: row.mail_id, kind });
        return;
      }
      raise = await opened.commit(tx);
      const handled = await infra.profileDistribution.receive({
        kind,
        bytes,
        // The identity the pairwise session proved, never the payload's claim.
        session: { userId: row.sender_user_id, deviceId: opened.senderDeviceId },
        selfDeviceId,
        tx,
      });
      after = handled.after;
      outcome = "opened";
    }, DEVICE_MAIL_TX);
  } catch (err) {
    logger.warn("device_mail.take_failed", { mailId: row.mail_id, kind, error: message(err) });
    return false;
  }
  if (raise) {
    try {
      await (raise as () => Promise<void>)();
    } catch (err) {
      logger.warn("device_mail.anchor_raise_failed", { mailId: row.mail_id, error: message(err) });
    }
  }
  if (after) (after as () => void)();
  logger.info("device_mail.taken", { mailId: row.mail_id, kind, outcome });
  return !WAITS.has(outcome);
}

/**
 * A mail kept for a verdict this device cannot give yet, said with the fact that decides it:
 * `not in roster vN` (a roster was read and the sending device is not in it) is a different
 * thing from `no verified roster` (none is held), and the two were one line, or none (two mails waited on the server for good and the log said nothing about why).
 * Ids and the judge's words only — never key material.
 */
function sayWaiting(
  row: MailRow,
  kind: string,
  outcome: string,
  detail: string | undefined,
  waits: Waits,
): void {
  if (outcome === "initiator-unlisted") waits.unlisted.add(row.sender_user_id);
  waits.any.add(row.sender_user_id);
  logger.info("device_mail.waiting", {
    mailId: row.mail_id,
    kind,
    senderDeviceId: row.sender_device_id,
    outcome,
    detail: detail ?? null,
  });
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
