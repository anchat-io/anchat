/**
 * A CONTACT'S WALLET ADDRESSES, ASKED OF THE CONTACT.
 *
 * `user-wallets` answered "the paid friends' published addresses" from a DM
 * relation the server no longer holds. The addresses are now the owner's to
 * give: a device asks a contact with `dm.control wallets.want`; the contact's
 * device answers `wallets { addresses }` with exactly what it is willing to
 * show THIS contact — the chains its tier opens (`canUseWalletChain`, the rule
 * tierPerks shows: Free has the Solana wallet, Premium / VIP / an NFT holder
 * every network), nothing while Wallet Cloak is on unless the contact is exempt (`contact.exempt.wallet_cloak`, its own record) — and the
 * asking device keeps the answer as the contact's rows of `wallets`, which the
 * send picker reads (`useFriendWallets`).
 *
 * An empty answer is an answer: it replaces what was held. "Hidden" and "has
 * none" are the same bytes on purpose — what a cloaked account shows is
 * indistinguishable from an account with no wallet. But "answered: nothing" and
 * "never answered" are two facts (`wallet_asks.answered_ms`, migration 0258):
 * they decide whom to ask; the picker lists only friends with an address on the
 * send's chain, and says by name when there is none.
 *
 * Asked once, then told: a contact that answered this device is
 * not asked again; its owner's device announces what changes (`announceWallets`,
 * on its tier, its settings and its addresses), and an unanswered one is asked
 * at most once in `WALLET_ASK_WINDOW_MS`. That holds only while the contact is
 * there to announce: an account that is gone never does, so a held answer is
 * offered to a send only while a door from the contact is open
 * (`recipientStanding.ts`).
 *
 * The Wallet Cloak exception of a contact is the account's own record now: the server refuses the DM exception it used to store, so the grant
 * goes to `contact.exempt` (and the local exception row the settings screens
 * read), and the contact is answered at once with what it may now see.
 */
import type { Tx } from "@/infrastructure/db";
import { queuePrivacyExempt } from "@/core/use-cases/dm/contactSignals";
import { contactStanding } from "@/core/use-cases/dm/contactStanding";
import type { OutboxOpInput } from "@/infrastructure/sync/types";
import { logger } from "@/infrastructure/logger";
import { readOwnAddressRows } from "@/core/use-cases/wallets/ownAddresses";
import { getUserTier } from "@/features/subscription/tier";
import { testTierOf } from "@/features/subscription/tierWithin";
import { parseRosterBlob } from "@/data/crypto/v2/rosterWire";
import type { OwnRosterRepository } from "@/data/repositories/OwnRosterRepository";
import { canUseWalletChain, type WalletChain } from "@/features/subscription/gates";
import type { Subscription, Tier } from "@/features/subscription/types";
import type { ConversationPrivacyExceptionRepository } from "@/data/repositories/ConversationPrivacyExceptionRepository";
import type { OpenedControlFields } from "@/infrastructure/delivery/interfaces";
import type { AccountRecords } from "@/infrastructure/records/AccountRecordSync";
import {
  DM_CONTROL_OP,
  blockedByRecord,
  newEventId,
  readContact,
  type ContactBody,
  type DoorKeeper,
} from "@/infrastructure/delivery/doorKeeper";

/** The chains an address may be shown for (the send flow's). */
export const WALLET_CHAINS: ReadonlySet<string> = new Set(["SOL", "ETH", "BTC"]);
/** An address is a public key or an account string: bounded, printable. */
const ADDRESS = /^[A-Za-z0-9:]{20,128}$/;

export const WALLETS_CHANGED = "wallets_changed";

/** What this account would show, read in the answering transaction. */
export interface OwnWalletFacts {
  /** The account's tier (its granting lines and its NFT), which decides the chains shown. */
  tier(tx: Tx): Promise<Tier>;
  /**
   * Whether THIS device answers for the account: its primary, the one device
   * that also announces. Every device of the account
   * receives a want; a lagging sibling answering from stale rows put an empty
   * answer last, and the asker, which never asks again, kept it for good.
   */
  answersForAccount(tx: Tx): Promise<boolean>;
}

