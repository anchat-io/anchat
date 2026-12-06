/**
 * What a private group's membership flows run with.
 *
 * A private group IS its log: every flow queues one change (`enqueueGroupLogChange`) in a
 * local transaction and returns; the write loop builds the entry against the head it reads,
 * sends it, and applies what landed (the projection the screens read moves then). What
 * exists before the account's stack serves the account is the log's store and the outbox;
 * the builder and the applier come with the stack (`log()`), which a create waits for.
 *
 * The composition root installs it once (`installGroupFlows`) and the use cases of
 * `groups/index.ts` ask for it by name. Asking before it is installed throws
 * `GroupFlowsNotWiredError`: a private group write that reaches nothing fails loudly, never
 * as a silent no-op (the rule of `delivery/interfaces.ts`).
 */
import type { LocalDb, Tx } from "@/infrastructure/db";
import type { RuleContext } from "@/data/crypto/v2/groupRules";
import type { RosterHead } from "@/data/crypto/v2/glogState";
import type { TierCert } from "@/data/crypto/v2/tierCert";
import type { AccountRecords } from "@/infrastructure/records/AccountRecordSync";
import type { GroupLogStore } from "@/infrastructure/grouplog/GroupLogStore";
import type { GroupLogOutboxPort } from "@/infrastructure/grouplog/GroupLogWriter";
import type { GroupLogStack } from "@/infrastructure/grouplog/wiring";

export class GroupFlowsNotWiredError extends Error {
  constructor() {
    super("group-flows-not-wired: the private group flows are not installed for this account");
    this.name = "GroupFlowsNotWiredError";
  }
}

/** A key the flows need and this device holds no pin of: named, never guessed. */
export class AccountKeyUnknownError extends Error {
  constructor(readonly userId: string) {
    super(`account-key-unknown: no pinned account key for ${userId}`);
    this.name = "AccountKeyUnknownError";
  }
}

export interface GroupFlowsRuntime {
  db: LocalDb;
  selfUserId: string;
  accountPublicKey: Uint8Array;
  /** The log's projection store (`group_logs` and its tables), read through the flow's `tx`. */
  store: GroupLogStore;
  outbox: GroupLogOutboxPort;
  /**
   * The account's group log, once this device serves the account (its own roster chain read):
   * what a create builds its genesis with. Throws `GroupFlowsNotWiredError` when it never comes.
   */
  log(): Promise<GroupLogStack>;
  /** The rules' outside facts (the pinned tier key), per call. */
  ruleContext: () => RuleContext;
  /** The account key this device pinned for `userId` (a contact's). Throws `AccountKeyUnknownError`. */
  accountKeyOf(userId: string): Promise<Uint8Array>;
  /**
   * Rev. 25 #4: `userId`'s roster head as this device verified it through their 1:1 door (the
   * roster it holds verified, or a `door.keys` read now). What an invite records.
   */
  verifiedRosterHead(userId: string): Promise<RosterHead>;
  /** Tier certificates this device holds, by account (`tier_certs`): the cached cert, or null. */
  certOf(userId: string, tx?: Tx): Promise<TierCert | null>;
  /** The account's own records (`group-block`, `group-exempt`). */
  records: AccountRecords;
  now?: () => number;
}

let installed: GroupFlowsRuntime | null = null;

/** The composition root installs the flows once the account's stack is built, and `null`s them at teardown. */
export function installGroupFlows(runtime: GroupFlowsRuntime | null): void {
  installed = runtime;
}

export function groupFlowsOf(): GroupFlowsRuntime {
  if (!installed) throw new GroupFlowsNotWiredError();
  return installed;
}

/** The runtime when there is one: for a caller that must not throw (a purge). */
export function groupFlowsIfWired(): GroupFlowsRuntime | null {
  return installed;
}
