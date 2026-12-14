/**
 * updateConversation — the ONE place a conversation's metadata is edited.
 *
 * ## Why this exists
 *
 * There were two independent implementations of this operation: one in
 * `useConversation` (singular, used by the group-info screen) and one in
 * `useConversations` (plural, used through ConversationsContext). Each opened
 * its own transaction and enqueued its own `conversation.update`, and they had
 * already drifted — the plural one filtered `updates` through an allow-list,
 * the singular one passed the caller's object straight through.
 *
 * That drift is what made an earlier bug survive its first fix: the mirroring rule
 * below was added to the plural implementation, while the screen that edits a
 * description calls the singular one. The fix was correct and simply never ran.
 *
 * Two write paths for one domain operation is the defect, so the operation
 * moves here — a use case — and both hooks call it. The
 * tier gate stays in the hook: that is UI policy about who may edit, not part
 * of the edit itself.
 */

import { isPrivateGroup } from "@/core/use-cases/groups/privateGroup";
import { groupFlowsOf } from "@/core/use-cases/groups/groupFlowsRuntime";
import { avatarRefOf, updatePrivateSettings } from "@/core/use-cases/groups/privateGroupFlows";
import type { LocalDb } from "@/infrastructure/db";
import type { ConversationRepository } from "@/data/repositories/ConversationRepository";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { generateUUID } from "@/shared/uuid";

interface UpdateConversationDeps {
  db: LocalDb;
  conversationRepo: ConversationRepository;
  outbox: OutboxRepository;
  now?: () => Date;
}

/**
 * Columns a client may edit. This MIRRORS the whitelist in
 * `serverless/conversation-update/function.go` and must be kept identical to it
 * — the server is the authority; this copy exists only so a stray field never
 * reaches the outbox at all.
 *
 * Keeping them in sync is not cosmetic. The list this replaced was missing
 * `settings`, `background_id`, `screenshot_block_enabled`, `member_list_hidden`,
 * `max_participants` and `status` (the last two, and `is_public`, are now
 * refused on purpose: NEVER_EDITED), so routing the group screen through it would
 * have silently dropped the avatar-removal write (which patches `settings`) and
 * the chat-background write. A field missing here does not error — it vanishes,
 * which is the exact failure mode this whole use case exists to end.
 */
const EDITABLE: Record<string, true> = {
  name: true,
  description: true,
  public_description: true,
  avatar_url: true,
  avatar_encryption_key: true,
  public_avatar_cid: true,
  slug: true,
  join_allowed_tiers: true,
  screenshot_block_enabled: true,
  member_list_hidden: true,
  background_id: true,
  settings: true,
};

/**
 * Columns an edit never carries: a
 * group's type is fixed when it is created, its end is `conversation.delete`'s,
 * and its size is the tier's. The server refuses each by name; a caller that
 * names one here is a bug in the caller and is told so, not dropped quietly.
 */
const NEVER_EDITED = ["is_public", "status", "max_participants"] as const;

interface UpdateConversationResult {
  /** The changes actually written — after filtering and mirroring. */
  changes: Record<string, unknown>;
  updatedAt: string;
}

