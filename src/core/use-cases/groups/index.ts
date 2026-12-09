/**
 * Group + Room + Member use cases.
 *
 * Shape: thin glue between repositories + outbox. Domain rules (role checks)
 * are pure functions exported alongside.
 */

import { startAdminTopic } from "@/data/repositories/GroupBanRepository";
import { generateUUID } from "@/shared/uuid";
import type { LocalDb, Tx } from "@/infrastructure/db";
import type { ConversationRepository } from "@/data/repositories/ConversationRepository";
import type {
  ConversationParticipantRepository,
  GroupRoomRepository,
  ParticipantRole,
} from "@/data/repositories/ParticipantRoomRepositories";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { DomainError } from "@/core/use-cases/messages";
import { markConversationReadTx } from "@/core/use-cases/messages/markConversationReadTx";
import { buildGroupStateLink } from "@/core/use-cases/groupState/appendGroupStateLink";
import type { GroupStateRepository } from "@/data/repositories/GroupStateRepository";
import type { AccountIdentityKeyPair } from "@/data/crypto/v2/accountIdentity";
import type { GroupMessageCrypto } from "@/infrastructure/crypto/GroupMessageCrypto";
import {
  archiveHandOverDeps,
  enqueueArchiveHandOver,
} from "@/core/use-cases/archive/handOverArchiveKey";
import { admissionSigningRequest } from "@/core/use-cases/groupState/admissionSigning";
import { departureSigningRequest } from "@/core/use-cases/groupState/departureSigning";
import { roleChangeSigningRequest } from "@/core/use-cases/groupState/roleChangeSigning";
import { canChangeMemberRoles, isGroupOwner } from "@/domain/group/owner";
import { groupFlowsOf } from "./groupFlowsRuntime";
import { isPrivateGroup } from "./privateGroup";
import {
  avatarRefOf,
  changePrivateRole,
  createPrivateGroup,
  createPrivateRoom,
  deletePrivateGroup,
  deletePrivateRoom,
  invitePrivateMembers,
  leavePrivateGroup,
  removePrivateMember,
  transferPrivateOwnership,
  updatePrivateRoom,
} from "./privateGroupFlows";

export { GROUP_OWNER_CANNOT_LEAVE, GROUP_TRANSFER_WITHOUT_OFFER } from "./privateGroupFlows";

const nowIso = (now?: () => Date) => (now?.() ?? new Date()).toISOString();

function isAdminOrOwner(role: ParticipantRole | null): boolean {
  return role === "OWNER" || role === "ADMIN";
}

// -----------------------------------------------------------------------------
// Group create
// -----------------------------------------------------------------------------

interface CreateGroupInput {
  creatorUserId: string;
  name: string;
  description?: string | null;
  /**
   * Public-discovery description. Distinct from `description`
   * (members-only): public groups publish this to the discovery list +
   * group-preview, and discovery-search-groups filters on it. Plumbed as a
   * first-class column through insertLocal + the create-group outbox payload +
   * upsertFromSync, mirroring public_avatar_cid. Only meaningful for public
   * groups.
   */
  publicDescription?: string | null;
  isPublic?: boolean;
  slug?: string | null;
  joinAllowedTiers?: string;
  memberUserIds: string[];
  /**
   * Group avatar IPFS CID, already uploaded (plaintext bytes — see
   * AttachmentManager.uploadPublicImage). Baked into the single atomic create
   * so the avatar is part of the canonical `conversation.create-group` write —
   * NOT applied via a follow-up conversation.update, which raced the
   * create's `conversation.created` sync (avatar=null, higher server_seq) and
   * silently clobbered the avatar.
   */
  avatarUrl?: string | null;
  /** Public-discovery mirror of the avatar CID. Only meaningful for public groups. */
  publicAvatarCid?: string | null;
}

/** Deps for the canonical group leave/delete op — exactly the subset
 *  leaveOrDeleteGroup uses (no roomRepo). It is structurally identical to
 *  DeleteConversationDeps, so the generic deleteConversation use case delegates
 *  here for GROUP conversations: one code path for the chat-list swipe and the
 *  group-info button. */
interface LeaveOrDeleteGroupDeps {
  db: LocalDb;
  conversationRepo: ConversationRepository;
  participantRepo: ConversationParticipantRepository;
  outbox: OutboxRepository;
  now?: () => Date;
}

interface GroupOpDeps extends LeaveOrDeleteGroupDeps {
  roomRepo: GroupRoomRepository;
}

/**
 * Creation needs what the other group ops do NOT: the key that signs this
 * group's genesis link. It needs nothing of the members chosen with
 * the group: they are its first admission, signed when the outbox sends it, so creating a group reads no key of theirs and no network.
 *
 * REQUIRED, not optional, and the group is not created without it. A group
 * born with no chain has nothing for sender-key enforcement to stand on
 * and nothing an admin card could ever warn about — the lazily written genesis
 * that section calls out by name. Optional would mean "usually there is a
 * chain", which is the state this change exists to leave.
 *
 * Its own type rather than fields on the shared one, so leaving or renaming a
 * group is not asked for an account key it has no use for.
 */