export interface ContactWalletsDeps {
  records: Pick<AccountRecords, "put">;
  outbox: { enqueue(tx: Tx, op: OutboxOpInput): Promise<{ outbox_id: string }> };
  doors: Pick<DoorKeeper, "listContacts">;
  selfUserId: string;
  own: OwnWalletFacts;
  now?: () => number;
}

/** What answering a contact needs: the tier, the settings and the addresses are read in `tx`. */
type AnswerDeps = Pick<ContactWalletsDeps, "outbox" | "selfUserId" | "now"> & {
  own: Pick<OwnWalletFacts, "tier">;
};

function queueControl(
  tx: Tx,
  deps: Pick<ContactWalletsDeps, "outbox">,
  peerUserId: string,
  type: "wallets.want" | "wallets",
  body: Record<string, unknown>,
) {
  const eventId = newEventId();
  return deps.outbox.enqueue(tx, {
    op: DM_CONTROL_OP,
    idempotency_key: eventId,
    payload: { type, peer_user_id: peerUserId, event_id: eventId, own_copy: false, body },
  });
}

/**
 * How long a contact that has not answered is left before it is asked again.
 *
 * A want is durable once deposited: it waits in the contact's mailbox (kept 30
 * days, `mailbox-prune`) until the contact's phone pulls it, and the answer comes
 * then. Asking again before that adds one more sealed deposit to every device of
 * the contact and no answer, so a pull (the user asking) cannot make it sooner.
 * Once a day bounds what a lost want costs (a door closed under it, a device that
 * never served) at one deposit per contact per day, whoever asks.
 */
export const WALLET_ASK_WINDOW_MS = 24 * 60 * 60 * 1000;

/** What one ask did, per contact: asked, already answered here, or asked within the window. */
export interface WalletAskOutcome {
  asked: number;
  /** Answered this device already; the contact announces a change itself (`announceWallets`). */
  held: number;
  /** Asked within `WALLET_ASK_WINDOW_MS` and not answered yet. */
  recent: number;
}

/**
 * Ask the active contacts that owe this device an answer: never one that has
 * answered it (its owner's device tells every contact what changes, so asking
 * again only costs a deposit), and an unanswered one at most once a window.
 */
export async function askContactsForWallets(
  deps: Pick<ContactWalletsDeps, "outbox" | "doors"> & {
    db: { runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> };
    now?: () => number;
  },
): Promise<WalletAskOutcome> {
  const now = deps.now?.() ?? Date.now();
  return deps.db.runInTransaction(async tx => {
    const out: WalletAskOutcome = { asked: 0, held: 0, recent: 0 };
    for (const { peerUserId, contact } of await deps.doors.listContacts(["active"], tx)) {
      const row = await tx.get<{
        conversation_id: string;
        asked_ms: number | null;
        answered_ms: number | null;
      }>(`SELECT conversation_id, asked_ms, answered_ms FROM wallet_asks WHERE peer_user_id = ?`, [
        peerUserId,
      ]);
      // A row of another conversation id is about an earlier relation: it says nothing.
      const ours = row !== null && row.conversation_id === contact.conversation_id;
      // MUTATION: an answered contact asked again — every pull is a deposit per contact (note 2).
      if (ours && row.answered_ms !== null) {
        out.held++;
        continue;
      }
      // MUTATION: no window — each mount and pull asks every unanswered contact again.
      if (ours && row.asked_ms !== null && now - row.asked_ms < WALLET_ASK_WINDOW_MS) {
        out.recent++;
        continue;
      }
      await queueControl(tx, deps, peerUserId, "wallets.want", {});
      await tx.execute(
        `INSERT INTO wallet_asks (peer_user_id, conversation_id, asked_ms, answered_ms)
         VALUES (?, ?, ?, NULL)
         ON CONFLICT(peer_user_id) DO UPDATE SET
           answered_ms = CASE WHEN wallet_asks.conversation_id = excluded.conversation_id
                              THEN wallet_asks.answered_ms ELSE NULL END,
           conversation_id = excluded.conversation_id,
           asked_ms = excluded.asked_ms`,
        [peerUserId, contact.conversation_id, now],
      );
      out.asked++;
    }
    return out;
  });
}

