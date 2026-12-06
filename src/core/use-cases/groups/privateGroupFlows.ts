/**
 * Every membership flow of a PRIVATE group: create,
 * invite, cancel, accept, decline, remove, ban, unban, leave, roles, settings, rooms, delete,
 * the owner's transfer (the admin's offer it names is the device's own: `GroupLogRuntime`), block,
 * exceptions.
 *
 * A PRIVATE GROUP IS ITS LOG. A flow queues ONE change on the group's log in its own local
 * transaction (`queueGroupChange`: the `grp.log-append` row and its overlay) and returns; the
 * write loop builds the entry against the head it reads, sends it, and applies what landed,
 * which projects the head onto the tables the screens read. Nothing here writes the
 * projection, and nothing here talks to a server: the write loop and the runtime do, after.
 *
 * What a flow checks itself is only what makes its change meaningless on the head this device
 * holds; the rules (`judgeLink`) are judged once, when the entry is built, by the function every
 * reader applies. One fact is said here by name because the person must answer it first:
 * `GROUP_OWNER_CANNOT_LEAVE`: the owner deletes the group or hands it over first.
 *
 * NO FLOW ASKS FOR THE SIX WORDS. The owner key derives from a
 * random owner root held on the owner's devices: drawn at create, by an admin's device for its offer;
 * the words exist only for the account's own recovery after every device is lost.
 *
 * THE ERASE FOLLOWS THE RECEIPT. A leave, a decline, a removal of this account and a
 * delete erase the group from this device when the entry that says so is APPLIED here
 * (`projection.ts eraseForLog`), never at the tap: a leave that meets `GLOG_STALE` is rebuilt
 * against the new head with keys the phone still holds.
 */
import type { Tx } from "@/infrastructure/db";
import { generateUUID } from "@/shared/uuid";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { glogOwnerKeys, randomBytes } from "@/data/crypto/core";
import { hexOf } from "@/data/crypto/v2/glogWire";
import { drawOwnerRoot } from "@/data/crypto/v2/glogMember";
import {
  type GroupAvatarRef,
  type GroupRoom,
  type GroupSettings,
} from "@/data/crypto/v2/groupStateV4";
import { mintGroupEventId } from "@/data/crypto/v2/groupEvent";
import { DomainError } from "@/core/use-cases/messages";
import { logger } from "@/infrastructure/logger";
import { GroupRuleError } from "@/data/crypto/v2/groupRules";
import type { PrivacyExceptionFlag } from "@/data/repositories/ConversationPrivacyExceptionRepository";
import type { GroupExemptBody } from "@/data/crypto/v2/accountRecord";
import { logHead } from "@/infrastructure/grouplog/head";
import { enqueueGroupLogChange } from "@/infrastructure/grouplog/GroupLogWriter";
import type { GroupFlowsRuntime } from "./groupFlowsRuntime";
import {
  certsForLink,
  headOrThrow,
  judgeChange,
  ownerAndSelf,
  queueGroupChange,
} from "./authorLink";
import { setGroupBlockRecord, setGroupExemptRecord } from "./groupAccountRecords";
import { GRP_CONTROL_OP } from "@/infrastructure/delivery/coMemberContact";

export { GRP_CONTROL_OP };

/** The owner leaves only after a delete or a hand-over. */
export const GROUP_OWNER_CANNOT_LEAVE = "GROUP_OWNER_CANNOT_LEAVE";
/** A transfer names the heir's offer, which the heir appends first. */
export const GROUP_TRANSFER_WITHOUT_OFFER = "GROUP_TRANSFER_WITHOUT_OFFER";

const DEFAULT_SETTINGS: GroupSettings = {
  name: "",
  description: "",
  avatar: null,
  screenshotBlock: false,
  memberListHidden: false,
  backgroundId: "",
  settingsJson: "",
};