export async function updateConversation(
  input: { conversationId: string; updates: Record<string, unknown> },
  deps: UpdateConversationDeps,
): Promise<UpdateConversationResult | null> {
  const { conversationId, updates } = input;
  if (!conversationId) return null;

  for (const k of NEVER_EDITED) {
    if (k in updates && updates[k] !== undefined) {
      throw new Error(`updateConversation: "${k}" is never edited after a group is created`);
    }
  }

  const changes: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(updates)) {
    // `undefined` means "the caller did not provide this", NOT "clear it", and
    // it does not survive JSON. Carrying it forward builds a change set that
    // looks non-empty here and arrives at the server as `{}` — rejected with
    // VALIDATION_FAILED for a field nobody meant to send, while the edit the
    // user actually made appears to do nothing. Clearing a column is `null`.
    if (EDITABLE[k] && v !== undefined) changes[k] = v;
  }
  if (Object.keys(changes).length === 0) return null;

  // A PRIVATE group's settings are a signed `settings` link: every member
  // applies the same change by the same rule, and the screens follow the head. Nothing is
  // written to the row here and no server is asked.
  if (await isPrivateGroup(deps.db, conversationId)) {
    const c = changes;
    const avatarTouched = "avatar_url" in c || "avatar_encryption_key" in c;
    const held = avatarTouched ? await deps.conversationRepo.findById(conversationId) : null;
    const url = "avatar_url" in c ? (c.avatar_url as string | null) : (held?.avatar_url ?? null);
    const key =
      "avatar_encryption_key" in c
        ? (c.avatar_encryption_key as string | null)
        : (held?.avatar_encryption_key ?? null);
    await updatePrivateSettings(groupFlowsOf(), {
      conversationId,
      changes: {
        ...("name" in c ? { name: String(c.name ?? "") } : {}),
        ...("description" in c ? { description: String(c.description ?? "") } : {}),
        ...(avatarTouched ? { avatar: avatarRefOf(url, key) } : {}),
        ...("screenshot_block_enabled" in c
          ? { screenshotBlock: !!c.screenshot_block_enabled }
          : {}),
        ...("member_list_hidden" in c ? { memberListHidden: !!c.member_list_hidden } : {}),
        ...("background_id" in c ? { backgroundId: String(c.background_id ?? "") } : {}),
        ...("settings" in c ? { settingsJson: String(c.settings ?? "") } : {}),
      },
    });
    return { changes, updatedAt: (deps.now?.() ?? new Date()).toISOString() };
  }

  // One description field in the UI, two columns in the database.
  // `createGroup` writes the single description to BOTH `description` and
  // `public_description` for a public group, but the editor only ever wrote
  // `description` — while every public surface reads
  // `public_description || description` (g/[slug], PublicGroupsModal, and the
  // discovery SQL). So the moment a public group was created WITH a description
  // its published text froze at creation, and no later edit could move it.
  // Observed as "new in the group screen, old in the list", and a non-member —
  // who only ever sees the public surfaces — saw the stale text everywhere.
  //
  // The asymmetry between create and edit IS the bug, so create and edit are
  // made symmetric. Skipped when the caller sets `public_description` itself (it
  // owns the value then), and for private groups, where it stays null by the
  // same rule the create use case applies.
  //
  // The photo has the same two columns: `avatar_url`, and `public_avatar_cid`,
  // which the public surfaces read first (`public_avatar_cid || avatar_url`).
  // Setting a photo wrote both, removing one cleared only `avatar_url`, so the
  // list kept showing the removed photo. A change to `avatar_url` on a public
  // group carries the mirror too, unless the caller sets it itself.
  const nextDescription = changes.description;
  const setsDescription = typeof nextDescription === "string" || nextDescription === null;
  const mirrorsDescription = setsDescription && !("public_description" in changes);
  const mirrorsAvatar = "avatar_url" in changes && !("public_avatar_cid" in changes);
  if (mirrorsDescription || mirrorsAvatar) {
    const existing = await deps.conversationRepo.findById(conversationId);
    const isPublic = !!(existing as { is_public?: number | boolean } | null)?.is_public;
    if (isPublic && mirrorsDescription) changes.public_description = nextDescription;
    if (isPublic && mirrorsAvatar) changes.public_avatar_cid = changes.avatar_url;
  }

  const updatedAt = (deps.now?.() ?? new Date()).toISOString();

  await deps.db.runInTransaction(async tx => {
    await deps.conversationRepo.updateLocal(
      conversationId,
      { ...(changes as any), updated_at: updatedAt },
      tx,
    );
    await deps.outbox.enqueue(tx, {
      op: "conversation.update",
      idempotency_key: `${conversationId}:update:${generateUUID()}`,
      conversation_id: conversationId,
      payload: { conversation_id: conversationId, changes, updated_at: updatedAt },
    });
  });

  return { changes, updatedAt };
}