/**
 * This account's addresses, one per chain: its own rows of `wallets`, which the
 * wallet writes from what it derives from the seed (`recordOwnAddresses`, the
 * one writer, on every device — note 21).
 */
async function ownAddresses(tx: Tx, selfUserId: string): Promise<Record<string, string>> {
  const rows = await readOwnAddressRows(tx, selfUserId);
  const out: Record<string, string> = {};
  for (const [chain, address] of Object.entries(rows)) {
    if (address && WALLET_CHAINS.has(chain)) out[chain] = address;
  }
  return out;
}

/**
 * Whether this account's own rows were ever recorded on this device (`recordOwnAddresses`
 * always writes the Solana row). Not recorded is a fact apart from "shows nothing": before the
 * wallet first derives, an answer would tell every contact an EMPTY list, then the real one.
 * Nothing is answered or announced until they are; the record's
 * `wallets_changed` announces them.
 */
async function ownRowsRecorded(tx: Tx, selfUserId: string): Promise<boolean> {
  return (
    (await tx.get<{ one: number }>(
      `SELECT 1 AS one FROM wallets WHERE user_id = ? AND chain_type = 'SOL' AND deleted_at IS NULL`,
      [selfUserId],
    )) !== null
  );
}

/** Why an answer shows what it shows: the said reason of an empty one, for the log. */
type ShownWhy = "shown" | "cloaked" | "none-held";

/** The wallet chain of a `wallets.chain_type` (Ethereum and Base share the ETH address). */
const CHAIN_OF: Record<string, WalletChain> = { SOL: "solana", ETH: "ethereum", BTC: "bitcoin" };

/**
 * What this account shows `contact`: the addresses of the chains its tier opens
 * (Free: Solana), or none while cloaked and the contact not exempt.
 */
async function shownTo(
  tx: Tx,
  deps: AnswerDeps,
  contact: ContactBody,
): Promise<{ addresses: Record<string, string>; why: ShownWhy }> {
  const cloak = await tx.get<{ wallet_cloak_enabled: number | null }>(
    `SELECT wallet_cloak_enabled FROM user_settings WHERE user_id = ?`,
    [deps.selfUserId],
  );
  if (Number(cloak?.wallet_cloak_enabled) === 1 && !contact.exempt.wallet_cloak)
    return { addresses: {}, why: "cloaked" };
  const tier = await deps.own.tier(tx);
  const addresses: Record<string, string> = {};
  // MUTATION: a Free account answers nothing (an empty picker) — or every chain.
  for (const [chain, address] of Object.entries(await ownAddresses(tx, deps.selfUserId))) {
    if (canUseWalletChain(tier, CHAIN_OF[chain])) addresses[chain] = address;
  }
  return { addresses, why: Object.keys(addresses).length > 0 ? "shown" : "none-held" };
}

/** The addresses as one string, its chains in one order: what was sent, compared. */
function addressesKey(addresses: Record<string, string>): string {
  const ordered: Record<string, string> = {};
  for (const chain of WALLET_CHAINS) if (addresses[chain]) ordered[chain] = addresses[chain];
  return JSON.stringify(ordered);
}