interface CreateGroupDeps extends GroupOpDeps {
  accountIdentity: AccountIdentityKeyPair;
  /** This account's own key: the genesis link records its own author. */
  creatorAccountPublicKey: Uint8Array;
  /** Where the genesis link is stored, in the transaction that creates the group. */
  groupStateRepo: GroupStateRepository;
  /**
   * A public group's archive key is minted WITH it, and handed to
   * the creator's other devices behind the creation and to the members chosen
   * with it behind their admission — by the outbox rows the creation queues.
   * Required here: a public group created without it is the half-created group
   * that ticket exists to remove.
   */
  groupCrypto: Pick<GroupMessageCrypto, "mintArchiveKeyForGroup">;
}

export async function createGroup(
  input: CreateGroupInput,
  deps: CreateGroupDeps,
): Promise<{ conversationId: string }> {
  if (!input.name.trim()) throw new DomainError("EMPTY_NAME");
  // A PRIVATE group is its log: its genesis, its projection and the
  // invitations of the members chosen with it are one local commit; the log's create goes from
  // the write loop. A public group keeps its server creation below, byte for byte.
  if (!input.isPublic) {
    return createPrivateGroup(groupFlowsOf(), {
      creatorUserId: input.creatorUserId,
      name: input.name,
      description: input.description ?? null,
      // The picture chosen at creation is uploaded before this call: it is
      // the genesis link's own avatar, as it was part of the one create on `main`, not a
      // follow-up change that a member could apply before the group exists.
      avatar: avatarRefOf(input.avatarUrl),
      memberUserIds: input.memberUserIds,
    });
  }
  const conversationId = generateUUID();
  const ts = nowIso(deps.now);
  const avatarUrl = input.avatarUrl ?? null;
  // public_avatar_cid only carries for public groups; private groups render
  // the avatar from avatar_url alone.
  const publicAvatarCid = input.isPublic ? (input.publicAvatarCid ?? avatarUrl) : null;
  // public_description only carries for public groups — private
  // groups have no public surface, so it stays null.
  const publicDescription = input.isPublic ? (input.publicDescription ?? null) : null;

  await deps.db.runInTransaction(async tx => {
    await deps.conversationRepo.insertLocal(
      {
        conversation_id: conversationId,
        conversation_type: "GROUP",
        name: input.name.trim(),
        description: input.description ?? null,
        public_description: publicDescription,
        avatar_url: avatarUrl,
        avatar_encryption_key: null,
        public_avatar_cid: publicAvatarCid,
        is_public: input.isPublic ? 1 : 0,
        slug: input.slug ?? null,
        join_allowed_tiers: input.joinAllowedTiers ?? "",
        status: "ACTIVE",
        created_by: input.creatorUserId,
        created_at: ts,
        updated_at: ts,
        last_message_at: null,
      },
      tx,
    );
    // GENESIS, in the same transaction as the group itself.
    //
    // Not "right after": a crash in between leaves a group with no chain, and
    // a group with no chain can never be given one by the membership path
    // (`extendGroupState` answers `no-chain` and stops) — so it would be born
    // permanently unattestable, and every sender key for it would be refused.
    //
    // STORED LOCALLY HERE, AND CARRIED INSIDE `conversation.create-group`.
    //
    // It used to be a second outbox row, and that was wrong twice over. The
    // rows have no order between them, so the publish could reach the server
    // first and be refused — "caller is not a participant" of a conversation
    // that did not exist yet — permanently, since that refusal is not
    // retryable: a group live on the server with no chain, which is the exact
    // state the paragraph above calls unattestable. And with the link stored
    // only once the server echoed it back, the creator could not send in their
    // own new group until a round trip completed, which is the render path
    // waiting on the network that this architecture does not do.
    //
    // One RPC creates the group AND its first link, or neither exists.
    //
    // THE GENESIS NAMES THE CREATOR ALONE. It used to name every
    // member chosen with the group, and that made one invitee who had blocked
    // the creator refuse the whole creation (a signed membership is all or
    // nothing, and the refusal names nobody): the picker had to ask
    // the server whom it may offer, and offline it offered nobody. The members
    // chosen here are the group's FIRST ADMISSION instead, queued below as the
    // creation's child.
    const genesis = buildGroupStateLink(
      {
        conversationId,
        seq: 0,
        prevStateHash: null,
        // The creator, as the owner: every role after it is moved by a link
        // the owner signs.
        members: [
          {
            userId: input.creatorUserId,
            accountPublicKey: deps.creatorAccountPublicKey,
            role: "OWNER",
          },
        ],
        authorUserId: input.creatorUserId,
        nowIso: ts,
      },
      deps.accountIdentity,
    );
    await deps.groupStateRepo.append(genesis.row, tx);
    // A PUBLIC GROUP'S ARCHIVE KEY, minted with it. Bound to the
    // genesis; an admission only ADDS members, so the key stays the group's
    // across the first admission (`writableEras`) and the members it admits are
    // handed this same key — the first send adopts it instead of minting one
    // only that device would hold.
    if (input.isPublic) {
      await deps.groupCrypto.mintArchiveKeyForGroup(conversationId, genesis.stateHash, ts, tx);
    }

    // Creator is OWNER, ACCEPTED
    await deps.participantRepo.insertLocal(
      {
        participant_id: generateUUID(),
        conversation_id: conversationId,
        user_id: input.creatorUserId,
        role: "OWNER",
        acceptance_status: "ACCEPTED",
        joined_at: ts,
        left_at: null,
        invited_by: null,
        requested_by: null,
      },
      tx,
    );
    // The creator owns it: its admins' topic, where its join requests and bans
    // ride, is followed from now (follow-up).
    await startAdminTopic(tx, conversationId);
    const { outbox_id: createOutboxId } = await deps.outbox.enqueue(tx, {
      op: "conversation.create-group",
      idempotency_key: conversationId,
      conversation_id: conversationId,
      // Server contract (serverless/conversation-create-group/function.go):
      // conversation_id, creator_id, name, description, avatar_url, is_public (int 0/1),
      // slug, max_participants, created_at and the genesis. Never member_ids:
      // the server refuses a creation that names members.
      // Earlier this sent `creator_user_id`/`member_user_ids`/`vip_only_join`
      // (none recognized) and `is_public` as a bool. Server rejected the
      // entire RPC with VALIDATION_FAILED, conversation never landed
      // server-side, every downstream action (participant.add, member
      // invitation, cross-device sync) silently failed because the group
      // had no server-side row.
      payload: {
        conversation_id: conversationId,
        creator_id: input.creatorUserId,
        name: input.name.trim(),
        description: input.description ?? null,
        // Public-discovery description — server persists it on the
        // canonical row + embeds it in conversation.created so discovery +
        // group-preview render it; discovery-search-groups filters on it.
        public_description: publicDescription,
        avatar_url: avatarUrl,
        // Public-discovery mirror — server persists it on the canonical row so
        // the public groups list resolves the avatar without a member's view.
        public_avatar_cid: publicAvatarCid,
        is_public: input.isPublic ? 1 : 0,
        slug: input.slug ?? null,
        join_allowed_tiers: input.joinAllowedTiers ?? "",
        created_at: ts,
        // The group-state genesis, riding with the group it belongs to. The server
        // stores it in the same call that stores the conversation and refuses
        // the create without it — there is no moment at which this group
        // exists anywhere without its first link.
        genesis_link_blob: genesis.wire.link_blob,
        genesis_author_sig: genesis.wire.author_sig,
      },
    });

    // The archive key is owed to the creator's other devices, unasked, so this
    // one is not its only holder. Queued with the group, sent once the server
    // has it (a private group queues nothing).
    await enqueueArchiveHandOver(
      tx,
      {
        conversationId,
        userIds: [input.creatorUserId],
        parentOutboxId: createOutboxId,
      },
      archiveHandOverDeps(deps),
    );

    // THE MEMBERS CHOSEN WITH THE GROUP: ITS FIRST ADMISSION.
    //
    // The same admission an admin makes later (`queueGroupAdmission`): the
    // invitations written here, ONE `participant.add` whose link is signed by
    // the outbox as it sends it, on the head the server holds then, and the
    // archive key owed to them behind it. Written offline, in this transaction.
    //
    // A CHILD OF THE CREATION (`parent_outbox_id`): it is not sent
    // before the server has the group — the link extends a genesis the server
    // must hold, and "caller is not a participant" of a group it has not seen
    // would refuse it for good. "Afterwards" was unfixable while the extension
    // was signed at the tap, reading a server that had not seen the group; now
    // it is signed as it is sent, after its parent landed. It waits while the
    // creation is on its way or parked, and dies with a creation refused for
    // good (whose rollback takes the group). REFUSED ITSELF — an invitee who
    // blocked the creator — it leaves the group standing: the invitations are
    // taken back and the creator is told (useOutboxFailureHandler).
    await queueGroupAdmission(
      tx,
      {
        conversationId,
        adminUserId: input.creatorUserId,
        userIds: input.memberUserIds,
        ts,
        parentOutboxId: createOutboxId,
      },
      deps,
    );
  });

  return { conversationId };
}