/** A pairwise `grp.control` row of this account (the exceptions' `group.exempt`). */
export async function queueControl(
  rt: Pick<GroupFlowsRuntime, "outbox">,
  tx: Tx,
  type: string,
  peerUserId: string,
  conversationId: string,
  body: Record<string, unknown>,
  ownCopy = false,
): Promise<void> {
  const eventId = mintGroupEventId();
  await rt.outbox.enqueue(tx, {
    op: GRP_CONTROL_OP,
    idempotency_key: eventId,
    conversation_id: conversationId,
    payload: {
      type,
      peer_user_id: peerUserId,
      event_id: eventId,
      own_copy: ownCopy,
      body: { conversation_id: conversationId, ...body },
    },
  });
}

// ── create ──────────────────────────────────────────────────────────────────

/**
 * The log's avatar reference for a group picture as the app holds it: the CID of a plaintext
 * public upload (`avatar_url`), and an `avatar_encryption_key` only a legacy encrypted upload
 * ever had. ONE mapping for the creation and for a later change.
 */
export function avatarRefOf(
  url: string | null | undefined,
  key?: string | null,
): GroupAvatarRef | null {
  return url ? { cid: url, key: key ?? "" } : null;
}

export interface CreatePrivateGroupInput {
  creatorUserId: string;
  name: string;
  description?: string | null;
  avatar?: GroupAvatarRef | null;
  memberUserIds: readonly string[];
  conversationId?: string;
}

interface Invitee {
  userId: string;
  accountPublicKey: Uint8Array;
  rosterHead: { version: number; hash: Uint8Array };
}

/**
 * The pinned keys and verified roster heads of the people invited, read BEFORE the transaction.
 * A person left out (this account, or someone the log already lists) is said by name
 * (`glog.invitation_skipped`, the conversation and why, never the person): a test on
 * phones could not tell an invitation never queued from one lost on the way.
 */
async function inviteesOf(
  rt: GroupFlowsRuntime,
  conversationId: string,
  userIds: readonly string[],
  exclude: ReadonlySet<string>,
): Promise<Invitee[]> {
  const out: Invitee[] = [];
  for (const userId of userIds) {
    if (exclude.has(userId)) {
      logger.info("glog.invitation_skipped", {
        conversation_id: conversationId,
        reason: userId === rt.selfUserId ? "GROUP_INVITEE_SELF" : "GROUP_INVITEE_ALREADY_LISTED",
      });
      continue;
    }
    out.push({
      userId,
      accountPublicKey: await rt.accountKeyOf(userId),
      rosterHead: await rt.verifiedRosterHead(userId),
    });
  }
  return out;
}

/** An invite change and the invitations it owes, in the caller's transaction. */
async function queueInvite(
  rt: GroupFlowsRuntime,
  tx: Tx,
  conversationId: string,
  invitees: readonly Invitee[],
  certs: string[],
  parentOutboxId?: string,
): Promise<string> {
  const drawn = invitees.map(i => ({ invitee: i, secret: randomBytes(32) }));
  const { outboxId, intentId } = await queueGroupChange(
    rt,
    tx,
    conversationId,
    {
      kind: "invite",
      invitees: drawn.map(d => ({
        userId: d.invitee.userId,
        accountPublicKey: toBase64(d.invitee.accountPublicKey),
        inviteSecret: toBase64(d.secret),
        rosterHead: {
          version: d.invitee.rosterHead.version,
          hash: hexOf(d.invitee.rosterHead.hash),
        },
      })),
      certs,
    },
    parentOutboxId ? { parentOutboxId } : {},
  );
  const now = rt.now?.() ?? Date.now();
  for (const d of drawn) {
    await rt.store.putInvitationOut(
      { intentId, conversationId, invitee: d.invitee.userId, inviteSecret: d.secret },
      now,
      tx,
    );
  }
  return outboxId;
}

/**
 * Create a private group: a random owner root for the new log (every
 * account's, never the words), held on this device and handed to its siblings with the member
 * secret, the genesis built ONCE with the creator's member secret, its projection, and the
 * invitations of the members chosen with it queued as the create's child, all in ONE
 * transaction. `group-log-create` is the write loop's.
 */