/** Queue `addresses` to `peerUserId` and remember it as what this device last told it. */
async function queueAnswer(
  tx: Tx,
  deps: AnswerDeps,
  peerUserId: string,
  contact: ContactBody,
  shown: { addresses: Record<string, string>; why: ShownWhy },
): Promise<void> {
  // The answer's order: above every answer this device sent the
  // contact, and the clock when that is higher, so a primary that takes over
  // (its own table empty) still orders after the one it replaced. The receiver
  // keeps the highest and drops any other: a replay, or one overtaken on the way.
  const nowMs = deps.now?.() ?? Date.now();
  const last = await tx.get<{ version: number }>(
    `SELECT version FROM wallet_answers_sent WHERE peer_user_id = ?`,
    [peerUserId],
  );
  const version = Math.max(nowMs, (last?.version ?? 0) + 1);
  await queueControl(tx, deps, peerUserId, "wallets", { addresses: shown.addresses, version });
  await tx.execute(
    `INSERT INTO wallet_answers_sent (peer_user_id, conversation_id, addresses, sent_ms, version)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(peer_user_id) DO UPDATE SET
       conversation_id = excluded.conversation_id,
       addresses = excluded.addresses,
       sent_ms = excluded.sent_ms,
       version = excluded.version`,
    [peerUserId, contact.conversation_id, addressesKey(shown.addresses), nowMs, version],
  );
  logger.info("wallets.answer_queued", {
    chains: Object.keys(shown.addresses).length,
    why: shown.why,
  });
}

/**
 * THE LEDGER IS THIS DEVICE'S TERM AS PRIMARY. `wallet_answers_sent` says
 * what THIS device told each contact, and only the primary answers and announces. While another
 * device of the account is primary it answers for the account, and this device sees none of it:
 * A sends X, B (primary) sends Y, the role comes back to A, and A's ledger still says X — so
 * "unchanged" told the contact nothing and it kept Y. Forgotten in the transaction that records
 * this device BECOMING the primary (any move of the role to it, signed by any device), so its
 * first pass tells every contact what the account shows it now. The answer's version needs no
 * row: the clock orders it, as it orders any primary that takes over (`queueAnswer`).
 * MUTATION: not forgotten — the contact keeps what the other primary last told it.
 */
export async function forgetWalletAnswersSent(tx: Tx): Promise<void> {
  await tx.execute(`DELETE FROM wallet_answers_sent`);
}

/** Queue the answer `peerUserId` is owed now, inside `tx`. */
export async function answerWallets(
  tx: Tx,
  deps: AnswerDeps,
  peerUserId: string,
): Promise<boolean> {
  const contact = await readContact(tx, peerUserId);
  if (!contact || contact.state !== "active" || (await blockedByRecord(tx, peerUserId)))
    return false;
  // Not recorded yet: the record's announce answers it.
  if (!(await ownRowsRecorded(tx, deps.selfUserId))) return false;
  await queueAnswer(tx, deps, peerUserId, contact, await shownTo(tx, deps, contact));
  return true;
}

/**
 * Tell every active contact what this account now shows it, where that differs
 * from what this device last told it (tier, Wallet Cloak, an exemption, the
 * account's addresses). This is what lets an asker never ask a contact that has
 * answered: a change reaches it without a want. A contact told the same thing
 * already is told nothing. Blocked contacts are not told.
 */
export async function announceWallets(
  deps: AnswerDeps &
    Pick<ContactWalletsDeps, "doors"> & {
      db: { runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> };
    },
): Promise<{ told: number; unchanged: number }> {
  return deps.db.runInTransaction(async tx => {
    const out = { told: 0, unchanged: 0 };
    // The own rows not recorded yet (the first start of a device, the wallet still locked):
    // nothing to say yet, and an empty list would be a claim. The record announces.
    // MUTATION: announced anyway — every contact is told an empty list, then the real one.
    if (!(await ownRowsRecorded(tx, deps.selfUserId))) {
      logger.info("wallets.announce_waits_own_rows", {});
      return out;
    }
    for (const { peerUserId, contact } of await deps.doors.listContacts(["active"], tx)) {
      if (await blockedByRecord(tx, peerUserId)) continue;
      const shown = await shownTo(tx, deps, contact);
      const sent = await tx.get<{ conversation_id: string; addresses: string }>(
        `SELECT conversation_id, addresses FROM wallet_answers_sent WHERE peer_user_id = ?`,
        [peerUserId],
      );
      if (
        sent !== null &&
        sent.conversation_id === contact.conversation_id &&
        sent.addresses === addressesKey(shown.addresses)
      ) {
        out.unchanged++;
        continue;
      }
      await queueAnswer(tx, deps, peerUserId, contact, shown);
      out.told++;
    }
    return out;
  });
}

