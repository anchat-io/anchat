/**
 * A notification tap that names a conversation opens it only while this device holds it
 * (Seeker): a private group's message notification outlived the group's erase,
 * and its tap opened the erased chat, empty ("message unavailable", listLen 0). An erase takes the
 * conversation's notifications down (`erasedChatNotifications.ts`), but a notification can still
 * be standing — posted while the erase was in flight, or by a build without it — so the tap asks
 * too.
 *
 * Every route a tap resolves to that names a conversation (`/chat/<id>`, a Space's `/group/<id>`)
 * passes here. The conversation — and the room, when one is named — must be on this device and
 * not erased (`isConversationClosed`, the very rule the writers use to keep an erased conversation
 * erased). Otherwise the tap lands on the chats list, said by name (`push_tap.conversation_gone`,
 * with which fact and whether it was the room; never the id: an erased conversation's id is not
 * the log's to keep).
 */

import { isConversationClosed } from "@/data/repositories/conversationWipes";
import { logger } from "@/infrastructure/logger";
import type { PushTapData } from "@/shared/pushTapRoute";

/** What this device holds of a conversation a tap names. */
export type TapConversationState = "held" | "erased" | "unknown";

/** The route a tap lands on when the conversation it names is not held: the chats list. */
export const CHATS_LIST_ROUTE = "/";

export interface TapConversationDb {
  getFresh<T>(sql: string, args?: readonly unknown[]): Promise<T | null>;
}

/**
 * Read what this device holds of one conversation — on the WRITE connection: a tap right after
 * an erase must see it, and the read connection lags.
 */
export async function tapConversationState(
  db: TapConversationDb,
  conversationId: string,
): Promise<TapConversationState> {
  const fresh = { get: <T>(sql: string, args?: readonly unknown[]) => db.getFresh<T>(sql, args) };
  const row = await fresh.get<{ c: number }>(
    `SELECT 1 AS c FROM conversations WHERE conversation_id = ?`,
    [conversationId],
  );
  if (row === null) return "unknown";
  return (await isConversationClosed(fresh, conversationId)) ? "erased" : "held";
}

/**
 * Where the session is, as a tap reads it. `settling`: restored or finished signing up, not yet
 * decided (`loading`, `pending_encryption`) — a cold-start tap handled then waits for the answer.
 * `signed_out`: nobody is signed in, or the account is leaving. Two facts, never one answer
 * (a tap during the restore was read as signed out and dropped).
 */
export type TapSession = "settling" | "signed_in" | "signed_out";

/** The session's state from the auth store's: only `unauthenticated` or a logout is signed out. */
export function tapSessionOf(status: string, loggingOut: boolean): TapSession {
  if (loggingOut || status === "unauthenticated") return "signed_out";
  return status === "authenticated" ? "signed_in" : "settling";
}

/** The signed-in account's stack as a tap waits for it; each source is injected. */
export interface TapStackSource<I> {
  current(): I | null;
  onChange(listener: () => void): () => void;
  session(): TapSession;
  onAuthChange(listener: () => void): () => void;
}

/**
 * The stack a tap asks, waited for until a FACT decides, never a timer: it is
 * built, or nobody is signed in. A session still being restored, a cold start behind the app
 * lock, or a slow build is waited out; only a session that settles signed out ends the wait
 * with null.
 */
export function stackForTap<I>(source: TapStackSource<I>): Promise<I | null> {
  const now = source.current();
  if (now) return Promise.resolve(now);
  // MUTATION: `settling` read as signed out — a cold-start tap during the restore is dropped.
  if (source.session() === "signed_out") return Promise.resolve(null);
  return new Promise(resolve => {
    const settle = (value: I | null) => {
      offStack();
      offAuth();
      resolve(value);
    };
    const offStack = source.onChange(() => {
      const built = source.current();
      if (built) settle(built);
    });
    const offAuth = source.onAuthChange(() => {
      // MUTATION: the sign-out not heard — a tap waits for a stack that will never be built.
      if (source.session() === "signed_out") settle(null);
    });
  });
}

/** Whether a route a tap resolved to opens a conversation. */
export function tapOpensConversation(url: string): boolean {
  return url.startsWith("/chat/") || url.startsWith("/group/");
}

/**
 * The route a tap really goes to: `url` when it opens no conversation, or the conversation (and
 * the room it names) is held; the chats list otherwise.
 */
export async function guardConversationTap(
  url: string,
  data: Pick<PushTapData, "conversationId" | "roomConversationId">,
  deps: { stateOf(conversationId: string): Promise<TapConversationState> },
): Promise<string> {
  if (!tapOpensConversation(url)) return url;
  const named: { id: string; room: boolean }[] = [];
  if (data.conversationId) named.push({ id: data.conversationId, room: false });
  if (data.roomConversationId) named.push({ id: data.roomConversationId, room: true });
  if (named.length === 0) {
    // A conversation route with no conversation in the data cannot be checked: never opened.
    logger.warn("push_tap.conversation_gone", { state: "unnamed", room: false });
    return CHATS_LIST_ROUTE;
  }
  for (const { id, room } of named) {
    const state = await deps.stateOf(id);
    if (state !== "held") {
      // MUTATION: the state not checked — an erased chat's tap opens it, empty.
      logger.info("push_tap.conversation_gone", { state, room });
      return CHATS_LIST_ROUTE;
    }
  }
  return url;
}