export async function createPrivateGroup(
  rt: GroupFlowsRuntime,
  input: CreatePrivateGroupInput,
): Promise<{ conversationId: string }> {
  const name = input.name.trim();
  if (!name) throw new DomainError("EMPTY_NAME");
  const conversationId = input.conversationId ?? generateUUID();
  const invitees = await inviteesOf(
    rt,
    conversationId,
    [...new Set(input.memberUserIds)],
    new Set([rt.selfUserId]),
  );
  const logId = randomBytes(32);
  const memberSecret = randomBytes(32);
  const intentId = generateUUID();
  // The owner key of this log: its root is kept; the keys are derived, used
  // for the genesis, dropped.
  const ownerRoot = drawOwnerRoot();
  const ownerKeys = glogOwnerKeys(ownerRoot, logId);
  const stack = await rt.log();
  try {
    await rt.db.runInTransaction(async tx => {
      const settings: GroupSettings = {
        ...DEFAULT_SETTINGS,
        name,
        description: input.description ?? "",
        avatar: input.avatar ?? null,
      };
      const genesis = await stack.builder.buildGenesis({
        conversationId,
        logId,
        settings,
        memberSecret,
        owner: {
          signSeed: ownerKeys.ownerSign.seed,
          kemPublic: {
            x25519: ownerKeys.ownerKem.x25519Public,
            mlkem: ownerKeys.ownerKem.mlkemPublic,
          },
        },
        intentId,
      });
      await stack.applier.beginAsCreator(conversationId, logId, memberSecret, genesis.link, tx);
      await rt.store.putOwnerRoot(conversationId, ownerRoot, tx);
      const { outboxId } = await enqueueGroupLogChange(
        tx,
        { outbox: rt.outbox, store: rt.store },
        { conversationId, intent: { kind: "create" }, intentId, built: genesis.entry },
      );
      if (invitees.length > 0) {
        await queueInvite(
          rt,
          tx,
          conversationId,
          invitees,
          await certsForLink(rt, [rt.selfUserId], tx),
          outboxId,
        );
      }
    });
  } finally {
    ownerKeys.ownerSign.seed.fill(0);
    ownerKeys.ownerKem.x25519Secret.fill(0);
    ownerKeys.ownerKem.mlkemSeed.fill(0);
    ownerRoot.fill(0);
  }
  return { conversationId };
}

// ── invite / cancel ─────────────────────────────────────────────────────────

/** Invite members: one admin entry, the invitations owed once it lands. */
export async function invitePrivateMembers(
  rt: GroupFlowsRuntime,
  input: { conversationId: string; userIdsToAdd: readonly string[] },
): Promise<{ added: string[]; skipped: string[] }> {
  const head = await rt.db.runInTransaction(tx => logHead(rt.store, input.conversationId, tx));
  if (!head) throw new DomainError("GROUP_UNKNOWN");
  const present = new Set(head.link.members.map(m => m.userId));
  const wanted = [...new Set(input.userIdsToAdd)];
  const skipped = wanted.filter(u => present.has(u));
  const invitees = await inviteesOf(rt, input.conversationId, wanted, present);
  if (invitees.length === 0) return { added: [], skipped };
  await rt.db.runInTransaction(async tx => {
    const now = await headOrThrow(rt, input.conversationId, tx);
    const certs = await certsForLink(rt, ownerAndSelf(rt, now), tx);
    await judgeChange(
      rt,
      now,
      "invite",
      {
        members: [
          ...now.link.members,
          ...invitees.map(i => ({
            userId: i.userId,
            accountPublicKey: i.accountPublicKey,
            role: "MEMBER" as const,
            status: "INVITED" as const,
            joinedAtSeq: 0,
          })),
        ],
        certs,
      },
      tx,
    );
    await queueInvite(rt, tx, input.conversationId, invitees, certs);
  });
  return { added: invitees.map(i => i.userId), skipped };
}

