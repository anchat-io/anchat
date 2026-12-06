/**
 * SyncEngine apply handlers — conversations slice.
 *
 * Event coverage (server-emitted): conversation.created / .updated / .deleted /
 * .owner-changed, a member's privacy exception and Ghost Trail exemption.
 *
 * Every conversation event here is a GROUP's (or a room's). A direct chat has no server row:
 * its lifecycle is the delivery plane's (dm.request / accept /
 * close). Mutes, chat pins, folders, filings and backgrounds are account records:
 * the server sends no event for them, and their tables are laid by recordProjections.ts.
 *
 * Required wake-payload contract:
 *
 *   conversation.created / .updated:
 *     Full conversations row — conversation_id, conversation_type,
 *     name, description, avatar_url, avatar_encryption_key, public_avatar_cid,
 *     is_public, slug, join_allowed_tiers, status, created_by, created_at,
 *     updated_at, last_message_at, deleted_at, server_seq, last_seq,
 *     server_timestamp
 *
 *   conversation.deleted:
 *     conversation_id, deleted_at, server_seq
 */

import { armConversationWipe, armRemovalWithRooms } from "@/data/repositories/conversationWipes";
import {
  endExceptionsOfDeletedConversation,
  endExceptionsOfLeftMember,
} from "@/data/repositories/ConversationPrivacyExceptionRepository";
import type { ConversationRepository } from "@/data/repositories/ConversationRepository";
import type { GroupDepartureOwedRepository } from "@/data/repositories/GroupDepartureOwedRepository";
import type { ConversationPrivacyExceptionRepository } from "@/data/repositories/ConversationPrivacyExceptionRepository";
import type {
  ConversationParticipantRepository,
  GroupRoomRepository,
} from "@/data/repositories/ParticipantRoomRepositories";
import type { UserRepository } from "@/data/repositories/UserRepositories";
import type { BlockRepository } from "@/data/repositories/BlockRepository";
import type { IOutboxRepository } from "@/data/repositories/OutboxRepository";
import type { ApplyHandler, SyncEngine } from "@/infrastructure/sync/SyncEngine";
import { toParticipantRow } from "./groupsRooms";
import { canonicalSeq, conversationAxisSeq } from "./_seq";
import { releaseUnsentFilesOfConversation } from "@/core/use-cases/attachments/attachmentClaim";

export interface ConversationApplyDeps {
  conversationRepo: ConversationRepository;
  /** An owner who left with a transfer: see GroupsRoomsApplyDeps.departureOwed. */
  departureOwed: Pick<GroupDepartureOwedRepository, "owe">;
  // Per-conversation Ghost Trail / Voice Mask exceptions.
  privacyExceptionRepo: ConversationPrivacyExceptionRepository;
  participantRepo: ConversationParticipantRepository;
  // Cascade-delete a deleted group's child rooms.
  roomRepo: GroupRoomRepository;
  userRepo: UserRepository;
  // Cascade delete group_blocks rows when a conversation is
  // hard-deleted so the Blocked Groups screen doesn't show orphaned rows.
  blockRepo: BlockRepository;
  selfUserId: () => string | null;
  outboxRepo: IOutboxRepository;
  // The creator's own `conversation.created` is the moment the server
  // makes the creator a reader of the new conversation. Same two intents, same
  // meaning, same implementations as GroupsRoomsApplyDeps (one source in the
  // CompositionRoot): see `applyConversationUpserted`.
  enqueueKeyReconcile: (conversationId: string) => void;
  noteConversationAuthorized: (conversationId: string) => void;
}