/**
 * ONE ADMISSION to a group, written in the caller's transaction: the members
 * invited (PENDING), the `participant.add` that carries its signed link
 * (admissionSigning), and the archive key owed to them behind it. The one
 * builder for both callers — an admin adding members (`addGroupMembers`) and
 * the members chosen with a new group (`createGroup`) — so the two
 * cannot drift. A current member is skipped, never invited again.
 */
async function queueGroupAdmission(
  tx: Tx,
  input: {
    conversationId: string;
    adminUserId: string;
    userIds: readonly string[];
    ts: string;
    /** The row this admission waits for and shares the fate of: a new group's creation. */
    parentOutboxId?: string;
    /** Epoch ms the admin tapped, for `archiveCrypto.admission_timing`; absent at a group's creation. */
    startedMs?: number;
  },
  deps: Pick<GroupOpDeps, "participantRepo" | "outbox" | "conversationRepo" | "roomRepo">,
): Promise<{ added: string[]; skipped: string[]; outboxId: string | null }> {
  const added: string[] = [];
  const skipped: string[] = [];
  for (const userId of new Set(input.userIds)) {
    const existing = await deps.participantRepo.find(input.conversationId, userId, tx);
    if (existing && existing.acceptance_status === "ACCEPTED" && !existing.left_at) {
      skipped.push(userId);
      continue;
    }
    await deps.participantRepo.insertLocal(
      {
        participant_id: existing?.participant_id ?? generateUUID(),
        conversation_id: input.conversationId,
        user_id: userId,
        role: "MEMBER",
        acceptance_status: "PENDING",
        joined_at: input.ts,
        left_at: null,
        invited_by: input.adminUserId,
        requested_by: null,
      },
      tx,
    );
    added.push(userId);
  }
  if (added.length === 0) return { added, skipped, outboxId: null };

  const { outbox_id: addOutboxId } = await deps.outbox.enqueue(tx, {
    op: "participant.add",
    idempotency_key: `${input.conversationId}:add:${generateUUID()}`,
    conversation_id: input.conversationId,
    parent_outbox_id: input.parentOutboxId,
    // Server contract: conversation_id, admin_user_id, user_ids,
    // joined_at (verified in serverless/participant-add/function.go:18).
    // Earlier this sent `invited_by`/`invited_at` which the server
    // rejected with VALIDATION_FAILED — the "invitation never delivered"
    // half of the same bug in groups created post-rebuild.
    payload: {
      conversation_id: input.conversationId,
      admin_user_id: input.adminUserId,
      user_ids: added,
      joined_at: input.ts,
      // The admission carries its own link, signed as the outbox
      // sends it and written by the server in the same transaction
      // (admissionSigning).
      ...admissionSigningRequest(),
    },
  });

  // THE KEY THE NEW MEMBERS ARE OWED, for a public group: queued with the
  // admission, sent once the server has it. Sealed when SENT, not here —
  // sealing needs their prekey bundles and the chain link that names them,
  // and this use case owes its caller a committed write and nothing slower.
  // A private group queues nothing: a sender key is useless to a member who
  // was not there, which is the bargain that path keeps.
  await enqueueArchiveHandOver(
    tx,
    {
      conversationId: input.conversationId,
      userIds: added,
      parentOutboxId: addOutboxId,
      startedMs: input.startedMs,
    },
    archiveHandOverDeps(deps),
  );
  return { added, skipped, outboxId: addOutboxId };
}