/** An invitation taken back by an admin (the `cancel` change). */
export async function cancelPrivateInvitation(
  rt: GroupFlowsRuntime,
  input: { conversationId: string; userId: string },
): Promise<void> {
  await rt.db.runInTransaction(async tx => {
    const head = await headOrThrow(rt, input.conversationId, tx);
    const target = head.link.members.find(m => m.userId === input.userId);
    if (!target || target.status !== "INVITED") return;
    await judgeChange(
      rt,
      head,
      "cancel",
      { members: head.link.members.filter(m => m.userId !== input.userId) },
      tx,
    );
    await queueGroupChange(rt, tx, input.conversationId, {
      kind: "cancel",
      userIds: [input.userId],
    });
  });
}

// ── accept / decline ────────────────────────────────────────────────────────

/**
 * Accept an invitation: a fresh member secret, held from now, in the accept change.
 * Nothing is asked: the claim records the account's rejoin key when its `group-keys`
 * record holds one (signup or a recovery made it), and none otherwise (an older account
 * gets one at its next recovery).
 */
export async function acceptPrivateInvitation(
  rt: GroupFlowsRuntime,
  input: { conversationId: string },
): Promise<"queued" | "already-member" | "already-queued"> {
  const conversation_id = input.conversationId;
  // The head and the queue are read in the transaction that writes: two taps are serialized
  // on the write lane, and the second sees the first's change.
  const out = await rt.db.runInTransaction(async tx => {
    const head = await logHead(rt.store, input.conversationId, tx);
    if (!head) throw new DomainError("GROUP_UNKNOWN");
    const me = head.link.members.find(m => m.userId === rt.selfUserId);
    // Already a member at this head: the invitation is answered (a second tap).
    if (me?.status === "ACCEPTED") return "already-member" as const;
    if (!me || me.status !== "INVITED") {
      throw new DomainError("NOT_ALLOWED", "there is no invitation to accept");
    }
    // One accept per invitation: a change already queued answers a second tap.
    const queued = (await rt.store.overlaysOf(input.conversationId, tx)).some(
      o => (JSON.parse(o.intent) as { kind: string }).kind === "accept",
    );
    if (queued) return "already-queued" as const;
    // The overlay this writes hides the invitation's card at once (`useMessageRequests`).
    await queueGroupChange(rt, tx, input.conversationId, {
      kind: "accept",
      memberSecret: toBase64(randomBytes(32)),
    });
    return "queued" as const;
  });
  if (out === "queued") logger.info("glog.accept_queued", { conversation_id });
  else logger.info("glog.accept_answered_already", { conversation_id, outcome: out });
  return out;
}

/**
 * A leave or decline already on its way (the group shows as leaving until its
 * receipt): a second tap queues nothing.
 */
async function alreadyLeaving(rt: GroupFlowsRuntime, conversationId: string, tx: Tx) {
  return (await rt.store.overlaysOf(conversationId, tx)).some(o => {
    const kind = (JSON.parse(o.intent) as { kind: string }).kind;
    return kind === "leave" || kind === "decline";
  });
}

/** Decline an invitation: the invitee's own `decline` entry; the invitation is erased when it lands. */
export async function declinePrivateInvitation(
  rt: GroupFlowsRuntime,
  input: { conversationId: string },
): Promise<void> {
  await rt.db.runInTransaction(async tx => {
    const head = await headOrThrow(rt, input.conversationId, tx);
    const me = head.link.members.find(m => m.userId === rt.selfUserId);
    if (!me || me.status !== "INVITED") return;
    if (await alreadyLeaving(rt, input.conversationId, tx)) return;
    await queueGroupChange(rt, tx, input.conversationId, { kind: "decline" });
  });
}

// ── remove, ban, leave, roles, owner ────────────────────────────────────────

