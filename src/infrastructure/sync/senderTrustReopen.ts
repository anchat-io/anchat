/**
 * What a sender-trust refresh reopens.
 *
 * `SenderTrustRefresher` refreshes a sender's roster when this device could not
 * place something they wrote ("initiator-unverified": no verified roster yet).
 * Two kinds of thing wait on that roster (a third, the messages stored unopened
 * from a DM's fan-out payload, went with that payload: a DM is deposits):
 *
 *   - DEVICE MAIL kept on the server for exactly this reason (`WAITS` in
 *     deviceMail.ts: a profile want, grant or key bundle, a session confirm).
 *     The sender mailed it ONCE; the next fetch happens only on a connect or a
 *     wake, and neither comes. Without a take here the mail waits for ever: the
 *     stranger who asked for a profile was never answered, because the refresh
 *     that made them verifiable healed the messages and forgot the mail.
 *
 *   - MAILBOX DEPOSITS that waited unopened because this device could not
 *     judge the sending device yet (`sender-unverified` / `sender-unlisted`):
 *     asked again at once (a contact's new phone's deposit was
 *     refused for good where it should have waited for this very review).
 *
 * The mail is taken first, in the same follow-up, so one refresh heals both; the
 * deposits are woken last (their pass runs on its own).
 */
export interface SenderTrustReopenDeps {
  /**
   * Fetch and take this sender's device mail that waited (single-flight inside): both waiting
   * reasons are facts about the sender, so another sender's mail is not opened again.
   */
  takeWaitingMail: (userId: string) => Promise<void>;
  /**
   * Make this sender's waiting mailbox deposits that `cause` can change due and ask them again
   * (`SENDER_TRUST_REVIEWED`): a roster read answers the devices it may list, a session landing
   * the messages behind its handshake.
   */
  wakeWaitingDeposits: (userId: string, cause: ReopenCause) => Promise<void> | void;
}

/** Why the follow-up runs: a roster was read (`refreshed`), or a session of theirs landed (`woken`). */
export type ReopenCause = "refreshed" | "woken";

export async function reopenAfterSenderRefresh(
  userId: string,
  deps: SenderTrustReopenDeps,
  cause: ReopenCause = "refreshed",
): Promise<void> {
  await deps.takeWaitingMail(userId);
  // MUTATION: left out — a deposit that waited on this review waits out the ten-minute round.
  await deps.wakeWaitingDeposits(userId, cause);
}