// -----------------------------------------------------------------------------
// Add members
// -----------------------------------------------------------------------------

export async function addGroupMembers(
  input: { conversationId: string; adminUserId: string; userIdsToAdd: string[] },
  deps: GroupOpDeps,
): Promise<{
  added: string[];
  skipped: string[];
  /** The `participant.add` row, for the chain link that records it to wait on; null when nobody was added. */
  outboxId: string | null;
}> {
  if (await isPrivateGroup(deps.db, input.conversationId)) {
    // An invitation by link and deposit; who may invite is the chain's rule.
    const r = await invitePrivateMembers(groupFlowsOf(), {
      conversationId: input.conversationId,
      userIdsToAdd: input.userIdsToAdd,
    });
    return { ...r, outboxId: null };
  }
  const startedMs = Date.now();
  const role = await deps.participantRepo.getAcceptedRole(input.conversationId, input.adminUserId);
  if (!isAdminOrOwner(role)) throw new DomainError("NOT_ALLOWED");
  const ts = nowIso(deps.now);
  return deps.db.runInTransaction(tx =>
    queueGroupAdmission(
      tx,
      {
        conversationId: input.conversationId,
        adminUserId: input.adminUserId,
        userIds: input.userIdsToAdd,
        ts,
        startedMs,
      },
      deps,
    ),
  );
}

// -----------------------------------------------------------------------------
// Promote / Demote / Remove
// -----------------------------------------------------------------------------

export async function changeMemberRole(
  input: {
    conversationId: string;
    adminUserId: string;
    targetUserId: string;
    newRole: ParticipantRole;
  },
  deps: GroupOpDeps,
): Promise<void> {
  if (await isPrivateGroup(deps.db, input.conversationId)) {
    if (input.newRole === "OWNER") throw new DomainError("CANNOT_PROMOTE_TO_OWNER");
    await changePrivateRole(groupFlowsOf(), {
      conversationId: input.conversationId,
      targetUserId: input.targetUserId,
      newRole: input.newRole === "ADMIN" ? "ADMIN" : "MEMBER",
    });
    return;
  }
  // Promote and demote are the OWNER's alone, as the server holds them (participant-promote/-demote answer an admin AUTH_FORBIDDEN). An accepted
  // member who is the group's owner, by `created_by` like every other owner check.
  const role = await deps.participantRepo.getAcceptedRole(input.conversationId, input.adminUserId);
  const conv = await deps.conversationRepo.findById(input.conversationId);
  if (role === null || !canChangeMemberRoles(conv, input.adminUserId)) {
    throw new DomainError("NOT_ALLOWED");
  }
  if (input.newRole === "OWNER") throw new DomainError("CANNOT_PROMOTE_TO_OWNER");

  const target = await deps.participantRepo.find(input.conversationId, input.targetUserId);
  if (!target) throw new DomainError("NOT_FOUND");
  if (target.role === "OWNER") throw new DomainError("CANNOT_CHANGE_OWNER");

  await deps.db.runInTransaction(async tx => {
    await deps.participantRepo.updateRoleLocal(target.participant_id, input.newRole, tx);
    await deps.outbox.enqueue(tx, {
      op: input.newRole === "ADMIN" ? "participant.promote" : "participant.demote",
      idempotency_key: `${target.participant_id}:role:${input.newRole}:${generateUUID()}`,
      conversation_id: input.conversationId,
      payload: {
        conversation_id: input.conversationId,
        admin_user_id: input.adminUserId,
        target_user_id: input.targetUserId,
        // `nonce` is auto-injected by OutboxFlusher from idempotency_key
        // (OutboxFlusher.ts:295-296). Server uses it for application-level
        // dedup so the same role change isn't applied twice.
        // The role's link on the group's chain, signed as it is sent and never
        // sent without it (roleChangeSigning).
        ...roleChangeSigningRequest(),
      },
    });
  });
}