export async function removePrivateMember(
  rt: GroupFlowsRuntime,
  input: { conversationId: string; targetUserId: string },
): Promise<void> {
  await rt.db.runInTransaction(async tx => {
    const head = await headOrThrow(rt, input.conversationId, tx);
    const target = head.link.members.find(m => m.userId === input.targetUserId);
    if (!target) return;
    await judgeChange(
      rt,
      head,
      target.status === "ACCEPTED" ? "remove" : "cancel",
      { members: head.link.members.filter(m => m.userId !== input.targetUserId) },
      tx,
    );
    // An invitee is taken back by `cancel`; a member is removed.
    await queueGroupChange(
      rt,
      tx,
      input.conversationId,
      target.status === "ACCEPTED"
        ? { kind: "remove", userIds: [input.targetUserId], ban: false }
        : { kind: "cancel", userIds: [input.targetUserId] },
    );
  });
}

/**
 * Ban: the ban lands in the log's admin layer with the removal (`remove` with
 * `ban`), so every admin device reads it from the log; an invitee is cancelled and banned by
 * the same change kind. The ban is never told to the banned person.
 */
export async function banPrivateMember(
  rt: GroupFlowsRuntime,
  input: { conversationId: string; targetUserId: string },
): Promise<{ removedMember: boolean }> {
  return rt.db.runInTransaction(async tx => {
    const head = await headOrThrow(rt, input.conversationId, tx);
    const target = head.link.members.find(m => m.userId === input.targetUserId);
    if (target) {
      await judgeChange(
        rt,
        head,
        target.status === "ACCEPTED" ? "remove" : "cancel",
        { members: head.link.members.filter(m => m.userId !== input.targetUserId) },
        tx,
      );
    }
    if (target && target.status !== "ACCEPTED") {
      await queueGroupChange(rt, tx, input.conversationId, {
        kind: "cancel",
        userIds: [input.targetUserId],
      });
    }
    // A member, or an account not in the group at all: the ban is the admin layer's (a remove
    // of a non-member lists nobody; the builder refuses it, so a non-member's ban rides a
    // rekey whose layer records it).
    await queueGroupChange(
      rt,
      tx,
      input.conversationId,
      target?.status === "ACCEPTED"
        ? { kind: "remove", userIds: [input.targetUserId], ban: true }
        : { kind: "ban", userId: input.targetUserId },
    );
    return { removedMember: target?.status === "ACCEPTED" };
  });
}

export async function unbanPrivateMember(
  rt: GroupFlowsRuntime,
  input: { conversationId: string; targetUserId: string },
): Promise<void> {
  await rt.db.runInTransaction(async tx => {
    await headOrThrow(rt, input.conversationId, tx);
    await queueGroupChange(rt, tx, input.conversationId, {
      kind: "unban",
      userId: input.targetUserId,
    });
  });
}

/**
 * Leave: the leaver's own entry (`ends_self`); the group is erased from this device
 * when that entry is applied. The owner may not leave (`GROUP_OWNER_CANNOT_LEAVE`): it deletes
 * the group or hands it to an admin first.
 */
export async function leavePrivateGroup(
  rt: GroupFlowsRuntime,
  input: { conversationId: string },
): Promise<void> {
  await rt.db.runInTransaction(async tx => {
    const head = await headOrThrow(rt, input.conversationId, tx);
    const me = head.link.members.find(m => m.userId === rt.selfUserId);
    if (!me) return;
    if (await alreadyLeaving(rt, input.conversationId, tx)) return;
    if (me.status === "INVITED") {
      await queueGroupChange(rt, tx, input.conversationId, { kind: "decline" });
      return;
    }
    if (me.role === "OWNER") {
      throw new DomainError(
        GROUP_OWNER_CANNOT_LEAVE,
        "the owner deletes the group or hands it to an admin before leaving",
      );
    }
    await queueGroupChange(rt, tx, input.conversationId, { kind: "leave" });
  });
}

export async function changePrivateRole(
  rt: GroupFlowsRuntime,
  input: { conversationId: string; targetUserId: string; newRole: "ADMIN" | "MEMBER" },
): Promise<void> {
  await rt.db.runInTransaction(async tx => {
    const head = await headOrThrow(rt, input.conversationId, tx);
    const target = head.link.members.find(m => m.userId === input.targetUserId);
    if (!target) throw new DomainError("NOT_FOUND");
    if (target.role === input.newRole) return;
    const certs = await certsForLink(rt, [...ownerAndSelf(rt, head), input.targetUserId], tx);
    await judgeChange(
      rt,
      head,
      "role",
      {
        members: head.link.members.map(m =>
          m.userId === input.targetUserId ? { ...m, role: input.newRole } : m,
        ),
        certs,
      },
      tx,
    );
    await queueGroupChange(rt, tx, input.conversationId, {
      kind: "role",
      userId: input.targetUserId,
      role: input.newRole,
      certs,
    });
  });
}