/** The `wallets.want` applier: a contact asks; the owner answers what it shows them. */
export async function applyWalletsWant(
  e: OpenedControlFields,
  tx: Tx,
  deps: ContactWalletsDeps,
): Promise<
  | "answered"
  | "bounded"
  | "not-the-answerer"
  | "not-a-contact"
  | "awaiting-accept"
  | "own-not-recorded"
> {
  const peer = e.sender.userId;
  if (peer === deps.selfUserId) return "not-a-contact";
  // MUTATION: every device answers — a lagging sibling's empty answer lands last.
  if (!(await deps.own.answersForAccount(tx))) return "not-the-answerer";
  const standing = await contactStanding(tx, deps.selfUserId, peer);
  if (standing.kind !== "active") return standing.kind;
  const contact = standing.contact;
  // Not recorded yet: unanswered, not answered empty; the record's announce tells the asker.
  if (!(await ownRowsRecorded(tx, deps.selfUserId))) return "own-not-recorded";
  const nowMs = deps.now?.() ?? Date.now();
  const shown = await shownTo(tx, deps, contact);
  // One answer per asking device per window, unless what is shown
  // changed. The window is the asker's own (it asks at most once in it), so a
  // device that keeps the rule is never bounded; one that floods is answered once.
  const lastForDevice = await tx.get<{ answered_ms: number }>(
    `SELECT answered_ms FROM wallet_wants_answered WHERE peer_user_id = ? AND peer_device_id = ?`,
    [peer, e.sender.deviceId],
  );
  const sent = await tx.get<{ conversation_id: string; addresses: string }>(
    `SELECT conversation_id, addresses FROM wallet_answers_sent WHERE peer_user_id = ?`,
    [peer],
  );
  const unchanged =
    sent !== null &&
    sent.conversation_id === contact.conversation_id &&
    sent.addresses === addressesKey(shown.addresses);
  // MUTATION: no bound — every want of a device is a sealed answer to every device of the asker.
  if (unchanged && lastForDevice && nowMs - lastForDevice.answered_ms < WALLET_ASK_WINDOW_MS) {
    return "bounded";
  }
  await queueAnswer(tx, deps, peer, contact, shown);
  await tx.execute(
    `INSERT INTO wallet_wants_answered (peer_user_id, peer_device_id, answered_ms)
     VALUES (?, ?, ?)
     ON CONFLICT(peer_user_id, peer_device_id) DO UPDATE SET answered_ms = excluded.answered_ms`,
    [peer, e.sender.deviceId, nowMs],
  );
  return "answered";
}

/** The order an answer carries (`queueAnswer`): a non-negative safe integer, or null. */
export function walletsAnswerVersion(fields: Record<string, unknown> | null): number | null {
  const v = fields?.version;
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
}

function parseAddresses(fields: Record<string, unknown> | null): Record<string, string> | null {
  const a = fields?.addresses;
  if (!a || typeof a !== "object" || Array.isArray(a)) return null;
  const out: Record<string, string> = {};
  for (const [chain, address] of Object.entries(a as Record<string, unknown>)) {
    if (!WALLET_CHAINS.has(chain) || typeof address !== "string" || !ADDRESS.test(address))
      return null;
    out[chain] = address;
  }
  return out;
}

/**
 * The `wallets` applier: a contact's answer replaces its rows of `wallets`
 * whole (an empty one removes them). Only from an active contact this account
 * has not blocked; from the party this account asked, it waits for the accept
 * (`awaiting-accept`, `contactStanding`).
 */