/**
 * Transfer ownership + leave. The group OWNER leaves WITHOUT deleting
 * the group by handing ownership to an existing ADMIN. Atomic on the server
 * (conversation-transfer-owner): successor -> OWNER, created_by moves, old owner
 * leaves in ONE commit — doing it as one op avoids the "transfer failed, then the
 * follow-up leave runs as the still-owner and deletes the group" race. Locally we
 * mirror all three optimistically so the group vanishes from the old owner
 * instantly and the successor reads as OWNER.
 */
export async function transferGroupOwnership(
  input: {
    conversationId: string;
    ownerUserId: string;
    /**
     * A PRIVATE group's transfer is the owner's root entry, under the owner key its
     * devices hold. The heir's device offers by itself once it reads its promotion; before that
     * offer lands it is `GROUP_TRANSFER_WITHOUT_OFFER` ("try again in a moment").
     */
    newOwnerUserId: string;
  },
  deps: GroupOpDeps,
): Promise<void> {
  if (await isPrivateGroup(deps.db, input.conversationId)) {
    await transferPrivateOwnership(groupFlowsOf(), {
      conversationId: input.conversationId,
      newOwnerUserId: input.newOwnerUserId,
      thenLeave: true,
    });
    return;
  }
  const myRole = await deps.participantRepo.getAcceptedRole(
    input.conversationId,
    input.ownerUserId,
  );
  if (myRole !== "OWNER") {
    throw new DomainError("NOT_ALLOWED", "Only the owner can transfer ownership");
  }
  const target = await deps.participantRepo.find(input.conversationId, input.newOwnerUserId);
  if (!target) throw new DomainError("NOT_FOUND", "New owner is not a member of this group");
  if (target.role !== "ADMIN") {
    throw new DomainError("NOT_ALLOWED", "New owner must be an existing admin");
  }

  const ts = nowIso(deps.now);
  const nonce = generateUUID();
  await deps.db.runInTransaction(async tx => {
    // THE TRANSFER WAITS FOR THE PROMOTION IT RESTS ON.
    //
    // The server hands the group only to an existing admin, and "admin" above
    // is this device's optimistic word: a promotion still in the outbox — one
    // retrying after a dropped socket — is admin here and not yet there. Sent
    // first, the transfer is refused. A lane is first-in-first-out only among
    // rows that are DUE, so a promotion waiting out its backoff does not hold
    // it; the parent link does, and a promotion that fails for good fails the
    // transfer with it (compensated like any refused transfer).
    //
    // Nothing of the conversation's queue is dropped any more. The leaver's
    // earlier rows are things they did while still a member, sent in order as
    // a plain leave sends them; dropping them also dropped this very promotion,
    // and made a refused transfer impossible to undo.
    const promotion = await deps.outbox.findUnsettledPromotion(
      input.conversationId,
      input.newOwnerUserId,
      tx,
    );
    // Optimistic: no seq yet. The server's copy of this hand-over carries one.
    await deps.conversationRepo.updateOwnerLocal(
      input.conversationId,
      input.newOwnerUserId,
      null,
      tx,
    );
    await deps.participantRepo.updateRoleLocal(target.participant_id, "OWNER", tx);
    // Old owner (self) leaves — this IS the leave flow.
    await deps.participantRepo.markLeftLocal(input.conversationId, input.ownerUserId, ts, tx);
    await deps.outbox.enqueue(tx, {
      op: "conversation.transfer-owner",
      idempotency_key: `${input.conversationId}:transfer-owner:${input.newOwnerUserId}:${nonce}`,
      conversation_id: input.conversationId,
      parent_outbox_id: promotion?.outbox_id,
      payload: {
        conversation_id: input.conversationId,
        new_owner_user_id: input.newOwnerUserId,
        nonce,
        // The hand-over — the owner out, the heir crowned — signed as it is
        // sent, and never sent without it (roleChangeSigning).
        ...roleChangeSigningRequest(),
      },
    });
  });
}