/**
 * Hand the owner's role to an admin: the owner's root entry, under the owner key the
 * root this device holds derives, naming the admin's recorded offer; the admin's offered key
 * becomes the log's owner key (the old owner's root is not handed over). The admin's device
 * makes that offer by itself once it reads the promotion (`GroupLogRuntime.offerIfOwed`, owner
 * Nobody taps for it); until it has landed here the transfer is
 * `GROUP_TRANSFER_WITHOUT_OFFER`, said as "try again in a moment". The old owner stays
 * an admin; with `thenLeave` its leave follows as its own change, once the transfer has landed
 * (a child).
 */
export async function transferPrivateOwnership(
  rt: GroupFlowsRuntime,
  input: {
    conversationId: string;
    newOwnerUserId: string;
    thenLeave: boolean;
  },
): Promise<void> {
  await rt.db.runInTransaction(async tx => {
    const head = await headOrThrow(rt, input.conversationId, tx);
    const me = head.link.members.find(m => m.userId === rt.selfUserId);
    if (!me || me.role !== "OWNER" || me.status !== "ACCEPTED") {
      throw new GroupRuleError("GROUP_AUTHOR_NOT_ALLOWED", "only the owner hands it over");
    }
    const offer = await rt.store.offerOf(input.conversationId, input.newOwnerUserId, tx);
    if (!offer) {
      throw new DomainError(
        GROUP_TRANSFER_WITHOUT_OFFER,
        "no offer of the new owner has landed yet",
      );
    }
    const { outboxId } = await queueGroupChange(rt, tx, input.conversationId, {
      kind: "root",
      action: "transfer",
      offerHash: hexOf(offer.hash),
      certs: await certsForLink(rt, [input.newOwnerUserId], tx),
    });
    if (input.thenLeave) {
      await queueGroupChange(
        rt,
        tx,
        input.conversationId,
        { kind: "leave" },
        { parentOutboxId: outboxId },
      );
    }
  });
}

/**
 * Delete the group: `clear.final = { delete }`, signed by the owner key (only the owner
 * deletes). Every member's projection closes and erases.
 */
export async function deletePrivateGroup(
  rt: GroupFlowsRuntime,
  input: { conversationId: string },
): Promise<void> {
  await rt.db.runInTransaction(async tx => {
    const head = await headOrThrow(rt, input.conversationId, tx);
    const me = head.link.members.find(m => m.userId === rt.selfUserId);
    if (!me || me.status !== "ACCEPTED" || me.role !== "OWNER") {
      throw new GroupRuleError("GROUP_AUTHOR_NOT_ALLOWED", "only the owner deletes");
    }
    await queueGroupChange(rt, tx, input.conversationId, { kind: "delete" });
  });
}

// ── settings and rooms ──────────────────────────────────────────────────────

export interface SettingsChange {
  name?: string;
  description?: string;
  avatar?: GroupAvatarRef | null;
  screenshotBlock?: boolean;
  memberListHidden?: boolean;
  backgroundId?: string;
  settingsJson?: string;
}

