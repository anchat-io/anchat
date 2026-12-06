/**
 * A killed app's push wake goes straight to its mailbox.
 *
 * The wake used to wait for the serving run (`listRecordsThenServe`): the account records'
 * listing, `mailbox.register`, the serving pull and the whole retry pass — on the socket and the
 * write lane the wake's own pull needed, with the sync engine's catch-up beside it. 8.6-12.5 s
 * from the push to the notification on the Seeker.
 *
 * Here the wake's stack (`goLive("wake")`, its admission held) pulls against the mailbox this
 * device already registered (`mailbox_state`), once the account's records were listed on it:
 *
 *  - NOT LISTED (`account_records_listed`, local 0328): the serving run first, as ever — the
 *    listing lays the DM chats, and a deposit for a DM this device does not hold yet is dropped
 *    for good (`servingOrder.ts`);
 *  - NO KEPT MAILBOX: the serving run first (it registers);
 *  - otherwise the relations are built (a deposit opens through them) and the mailbox is pulled.
 *    The register is not asked again (the kept mailbox stands; a page naming another takes it,
 *    `MailboxPuller`), and the retry pass is left to the next serving run.
 *
 * A pull the server refuses because this session is not this device's (DEVICE_UNBOUND,
 * DEVICE_SESSION_MISMATCH: the server lost a binding the device kept) is the serving run's too:
 * the refusal rebinds, and the run waits for the admission it makes. Every other failure is the
 * pull's own and goes to the caller as it came.
 */

import { wakeMark } from "@/infrastructure/notify/wakeMark";
import { RpcError, isSessionBindingRefusal } from "@/infrastructure/sync/types";

export interface WakePullDeps {
  /** A whole listing of the account's records committed on this device (local 0328). */
  listed: () => Promise<boolean>;
  /** This device holds the mailbox the server registered for it (`mailbox_state`). */
  keptMailbox: () => Promise<boolean>;
  /** The account's relations, built: what a deposit opens through. */
  buildRelations: () => Promise<void>;
  /** Pull and open; the puller posts what each page it commits is owed. */
  pull: () => Promise<void>;
}

/** `pulled`: the mailbox was pulled. `serve_first`: the serving run must go first; nothing pulled. */
export type WakePullOutcome = "pulled" | "serve_first";

export async function wakePull(deps: WakePullDeps): Promise<WakePullOutcome> {
  // MUTATION: pulled before the listing — a DM's deposit on a device that holds no chat for it
  //   yet is dropped for good.
  if (!(await deps.listed())) return "serve_first";
  // MUTATION: pulled with no mailbox kept — the puller reads nothing ("unregistered").
  if (!(await deps.keptMailbox())) return "serve_first";
  await deps.buildRelations();
  // The wake's timeline (`wakeMark`).
  wakeMark("wake_pull_ready");
  try {
    await deps.pull();
  } catch (err) {
    // MUTATION: thrown as any failure — a binding the server lost fails the wake, never rebound.
    if (err instanceof RpcError && isSessionBindingRefusal(err.code)) return "serve_first";
    throw err;
  }
  return "pulled";
}