export async function removeMember(
  input: { conversationId: string; adminUserId: string; targetUserId: string },
  deps: GroupOpDeps,
): Promise<{
  /** The `participant.remove` row, for the chain link that records it to wait on; null when there was nobody to remove. */
  outboxId: string | null;
}> {
  if (await isPrivateGroup(deps.db, input.conversationId)) {
    await removePrivateMember(groupFlowsOf(), {
      conversationId: input.conversationId,
      targetUserId: input.targetUserId,
    });
    return { outboxId: null };
  }
  const role = await deps.participantRepo.getAcceptedRole(input.conversationId, input.adminUserId);
  if (!isAdminOrOwner(role)) throw new DomainError("NOT_ALLOWED");
  const target = await deps.participantRepo.find(input.conversationId, input.targetUserId);
  if (!target) return { outboxId: null };
  // The owner is whoever `conversations.created_by` names on the GROUP — the
  // server's rule (oh.RefuseOwnerRemoval) — never the role string on
  // the participant row, which goes stale (an owner an admin evicted keeps
  // OWNER on the row they left, and a successor's row can lag the hand-over).
  // A room takes its governance from its parent group, as the server reads it:
  // the owner of the group is not removed from one of its rooms either.
  //
  // Read on the plain connection, which can lag a write that just landed: ConversationRepository has no fresh read, and the server —
  // which asks again in its commit — is the authority this guard only
  // precedes.
  const conv = await deps.conversationRepo.findById(input.conversationId);
  if (!conv) throw new DomainError("NOT_FOUND");
  let group: typeof conv | null = conv;
  if (conv.conversation_type === "CHANNEL") {
    const parentGroupId = await deps.roomRepo.getParentGroupId(input.conversationId);
    group = parentGroupId ? await deps.conversationRepo.findById(parentGroupId) : null;
  }
  if (isGroupOwner(group, input.targetUserId)) throw new DomainError("CANNOT_REMOVE_OWNER");
  // An admin is removed by the group's owner alone, the rule
  // the server's commit holds (canRemoveMember): the target's role is the
  // governing group's, as the server reads it.
  const targetRole = await deps.participantRepo.getAcceptedRole(
    group?.conversation_id ?? input.conversationId,
    input.targetUserId,
  );
  if (targetRole === "ADMIN" && !isGroupOwner(group, input.adminUserId)) {
    throw new DomainError("CANNOT_REMOVE_ADMIN");
  }

  const ts = nowIso(deps.now);
  const { outbox_id: outboxId } = await deps.db.runInTransaction(async tx => {
    await deps.participantRepo.markLeftLocal(input.conversationId, input.targetUserId, ts, tx);
    return deps.outbox.enqueue(tx, {
      // PER-ATTEMPT key (a fresh id). A fixed `:remove` key made a re-remove
      // after a remove→re-add cycle a silent outbox no-op; the server
      // participant.remove idemKey includes removed_at, so this aligns both.
      op: "participant.remove",
      idempotency_key: `${input.conversationId}:${input.targetUserId}:remove:${generateUUID()}`,
      conversation_id: input.conversationId,
      // Server contract: conversation_id, target_user_id, removed_at
      // (admin_user_id optional, derived from JWT subject). Verified in
      // serverless/participant-remove/function.go:12-17. Earlier this
      // sent `left_at` which the server ignored — the row never had its
      // server-side left_at set, so cross-device sync of the removal
      // silently no-op'd.
      payload: {
        conversation_id: input.conversationId,
        admin_user_id: input.adminUserId,
        target_user_id: input.targetUserId,
        removed_at: ts,
      },
    });
  });

  // FORWARD SECRECY AFTER A REMOVAL IS NOT A SEPARATE STEP ANY MORE.
  //
  // The v1 stack rotated here: the removing admin minted a new shared key,
  // wrapped it for everyone who remained, and enqueued `group-key.rotate`. In
  // v2 the rotation is a consequence of the membership record rather than an
  // action alongside it — `recordMembershipChange` moves the chain head, every
  // key is bound to a head, and the next send therefore mints under the new
  // one. A private group's sender chain steps past the key it just used; a
  // public group's archive key is re-minted for the new era, which is the one
  // thing rotation buys there.
  //
  // So there is nothing to do here, and that is the point: a rotation that can
  // be forgotten, fail on its own, or half-apply is a rotation that will be.
  return { outboxId };
}

// -----------------------------------------------------------------------------
// Leave / Delete group
// -----------------------------------------------------------------------------