/** A settings change (a rename included): only the fields it names change. */
export async function updatePrivateSettings(
  rt: GroupFlowsRuntime,
  input: { conversationId: string; changes: SettingsChange },
): Promise<void> {
  await rt.db.runInTransaction(async tx => {
    const head = await headOrThrow(rt, input.conversationId, tx);
    const settings: Partial<GroupSettings> = {};
    const c = input.changes;
    if (c.name !== undefined) settings.name = c.name.trim();
    if (c.description !== undefined) settings.description = c.description;
    if (c.avatar !== undefined) settings.avatar = c.avatar;
    if (c.screenshotBlock !== undefined) settings.screenshotBlock = c.screenshotBlock;
    if (c.memberListHidden !== undefined) settings.memberListHidden = c.memberListHidden;
    if (c.backgroundId !== undefined) settings.backgroundId = c.backgroundId;
    if (c.settingsJson !== undefined) settings.settingsJson = c.settingsJson;
    if (Object.keys(settings).length === 0) return;
    const certs = await certsForLink(rt, ownerAndSelf(rt, head), tx);
    await judgeChange(
      rt,
      head,
      "settings",
      { settings: { ...head.link.settings, ...settings }, certs },
      tx,
    );
    await queueGroupChange(rt, tx, input.conversationId, { kind: "settings", settings, certs });
  });
}

/** The rooms after a change, queued as one `room` change over the head this device holds. */
async function queueRooms(
  rt: GroupFlowsRuntime,
  tx: Tx,
  parentGroupId: string,
  next: (rooms: ReadonlyArray<GroupRoom>) => GroupRoom[],
): Promise<void> {
  const head = await headOrThrow(rt, parentGroupId, tx);
  const rooms = next(head.link.rooms);
  await judgeChange(rt, head, "room", { rooms }, tx);
  await queueGroupChange(rt, tx, parentGroupId, { kind: "room", rooms });
}

export async function createPrivateRoom(
  rt: GroupFlowsRuntime,
  input: {
    parentGroupId: string;
    name: string;
    emoji?: string | null;
    description?: string | null;
  },
): Promise<{ roomId: string; conversationId: string }> {
  const roomId = generateUUID();
  const conversationId = generateUUID();
  await rt.db.runInTransaction(tx =>
    queueRooms(rt, tx, input.parentGroupId, rooms => [
      ...rooms,
      {
        roomId,
        conversationId,
        name: input.name,
        emoji: input.emoji ?? "",
        description: input.description ?? "",
        isDefault: false,
        sortOrder: rooms.length,
      },
    ]),
  );
  return { roomId, conversationId };
}

export async function updatePrivateRoom(
  rt: GroupFlowsRuntime,
  input: {
    roomId: string;
    parentGroupId: string;
    changes: { name?: string; emoji?: string | null; description?: string | null };
  },
): Promise<void> {
  await rt.db.runInTransaction(tx =>
    queueRooms(rt, tx, input.parentGroupId, rooms =>
      rooms.map(r =>
        r.roomId !== input.roomId
          ? r
          : {
              ...r,
              name: input.changes.name ?? r.name,
              emoji: input.changes.emoji === undefined ? r.emoji : (input.changes.emoji ?? ""),
              description:
                input.changes.description === undefined
                  ? r.description
                  : (input.changes.description ?? ""),
            },
      ),
    ),
  );
}

/** A room taken out of the head; erased on every member's phone when the entry is applied. */
export async function deletePrivateRoom(
  rt: GroupFlowsRuntime,
  input: { roomId: string; parentGroupId: string },
): Promise<void> {
  await rt.db.runInTransaction(tx =>
    queueRooms(rt, tx, input.parentGroupId, rooms => rooms.filter(r => r.roomId !== input.roomId)),
  );
}

// ── block, exceptions ───────────────────────────────────────────────────────

/** Whether this account blocked `conversationId` as a PRIVATE group (its own account record). */
export async function isPrivateGroupBlocked(
  rt: Pick<GroupFlowsRuntime, "db">,
  conversationId: string,
): Promise<boolean> {
  const rec = await rt.db.getFresh<{ body: string }>(
    `SELECT body FROM account_records_local WHERE kind = 'group-block' AND key = ? AND deleted = 0`,
    [conversationId],
  );
  return !!rec && (JSON.parse(rec.body) as { blocked?: boolean }).blocked === true;
}

/**
 * Lift a private group's block: the account's own record, tombstoned, so the next invitation
 * is judged again (`GroupLogRuntime.onInvitation` reads this record). Nothing is told to the
 * group, as its block told nothing.
 */