export async function applyWallets(
  e: OpenedControlFields,
  tx: Tx,
  deps: Pick<ContactWalletsDeps, "selfUserId">,
  fields: Record<string, unknown> | null,
): Promise<"stored" | "stale" | "not-a-contact" | "awaiting-accept" | "malformed" | "address-own"> {
  const peer = e.sender.userId;
  // The party this account asked, ahead of its own accept: it waits for it.
  const standing = await contactStanding(tx, deps.selfUserId, peer);
  if (standing.kind !== "active") return standing.kind;
  const contact = standing.contact;
  const addresses = parseAddresses(fields);
  const version = walletsAnswerVersion(fields);
  if (!addresses || version === null) return "malformed";
  const held = await tx.get<{ conversation_id: string; answer_version: number | null }>(
    `SELECT conversation_id, answer_version FROM wallet_asks WHERE peer_user_id = ?`,
    [peer],
  );
  // Only an answer newer than the one held is applied; an older one
  // (a replay, an answer overtaken on the way) never replaces it, an empty one included.
  // MUTATION: no order — an older empty answer that lands last wipes the addresses.
  if (
    held !== null &&
    held.conversation_id === contact.conversation_id &&
    held.answer_version !== null &&
    held.answer_version >= version
  ) {
    logger.info("wallets.answer_stale", {});
    return "stale";
  }
  // An answer naming THIS account's own Solana address is a claim the own derivation disproves:
  // refused by name, whole, and the answer held stays. An address another
  // contact's answer also names is kept for both, as each said it (local 0265 dropped the
  // unique index, which let the first claimant deny the other its row) — nothing
  // proves which, and a payment to an address reaches whoever holds it.
  // MUTATION: not checked — a contact draws this account's own address as its own.
  // MUTATION: refused when another contact holds it — one contact denies another its wallet.
  if (addresses.SOL !== undefined) {
    const holders = await tx.getAll<{ user_id: string }>(
      `SELECT user_id FROM wallets WHERE chain_type = 'SOL' AND wallet_address = ? AND user_id != ?`,
      [addresses.SOL, peer],
    );
    if (holders.some(h => h.user_id === deps.selfUserId)) {
      logger.warn("wallets.answer_address_own", {});
      return "address-own";
    }
    if (holders.length > 0) logger.warn("wallets.address_shared", { contacts: holders.length });
  }
  const atMs = e.depositedMin * 60_000;
  const at = new Date(atMs).toISOString();
  // The answer is a fact apart from the rows: "answered, shows you nothing" removes
  // every row, and must still not read as "never answered" (note 1).
  // MUTATION: not recorded — a friend who answered nothing shows as never asked.
  await tx.execute(
    `INSERT INTO wallet_asks (peer_user_id, conversation_id, asked_ms, answered_ms, answer_version)
     VALUES (?, ?, NULL, ?, ?)
     ON CONFLICT(peer_user_id) DO UPDATE SET
       asked_ms = CASE WHEN wallet_asks.conversation_id = excluded.conversation_id
                       THEN wallet_asks.asked_ms ELSE NULL END,
       conversation_id = excluded.conversation_id,
       answered_ms = excluded.answered_ms,
       answer_version = excluded.answer_version`,
    [peer, contact.conversation_id, atMs, version],
  );
  logger.info("wallets.answer_kept", { chains: Object.keys(addresses).length });
  await tx.execute(`DELETE FROM wallets WHERE user_id = ?`, [peer]);
  for (const [chain, address] of Object.entries(addresses)) {
    await tx.execute(
      `INSERT INTO wallets (wallet_id, user_id, chain_type, wallet_address, is_primary, verified_at, signature, created_at)
       VALUES (?, ?, ?, ?, 0, NULL, NULL, ?)`,
      [`${peer}:${chain}`, peer, chain, address, at],
    );
  }
  tx.emit(WALLETS_CHANGED, { userId: peer });
  return "stored";
}