export const applyConversationUpserted =
  (deps: ConversationApplyDeps): ApplyHandler =>
  async (data, tx, event) => {
    const self = deps.selfUserId();
    // GROUP local-delete tombstone guard (the "deleted group reappears" bug).
    // A GROUP with deleted_at set locally is an OWNER GLOBAL delete — permanent, for
    // everyone (applyConversationDeleted markDeletedLocal, and the owner delete use
    // case). Members who merely LEAVE use left_at, NOT deleted_at, and a re-invite
    // revives them via the PARTICIPANT axis (participants.added clears left_at) — never
    // by clearing this row's deleted_at. So guarding deleted_at here can NEVER block a
    // legitimate re-invite; it is inherently re-invite-safe.
    //
    // Why not a server_seq comparison (the naive "seq-aware" guard): the resurrection
    // events are GENUINELY NEWER (higher canonical seq) than the tombstone — a PUBLIC
    // group keeps receiving discovery conversation.updated events, and markDeletedLocal
    // does not bump server_seq — so a seq gate would let every one of them through and
    // upsertFromSync would clear the local deleted_at (the incoming active-group payload
    // carries deleted_at=null) → the group reappears on every reconnect. The local
    // tombstone is the authority: skip ANY create/update that would REVIVE a
    // locally-tombstoned GROUP. An event that itself carries deleted_at (a delete echo)
    // does NOT revive, so it falls through harmlessly. If the server still lists the
    // group active (the write-side divergence), the membership reconcile converges it
    // by re-sending the owner delete; this apply-side guard stops the reappearance in
    // the meantime and permanently for stale replays.
    if (data.conversation_type === "GROUP" && data.deleted_at == null) {
      const localConv = await deps.conversationRepo.findById(data.conversation_id as string, tx);
      if (localConv && (localConv.deleted_at != null || localConv.status === "DELETED")) {
        return; // locally tombstoned GROUP — do not resurrect from a plain create/update
      }
    }
    // conversation.created is now MULTI-TOPIC: conversation-create-group fans it
    // to each member's user/<uid>/feed via PublishWakeManyWithData, and
    // participant-add fans it to a newly-added member's /feed (C7 #2). Each feed
    // carries an INDEPENDENT NextSeq, so event.seq on a feed delivery is the
    // small feed-topic counter, NOT the conversation row's home seq. The server
    // bakes the canonical conversation-topic seq into the payload as
    // data.server_seq, so canonicalSeq yields one comparable axis regardless of
    // carrier — without this, a feed-delivered conversation.created would write a
    // tiny feed seq into the conversation row and poison upsertFromSync's
    // monotonic LWW guard (the same cross-topic contamination class as
    // participants, findings #6/#14). Both conversation.created AND
    // conversation.updated are MULTI-topic (conversation/<id> + every member's
    // user/<uid>/feed) and BOTH stamp data.server_seq = the conversation-topic
    // seq, so canonicalSeq reads the canonical conv-topic seq on every carrier.
    // The event.seq fallback only applies to genuinely single-home / pre-stamp
    // events. Correct either way.
    await deps.conversationRepo.upsertFromSync(
      { ...data, server_seq: canonicalSeq(data, event) } as any,
      tx,
    );
    // A create may embed a `participants` array so a member's device gets the
    // participant rows in one event — without them the conversation has no
    // participant row, and the chat list (INNER JOIN conversation_participants)
    // misses it entirely.
    const participants = (data.participants as Record<string, unknown>[]) ?? null;
    if (Array.isArray(participants)) {
      // A participant row's LWW axis is the CONVERSATION topic — every later
      // mutation (`participant.removed-self` on decline/leave, `.accepted`,
      // re-add) carries the conversation-topic seq in its data.server_seq and
      // markLeftLocal / upsertFromSync guard on `newSeq > row.server_seq`. So an
      // embedded participant MUST be stamped with the conversation's canonical
      // seq, NEVER the delivery-topic event.seq.
      //
      // participant-add's fan embeds a per-entry server_seq; but
      // conversation-create-group embeds the array
      // with NO per-entry seq. For those, toParticipantRow's canonicalSeq(p,event)
      // would fall back to event.seq = the FEED / summary delivery-topic counter
      // (an unrelated, typically far-larger number). That poisons the row's axis:
      // a later decline (`participant.removed-self`, small conv-topic seq) then
      // fails the `newSeq > row.server_seq` guard and silently no-ops — the exact
      // "I declined/blocked a group invite on one device but it stays on my other
      // device" bug. Derive the conv-topic seq from the
      // top-level data.server_seq (== canonicalSeq(data, event)) for any entry
      // lacking its own, so every participant row stays on one comparable axis.
      const convSeq = canonicalSeq(data, event);
      for (const p of participants) {
        const stamped = p.server_seq != null ? p : { ...p, server_seq: convSeq };
        await deps.participantRepo.upsertFromSync(toParticipantRow(stamped, event), tx);
      }
    }
    // No profile travels with a handshake event any more:
    // each participant row above made a stub `users` row, and ProfileSync pulls
    // the profile once a key is granted. The recipient's request card draws a
    // placeholder (users.profile_state) until then.
    // The creator's own `conversation.created`, WRITTEN (every early return
    // above is a copy that wrote nothing).
    //
    // Creating a conversation takes the creator into it at once, while
    // `conversation.create-group` is still in the outbox, so
    // the screen asks for the conversation's subscription, history and sender
    // keys of a server that has no such conversation yet. Each answer is right
    // ("not a participant", `authorized: false`) and each has an expiry date:
    // the create commits a moment later (3.3 s on a device), nothing asked
    // again, and the new chat stayed on its skeleton. Record what must be asked
    // again once this commits — the history latch releases on
    // `messages_changed`, a subscription or pull the server refused is taken
    // again by the engine, the sender keys are fetched by the reconcile the
    // queue drains on settle (the same three as `applyRoomCreated`).
    //
    // `conversation.updated` is the same handler and asks for nothing: a rename
    // is not a grant. Only the creator's: every other member opens the
    // conversation after this copy reached them, and a reconcile per member per
    // group is a cost a large group should not pay.
    if (event.type !== "conversation.created") return;
    if (!self || data.created_by !== self) return;
    const conversationId = data.conversation_id as string;
    tx.emit(`messages_changed:${conversationId}`);
    deps.noteConversationAuthorized(conversationId);
    deps.enqueueKeyReconcile(conversationId);
  };

