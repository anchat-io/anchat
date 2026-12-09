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
import { RESTORE_SNAPSHOT_FINISHED } from "@/data/repositories/AccountRestoreRepository";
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
 * What re-queues the conversations an own device's key package left owed
 * (`archive_open_owed`). A reconcile settles its owed row only once it reaches its reopen step;
 * one that returns or fails before (this device's registration pending, the conversation not
 * stored yet, the participant row not confirmed by the server yet, a fetch that failed) is
 * asked again when the fact that blocked it changes, never on a timer:
 *
 *   - `package`  a part landed: each owed conversation at once, and told its key arrived;
 *   - `boot`, `live`  the stack started, the account went live: at once;
 *   - `registered`  this device's registration landed;
 *   - `snapshot`  the snapshot finished (conversation and participant rows stored);
 *   - `connected`, `foreground`  the socket came back, the app came to the front (what a
 *     failed fetch waits for);
 *   - `stored`, `participant`  an owed conversation's row, or its participants, changed here
 *     (watched per owed conversation, dropped once it is settled).
 *
 * The facts after `live` go through the reconcile's floor (`immediate: false`): they can repeat.
 *
 * Nothing is owed but by a package (`oweOpen`, in the part's apply, which says
 * `ARCHIVE_PACKAGE_APPLIED`): once a read found nothing owed, only a part landing reads again.
 * The other facts happen all the time on every device (the socket, the front, a chat's row), and
 * each read was a turn of the write connection for a table that is empty but on a new phone.
 */
export type OwedOpenTrigger =
  | "package"
  | "boot"
  | "live"
  | "registered"
  | "snapshot"
  | "connected"
  | "foreground"
  | "stored"
  | "participant";

const IMMEDIATE: ReadonlySet<OwedOpenTrigger> = new Set(["package", "boot", "live"]);

/** This device's registration landed (`CompositionRoot`'s own topic). */
export const OWN_DEVICE_REGISTERED = "own_device_registered";

export interface OwedOpensDeps {
  emitter: { on(topic: string, fn: () => void): () => void };
  onConnected(fn: () => void): () => void;
  onForeground(fn: () => void): () => void;
  /** The owed conversations, in list order (`listOpenOwed`). */
  listOwed(): Promise<string[]>;
  /** Whether one conversation is still owed (`isOpenOwed`): a lookup by its key. */
  isOwed(conversationId: string): Promise<boolean>;
  requestReconcile(conversationId: string, immediate: boolean): void;
  keyArrived(conversationId: string): void;
  run(label: string, work: () => Promise<unknown>): void;
}

export function wireOwedArchiveOpens(deps: OwedOpensDeps): {
  requeue(trigger: OwedOpenTrigger): void;
  dispose(): void;
} {
  /** Per owed conversation, its row's and its participants' topics. */
  const watched = new Map<string, () => void>();
  let disposed = false;
  /** The last read found nothing owed, and no part has landed since. */
  let noneOwed = false;
  /** Parts landed so far: a read that began before one landed says nothing of it. */
  let partsLanded = 0;

  const watch = (owed: readonly string[]) => {
    const now = new Set(owed);
    for (const [id, off] of watched) {
      if (!now.has(id)) {
        off();
        watched.delete(id);
      }
    }
    for (const id of owed) {
      if (watched.has(id)) continue;
      const offs = [
        // MUTATION: not watched — an owed open blocked on a conversation not stored yet
        //   waits for the next start.
        deps.emitter.on(`conversation_meta_changed:${id}`, () => one(id, "stored")),
        // MUTATION: not watched — one blocked on a participant row not confirmed yet waits.
        deps.emitter.on(`participants_changed:${id}`, () => one(id, "participant")),
      ];
      watched.set(id, () => offs.forEach(off => off()));
    }
  };

  const all = (trigger: OwedOpenTrigger) => {
    if (trigger === "package") {
      partsLanded++;
      noneOwed = false;
    }
    deps.run("archiveCrypto.owed_opens", async () => {
      if (disposed) return;
      // MUTATION: read on every fact — a write-connection turn per reconnect, foreground and
      //   registration on every device, for a table nothing has written to.
      if (noneOwed) return;
      const landedBefore = partsLanded;
      const owed = await deps.listOwed();
      watch(owed);
      if (owed.length === 0) {
        // MUTATION: set whatever landed meanwhile — a part's owed chats are skipped on reconnect.
        if (landedBefore === partsLanded) noneOwed = true;
        return;
      }
      logger.info("archiveCrypto.owed_opens_queued", { trigger, conversations: owed.length });
      for (const conversationId of owed) {
        deps.requestReconcile(conversationId, IMMEDIATE.has(trigger));
        if (trigger === "package") deps.keyArrived(conversationId);
      }
    });
  };

  /** One watched conversation's fact: asked again while it is still owed. */
  const one = (conversationId: string, trigger: OwedOpenTrigger) =>
    deps.run("archiveCrypto.owed_opens", async () => {
      if (disposed) return;
      // MUTATION: the whole list, sorted, read again — one per row change of every owed chat.
      if (!(await deps.isOwed(conversationId))) {
        watched.get(conversationId)?.();
        watched.delete(conversationId);
        return;
      }
      logger.info("archiveCrypto.owed_opens_queued", { trigger, conversations: 1 });
      deps.requestReconcile(conversationId, false);
    });

  const offs = [
    deps.emitter.on(ARCHIVE_PACKAGE_APPLIED, () => all("package")),
    // MUTATION: not listened to — a reconcile refused before the registration waits for ever.
    deps.emitter.on(OWN_DEVICE_REGISTERED, () => all("registered")),
    // MUTATION: not listened to — one blocked on rows the snapshot stores waits for the next start.
    deps.emitter.on(RESTORE_SNAPSHOT_FINISHED, () => all("snapshot")),
    // MUTATION: not listened to — a fetch that failed is not asked again until the next start.
    deps.onConnected(() => all("connected")),
    deps.onForeground(() => all("foreground")),
  ];
  return {
    requeue: all,
    dispose: () => {
      disposed = true;
      for (const off of offs) off();
      for (const off of watched.values()) off();
      watched.clear();
    },
  };
}

/**
 * A reconcile the server refused for good (the conversation erased here meanwhile, or the
 * server holding this account no participant of it): what a key package left owed there is
 * settled, removed, never re-queued at every start. Any other failure keeps it: a fact asks
 * again (`wireOwedArchiveOpens`). Returns whether a row was settled.
 */
export async function settleOwedOpenRefused(
  conversationId: string,
  outcome: "closed_meanwhile" | "not_a_participant" | "failed",
  settle: (conversationId: string) => Promise<boolean>,
): Promise<boolean> {
  // MUTATION: settled on any failure — a fetch that failed once leaves the chat locked for good.
  if (outcome === "failed") return false;
  const settled = await settle(conversationId);
  if (settled) logger.info("archiveCrypto.owed_open_refused", { conversationId, outcome });
  return settled;
}
