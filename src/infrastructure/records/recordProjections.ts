/**
 * The tables the screens read, laid from the account records.
 *
 * `conversation_mutes`, `conversation_pins`, `conversation_folders`,
 * `conversation_folder_items`, `conversation_backgrounds`, `user_blocks`, `call_blocks` and
 * `contacts` keep their shapes and their readers; they are PROJECTIONS now, and this module is
 * their only writer (and of `user_settings.calls_disabled_global`, the `calls-off` record's).
 * This account's own exception rows of a DM (`conversation_privacy_exceptions`, from
 * `contact.exempt`) are laid here too, through the writer the local change shares
 * (`writeOwnExempt`). It runs in the transaction that writes the record's cache row
 * (`AccountRecordSync`), so a record and what it shows land together or not at all.
 *
 * A record is the truth and its projection is derived from it alone, so laying the same
 * record twice changes nothing, and a record laid again after another device's version
 * replaced it (a merge, a whole listing) puts the projection where the record says.
 *
 * Kinds with no table (door pool, own doors, intro, call-grant key, directory secret) are
 * read from the cache by their owners and project nothing.
 *
 * Per-conversation kinds honour the erase: nothing is shown for a conversation
 * this device erased; the record itself stays, so a re-join shows the account's choice again
 * once it is laid.
 */

import { emitDoorsChanged, gainsOpenDoor } from "@/infrastructure/delivery/doorKeeper";
import type { Tx } from "@/infrastructure/db";
import { joinKeySeq } from "@/shared/requestKeys";
import type {
  ConvPinBody,
  ContactBody,
  BackgroundBody,
  BlockBody,
  CallBlockBody,
  CallsOffBody,
  FolderBody,
  FolderItemBody,
  GroupBlockBody,
  GroupExemptBody,
  GroupSeenBody,
  MuteBody,
  NoticesClosedBody,
  NoticesSeenBody,
  RequestsClosedBody,
} from "@/data/crypto/v2/accountRecord";
import { setAtMs } from "@/data/crypto/v2/accountRecord";
import type {
  AccountRecordRepository,
  CachedRecord,
} from "@/data/repositories/AccountRecordRepository";
import type {
  ConversationMuteRepository,
  ConversationPinRepository,
} from "@/data/repositories/ConversationMutePinRepositories";
import type { ConversationFolderRepository } from "@/data/repositories/ConversationFolderRepository";
import type { ConversationBackgroundRepository } from "@/data/repositories/ConversationBackgroundRepository";
import type { ConversationPrivacyExceptionRepository } from "@/data/repositories/ConversationPrivacyExceptionRepository";
import { isConversationClosed } from "@/data/repositories/conversationWipes";
import { layDmFromRecord } from "@/core/use-cases/dm/dmRelation";
import { OWN_HANDOVER_CHANGED } from "@/data/repositories/OwnHandoverRepository";
import { releaseContactWaits, releaseHeldOf } from "@/data/repositories/DepositWaitingRepository";
import { logger } from "@/infrastructure/logger";

/**
 * Where a record being projected comes from. `local`: this device's own act put it, and that
 * act lays what the record stands for beyond its table itself (a DM's conversation, with the
 * close's reason: `projectDm` / `eraseDm`). `laid`: another device decided it and this device
 * lays it (a whole listing, a fetched change, a merge after a lost compare-and-set, a record
 * the server no longer holds): nothing else here will, so the projection does.
 */
export type RecordOrigin = "local" | "laid";

