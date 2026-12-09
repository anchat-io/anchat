/**
 * The applier of `archive.keys`: a part of the history keys an own device handed this one when
 * it was added to the account (`queueArchiveKeyPackage`, `archiveKeyPackage.ts`), registered
 * beside the contacts' (its row is `dm.control`, planned by the contacts' planner).
 *
 * In the deposit's transaction, with no network:
 *   1. only from this account (the certificate's proved sender; the sender rule `own-devices`
 *      says so first);
 *   2. each key verified (its id is the hash of its key) and stored readable at once, its era
 *      unknown: never writable on another device's word alone;
 *   3. each era the sender held kept as a CLAIM (`archive_key_era_claims`), judged later by
 *      this device's own chain (`reconcileArchive`);
 *   4. the part recorded as arrived (`own_handover_key_parts`: the arrival's "Your groups" row
 *      counts a package complete by it);
 *   5. each conversation it carried keys for owed one reconcile (`archive_open_owed`), which
 *      reopens its rows; queued after the commit in the order the chat list shows them
 *      (`ARCHIVE_PACKAGE_APPLIED`), and again at every start while owed.
 *
 * A part this build cannot read is dropped by name; a key whose id is not its hash is refused
 * alone. What a lost part carried, the new device asks for as it asks for any key.
 */

import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";
import type { ArchiveKeyRepository } from "@/data/repositories/ArchiveKeyRepository";
import type { OwnHandoverRepository } from "@/data/repositories/OwnHandoverRepository";
import {
  ArchiveKeyPackageError,
  decodeArchiveKeyPart,
  verifyArchiveKeyPart,
} from "@/data/crypto/v2/archiveKeyPackage";
import type { DmRegistrar, OpenedDmEvent } from "./interfaces";
import type { ByteControlBody } from "./contactDelivery";

/**
 * A part of an own device's key package was applied (payload-less: a catch-up's coalescing
 * keeps the topic). The conversations it left owed are read from the table and their
 * reconciles queued, in list order.
 */
export const ARCHIVE_PACKAGE_APPLIED = "archive_package_applied";

export interface ArchiveKeysDeliveryDeps {
  selfUserId: string;
  archiveKeys: Pick<ArchiveKeyRepository, "save" | "saveEraClaim" | "oweOpen">;
  /** Where the arrival reads which parts of a package arrived. */
  handover: Pick<OwnHandoverRepository, "keyPartApplied">;
  /** Seals a key for storage (the wrap key's seal). */
  sealKey: (key: Uint8Array) => Promise<string>;
  now: () => Date;
}

export type ArchiveKeysOutcome =
  | { kind: "applied"; keys: number; conversations: number; refused: number; claims: number }
  | { kind: "not-own" }
  | { kind: "malformed" }
  | { kind: "unreadable"; reason: string };

export async function applyArchiveKeysPart(
  e: Pick<OpenedDmEvent, "sender" | "body">,
  tx: Tx,
  deps: ArchiveKeysDeliveryDeps,
): Promise<ArchiveKeysOutcome> {
  // MUTATION: any sender — a contact plants keys (and their eras) on this device.
  if (e.sender.userId !== deps.selfUserId) return { kind: "not-own" };
  const inner = (e.body as ByteControlBody | null)?.inner;
  if (!inner) return { kind: "malformed" };
  let part;
  try {
    part = decodeArchiveKeyPart(inner);
  } catch (err) {
    if (err instanceof ArchiveKeyPackageError) return { kind: "unreadable", reason: err.reason };
    throw err;
  }
  const verified = verifyArchiveKeyPart(part);
  const nowIso = deps.now().toISOString();
  const conversations = new Set<string>();
  let claims = 0;
  for (const key of verified.keys) {
    await deps.archiveKeys.save(
      {
        conversation_id: key.conversationId,
        key_id: key.keyId,
        sealed_key: await deps.sealKey(key.key),
        created_at: nowIso,
        // Readable at once, never writable on the sender's word: the claim below waits for
        // this device's chain.
        group_state_hash: null,
      },
      tx,
    );
    if (key.groupStateHash !== null) {
      await deps.archiveKeys.saveEraClaim(
        {
          conversation_id: key.conversationId,
          key_id: key.keyId,
          group_state_hash: key.groupStateHash,
          claimed_by_user_id: e.sender.userId,
          created_at: nowIso,
        },
        tx,
      );
      claims++;
    }
    conversations.add(key.conversationId);
  }
  // MUTATION: owed after the commit — a kill between the two leaves chats shut until opened.
  for (const conversationId of conversations) {
    await deps.archiveKeys.oweOpen(conversationId, nowIso, tx);
  }
  // This part arrived, in its own transaction: what the arrival counts a package complete by.
  await deps.handover.keyPartApplied(
    { packageId: part.packageId, partIndex: part.partIndex, partCount: part.partCount },
    tx,
  );
  tx.emit(ARCHIVE_PACKAGE_APPLIED);
  if (verified.refused.length > 0) {
    logger.warn("archive.keys_refused", {
      refused: verified.refused.map(r => `${r.keyId.slice(0, 8)}:${r.reason}`).join(","),
    });
  }
  logger.info("archive.keys_applied", {
    package: part.packageId.slice(0, 8),
    part: part.partIndex,
    parts: part.partCount,
    keys: verified.keys.length,
    conversations: conversations.size,
    claims,
  });
  return {
    kind: "applied",
    keys: verified.keys.length,
    conversations: conversations.size,
    refused: verified.refused.length,
    claims,
  };
}

export function registerArchiveKeysDelivery(reg: DmRegistrar, deps: ArchiveKeysDeliveryDeps): void {
  reg.registerDmEvent("archive.keys", {
    apply: async (e: OpenedDmEvent, tx: Tx) => {
      const outcome = await applyArchiveKeysPart(e, tx, deps);
      if (outcome.kind === "not-own") logger.warn("dm_event.not_permitted", { type: e.type });
      else if (outcome.kind === "malformed") logger.warn("dm_event.malformed", { type: e.type });
      else if (outcome.kind === "unreadable")
        logger.warn("archive.keys_unreadable", { reason: outcome.reason });
    },
  });
}

/**
 * Queue the reconcile of every conversation an own device's key package left owed, in the
 * order the chat list shows them (`listOpenOwed`): when a part lands (`package`, and each is
 * told its key arrived) and at every boot once the device acts (`boot`), so a kill between the
 * package and the reconciles loses nothing. Returns how many were queued.
 */
export async function queueOwedArchiveOpens(
  trigger: "package" | "boot",
  deps: {
    listOwed: () => Promise<string[]>;
    requestReconcile: (conversationId: string) => void;
    keyArrived: (conversationId: string) => void;
  },
): Promise<number> {
  const owed = await deps.listOwed();
  if (owed.length === 0) return 0;
  logger.info("archiveCrypto.owed_opens_queued", { trigger, conversations: owed.length });
  for (const conversationId of owed) {
    deps.requestReconcile(conversationId);
    if (trigger === "package") deps.keyArrived(conversationId);
  }
  return owed.length;
}