/**
 * Grant or take back the Wallet Cloak exception of the DM `conversationId`: the contact record's `exempt.wallet_cloak` (LWW on its `set_at`), the
 * local exception row the settings screens read, and the answer the contact is
 * owed now — its addresses on a grant, none on a take-back.
 */
export async function setWalletCloakExempt(
  input: { conversationId: string; value: boolean },
  deps: Omit<ContactWalletsDeps, "own"> &
    AnswerDeps & {
      db: { runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> };
      privacyExceptions: Pick<ConversationPrivacyExceptionRepository, "writeOwnExempt">;
    },
): Promise<void> {
  const at = deps.now?.() ?? Date.now();
  await deps.db.runInTransaction(async tx => {
    const held = (
      await deps.doors.listContacts(["active", "requested_in", "requested_out"], tx)
    ).find(h => h.contact.conversation_id === input.conversationId);
    if (!held)
      throw new Error(`wallet-cloak-exempt: ${input.conversationId} is no relation held here`);
    const { peerUserId, contact } = held;
    const next: ContactBody = {
      ...contact,
      exempt: { ...contact.exempt, wallet_cloak: input.value, set_at: at },
    };
    await deps.records.put("contact", peerUserId, next, tx);
    // The contact's devices learn the exception as it now stands.
    await queuePrivacyExempt(tx, deps.outbox, peerUserId, next);
    await deps.privacyExceptions.writeOwnExempt(
      input.conversationId,
      deps.selfUserId,
      next.exempt,
      tx,
    );
    const answered = await answerWallets(tx, deps, peerUserId);
    logger.info("wallet_cloak.exempt_set", { value: input.value, answered });
  });
}

/**
 * This account's tier, from what the device holds: the highest granting
 * entitlement line (`access_until` NULL or ahead) and the NFT in its
 * preferences, combined by `getUserTier` (the one rule).
 */
export function localWalletFacts(
  selfUserId: string,
  self: { deviceId: string; ownRoster: Pick<OwnRosterRepository, "find"> },
  now: () => number = Date.now,
): OwnWalletFacts {
  return {
    ...localWalletTier(selfUserId, now),
    async answersForAccount(tx) {
      // In `tx`: inside a transaction the only way to the database is `tx`.
      const seen = await self.ownRoster.find(selfUserId, tx);
      if (!seen?.roster_blob || !seen.account_sig) return false;
      return (
        parseRosterBlob(seen.roster_blob, seen.account_sig, seen.cosig).primaryDeviceId ===
        self.deviceId
      );
    },
  };
}

/** The tier half of `localWalletFacts`: what a direct answer (an exemption's) needs. */
export function localWalletTier(
  selfUserId: string,
  now: () => number = Date.now,
): Pick<OwnWalletFacts, "tier"> {
  return {
    async tier(tx) {
      // Both sides through datetime(): the server writes `access_until` as SQLite's
      // "YYYY-MM-DD HH:MM:SS", and against an ISO "…T…Z" a line ending later TODAY
      // sorted as ended (' ' < 'T').
      // MUTATION: the ISO string compared as text — a line ending later today reads as ended.
      const line = await tx.get<{ tier: Tier }>(
        `SELECT tier FROM subscriptions
          WHERE user_id = ? AND (access_until IS NULL OR datetime(access_until) > datetime(?))
          ORDER BY CASE tier WHEN 'VIP' THEN 2 WHEN 'PREMIUM' THEN 1 ELSE 0 END DESC
          LIMIT 1`,
        [selfUserId, new Date(now()).toISOString()],
      );
      const user = await tx.get<{ preferences: string | null }>(
        `SELECT preferences FROM users WHERE user_id = ?`,
        [selfUserId],
      );
      // getUserTier reads only the line's tier. The account's test tier (devnet's
      // tier switch) decides above it while it holds.
      return getUserTier(
        { preferences: user?.preferences ?? undefined },
        line ? ({ tier: line.tier } as Subscription) : null,
        await testTierOf(tx, selfUserId, now()),
      );
    },
  };
}