export interface RecordProjectionDeps {
  records: Pick<AccountRecordRepository, "findByKindKey" | "listFilingsOf">;
  muteRepo: Pick<ConversationMuteRepository, "project" | "unproject">;
  pinRepo: Pick<ConversationPinRepository, "project" | "unproject">;
  folderRepo: Pick<
    ConversationFolderRepository,
    "projectFolder" | "unprojectFolder" | "projectItem" | "unprojectItem"
  >;
  backgroundRepo: Pick<ConversationBackgroundRepository, "project" | "unproject">;
  privacyExceptions: Pick<
    ConversationPrivacyExceptionRepository,
    "writeOwnExempt" | "deleteFromSync"
  >;
  /**
   * Silence every open door handed to `peerUserId`, in `tx` (`door.ring-flags`): run when another
   * device's call block is laid here, so a door this device raised from a view that
   * did not hold the block yet is silenced again, behind that raise.
   */
  silenceDoorsHandedTo(tx: Tx, peerUserId: string): Promise<void>;
  /**
   * Raise every open door handed to `peerUserId`, in `tx`, when it is an active contact
   * (`door.ring-flags`): run when another device's call UNBLOCK is laid over a block this device
   * held, so a door this device silenced under that block rings again (the mirror of N6).
   */
  raiseDoorsHandedTo(tx: Tx, peerUserId: string): Promise<void>;
  /**
   * Queue `mailbox.rings-off` with `off`, in `tx`: run when another device's `calls-off` laid here
   * changes what this device held, so a reassert this device sent from its older copy is followed,
   * in its own order, by the account's value.
   */
  queueRingsOff(tx: Tx, off: boolean): Promise<void>;
  /**
   * This device's id, for the lines a laid record writes (`dm.record_laid` names its
   * device and record). Null when the caller has not read it: said as null, never guessed.
   */
  deviceId?: string | null;
}

/** A record's state as a projection reads it: its body, or nothing (deleted, or gone). */
export interface ProjectedRecord {
  recordId: string;
  kind: CachedRecord["kind"];
  key: string;
  version: number;
  setAt: number;
  /** null: the record is a tombstone or no longer exists. */
  body: CachedRecord["body"] | null;
  /**
   * The body this device held for the record before this lay (null: none, or a tombstone).
   * Read for a `contact` alone, whose projection tells what the lay brought (a door from the
   * peer); absent reads as none held.
   */
  before?: CachedRecord["body"] | null;
}

export const projectedOf = (r: CachedRecord): ProjectedRecord => ({
  recordId: r.recordId,
  kind: r.kind,
  key: r.key,
  version: r.version,
  setAt: r.setAt,
  body: r.deleted ? null : r.body,
});

const isoOf = (setAt: number) => new Date(setAtMs(setAt)).toISOString();

/**
 * Payload-less announcements once per transaction: an act that puts many records (a reorder,
 * "apply my default to all", a whole listing) makes each screen re-read once, not once per
 * record (a reload storm). The transaction's own queue sends them after its commit.
 */
const announced = new WeakMap<Tx, Set<string>>();
function announceOnce(tx: Tx, topic: string): void {
  let topics = announced.get(tx);
  if (!topics) {
    topics = new Set();
    announced.set(tx, topics);
  }
  if (topics.has(topic)) return;
  topics.add(topic);
  tx.emit(topic);
}

