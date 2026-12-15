/**
 * WHETHER A FRIEND'S HELD ADDRESS MAY RECEIVE A SEND.
 *
 * A friend's addresses are what its device answered once (`contactWallets.ts`), and a contact
 * that answered is never asked again: a change reaches this device only when the friend's
 * primary announces it. An account that is gone (vanished with its notice missed, forgotten,
 * its devices removed) never announces, so its last answer would be held, and offered, for
 * ever: a send to it can lose the funds.
 *
 * The answer is therefore offered only while the friend is shown to be there: this device
 * holds an OPEN door from the friend (a device of theirs handed it within its life), under the
 * relation the answer was given in, and the contact is active and not blocked. A door is
 * peer-authenticated, held locally and renewed by the friend's own devices, so the rule needs
 * no polling, no new server data and no clock of the answer's age. A friend who returns hands a
 * door on their next start and is offered again; nothing is erased.
 *
 * Before a send's step-up, the recipient is confirmed once more (`confirmSendRecipient`): the
 * standing read again, then one read through the friend's doors (`door.keys`, non-claiming; a
 * closed door is recorded and the next asked), so a
 * door that still looks open here but was closed (a forgotten device's) or answers a vanish is
 * judged before the funds move. Anything but a confirmation blocks the send.
 */
import type { DoorLiveness } from "@/infrastructure/delivery/contactLiveness";
import { logger } from "@/infrastructure/logger";
import {
  ContactRecordMalformedError,
  contactOfRecordBody,
  holdsOpenDoor,
  type RecordListReader,
} from "@/infrastructure/delivery/doorKeeper";

/**
 * The minute a held door's life is judged at: the local clock, as the door keeper judges it
 * (`DoorKeeper.holdsOpenDoorFrom`).
 */
export function doorClockMin(nowMs: number = Date.now()): number {
  return Math.floor(nowMs / 60_000);
}

/** `confirmed`: offered as a recipient; `unconfirmed`: its address is held, but not offered. */
export type RecipientStanding = "confirmed" | "unconfirmed";

/** What the standings are read from: the account records and `wallet_asks`. */
export type StandingReader = RecordListReader;

/** Rows per `IN (...)` read: under SQLite's bound-variable limit. */
const READ_CHUNK = 400;

/**
 * The standing of each of `peerIds` as a send recipient, read in `via` at `nowMin` (minutes).
 * Confirmed only when ALL hold: the contact record is active, the contact is not blocked, the
 * held answer was given in the contact's current relation, and a door from the friend is open.
 * Three batched reads, judged in memory: a picker re-read on every door burst stays cheap.
 */
export async function recipientStandings(
  via: StandingReader,
  peerIds: readonly string[],
  nowMin: number,
): Promise<Map<string, RecipientStanding>> {
  const out = new Map<string, RecipientStanding>();
  for (let i = 0; i < peerIds.length; i += READ_CHUNK) {
    const chunk = peerIds.slice(i, i + READ_CHUNK);
    const marks = chunk.map(() => "?").join(", ");
    // The newest epoch of a key wins while a re-key holds two; a tombstone is no record.
    const records = await via.getAll<{ kind: string; key: string; body: string; deleted: number }>(
      `SELECT kind, key, body, deleted FROM account_records_local
        WHERE kind IN ('contact', 'block') AND key IN (${marks})
        ORDER BY epoch DESC`,
      chunk,
    );
    const newest = new Map<string, { body: string; deleted: number }>();
    for (const r of records) {
      const id = `${r.kind}:${r.key}`;
      if (!newest.has(id)) newest.set(id, r);
    }
    const asks = new Map(
      (
        await via.getAll<{
          peer_user_id: string;
          conversation_id: string;
          answered_ms: number | null;
        }>(
          `SELECT peer_user_id, conversation_id, answered_ms FROM wallet_asks
            WHERE peer_user_id IN (${marks})`,
          chunk,
        )
      ).map(r => [r.peer_user_id, r]),
    );
    for (const peer of chunk) {
      try {
        out.set(
          peer,
          judgeStanding(
            peer,
            newest.get(`contact:${peer}`),
            newest.get(`block:${peer}`),
            asks.get(peer),
            nowMin,
          ),
        );
      } catch (err) {
        // One unreadable record (malformed) makes that friend unconfirmed, and never takes the
        // whole list down.
        // MUTATION: rethrown — one bad contact record empties the send picker.
        warnUnreadOnce(peer, err);
        out.set(peer, "unconfirmed");
      }
    }
  }
  return out;
}

/** Peers whose record was unreadable, warned about once per run of the app. */
const unreadWarned = new Set<string>();

function warnUnreadOnce(peer: string, err: unknown): void {
  if (unreadWarned.has(peer)) return;
  unreadWarned.add(peer);
  logger.warn("send.recipient_standing_unread", {
    error: err instanceof Error ? err.name : String(err),
  });
}

function opened(
  row: { body: string; deleted: number } | undefined,
  kind: "contact" | "block",
  key: string,
): unknown | null {
  if (!row || row.deleted === 1) return null;
  try {
    return JSON.parse(row.body) as unknown;
  } catch {
    throw new ContactRecordMalformedError(kind, key, "body is not JSON");
  }
}