export async function leaveOrDeleteGroup(
  input: {
    conversationId: string;
    userId: string;
  },
  deps: LeaveOrDeleteGroupDeps,
): Promise<{ action: "LEFT" | "DELETED" }> {
  const conv = await deps.conversationRepo.findById(input.conversationId);
  const ts = nowIso(deps.now);

  if (await isPrivateGroup(deps.db, input.conversationId)) {
    // The owner deletes for everyone (a `delete` link); anyone else leaves (a `leave` link).
    if (conv && conv.created_by === input.userId) {
      await deletePrivateGroup(groupFlowsOf(), { conversationId: input.conversationId });
      return { action: "DELETED" };
    }
    await leavePrivateGroup(groupFlowsOf(), { conversationId: input.conversationId });
    return { action: "LEFT" };
  }

  // Delete-vs-leave keys on OWNERSHIP, not admin rank. Only the group creator
  // (created_by) deletes the whole group for everyone. An admin — like a plain
  // member — LEAVES: it must enqueue participant.remove so the server fans out
  // participant.removed to the remaining members (the owner learns they left).
  // Keying on isAdminOrOwner here was the bug: an admin's "Leave"
  // enqueued conversation.delete, which self-deletes locally but never
  // broadcasts a member removal, so the owner kept seeing the admin in the
  // member list. This is the ONE canonical group leave/delete path — the
  // group-info button calls it directly, the chat-list swipe via
  // deleteConversation.
  const isOwner = !!conv && conv.created_by === input.userId;

  if (isOwner) {
    await deps.db.runInTransaction(async tx => {
      await deps.conversationRepo.markDeletedLocal(input.conversationId, ts, tx);
      // Mark-read-on-delete (see markConversationReadTx): redundant "no badge for a
      // deleted chat's backlog" guarantee alongside the delete op.
      await markConversationReadTx(
        tx,
        input.conversationId,
        input.userId,
        deps.participantRepo,
        deps.outbox,
        ts,
      );
      await deps.outbox.enqueue(tx, {
        op: "conversation.delete",
        idempotency_key: `${input.conversationId}:delete`,
        conversation_id: input.conversationId,
        // Server (conversation-delete) requires conversation_id + user_id.
        // Omitting user_id fails with RpcError "conversation_id and user_id
        // required" → the delete never persists server-side and never fans out,
        // so the group stays alive for every other member.
        payload: {
          conversation_id: input.conversationId,
          user_id: input.userId,
          deleted_at: ts,
        },
      });
    });
    return { action: "DELETED" };
  }

  await deps.db.runInTransaction(async tx => {
    await deps.participantRepo.markLeftLocal(input.conversationId, input.userId, ts, tx);
    // Mark-read-on-delete (see markConversationReadTx): redundant "no badge for a
    // left chat's backlog" guarantee alongside the participant.remove op.
    await markConversationReadTx(
      tx,
      input.conversationId,
      input.userId,
      deps.participantRepo,
      deps.outbox,
      ts,
    );
    await deps.outbox.enqueue(tx, {
      // PER-ATTEMPT key (a fresh id). The outbox dedupes on
      // (op, idempotency_key) via INSERT OR IGNORE; a fixed `:leave` key made a
      // SECOND leave (after a join→leave→rejoin→leave cycle) a silent no-op —
      // the prior SYNCED row already held the key, so participant.remove never
      // shipped and the owner kept seeing the member. The server idemKey already
      // includes removed_at, so per-attempt here aligns both sides; a transient
      // retry of the same leave reuses this outbox row (not re-enqueued).
      op: "participant.remove",
      idempotency_key: `${input.conversationId}:${input.userId}:leave:${generateUUID()}`,
      conversation_id: input.conversationId,
      // Self-leave: target_user_id = the user themselves. admin_user_id
      // omitted (server allows self-leave without admin role). Matches
      // serverless/participant-remove/function.go:40-43.
      payload: {
        conversation_id: input.conversationId,
        target_user_id: input.userId,
        removed_at: ts,
        // This account's departure, signed onto the group's chain as it is
        // sent (departureSigning) — what rotates the group's keys.
        ...departureSigningRequest(),
      },
    });
  });
  return { action: "LEFT" };
}

// -----------------------------------------------------------------------------
// Group rooms (CRUD)
// -----------------------------------------------------------------------------

export async function createGroupRoom(
  input: {
    parentGroupId: string;
    adminUserId: string;
    name: string;
    emoji?: string | null;
    description?: string | null;
    /**
     * 1: the room is born read only — only the owner and admins post in it. A
     * public group's room only. Sent in the create itself, never as an update
     * after it: a member could post in between.
     */
    postingAdminsOnly?: 0 | 1;
  },
  deps: GroupOpDeps,
): Promise<{ roomId: string; conversationId: string }> {
  const postingAdminsOnly = input.postingAdminsOnly ?? 0;
  if (await isPrivateGroup(deps.db, input.parentGroupId)) {
    // A private group's rooms are its signed state, which holds no posting
    // rule: refused by name, never dropped and the room created open.
    if (postingAdminsOnly === 1) throw new DomainError("ROOM_READ_ONLY_PUBLIC_GROUPS_ONLY");
    return createPrivateRoom(groupFlowsOf(), {
      parentGroupId: input.parentGroupId,
      name: input.name,
      emoji: input.emoji,
      description: input.description,
    });
  }
  const role = await deps.participantRepo.getAcceptedRole(input.parentGroupId, input.adminUserId);
  if (!isAdminOrOwner(role)) throw new DomainError("NOT_ALLOWED");

  const roomId = generateUUID();
  const conversationId = generateUUID();
  const ts = nowIso(deps.now);

  await deps.db.runInTransaction(async tx => {
    // THE ROOM KEEPS THE GROUP'S BARGAIN, and it has to be read rather than
    // derived. A room's own `is_public` is 0 and means nothing — it is not a
    // public room, it is a room of a group — so deriving from it made every
    // room of a public group 'sender-keys' locally while `room-create` wrote
    // 'archive' server-side. The creator then sealed v5 ciphertext into a
    // conversation everyone else read as an archive.
    //
    // Read inside the transaction, through `tx`: the top-level read connection
    // lags the write stream, and a room created moments after the group would
    // be handed a snapshot from before its parent existed.
    const parent = await deps.conversationRepo.findById(input.parentGroupId, tx);
    if (!parent) throw new DomainError("NOT_FOUND");

    // Insert child CHANNEL conversation
    await deps.conversationRepo.insertLocal(
      {
        conversation_id: conversationId,
        conversation_type: "CHANNEL",
        crypto_model: parent.crypto_model,
        name: input.name,
        description: input.description ?? null,
        public_description: null,
        avatar_url: null,
        avatar_encryption_key: null,
        public_avatar_cid: null,
        is_public: 0,
        slug: null,
        join_allowed_tiers: "",
        status: "ACTIVE",
        created_by: input.adminUserId,
        created_at: ts,
        updated_at: ts,
        last_message_at: null,
      },
      tx,
    );
    // Insert room record
    await deps.roomRepo.insertLocal(
      {
        room_id: roomId,
        parent_group_id: input.parentGroupId,
        conversation_id: conversationId,
        name: input.name,
        emoji: input.emoji ?? null,
        description: input.description ?? null,
        sort_order: 0,
        is_default: 0,
        posting_admins_only: postingAdminsOnly,
        created_by: input.adminUserId,
        created_at: ts,
      },
      tx,
    );
    // A room is its OWN CHANNEL conversation, so it needs a real
    // conversation_participants row — without one the per-room read cursor
    // (last_read_message_id) can never be set (markAsRead → advanceReadCursor is
    // a 0-row no-op) and the unread-count query's `m.created_seq > cp.join_seq`
    // join yields NULL → no badge AND a permanent "new messages" divider. Insert
    // the creator's own row here (deterministic id matches the server's
    // `convID:uid`); every OTHER member gets theirs via room-create's
    // conversation.created `participants` fan-out (HALF B). Mirrors how
    // createGroup seeds the parent group's participant rows.
    await deps.participantRepo.insertLocal(
      {
        participant_id: `${conversationId}:${input.adminUserId}`,
        conversation_id: conversationId,
        user_id: input.adminUserId,
        // A room row records that the member is in the room and carries no
        // right: the creator's right is their right in the group,
        // which `role` above already proved. The server writes MEMBER too.
        role: "MEMBER",
        acceptance_status: "ACCEPTED",
        joined_at: ts,
        left_at: null,
        invited_by: null,
        requested_by: null,
      },
      tx,
    );
    await deps.outbox.enqueue(tx, {
      op: "room.create",
      idempotency_key: roomId,
      conversation_id: input.parentGroupId,
      payload: {
        room_id: roomId,
        parent_group_id: input.parentGroupId,
        conversation_id: conversationId,
        name: input.name,
        emoji: input.emoji ?? null,
        description: input.description ?? null,
        posting_admins_only: postingAdminsOnly,
        created_by: input.adminUserId,
        created_at: ts,
      },
    });
  });

  return { roomId, conversationId };
}