/** Lay one record's projection for the account `selfUserId`. */
export async function projectRecord(
  rec: ProjectedRecord,
  selfUserId: string,
  deps: RecordProjectionDeps,
  tx: Tx,
  origin: RecordOrigin,
): Promise<void> {
  switch (rec.kind) {
    case "mute": {
      const body = rec.body as MuteBody | null;
      if (!body || (await isConversationClosed(tx, rec.key))) {
        await deps.muteRepo.unproject(rec.key, selfUserId, tx);
        return;
      }
      await deps.muteRepo.project(
        {
          mute_id: rec.recordId,
          conversation_id: rec.key,
          user_id: selfUserId,
          muted_until: body.muted_until,
          muted_at: isoOf(rec.setAt),
        },
        tx,
      );
      return;
    }
    case "conv-pin": {
      const body = rec.body as ConvPinBody | null;
      if (!body || !body.pinned || (await isConversationClosed(tx, rec.key))) {
        await deps.pinRepo.unproject(rec.key, selfUserId, tx);
        return;
      }
      await deps.pinRepo.project(
        {
          pin_id: rec.recordId,
          conversation_id: rec.key,
          user_id: selfUserId,
          // The pinned list sorts by this column: the pin's order is the moment it was made.
          pinned_at: new Date(body.order).toISOString(),
        },
        tx,
      );
      return;
    }
    case "folder": {
      const body = rec.body as FolderBody | null;
      announceOnce(tx, `conversation_folders_changed:${selfUserId}`);
      if (!body) {
        // The folder's filings leave its view with it (the repository removes them).
        await deps.folderRepo.unprojectFolder(rec.key, selfUserId, tx);
        return;
      }
      await deps.folderRepo.projectFolder(
        {
          folder_id: rec.key,
          user_id: selfUserId,
          name: body.name,
          sort_order: body.order,
          updated_at: isoOf(rec.setAt),
          server_seq: rec.version,
        },
        tx,
      );
      // Filings that arrived before their folder were held back (below): lay them now.
      for (const filing of await deps.records.listFilingsOf(rec.key, tx)) {
        await projectRecord(projectedOf(filing), selfUserId, deps, tx, origin);
      }
      return;
    }
    case "folder-item": {
      const body = rec.body as FolderItemBody | null;
      const folderId = body?.folder_id ?? null;
      // A conversation is shown in a folder only while that folder exists here: a filing
      // whose folder is deleted, or has not arrived, files it nowhere.
      const folder = folderId ? await deps.records.findByKindKey("folder", folderId, tx) : null;
      announceOnce(tx, `conversation_folders_changed:${selfUserId}`);
      if (
        !body ||
        !folderId ||
        !folder ||
        folder.deleted ||
        (await isConversationClosed(tx, rec.key))
      ) {
        await deps.folderRepo.unprojectItem(rec.key, selfUserId, tx);
        return;
      }
      await deps.folderRepo.projectItem(
        {
          conversation_id: rec.key,
          user_id: selfUserId,
          folder_id: folderId,
          folder_pinned: body.folder_pinned ? 1 : 0,
          updated_at: isoOf(rec.setAt),
          server_seq: rec.version,
        },
        tx,
      );
      return;
    }
    case "background": {
      const body = rec.body as BackgroundBody | null;
      if (!body || (await isConversationClosed(tx, rec.key))) {
        await deps.backgroundRepo.unproject(rec.key, selfUserId, tx);
        // "Apply my default to all" clears many at once; a screen showing the default
        // for every chat re-resolves on this.
        announceOnce(tx, `user_settings_changed:${selfUserId}`);
        return;
      }
      await deps.backgroundRepo.project(
        {
          conversation_id: rec.key,
          user_id: selfUserId,
          background_id: body.background_id,
          updated_at: isoOf(rec.setAt),
          server_seq: rec.version,
        },
        tx,
      );
      return;
    }
    case "block": {
      const body = rec.body as BlockBody | null;
      if (body?.blocked) {
        await tx.execute(
          `INSERT INTO user_blocks (blocker_user_id, blocked_user_id, blocked_at, server_seq)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(blocker_user_id, blocked_user_id) DO UPDATE SET
             blocked_at = excluded.blocked_at,
             server_seq = excluded.server_seq`,
          [selfUserId, rec.key, isoOf(rec.setAt), rec.version],
        );
        // What they deposited and this device has not judged yet goes with the block, on every
        // device of the account (this projection is the block's one writer, local or laid): its
        // held deposits are released, so the server deletes them with the next ack.
        // MUTATION: kept — a blocked contact's held deposits sit on the server for a month.
        const released = await releaseHeldOf(tx, rec.key, "unjudged", "blocked", Date.now());
        if (released > 0) logger.info("mailbox.held_released", { why: "blocked", count: released });
      } else {
        await tx.execute(
          `DELETE FROM user_blocks WHERE blocker_user_id = ? AND blocked_user_id = ?`,
          [selfUserId, rec.key],
        );
      }
      announceOnce(tx, `blocked_changed:${selfUserId}`);
      announceOnce(tx, `blocked_changed:${rec.key}`);
      return;
    }
    case "contact": {
      const body = rec.body as ContactBody | null;
      // This account's own exceptions of the DM ride the record (`exempt`); the row the
      // settings screens and the recorder read is laid from it here, the same writer the
      // local change uses, so the account's other devices hold what the record says. A
      // record that leaves, or moves to another conversation, takes the old row with it;
      // an erased conversation shows none (the wipe deleted it).
      const held = await tx.get<{ conversation_id: string }>(
        `SELECT conversation_id FROM contacts WHERE peer_user_id = ?`,
        [rec.key],
      );
      // A co-member has no DM: its `conversation_id` names none, so there is no
      // DM exception row to lay or take away, and a group's exceptions are `group-exempt`'s.
      const isDm = (id: string | undefined) => id !== undefined && !id.startsWith("co-member:");
      if (held && held.conversation_id !== body?.conversation_id && isDm(held.conversation_id)) {
        await deps.privacyExceptions.deleteFromSync(held.conversation_id, selfUserId, tx);
      }
      if (body && isDm(body.conversation_id)) {
        if (await isConversationClosed(tx, body.conversation_id)) {
          await deps.privacyExceptions.deleteFromSync(body.conversation_id, selfUserId, tx);
        } else {
          // MUTATION: the own exception row not laid — another device of this account
          // shows no exception in Settings and masks a voice note the account lifted it for.
          await deps.privacyExceptions.writeOwnExempt(
            body.conversation_id,
            selfUserId,
            body.exempt,
            tx,
          );
        }
      }
      if (!body) {
        await tx.execute(`DELETE FROM contacts WHERE peer_user_id = ?`, [rec.key]);
      } else {
        await tx.execute(
          `INSERT INTO contacts (peer_user_id, conversation_id, generation, state, updated_ms, via_groups)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(peer_user_id) DO UPDATE SET
             conversation_id = excluded.conversation_id,
             generation = excluded.generation,
             state = excluded.state,
             updated_ms = excluded.updated_ms,
             via_groups = excluded.via_groups`,
          [
            rec.key,
            body.conversation_id,
            body.generation,
            body.state,
            body.state_at,
            JSON.stringify(body.via_groups ?? []),
          ],
        );
        // The relation stands active, whoever decided it (this device's own accept, or a
        // sibling's laid here): what the peer sent ahead of the accept (`contact-pending`) is
        // due now, in this transaction. This projection is the one writer
        // of `contacts`, local or laid.
        // MUTATION: not released here — a relation a sibling accepted leaves the early `wallets`
        //   waiting for the ten-minute round.
        if (body.state === "active") await releaseContactWaits(tx, rec.key, Date.now());
      }
      // The DM conversation the chat list reads, for a record another device decided: a
      // device added to the account holds no own copy of the request or accept that drew it.
      // MUTATION: not laid — a new device holds every contact and shows no chat.
      if (body && origin === "laid") {
        await layDmFromRecord(tx, {
          selfUserId,
          peerUserId: rec.key,
          contact: body,
          trace: { recordId: rec.recordId, deviceId: deps.deviceId ?? null },
        });
        // A door from the peer this device did not hold open is stored now, by another device's
        // record: `DOORS_CHANGED`, as every stored door raises, so what waits on the peer here
        // (deposits held before this device knew them) is asked again at once. Only on a gain:
        // the same doors laid again (a merge, a state change) raise nothing. A local put raises
        // it in the act that stored the door.
        // MUTATION: not raised — the peer's first message waits out the ten-minute sweep on the
        //   account's other device.
        // MUTATION: raised on every lay — a record laid again for any change raises it again.
        const before = (rec.before ?? null) as ContactBody | null;
        const nowMin = Math.floor(Date.now() / 60_000);
        if (gainsOpenDoor(before?.doors_from_peer ?? [], body.doors_from_peer, nowMin)) {
          emitDoorsChanged(tx, rec.key);
        }
      }
      announceOnce(tx, CONTACTS_CHANGED);
      announceOnce(tx, `${CONTACTS_CHANGED}:${rec.key}`);
      return;
    }
    case "group-seen": {
      // The own participant row's two seen cursors. ADVANCE-ONLY, the rule every other
      // writer of these columns keeps (`advanceSeenCursors`): a record laid again after a
      // merge that went the other way round must never make a read mention unread. A
      // tombstone, an erased conversation, or a group whose membership link has not been
      // applied yet lays nothing: the record stays the truth, and the writer of the own row
      // (a group's membership applier, `projectDm`) calls `layConversationSeen` once it exists.
      const body = rec.body as GroupSeenBody | null;
      if (!body || (await isConversationClosed(tx, rec.key))) return;
      await layConversationSeen(tx, selfUserId, rec.key, body);
      return;
    }
    case "group-block": {
      // No erase guard on purpose: a block IS the account leaving, so the conversation is
      // closed by the time this is laid, and the block must still show in Settings and
      // still drop the invitation that names the group.
      const body = rec.body as GroupBlockBody | null;
      if (body?.blocked) {
        await tx.execute(
          `INSERT INTO group_blocks (user_id, conversation_id, blocked_at, server_seq, name)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(user_id, conversation_id) DO UPDATE SET
             blocked_at = excluded.blocked_at,
             server_seq = excluded.server_seq,
             name = COALESCE(excluded.name, group_blocks.name)`,
          [selfUserId, rec.key, isoOf(rec.setAt), rec.version, body.name ?? null],
        );
      } else {
        await tx.execute(`DELETE FROM group_blocks WHERE user_id = ? AND conversation_id = ?`, [
          selfUserId,
          rec.key,
        ]);
      }
      announceOnce(tx, `blocked_changed:${selfUserId}`);
      return;
    }
    case "group-exempt": {
      // The account's own exceptions of one group, laid whole from the record by the writer
      // the local change shares (a row with every flag off is no row: `write` deletes it).
      const body = rec.body as GroupExemptBody | null;
      if (!body || (await isConversationClosed(tx, rec.key))) {
        await deps.privacyExceptions.deleteFromSync(rec.key, selfUserId, tx);
        return;
      }
      await deps.privacyExceptions.writeOwnExempt(rec.key, selfUserId, body, tx);
      return;
    }
    case "call-block":
      await projectCallBlock(rec, selfUserId, deps, tx, origin);
      return;
    case "calls-off": {
      // The settings row the "Don't accept calls" switch reads. The server holds the flag on
      // the account's mailboxes (`mailbox.rings-off`), never in this row's server copy.
      const body = rec.body as CallsOffBody | null;
      const off = body?.off === true;
      const before = await tx.get<{ v: number | null }>(
        `SELECT calls_disabled_global AS v FROM user_settings WHERE user_id = ?`,
        [selfUserId],
      );
      await tx.execute(
        `INSERT INTO user_settings (user_id, calls_disabled_global, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET calls_disabled_global = excluded.calls_disabled_global`,
        [selfUserId, off ? 1 : 0, isoOf(rec.setAt)],
      );
      // Another device's toggle, laid over the value this device held: every mailbox is told
      // the account's value again, behind any reassert this device sent from its older copy
      // (one order key for `mailbox.rings-off`). The flag is unguarded on the server (the last
      // to land wins), so a stale reassert of ours that landed after the toggle stood until this
      // device served again. This device's own toggle queued it in its use case.
      // MUTATION: not queued — a stale reassert keeps the account's mailboxes on the old value.
      if (origin === "laid" && (before?.v ?? 0) !== (off ? 1 : 0)) {
        await deps.queueRingsOff(tx, off);
      }
      announceOnce(tx, `user_settings_changed:${selfUserId}`);
      return;
    }
    case "door-pool":
      // A device's own pool of contact doors: written by that device once it serves the
      // account (its mailbox registered first), so a sibling's pool laid here is the fact the
      // group log's hand-over to a new own device waits for (`GroupLogDuties.onOwnDeviceDoors`).
      if (origin === "laid" && rec.body) announceOnce(tx, OWN_DEVICE_DOORS_LAID);
      return;
    case "own-doors":
      // The account's own doors: one of the facts a device added to the account waits for
      // before its hand-over notice goes (`OwnHandoverRepository.facts`).
      if (origin === "laid" && rec.body) announceOnce(tx, OWN_HANDOVER_CHANGED);
      // An own copy waiting for an own door goes when one arrives — the primary's mint here, a
      // sibling's record laid on any other device (`DepositScheduler.doorsChanged(self)`).
      // MUTATION: not raised — a secondary's own copies wait for good after the primary mints.
      if (rec.body) emitDoorsChanged(tx, selfUserId);
      return;
    case "intro":
    case "directory-secret":
      return;
    case "group-keys":
      // The group log's `R`-derived publics: read where they are used (`groupKeys.ts`),
      // which listens for this to read them again.
      tx.emit(GROUP_KEYS_RECORD_CHANGED);
      return;
    case "notices-seen": {
      // The seen set the badge, the banners and the Notices page read (`notices_seen`): exactly
      // the record's marks, this projection its only writer. A record the server no longer holds
      // shows none. A device that holds no record shows what it held before the record existed
      // (a build from before it): `useNotices` folds that into the record once.
      const body = rec.body as NoticesSeenBody | null;
      await tx.execute(`DELETE FROM notices_seen WHERE user_id = ?`, [selfUserId]);
      for (const { key } of body?.seen ?? []) {
        await tx.execute(
          `INSERT INTO notices_seen (user_id, notice_key, seen_at) VALUES (?, ?, ?)`,
          [selfUserId, key, isoOf(rec.setAt)],
        );
      }
      announceOnce(tx, NOTICES_CHANGED);
      return;
    }
    case "notices-closed": {
      // The deleted and banner-closed sets the badge, the banners and the Notices page read
      // (`notices_deleted`, `notices_dismissed`): exactly the record's two lists, this
      // projection their only writer. A record the server no longer holds shows none; a device
      // that holds no record shows none (no rows from before the record, migration 0332).
      const body = rec.body as NoticesClosedBody | null;
      await tx.execute(`DELETE FROM notices_deleted WHERE user_id = ?`, [selfUserId]);
      for (const { key } of body?.deleted ?? []) {
        await tx.execute(
          `INSERT INTO notices_deleted (user_id, notice_key, deleted_at) VALUES (?, ?, ?)`,
          [selfUserId, key, isoOf(rec.setAt)],
        );
      }
      await tx.execute(`DELETE FROM notices_dismissed WHERE user_id = ?`, [selfUserId]);
      for (const { key } of body?.dismissed ?? []) {
        await tx.execute(
          `INSERT INTO notices_dismissed (user_id, notice_key, dismissed_at) VALUES (?, ?, ?)`,
          [selfUserId, key, isoOf(rec.setAt)],
        );
      }
      announceOnce(tx, NOTICES_CHANGED);
      return;
    }
    case "requests-closed": {
      // The received requests the Chats row was closed over (`requests_dismissed`):
      // the record's keys, as they stand, but for a key that does NOT name one request — an
      // invitation without its mark (`invite:<g>:unknown`) or a join request named by the person
      // alone (`join:<g>:<user>`) — which is laid only while such a request stands here (the
      // live-pending test `forgetEndedInvitationKeys` deletes by), so it cannot hide a later
      // request that takes the same key. A key that names its request (`direct:<c>`, an
      // invitation's `r<rev>` / `s<seq>`, a join's `s<seq>`) can never be the key of a later
      // one, so it is laid whatever this device holds yet: a sibling that lays the record before
      // the request's row arrives still holds the close, and its X still has the key
      // (a key dropped there drew a closed request again, and the X, finding the
      // record unchanged, put nothing).
      // MUTATION (a person-named key laid unconditionally): a second join request by the same
      //   person stays hidden. MUTATION (a request-named key filtered): a sibling that lays the
      //   record before the row draws the closed request again.
      const body = rec.body as RequestsClosedBody | null;
      await tx.execute(`DELETE FROM requests_dismissed WHERE user_id = ?`, [selfUserId]);
      const at = isoOf(rec.setAt);
      for (const key of body?.closed ?? []) {
        const [kind, conversationId, tail] = key.split(":");
        const namesNoRequest =
          (kind === "invite" && tail === "unknown") ||
          (kind === "join" && joinKeySeq(tail ?? "") === null);
        if (namesNoRequest) {
          // The pending row of the invitee (this account) or of the requester (`tail`).
          const pendingUser = kind === "invite" ? selfUserId : (tail ?? "");
          await tx.execute(
            `INSERT INTO requests_dismissed (user_id, request_key, dismissed_at)
             SELECT ?, ?, ?
              WHERE EXISTS (SELECT 1 FROM conversation_participants p
                              JOIN conversations c ON c.conversation_id = p.conversation_id
                             WHERE p.conversation_id = ? AND p.user_id = ?
                               AND p.acceptance_status = 'PENDING' AND p.left_at IS NULL
                               AND c.deleted_at IS NULL)`,
            [selfUserId, key, at, conversationId ?? "", pendingUser],
          );
          continue;
        }
        await tx.execute(
          `INSERT INTO requests_dismissed (user_id, request_key, dismissed_at) VALUES (?, ?, ?)`,
          [selfUserId, key, at],
        );
      }
      announceOnce(tx, REQUESTS_CLOSED_CHANGED);
      return;
    }
    case "profile-escrow-key":
      // The profile-root escrow key's publics: read, and verified, by the publish
      // that seals to it (`ProfileEscrow.sealFor`), at the moment it seals. Nothing to project.
      return;
  }
}