export const applyConversationDeleted =
  (deps: ConversationApplyDeps): ApplyHandler =>
  async (data, tx, event) => {
    const conversationId = data.conversation_id as string;
    const deleterId = (data.user_id as string) ?? "";
    const deletedAt = (data.deleted_at as string) ?? new Date().toISOString();
    // Only a group's delete reaches this handler (a direct chat has no server
    // row): an owner's delete is global, a member's own delete of a group they are in
    // is their leave.
    //
    // Pass `tx`: a create+delete coalesced on this topic in one batch means the
    // create's INSERT is still uncommitted on the write handle. Reading off the
    // separate read connection would miss it. Read-your-own-write needs the txn.
    const conv = await deps.conversationRepo.findById(conversationId, tx);
    // A GROUP conversation.deleted is ALWAYS a global owner-delete: members and
    // admins now leave via participant.remove → participant.removed, never
    // conversation.delete. So do NOT gate on created_by === deleterId — that
    // check only existed to tell an owner-delete apart from a member self-leave
    // back when both used conversation.delete, and it stranded members in a
    // deleted group whenever their local owner view lagged the deleter's (e.g.
    // right after an ownership transfer).
    const isGroupDelete = conv?.conversation_type === "GROUP";
    // Superseded-scar guard, and ONLY that. A GROUP delete is applied unconditionally,
    // except for the one narrow case — a delete that is NOT the
    // terminal event of the conversation's own topic.
    //
    // A genuine owner delete flips the row to DELETED and the server accepts no
    // further writes to conversation/<id>, so a real delete is always the last
    // event there (a live one is stamped tip === seq by SyncEngine). An
    // earlier reconcile wrote a conversation.deleted INTO a live group's log,
    // with hundreds of events above it — on the group's own topic that delete is
    // non-terminal, and this skips it.
    //
    // That test is only meaningful on the conversation's own topic, which is the
    // only carrier that knows its tip. On ANY OTHER carrier — a member's
    // user/<uid>/feed — the delete is applied.
    // This is the whole fix: the delete sets left_at for every member, so from
    // that moment the server refuses them on conversation/<id> and the feed copy
    // is the ONLY one they will ever receive. Gating it (the original
    // guard) is what left every member holding a group the owner had deleted.
    //
    // Trade-off, accepted deliberately: that
    // scar was also fanned to feeds, so a FRESH full catch-up (reinstall /
    // Logout&Forget) could replay the feed copy and tombstone a still-live group
    // (support). It is bounded — only a from-zero catch-up, not a normal
    // foreground — and prune-events-log clears the scar in time. The
    // alternative, keeping a seq comparison on the feed, is the machinery that
    // did not work in the field and is being removed for it.
    if (isGroupDelete && event && event.topic === `conversation/${conversationId}`) {
      const tip = event.topic_tip_seq;
      if (tip != null && (event.seq < tip || event.topic_has_more === true)) {
        return; // superseded scar on the authoritative topic
      }
    }
    if (isGroupDelete) {
      await deps.conversationRepo.markDeletedLocal(conversationId, deletedAt, tx);
      // Every member's privacy exceptions end with the conversation.
      await endExceptionsOfDeletedConversation(tx, conversationId);
      // A deleted conversation is erased from this device.
      const wipeSelf = deps.selfUserId();
      if (wipeSelf) {
        await armConversationWipe(tx, {
          conversationId,
          userId: wipeSelf,
          reason: "deleted",
          markSelfLeft: true,
        });
      }
      // Cascade-clean any group_blocks row pointing at this
      // conversation so a Blocked Groups screen doesn't keep an orphaned
      // "Unknown Group" entry.
      await deps.blockRepo.deleteForConversation(conversationId, tx);
      // Cascade to child ROOMS. A room is its own CHANNEL conversation
      // (group_rooms.conversation_id). Tombstone each room's conversation (so a
      // member sitting in a room chat is navigated out — useConversation filters
      // deleted_at) and drop the group_rooms row (removes it from the room list).
      // Mirrors the server's atomic cascade; driven by the GROUP's
      // conversation.deleted (fanned to every member feed), so every device
      // cleans its rooms without a per-room event.
      // Read in THIS transaction: a room committed in the same catch-up batch
      // is not on the read connection yet, and would be left behind.
      const rooms = await tx.getAll<{ room_id: string; conversation_id: string }>(
        `SELECT room_id, conversation_id FROM group_rooms WHERE parent_group_id = ?`,
        [conversationId],
      );
      for (const room of rooms) {
        await deps.conversationRepo.markDeletedLocal(room.conversation_id, deletedAt, tx);
        await endExceptionsOfDeletedConversation(tx, room.conversation_id);
        // Armed before its group_rooms row goes: that row is how it is found.
        if (wipeSelf) {
          await armConversationWipe(tx, {
            conversationId: room.conversation_id,
            userId: wipeSelf,
            reason: "deleted",
            markSelfLeft: true,
          });
        }
        await deps.roomRepo.deleteLocal(room.room_id, conversationId, tx);
      }
    } else if (deleterId) {
      const self = deps.selfUserId();
      // Seq-guarded where the seq is comparable (conversationAxisSeq), so a
      // replay cannot close a membership a re-invite has since reopened. A
      // copy with no comparable seq (a user feed's) closes as before but arms
      // no erase: it cannot show it is not that replay.
      const seq = conversationAxisSeq(data, event, conversationId);
      await deps.participantRepo.markLeftLocal(conversationId, deleterId, deletedAt, tx, seq);
      await endExceptionsOfLeftMember(tx, conversationId, deleterId);
      if (self && deleterId === self) {
        await armRemovalWithRooms(tx, {
          conversationId,
          userId: self,
          reason: "removed",
          appliedSeq: seq,
        });
      }
    } else {
      // Legacy event without user_id and conv lookup returned null — global
      // delete is the safe fallback so a dangling row can't drift forever.
      await deps.conversationRepo.markDeletedLocal(conversationId, deletedAt, tx);
      await deps.blockRepo.deleteForConversation(conversationId, tx);
      const self = deps.selfUserId();
      if (self) {
        await armConversationWipe(tx, {
          conversationId,
          userId: self,
          reason: "deleted",
          markSelfLeft: true,
        });
      }
    }
    // Cascade: nuke pending/inflight/failed outbox rows for this conversation
    // so the flusher stops retrying ops the server will reject with
    // "not a participant of this conversation". Scoped to currentUserId by
    // the repo. The conversation.delete op itself is excluded by op-name.
    // A file message of it still on its way ends unsent: what its upload job claimed is released
    // first, and a job that may have a claim in the air is kept to end itself.
    await releaseUnsentFilesOfConversation(conversationId, tx, deps.outboxRepo);
    await deps.outboxRepo.deleteByConversationId(conversationId, tx);
  };

