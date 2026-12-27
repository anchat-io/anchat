/**
 * After an app update, every message this account's earlier build could not
 * read is asked again.
 *
 * A body naming a cipher suite or a sealed extension the build does not know is
 * stored `update-required` ("Update the app to read this message"). An update is
 * exactly what may open it — but the verdict is drawn from the row without a
 * decrypt (`shutFlagsFor`), and only a reopen pass of its conversation judges it
 * again.
 *
 * TWO STEPS, AND THE OWED PASS IS A STORED FACT:
 *   1. The sweep (`sweepUpdateRequiredAfterUpdate`): when the running build
 *      differs from the one this account last ran, ONE transaction puts every
 *      `update-required` verdict back to `awaiting-key` (reason `build-changed`);
 *      after the commit the running build is stored. A kill between the two
 *      sweeps again at the next boot and finds nothing to move: harmless.
 *   2. The pass (`reopenConversationsAwaitingKey`): at EVERY boot once the device
 *      acts, and at every reconnect, the conversations holding rows
 *      `awaiting-key` are listed from the rows themselves and queued for a reopen.
 *      So a pass lost to a kill, or failed on an offline first boot, is asked
 *      again at the next boot or connection: the rows' state is what is owed,
 *      never a queue in memory. A row this build still cannot read is judged
 *      `update-required` again by that pass, by name.
 *
 * Which readers: the group and archive readers store `update-required` (the live
 * apply and both reopen passes, `groupOpenState`); their reopen is the key
 * reconcile this pass queues. A direct message's unreadable body is judged at
 * each decrypt and stored as no verdict. A reader that comes to store the state
 * for a conversation the reconcile does not reopen (a device-only one) owes its
 * own pass: this sweep moves its rows, it does not reopen them.
 *
 * Where the last build is kept: the account's boot flags, per-account
 * phone-store keys (as the backfill's). A sign-out clears it, and the next boot then
 * sweeps — harmless.
 */

import phoneStorage from "@/infrastructure/phoneStore/phoneStorage";

import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";

/** The per-account key of the build this account last ran. */
export const lastRunBuildKey = (userId: string) => `@anchat:last_run_build:${userId}`;

export interface UpdateRequiredSweepDeps {
  userId: string;
  /** The running build (the native build number), or null when the binary reports none. */
  runningBuild: string | null;
  db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };
  nowIso?: () => string;
}

export type UpdateRequiredSweepResult =
  | { kind: "same-build" }
  | { kind: "build-unknown" }
  | { kind: "swept"; rows: number };

export async function sweepUpdateRequiredAfterUpdate(
  deps: UpdateRequiredSweepDeps,
): Promise<UpdateRequiredSweepResult> {
  // A binary that reports no build cannot tell an update from a relaunch: said,
  // and nothing is swept or stored.
  if (!deps.runningBuild) {
    logger.error("messages.update_sweep_build_unknown", undefined, {});
    return { kind: "build-unknown" };
  }
  const key = lastRunBuildKey(deps.userId);
  const last = await phoneStorage.getItem(key);
  if (last === deps.runningBuild) return { kind: "same-build" };

  const now = (deps.nowIso ?? (() => new Date().toISOString()))();
  const rows = await deps.db.runInTransaction(async tx => {
    const found = await tx.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM message_open_state WHERE state = 'update-required'`,
    );
    // MUTATION: this UPDATE removed — the rows stay "Update the app" on the updated build.
    await tx.execute(
      `UPDATE message_open_state
          SET state = 'awaiting-key', reason = 'build-changed', recorded_at = ?
        WHERE state = 'update-required'`,
      [now],
    );
    return found?.n ?? 0;
  });
  await phoneStorage.setItem(key, deps.runningBuild);
  logger.info("messages.update_sweep", {
    from_build: last,
    to_build: deps.runningBuild,
    rows,
  });
  return { kind: "swept", rows };
}

export interface AwaitingKeyPassDeps {
  messages: { listConversationsWithRowsAwaitingKey: () => Promise<string[]> };
  /** Queue a reopen pass for a conversation (the key reconcile, which reopens its rows). */
  requestReopen: (conversationId: string) => void;
}

/**
 * Queue a reopen for every conversation holding rows `awaiting-key`, read from
 * the rows. Run at every boot once the device acts, after the sweep, and
 * at every reconnect. The reconcile it queues has its own per-conversation
 * cooldown, so a reconnect storm asks each conversation at most once a cooldown.
 */
export async function reopenConversationsAwaitingKey(
  deps: AwaitingKeyPassDeps,
  trigger: "boot" | "reconnect",
): Promise<string[]> {
  // MUTATION: this pass removed — a kill or an offline first boot leaves the swept
  //   rows waiting for good: their keys are here, so no arrival reopens them.
  const conversations = await deps.messages.listConversationsWithRowsAwaitingKey();
  if (conversations.length > 0) {
    logger.info("messages.awaiting_key_reopen", { trigger, conversations: conversations.length });
  }
  for (const conversationId of conversations) deps.requestReopen(conversationId);
  return conversations;
}