/**
 * A person's calls blocked: `call_blocks` is the record's projection, its only
 * writer. A block another device of the account made (`laid`) also ends the call this device is
 * rung for by that person: `CALL_BLOCK_LAID`, after the commit. This device's own block
 * ends it in the use case.
 */
async function projectCallBlock(
  rec: ProjectedRecord,
  selfUserId: string,
  deps: Pick<RecordProjectionDeps, "silenceDoorsHandedTo" | "raiseDoorsHandedTo">,
  tx: Tx,
  origin: RecordOrigin,
): Promise<void> {
  const body = rec.body as CallBlockBody | null;
  if (body) {
    await tx.execute(
      `INSERT INTO call_blocks (blocker_user_id, blocked_user_id, blocked_at)
       VALUES (?, ?, ?)
       ON CONFLICT(blocker_user_id, blocked_user_id) DO UPDATE SET blocked_at = excluded.blocked_at`,
      [selfUserId, rec.key, new Date(body.blocked_at).toISOString()],
    );
    if (origin === "laid") {
      // This device may have raised that person's doors before it knew of the block (a hand-over
      // from a stale view): silenced again here, queued behind that raise (one order key for every
      // ring flag), so the block always lands last. MUTATION: not silenced —
      // the stale raise stands, and the blocked person rings for the rest of the doors' week.
      await deps.silenceDoorsHandedTo(tx, rec.key);
      tx.emit(CALL_BLOCK_LAID, { userId: rec.key });
    }
  } else {
    const { rowsAffected } = await tx.execute(
      `DELETE FROM call_blocks WHERE blocker_user_id = ? AND blocked_user_id = ?`,
      [selfUserId, rec.key],
    );
    // Another device's unblock over a block this device held: the doors it silenced under that
    // block (a hand-over while the unblock had not reached it) ring again, behind the silence.
    // This device's own unblock raises them in its use case (its hand-over). A tombstone of a
    // block this device never held raises nothing: it silenced nothing for it, and every flag
    // spends the account's door-flag budget.
    // MUTATION: not raised — the person cannot ring through those doors for their week.
    if (origin === "laid" && rowsAffected > 0) await deps.raiseDoorsHandedTo(tx, rec.key);
  }
  announceOnce(tx, `call_blocked_changed:${selfUserId}`);
}

