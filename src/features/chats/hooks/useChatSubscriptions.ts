/**
 * useChatSubscriptions
 * WebSocket subscriptions for conversation events (block/delete)
 * Subscribes to conversation channel for immediate detection of:
 * - conversation.deleted - conversation was deleted
 * - conversation.blocked - other user blocked you
 * - participant.removed - you were removed from group
 */

import { seqDomainOf } from "@/presentation/hooks/messageWindow";
import { logger } from "@/infrastructure/logger";
import { useEffect, useRef } from "react";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";

interface UseChatSubscriptionsOptions {
  conversationId: string | undefined;
  userId: string | undefined;
  /**
   * For DM screens: the OTHER participant's user_id. The block handler uses
   * this to verify it was specifically this person who blocked the current
   * user (not just any block event for the current user — which fires every
   * time the current user blocks somebody else). Omit for group chats.
   */
  otherUserId?: string;
  /**
   * For GROUP screens with rooms: the currently-open room's OWN conversation_id
   * (null = the parent/General channel). A room is a child CHANNEL conversation
   * whose messages live on its own `conversation/<roomConvId>` topic — NOT the
   * parent group topic. This drives a message catch-up on the active room topic
   * (see the second effect). Omit / pass null for DMs and for the General view.
   */
  activeRoomConversationId?: string | null;
  onNavigateAway: (reason: string) => void;
}

/**
 * The open-time key reconcile, LOGGED so "ran and found nothing" differs from "never ran".
 * Asked only for a conversation on the server's topic (see the callers): never for a
 * device-only one (`chat.open_reconcile` / queue noise with nothing to reconcile).
 */
function requestOpenReconcile(
  infra: ReturnType<typeof getLocalFirstInfra>,
  conversationId: string,
  kind: "conversation" | "room",
): void {
  logger.info("chat.open_reconcile", { conversationId, kind });
  infra.requestKeyReconcile(conversationId);
}

