/**
 * What the request screen tells the sender before it sends.
 *
 * A message request is identity, not text, and since the profile is encrypted it is the
 * SEND that gives the recipient the sender's card: a `full` grant goes to the recipient's
 * devices with the request. The sender must be told that, in these words, before it
 * taps. One constant, so the screen and the spec that holds it cannot drift.
 */
export const REQUEST_SHARES_IDENTITY_TEXT =
  "Your name and photo will be shared with them when you send this request.";

/**
 * What the chat of a friendship says while it cannot reach the friend yet:
 * this account accepted, the requester has not been heard from since, and no door of
 * theirs is held (`awaitsPeerDevice`) — the accept went to a device that is gone, and every
 * message waits. The composer stays open; the messages show as waiting.
 */
export const PEER_DEVICE_WAIT_TEXT = "Waiting for this contact's device";