export async function unblockPrivateGroup(
  rt: GroupFlowsRuntime,
  input: { conversationId: string },
): Promise<void> {
  await rt.db.runInTransaction(async tx => {
    await setGroupBlockRecord(
      { records: rt.records },
      { conversationId: input.conversationId, blocked: false },
      tx,
    );
  });
}

/**
 * Block a private group: the account's own `group-block` record, and the way out — a member
 * leaves (an owner deletes or hands over first, so it is refused by name), an invitee declines
 * (the admin learns only that the invitation was declined).
 */
export async function blockPrivateGroup(
  rt: GroupFlowsRuntime,
  input: { conversationId: string },
): Promise<void> {
  await rt.db.runInTransaction(async tx => {
    const head = await logHead(rt.store, input.conversationId, tx);
    await setGroupBlockRecord(
      { records: rt.records },
      {
        conversationId: input.conversationId,
        blocked: true,
        name: head?.link.settings.name ?? null,
      },
      tx,
    );
    const me = head?.link.members.find(m => m.userId === rt.selfUserId);
    if (!head || !me) return;
    if (me.status === "INVITED") {
      await queueGroupChange(rt, tx, input.conversationId, { kind: "decline" });
    } else if (me.role === "OWNER") {
      throw new DomainError(
        GROUP_OWNER_CANNOT_LEAVE,
        "the owner deletes the group or hands it to an admin before leaving",
      );
    } else {
      await queueGroupChange(rt, tx, input.conversationId, { kind: "leave" });
    }
  });
}

const EXEMPT_FIELD = {
  ghostTrailExempt: "ghost_trail",
  walletCloakExempt: "wallet_cloak",
  voiceMaskExempt: "voice_mask",
} as const;

/**
 * One exception of this account in a private group, in ONE transaction:
 *  - the own record `group-exempt:<conv>`, the three flags MERGED from what it holds;
 *  - the `group.exempt` deposit to every other ACCEPTED member, only when what members may
 *    know (Ghost Trail, Wallet Cloak) changed: Voice Mask is this account's own matter.
 * No presence flag moves: online status and last seen follow Ghost Trail alone, for every
 * contact (`DoorKeeper.showsPresenceTo`).
 */
export async function setPrivateGroupException(
  rt: GroupFlowsRuntime,
  input: { conversationId: string; flag: PrivacyExceptionFlag; value: boolean },
): Promise<void> {
  const setAt = rt.now?.() ?? Date.now();
  await rt.db.runInTransaction(async tx => {
    const held = (await rt.records.read("group-exempt", input.conversationId, tx)) as
      | Partial<GroupExemptBody>
      | { deleted: true }
      | null;
    const was = {
      ghost_trail: held !== null && "ghost_trail" in held && held.ghost_trail === true,
      wallet_cloak: held !== null && "wallet_cloak" in held && held.wallet_cloak === true,
      voice_mask: held !== null && "voice_mask" in held && held.voice_mask === true,
    };
    // MUTATION: the flags not merged from the record — a Ghost Trail change restates Voice Mask as off.
    const now = { ...was, [EXEMPT_FIELD[input.flag]]: input.value };
    await setGroupExemptRecord(
      { records: rt.records },
      {
        conversationId: input.conversationId,
        ghostTrail: now.ghost_trail,
        walletCloak: now.wallet_cloak,
        voiceMask: now.voice_mask,
        setAt,
      },
      tx,
    );
    const head = await logHead(rt.store, input.conversationId, tx);
    if (!head) return;
    const members = head.link.members.filter(
      m => m.status === "ACCEPTED" && m.userId !== rt.selfUserId,
    );
    if (now.ghost_trail !== was.ghost_trail || now.wallet_cloak !== was.wallet_cloak) {
      for (const m of members) {
        await queueControl(rt, tx, "group.exempt", m.userId, input.conversationId, {
          ghost_trail: now.ghost_trail,
          wallet_cloak: now.wallet_cloak,
          set_at: setAt,
        });
      }
    }
  });
}
