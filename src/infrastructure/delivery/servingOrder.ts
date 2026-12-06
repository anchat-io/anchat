/**
 * The order a device starts serving its account in: the account records' first
 * listing commits, THEN the mailbox is registered and first pulled.
 *
 * Why the pull must not go first: the listing lays the account's DM conversations (a device
 * added to the account holds no own copy of the requests and accepts that drew them,
 * `layDmFromRecord`), and the DM event applier drops for good a deposit about a conversation
 * this device does not hold (`DM_UNKNOWN_CONVERSATION`, `dmEventApplier.ts`). Seen on
 * phones: the XR, admitted as a new device of the Pixel's account, pulled its waiting receipts
 * before its listing and dropped them; the chats came minutes later.
 *
 * A listing that fails throws here, before anything is registered or pulled: the serving run
 * fails as a failed register does, and the next serving run lists again (`ensureListed`
 * forgets a failed listing). Nothing waits in between: an unregistered device has no mailbox
 * to pull (`MailboxPuller.pullAll` reads none).
 */
export async function listRecordsThenServe(deps: {
  records: { listFirst(): Promise<void> };
  delivery: { serving(): Promise<void> };
}): Promise<void> {
  await deps.records.listFirst();
  await deps.delivery.serving();
}