// Ownership transferred to a new owner and the OLD owner LEFT (this is
// the owner-leaves-without-deleting flow). Mirror the server's atomic commit:
// move created_by to the successor, make the successor OWNER, and mark the old
// owner as left. On the old owner's OTHER devices this drops the group from their
// list; on everyone else's it just swaps the owner.
export const applyConversationOwnerChanged =
  (deps: ConversationApplyDeps): ApplyHandler =>
  async (data, tx, event) => {
    const conversationId = data.conversation_id as string;
    const newOwnerId = data.new_owner_user_id as string;
    const oldOwnerId = (data.old_owner_user_id as string) ?? "";
    if (!conversationId || !newOwnerId) return;
    const ms = data.server_timestamp;
    const leftAt =
      typeof ms === "number" || (typeof ms === "string" && ms !== "")
        ? new Date(Number(ms)).toISOString()
        : new Date().toISOString();
    // Seq-guarded on the conversation axis (conversationAxisSeq): the server
    // stamps the conversation topic's seq on every copy, the feed copy
    // included — the only one the old owner's devices can read once out — so
    // a replay cannot close a membership a re-invite has since reopened, and
    // the erase arms on the server's applied word. A copy logged before that
    // stamp has no comparable seq: it closes as before and arms nothing.
    const seq = conversationAxisSeq(data, event, conversationId);
    // The owner moves under the same seq: after A→B and B→C, a copy
    // of A→B delivered late by the other topic is older than the owner this
    // device holds, and leaves created_by — what every screen asks for "is
    // this the owner" — on C.
    await deps.conversationRepo.updateOwnerLocal(conversationId, newOwnerId, seq, tx);
    // The roles move under the same seq: the successor's is
    // recorded at it, so an older event — an admission snapshot, a re-fanned
    // create — cannot make them a member again.
    await deps.participantRepo.updateRoleFromSync(
      conversationId,
      newOwnerId,
      "OWNER",
      seq,
      true,
      tx,
    );
    const self = deps.selfUserId();
    if (oldOwnerId) {
      // Demote the old owner to MEMBER *before* marking them left, so a stale
      // OWNER role can't resurface if they re-join later (mirrors the server).
      // The seq is left for markLeftLocal to record, which must still find it
      // newer than the row's.
      await deps.participantRepo.updateRoleFromSync(
        conversationId,
        oldOwnerId,
        "MEMBER",
        seq,
        false,
        tx,
      );
      await deps.participantRepo.markLeftLocal(conversationId, oldOwnerId, leftAt, tx, seq);
      await endExceptionsOfLeftMember(tx, conversationId, oldOwnerId);
      // The old owner left the group with the transfer.
      if (self && oldOwnerId === self) {
        await armRemovalWithRooms(tx, {
          conversationId,
          userId: self,
          reason: "removed",
          appliedSeq: seq,
        });
      } else if (self) {
        // The old owner left: owed as any departure (drainGroupDepartures).
        // Stamped when THIS device learned it, as the removal path stamps it:
        // the fallback counts from there, not from a catch-up's past.
        await deps.departureOwed.owe(
          conversationId,
          oldOwnerId,
          self,
          new Date().toISOString(),
          tx,
        );
      }
    }
  };