/**
 * Another device of the account call-blocked `{ userId }` (a command: its handler ends the call
 * that person rings this device with).
 */
export const CALL_BLOCK_LAID = "call_block_laid";

/**
 * Advance the own participant row's seen cursors to a `group-seen` record's (any conversation
 * that exists on devices only: a private group, its rooms, a DM). Also the call the
 * conversation's own-row writer makes when it lays the own row (the group's membership
 * applier, `projectDm`), so a cursor recorded before the row existed is not lost.
 *
 * It tells what a sibling's advance must tell, and only when a row moved: the open chat reads
 * its cursors on `participants_changed:<id>` and its reactions on `reactions_changed_conv:<id>`,
 * and the chat list recomputes both badges on `reactions_changed_global` alone.
 */
export async function layConversationSeen(
  tx: Tx,
  selfUserId: string,
  conversationId: string,
  body: GroupSeenBody,
): Promise<void> {
  let mentionMoved = false;
  let reactionMoved = false;
  if (body.mention_at) {
    const { rowsAffected } = await tx.execute(
      `UPDATE conversation_participants
          SET last_seen_mention_at = ?
        WHERE conversation_id = ? AND user_id = ?
          AND (last_seen_mention_at IS NULL OR last_seen_mention_at < ?)`,
      [body.mention_at, conversationId, selfUserId, body.mention_at],
    );
    mentionMoved = rowsAffected > 0;
  }
  if (body.reaction_at) {
    const { rowsAffected } = await tx.execute(
      `UPDATE conversation_participants
          SET last_seen_reaction_at = ?
        WHERE conversation_id = ? AND user_id = ?
          AND (last_seen_reaction_at IS NULL OR last_seen_reaction_at < ?)`,
      [body.reaction_at, conversationId, selfUserId, body.reaction_at],
    );
    reactionMoved = rowsAffected > 0;
  }
  if (!mentionMoved && !reactionMoved) return;
  tx.emit(`participants_changed:${conversationId}`);
  if (reactionMoved) tx.emit(`reactions_changed_conv:${conversationId}`);
  // MUTATION: not emitted — the list's badge stays until the list reads again for another reason.
  tx.emit("reactions_changed_global");
}

/** The account's `group-keys` record was laid (its own put, or a sibling's through the records). */
export const GROUP_KEYS_RECORD_CHANGED = "group_keys_record_changed";

/** Another own device's door pool was laid: it serves the account (the group log's hand-over). */
export const OWN_DEVICE_DOORS_LAID = "own_device_doors_laid";

/** The notices or their seen, dismissed or deleted sets changed (`useNotices` reads again). */
export const NOTICES_CHANGED = "notices_changed";
/** The requests row's closed set changed: `useMessageRequests` reads again on this topic. */
export const REQUESTS_CLOSED_CHANGED = "conversations_changed";

/** A contact record was laid (any peer); `${CONTACTS_CHANGED}:<peer>` names the peer. */
export const CONTACTS_CHANGED = "contacts_changed";
