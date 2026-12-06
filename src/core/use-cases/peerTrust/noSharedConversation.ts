/**
 * The server refused another account's keys: this account shares no
 * conversation with it.
 *
 * `roster.chain`, `roster.fetch` and `prekeys.fetch` answer only the account
 * itself or a caller sharing a conversation with it — a group of any model, a
 * DM, a DM request the caller created. Its own error, never NOT_FOUND (an
 * account that has published nothing) and never a failure to reach the
 * server: "you may not see it", "there is nothing to see" and "nothing
 * answered" are three facts, and a screen or a retry loop that mixed them up
 * would either tell the user a contact has no devices or ask forever.
 *
 * Final for now, not forever: it holds until the two share a conversation —
 * an accepted request, an admission — and the next fetch after that answers.
 *
 * NOT ASKED IS THE SAME OUTCOME, AND A DIFFERENT FACT. A
 * device that holds no relation with an account does not ask the server for its
 * keys at all (the question itself would tell the server whom this account
 * looks at), and a contact whose door is not open cannot be asked through it
 * yet. Both leave the caller where the server's refusal leaves it — no keys,
 * until a relation or a door appears — so they are this error, and each says
 * which it is in `reason`, in its message and in every log line that names it.
 */

import { RpcError } from "@/infrastructure/sync/types";

/** The reason the server names (oramahost `ReasonNoSharedConversation`). */
const NO_SHARED_CONVERSATION = "no_shared_conversation";

/**
 * Why no keys: the server refused (`server-refused`); this device holds no
 * relation with the account and asked nothing (`no-relation`); the account is a
 * contact and no door of its is open to read through (`no-open-door`).
 */
export type KeysNotServedReason = "server-refused" | "no-relation" | "no-open-door";

const NOT_SERVED_TEXT: Record<KeysNotServedReason, string> = {
  "server-refused": "its keys are not served to this account",
  "no-relation": "this device holds no relation with it, so nothing was asked",
  "no-open-door": "it is a contact and no door of its is open to read its keys through",
};

export class NoSharedConversationError extends Error {
  constructor(
    readonly peerUserId: string,
    readonly reason: KeysNotServedReason = "server-refused",
  ) {
    super(`no conversation shared with ${peerUserId}: ${NOT_SERVED_TEXT[reason]}`);
    this.name = "NoSharedConversationError";
  }
}

/** Is `err` the server's key-fetch refusal for an account we share nothing with? */
export function isNoSharedConversationRefusal(err: unknown): boolean {
  return (
    err instanceof RpcError &&
    err.code === "AUTH_FORBIDDEN" &&
    err.details?.reason === NO_SHARED_CONVERSATION
  );
}
