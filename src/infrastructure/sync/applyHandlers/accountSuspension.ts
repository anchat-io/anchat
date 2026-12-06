/**
 * SyncEngine apply handlers for the account's suspension.
 *
 * Event coverage (topic: user/<uid>/account, which only the server writes to:
 * the admin-only `account-suspend-admin` appends both):
 *
 *   account.suspended:  user_id, reason (a report kind), until (epoch ms | null), server_seq
 *   account.reinstated: user_id, server_seq
 *
 * Both are laid by their seq (AccountSuspensionRepository) and emit
 * `account_suspension_changed` after the commit; then the outbox is told
 * (`noteSuspensionChanged`): a lift releases every row that waited on
 * ACCOUNT_SUSPENDED, a suspension makes the selector hold the gated ones.
 */

import {
  layReinstated,
  laySuspension,
  reinstatedEventOf,
  suspendedEventOf,
} from "@/data/repositories/AccountSuspensionRepository";
import type { ApplyHandler, SyncEngine } from "@/infrastructure/sync/SyncEngine";

export interface AccountSuspensionApplyDeps {
  /** This device's account. */
  selfUserId: () => string | null;
  /** The suspension changed: the outbox releases or holds what it touches. */
  noteSuspensionChanged: () => void;
}

const sameAccount = (type: string, userId: string, deps: AccountSuspensionApplyDeps) => {
  // MUTATION: the check dropped — another account's suspension drawn here.
  if (userId !== deps.selfUserId()) throw new Error(`${type}: a suspension of another account`);
};

export const applyAccountSuspended =
  (deps: AccountSuspensionApplyDeps): ApplyHandler =>
  async (data, tx) => {
    const row = suspendedEventOf(data);
    sameAccount("account.suspended", row.user_id, deps);
    await laySuspension(tx, row);
    tx.emit("account_suspension_changed");
    deps.noteSuspensionChanged();
  };

export const applyAccountReinstated =
  (deps: AccountSuspensionApplyDeps): ApplyHandler =>
  async (data, tx) => {
    const { user_id, seq } = reinstatedEventOf(data);
    sameAccount("account.reinstated", user_id, deps);
    await layReinstated(tx, user_id, seq);
    tx.emit("account_suspension_changed");
    deps.noteSuspensionChanged();
  };

export function registerAccountSuspensionApplyHandlers(
  engine: SyncEngine,
  deps: AccountSuspensionApplyDeps,
): void {
  engine.registerHandler("account.suspended", applyAccountSuspended(deps));
  engine.registerHandler("account.reinstated", applyAccountReinstated(deps));
}