/**
 * An exception this user granted, or revoked, on another device.
 *
 * Arrives on `user/<uid>/feed` only — the other participant never learns an
 * exception exists, which is the whole point of keeping it off the conversation
 * topic. The repository deletes rather than storing 0/0, so a revoke and a
 * grant are the same event shape and there is no separate "cleared" handler.
 */
/**
 * A member lifted, or took back, Ghost Trail for this conversation.
 *
 * The peer-facing half, and the only half that rides `conversation/<id>`. The
 * mention picker and the member list filter on the VIEWER's device against a
 * global flag, so without this they could never honour an exception — the
 * granter's own record lands on their private feed and is invisible here.
 *
 * Voice Mask never arrives on this topic: it changes only what the granter's
 * device records, so telling anyone else would disclose something that changes
 * nothing for them.
 */
export const applyParticipantGhostTrailExemptChanged =
  (deps: ConversationApplyDeps): ApplyHandler =>
  async (data, tx, event) => {
    await deps.participantRepo.setGhostTrailExemptFromSync(
      data.conversation_id as string,
      data.user_id as string,
      Number(data.ghost_trail_exempt ?? 0) === 1,
      tx,
      canonicalSeq(data, event),
    );
  };

export const applyConversationPrivacyExceptionSet =
  (deps: ConversationApplyDeps): ApplyHandler =>
  async (data, tx) => {
    // The membership the exception belongs to: the server
    // writes it with every exception. Absent, it is not "membership 0" — the
    // event is not one this build can apply.
    if (typeof data.member_seq !== "number") {
      throw new Error("conversation.privacy-exception-set without member_seq");
    }
    await deps.privacyExceptionRepo.upsertFromSync(
      {
        conversation_id: data.conversation_id as string,
        user_id: data.user_id as string,
        ghost_trail_exempt: (data.ghost_trail_exempt as number | undefined) ?? 0,
        voice_mask_exempt: (data.voice_mask_exempt as number | undefined) ?? 0,
        wallet_cloak_exempt: (data.wallet_cloak_exempt as number | undefined) ?? 0,
        updated_at: data.updated_at as string,
        server_seq: (data.server_seq as number | undefined) ?? null,
        member_seq: data.member_seq,
      },
      tx,
    );
  };

export function registerConversationApplyHandlers(
  engine: SyncEngine,
  deps: ConversationApplyDeps,
): void {
  // upsertFromSync is idempotent on (conversation_id) + LWW on server_seq —
  // safe to route both .created and .updated through the same handler.
  engine.registerHandler("conversation.created", applyConversationUpserted(deps));
  engine.registerHandler("conversation.updated", applyConversationUpserted(deps));
  engine.registerHandler("conversation.deleted", applyConversationDeleted(deps));
  engine.registerHandler("conversation.owner-changed", applyConversationOwnerChanged(deps));
  engine.registerHandler(
    "conversation.privacy-exception-set",
    applyConversationPrivacyExceptionSet(deps),
  );
  engine.registerHandler(
    "participant.ghost-trail-exempt-changed",
    applyParticipantGhostTrailExemptChanged(deps),
  );
}