function judgeStanding(
  peerUserId: string,
  contactRow: { body: string; deleted: number } | undefined,
  blockRow: { body: string; deleted: number } | undefined,
  ask: { conversation_id: string; answered_ms: number | null } | undefined,
  nowMin: number,
): RecipientStanding {
  const raw = opened(contactRow, "contact", peerUserId);
  const contact = raw === null ? null : contactOfRecordBody(peerUserId, raw);
  // MUTATION: any state — a closed relation's last answer is offered.
  if (!contact || contact.state !== "active") return "unconfirmed";
  // MUTATION: not checked — a blocked contact's last answer is offered (no announce reaches it).
  if ((opened(blockRow, "block", peerUserId) as { blocked?: unknown } | null)?.blocked === true) {
    return "unconfirmed";
  }
  // MUTATION: the conversation not compared — a re-formed relation offers the old one's address.
  if (!ask || ask.answered_ms === null || ask.conversation_id !== contact.conversation_id) {
    return "unconfirmed";
  }
  // MUTATION: the door not checked — a gone account's last answer is offered for ever.
  return holdsOpenDoor(contact, nowMin) ? "confirmed" : "unconfirmed";
}

/** A friend's held answer as a send would use it, read again at confirm time. */
export interface HeldRecipient {
  standing: RecipientStanding;
  /** The held addresses, keyed by chain_type (SOL, ETH, BTC). */
  addresses: Record<string, string>;
}

export type { DoorLiveness };

/**
 * The verdict on a friend recipient at confirm time:
 *   confirmed     the send may go
 *   changed       the held address on the chain is not the one picked (an announce landed)
 *   unreachable   no open door from the friend (none held, or the door answered closed)
 *   gone          the friend's door proved a vanish; the friend was erased
 *   unconfirmed   the door could not be read (network) or its proof did not verify
 */
export type RecipientVerdict = "confirmed" | "changed" | "unreachable" | "gone" | "unconfirmed";

export interface ConfirmRecipientDeps {
  /** The friend's standing and held addresses, read fresh (the write connection). */
  readHeld(peerUserId: string): Promise<HeldRecipient>;
  /** One non-claiming read through the friend's contact door (closed doors marked, next tried). */
  askDoor(peerUserId: string): Promise<DoorLiveness>;
}

/**
 * Confirm a friend recipient just before a send's step-up: standing and address read again,
 * one read through the friend's door, then read again. One door read per confirm, no retry
 * (closed doors met on the way are recorded and the next one asked). Only
 * `confirmed` lets the send go, and the verdict never throws.
 */
export async function confirmSendRecipient(
  input: { peerUserId: string; chain: string; address: string },
  deps: ConfirmRecipientDeps,
): Promise<RecipientVerdict> {
  const verdict = await judge(input, deps);
  if (verdict === "confirmed")
    logger.info("send.recipient_standing", { outcome: verdict, chain: input.chain });
  else logger.warn("send.recipient_unconfirmed", { code: verdict, chain: input.chain });
  return verdict;
}

async function judge(
  input: { peerUserId: string; chain: string; address: string },
  deps: ConfirmRecipientDeps,
): Promise<RecipientVerdict> {
  const before = await heldOrUnconfirmed(input, deps);
  if (before !== "confirmed") return before;
  let door: DoorLiveness;
  try {
    door = await deps.askDoor(input.peerUserId);
  } catch {
    // MUTATION: read as confirmed — a send goes while the friend's door could not be read.
    return "unconfirmed";
  }
  if (door === "vanished") return "gone";
  if (door === "unverifiable") return "unconfirmed";
  // `no-door`: every door asked answered closed (now recorded) or none is held; the read after
  // says so. `answered`: a door of the friend's opened; the read after sees an announce that
  // landed meanwhile.
  // MUTATION: not read again — an address changed by an announce during the ask is sent to.
  const after = await heldOrUnconfirmed(input, deps);
  if (after !== "confirmed") return after;
  return door === "answered" ? "confirmed" : "unreachable";
}

/** `held`, with a failed read (the database, a malformed record) as unconfirmed: never a hang. */
async function heldOrUnconfirmed(
  input: { peerUserId: string; chain: string; address: string },
  deps: ConfirmRecipientDeps,
): Promise<"confirmed" | "changed" | "unreachable" | "unconfirmed"> {
  try {
    return await held(input, deps);
  } catch {
    // MUTATION: rethrown — the sheet that awaits the confirm stays on its spinner.
    return "unconfirmed";
  }
}

async function held(
  input: { peerUserId: string; chain: string; address: string },
  deps: ConfirmRecipientDeps,
): Promise<"confirmed" | "changed" | "unreachable"> {
  const h = await deps.readHeld(input.peerUserId);
  if (h.standing !== "confirmed") return "unreachable";
  // MUTATION: not compared — an address replaced since the pick is sent to as picked.
  return h.addresses[input.chain] === input.address ? "confirmed" : "changed";
}