export async function updateGroupRoom(
  input: {
    roomId: string;
    parentGroupId: string;
    adminUserId: string;
    changes: {
      name?: string;
      emoji?: string | null;
      description?: string | null;
      /**
       * 1: only the owner and admins post in the room (read only for members);
       * 0: every member posts. A public group's room only.
       */
      posting_admins_only?: 0 | 1;
    };
  },
  deps: GroupOpDeps,
): Promise<void> {
  if (await isPrivateGroup(deps.db, input.parentGroupId)) {
    // A private group's rooms are its signed state, which holds no posting
    // rule: refused by name, never dropped and the rest applied.
    if (input.changes.posting_admins_only !== undefined) {
      throw new DomainError("ROOM_READ_ONLY_PUBLIC_GROUPS_ONLY");
    }
    return updatePrivateRoom(groupFlowsOf(), {
      roomId: input.roomId,
      parentGroupId: input.parentGroupId,
      changes: input.changes,
    });
  }
  const role = await deps.participantRepo.getAcceptedRole(input.parentGroupId, input.adminUserId);
  if (!isAdminOrOwner(role)) throw new DomainError("NOT_ALLOWED");
  await deps.db.runInTransaction(async tx => {
    await deps.roomRepo.updateLocal(input.roomId, input.changes, tx);
    await deps.outbox.enqueue(tx, {
      op: "room.update",
      idempotency_key: `${input.roomId}:update:${generateUUID()}`,
      conversation_id: input.parentGroupId,
      // The server requires a `nonce` (serverless/room-update/function.go) and
      // keys its write on it: the flusher injects the row's key, which names
      // THIS update, so two updates in one millisecond are two writes.
      payload: { room_id: input.roomId, changes: input.changes },
    });
  });
}

export async function deleteGroupRoom(
  input: { roomId: string; parentGroupId: string; adminUserId: string },
  deps: GroupOpDeps,
): Promise<void> {
  if (await isPrivateGroup(deps.db, input.parentGroupId)) {
    return deletePrivateRoom(groupFlowsOf(), {
      roomId: input.roomId,
      parentGroupId: input.parentGroupId,
    });
  }
  const role = await deps.participantRepo.getAcceptedRole(input.parentGroupId, input.adminUserId);
  if (!isAdminOrOwner(role)) throw new DomainError("NOT_ALLOWED");
  await deps.db.runInTransaction(async tx => {
    await deps.roomRepo.deleteLocal(input.roomId, input.parentGroupId, tx);
    // A delete refused for good before (and the room restored) still holds the
    // outbox's (op, key): without clearing it, this delete would be queued as
    // nothing, never sent and never refused — the room gone here alone.
    await deps.outbox.clearRefused(tx, "room.delete", input.roomId);
    await deps.outbox.enqueue(tx, {
      op: "room.delete",
      idempotency_key: input.roomId,
      conversation_id: input.parentGroupId,
      // Server expects `deleted_at` (defaults to now if missing — low-prio
      // drift). Send explicit timestamp so cross-device tombstones agree
      // on when the room died.
      payload: { room_id: input.roomId, deleted_at: nowIso(deps.now) },
    });
  });
}