export function useChatSubscriptions({
  conversationId,
  userId,
  otherUserId,
  activeRoomConversationId,
  onNavigateAway,
}: UseChatSubscriptionsOptions) {
  // Track subscription cleanup
  const unsubscribeRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!conversationId || !userId) return;

    const handleNavigateAway = (reason: string) => {
      console.log(`[useChatSubscriptions] ${reason}, navigating away`);
      onNavigateAway(reason);
    };

    // Local-first: react to conversation/participant change events that the
    // apply handlers fire when conversation.deleted / participant.removed
    // events land. The screen navigates away as soon as the local DB is
    // updated by the apply handler.
    let infra;
    try {
      infra = getLocalFirstInfra();
    } catch {
      return;
    }

    const offDeleted = infra.emitter.on(`conversation_meta_changed:${conversationId}`, async () => {
      try {
        const conv = await infra!.conversationRepo.findById(conversationId);
        // Only a CONFIRMED delete navigates away. A real delete soft-sets
        // deleted_at (applyConversationDeleted → markDeletedLocal); the row is
        // never hard-removed. A transient `!conv` means the conversation is
        // still syncing (freshly created group before conversation.created
        // lands, or a just-accepted invite) — navigating away on it makes the
        // group vanish (creator flash + "accepted but group never appears").
        if (conv?.deleted_at) {
          handleNavigateAway("Conversation deleted");
          return;
        }
      } catch (err) {
        console.warn("[useChatSubscriptions] Error checking conversation state:", err);
      }
    });

    const offParticipants = infra.emitter.on(`participants_changed:${conversationId}`, async () => {
      try {
        // Fresh: this runs right after the commit that ended the row, which the read
        // connection may not show yet (a stale read found the role and stayed).
        const role = await infra!.participantRepo.getMyRole(conversationId, userId, "fresh");
        if (!role) {
          // No role = no active participant row for this user. Could be an
          // admin removal OR the group being deleted (the membership-convergence
          // path sets left_at without a conversation.deleted). Neutral wording
          // that is true in both cases, rather than asserting "removed".
          handleNavigateAway("No longer a member of this group");
        }
      } catch (err) {
        console.warn("[useChatSubscriptions] Error checking participant state:", err);
      }
    });

    const offBlocked = infra.emitter.on(`blocked_changed:${userId}`, async () => {
      // The event fires for BOTH parties (blocker and blocked) — see
      // BlockRepository's emits. To navigate
      // away we must verify it was the OTHER participant of THIS chat who
      // blocked us, not us blocking somebody (possibly in a different
      // conversation entirely).
      if (!otherUserId) return; // group chat: handled by participants_changed
      try {
        if (await infra!.blockRepo.isUserBlocked(otherUserId, userId)) {
          handleNavigateAway("You have been blocked");
        }
      } catch (err) {
        console.warn("[useChatSubscriptions] Error checking block state:", err);
      }
    });

    // Bridge the pubsub `conversation/{id}` topic so message.new / reaction /
    // edit / receipt wake-ups arrive in real-time while this chat is open.
    // CompositionRoot subscribes only to the user/{uid}/{feed,...} idle
    // digests at boot — without this dynamic subscription, in-chat updates
    // depend on the slow feed-pull fallback path. `catchUp: true` pulls
    // any messages that landed before this chat was opened (a chat opened
    // from the list or a push has not been subscribed to until now, and its
    // message bodies live on the conversation topic, not on the
    // user/{uid}/feed digest). A message request has none until it is accepted.
    // SyncEngine.subscribeTopic is idempotent (Set-de-duped) so a remount
    // during a flap is safe.
    // A DM has no topic: its events come through this device's
    // mailbox, and the server answers a subscription to `conversation/<dm>` with
    // a refusal — asked again at every open and reconnect, it kept the chat
    // reloading. Only a conversation on the server's topic
    // is subscribed. The row is read first; one not held yet (a group whose
    // creation is still syncing) is a server conversation.
    const conversationTopic = `conversation/${conversationId}`;
    let topicSubscribed = false;
    let disposed = false;
    // The key reconcile (below) is asked in the same answer: a device-only conversation's keys
    // travel in the delivery plane and the drain skips it, so asking only made noise
    // (`chat.open_reconcile` with nothing behind it).
    void infra.conversationRepo.findById(conversationId).then(
      conv => {
        if (disposed || (conv && seqDomainOf(conv) === "author")) return;
        infra!.syncEngine.subscribeTopic(conversationTopic, { catchUp: true });
        topicSubscribed = true;
        requestOpenReconcile(infra!, conversationId, "conversation");
      },
      err => logger.error("chat.topic_subscribe_failed", err, { conversationId }),
    );

    // ANSWERING OTHER MEMBERS' KEY REQUESTS IS NOT A CONSEQUENCE OF FAILING TO
    // READ, AND IT WAS WIRED AS ONE.
    //
    // `requestKeyReconcile` was called from exactly one place: a row that would
    // not decrypt. So a member whose own chat reads perfectly never reconciled,
    // and never looked at anyone else's wants — the reconcile is both halves of
    // the exchange, asking and answering, and only the asking half had a
    // trigger. The one thing that ever made a holder answer was happening to
    // have that exact conversation open when the ephemeral signal arrived,
    // which is luck rather than a mechanism, and it fails outright for a ROOM:
    // holders sit in the group, not in the room.
    //
    // Opening a conversation is the moment this device is both awake and
    // demonstrably a member, so it is where the answering half belongs. It also
    // serves the conversation's ROOMS — `archivekey.wants` returns a group's
    // rooms' wants with its own, because a room's membership IS the group's.
    //
    // Cheap and bounded: rate-limited per conversation in CompositionRoot, and
    // a no-op round trip when there is nothing to ask for and nothing to
    // answer.
    //
    // LOGGED, so the next capture can tell "ran and found nothing" from "never
    // ran". Three rounds were spent guessing between those two because this
    // call left no trace: a reconcile that finds nothing and a reconcile that
    // never happened produced identical logs, which is the one failure shape
    // this codebase keeps paying for.
    // Opening the conversation is the user's action: what this device cannot
    // open here and its sender can repair may be asked for even where presence
    // does not go.
    infra.retryEvaluator.conversationOpened(conversationId);
    // And the profile of any member this device holds none of, or has not looked
    // at in a day: pulled, never browsed.
    infra.profileSync.requestConversation(conversationId);
    // And the people here who hold none of this account's profile key are handed
    // it: opening the conversation is the user's act, so the presence rule lets it
    // go to every member.
    infra.profileDistribution.onConversationOpened(conversationId);

    unsubscribeRef.current = () => {
      disposed = true;
      offDeleted();
      offParticipants();
      offBlocked();
      if (!topicSubscribed) return;
      try {
        infra!.syncEngine.unsubscribeTopic(conversationTopic);
      } catch (err) {
        console.debug("[useChatSubscriptions] unsubscribeTopic skipped:", err);
      }
    };

    return () => {
      if (unsubscribeRef.current) {
        unsubscribeRef.current();
        unsubscribeRef.current = null;
      }
    };
  }, [conversationId, userId, otherUserId, onNavigateAway]);

  // Room sub-conversation message back-fill. A group "room" is a child CHANNEL
  // conversation with its OWN topic (`conversation/<roomConvId>`); its messages
  // live there, not on the parent group topic. The effect above catches up the
  // PARENT (`conversationId`) topic — which back-fills General but never a room.
  // A member who joined AFTER a room's messages were posted never received the
  // live per-feed fan-out for them, so without a catch-up on the ROOM topic the
  // room renders "no messages" while General works. Subscribe + catch-up the
  // ACTIVE room topic (swapped on every room switch).
  //
  // Guarded to the genuine room case (`activeRoomConversationId` set AND ≠ the
  // parent) so this effect's cleanup NEVER unsubscribes the parent topic: the
  // SyncEngine subscription set is NOT ref-counted (subscribeTopic short-circuits
  // on a duplicate, unsubscribeTopic deletes outright), so a shared unsubscribe
  // would strand the parent's live message stream.
  useEffect(() => {
    if (!userId || !activeRoomConversationId || activeRoomConversationId === conversationId) {
      return;
    }
    let infra;
    try {
      infra = getLocalFirstInfra();
    } catch {
      return;
    }
    const roomTopic = `conversation/${activeRoomConversationId}`;
    const roomId = activeRoomConversationId;
    // A room of a PRIVATE group is a device-only conversation (seq_domain
    // 'author'): the server holds no topic for it and answers a subscription with a
    // refusal (`sync.subscription_refused` on both devices). Its
    // row is read first; one not held yet is a server conversation, as for the parent.
    let roomSubscribed = false;
    let disposed = false;
    void infra.conversationRepo.findById(roomId).then(
      conv => {
        if (disposed || (conv && seqDomainOf(conv) === "author")) return;
        infra!.syncEngine.subscribeTopic(roomTopic, { catchUp: true });
        roomSubscribed = true;
        requestOpenReconcile(infra!, roomId, "room");
      },
      err => logger.error("chat.room_topic_subscribe_failed", err, { conversationId: roomId }),
    );
    // The same both-halves reconcile as the parent effect above: opening a room
    // is when this device asks for what that room's history needs AND serves
    // what other members are waiting on there.
    return () => {
      disposed = true;
      if (!roomSubscribed) return;
      try {
        infra!.syncEngine.unsubscribeTopic(roomTopic);
      } catch (err) {
        console.debug("[useChatSubscriptions] room unsubscribeTopic skipped:", err);
      }
    };
  }, [activeRoomConversationId, conversationId, userId]);
}
