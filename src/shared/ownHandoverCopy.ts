/**
 * What a device added to the account says while its sibling hands the account over.
 * The notice (`OwnHandoverNotice`) draws one
 * of these from what the device holds (`ownHandoverState`), never from a timer.
 *
 * It also says plainly what does NOT come over: each device holds only what was delivered to it,
 * so the history of direct chats and private groups stays on the old device; a public group's
 * history comes with its archive keys.
 */

/** A device named by its label, or "your other device" when the roster names it nothing. */
function deviceOf(name: string): string {
  const trimmed = name.trim();
  return trimmed === "" ? "your other device" : trimmed;
}

export const OWN_HANDOVER_COPY = {
  /** The hand-over is owed and on its way (or something of it has arrived). */
  bringing: (deviceName: string) => `Bringing your chats from ${deviceOf(deviceName)}…`,
  /** This device asked, the ask reached the sibling, and nothing has come back. */
  waiting: (deviceName: string) => `Waiting for ${deviceOf(deviceName)} to come online`,
  /** Under either title: what the hand-over brings and what it leaves behind. */
  detail:
    "Names, pictures and your private groups come over from it. The history of your direct " +
    "chats and private groups stays on that device; only public groups bring their history.",
  /** Under "waiting": what the person can do about it. */
  waitingHint: (deviceName: string) => `Open AnChat on ${deviceOf(deviceName)}.`,
  /** The arrival's profile row, waiting for the sibling the hand-over comes from. */
  profileWaitsFor: (deviceName: string) =>
    `Waiting for ${deviceOf(deviceName)}. Open AnChat on it.`,
  /** The same after a recovery, waiting for any device the account kept. */
  profileWaitsForAny: "Waiting for one of your other devices. Open AnChat on it.",
} as const;
