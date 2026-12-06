/**
 * Where a tap on a `deposit` push leads (iOS).
 *
 * A deposit push names nothing: the server does not know which
 * conversation a deposit is for, so the alert iOS shows carries no
 * conversation, and a tap on it used to open the app and stop there — `main`
 * opened the chat. Until the notification extension
 * composes the alert with the conversation in it, the app finds the place
 * itself: it pulls its mailbox, and goes where what the pull laid in is:
 *
 *  - a new message from someone else → its chat, at that message;
 *  - only a new request → the requests page;
 *  - nothing new since the person last left the app → the chats list.
 *
 * "New" is counted from the moment the person last LEFT the app (`awayMark`:
 * taken when the app goes to the background, and at the stack's start before
 * any pull), not from the tap: a warm app's own foreground pull lays the rows
 * in before the tap handler runs, and a mark taken at the tap saw nothing new
 * and guessed.
 *
 * What counts as "new from someone else" is the one rule the Android
 * notifications are posted by (`owedNotifications`): the same rows, not muted.
 */
import { logger } from "@/infrastructure/logger";
import { resolvePushTapRoute } from "@/shared/pushTapRoute";
import {
  notificationMark,
  owedNotifications,
  type FreshReads,
  type NotificationMark,
} from "./depositNotifications";

/**
 * The place a composed deposit notification names, or null when it names none (the placeholder, a
 * notification about several things): the tap then finds its place by pulling. The hints are
 * written by the extension from the device's own directory and decision; each is read only as what
 * it is (a conversation id, a room id, one of two kinds).
 */
export function depositTapHintRoute(
  hint: unknown,
  roomHint?: unknown,
  toldHint?: unknown,
): string | null {
  // A notification of requests or invitations (`DepositTeller.Told`) names no chat, and a pull
  // lays in no conversation row for a private group's invitation (the follow projects it later),
  // so the tap could not find the requests by pulling and landed on the chats list.
  // MUTATION: the told hint ignored — an invitation's tap opens the chats list.
  if (toldHint === "request") return resolvePushTapRoute({ type: "message_request" });
  if (toldHint === "invitation") return resolvePushTapRoute({ type: "group_invitation" });
  if (typeof hint !== "string" || hint === "") return null;
  // A room's notification names its group and the room inside it, as a server wake does (without the room the tap opened the group's General, and before that the sender's
  // DIRECT chat).
  const room = typeof roomHint === "string" && roomHint !== "" ? roomHint : undefined;
  return resolvePushTapRoute({ conversationId: hint, roomConversationId: room });
}

export type DepositTapPlace =
  | {
      kind: "chat";
      conversationId: string;
      /** The room inside `conversationId` when the message is a room's (the tap opens it). */
      roomConversationId: string | null;
      messageId: string | null;
    }
  | { kind: "requests" }
  | { kind: "none" };

export interface DepositTapDeps {
  db: FreshReads;
  /** The mark taken when the person last left the app; null when none was taken yet. */
  awayMark: () => NotificationMark | null;
  selfUserId: string;
  /** Resolves true once the mailbox can be pulled, false at the bound. */
  whenServing: (budgetMs: number) => Promise<boolean>;
  /** One pull, settled by the pipeline (`MailboxPuller.pull`). */
  pull: () => Promise<void>;
  now?: () => number;
}

/** How long a tap waits for the mailbox: a cold start builds the stack first. */
export const DEPOSIT_TAP_BUDGET_MS = 20_000;

/**
 * The pull, held to what is left of the tap's budget. Offline or a socket lost
 * mid-pull throws, and a pull that never settles is outlasted: either is said by
 * name and the rows already held decide, so the tap is not lost. The pull is not
 * stopped (nothing can stop it); a failure it ends with after the bound is
 * logged too.
 */
async function pullWithin(pull: () => Promise<void>, budgetMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const settled = pull();
    const bound = new Promise<"timeout">(resolve => {
      timer = setTimeout(() => resolve("timeout"), budgetMs);
    });
    const outcome = await Promise.race([settled.then(() => "settled" as const), bound]);
    if (outcome === "timeout") {
      logger.warn("push_tap.deposit_pull_timeout", { budget_ms: budgetMs });
      settled.catch(err =>
        logger.warn("push_tap.deposit_pull_failed", {
          late: true,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  } catch (err) {
    logger.warn("push_tap.deposit_pull_failed", {
      late: false,
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    clearTimeout(timer);
  }
}

export async function placeOfDepositTap(deps: DepositTapDeps): Promise<DepositTapPlace> {
  const now = deps.now ?? Date.now;
  const startedAt = now();
  const before = deps.awayMark() ?? (await notificationMark(deps.db));
  if (await deps.whenServing(DEPOSIT_TAP_BUDGET_MS)) {
    // MUTATION: the pull awaited bare — offline it throws and the tap opens
    // nothing, though the rows held would have led to the chat; a pull that
    // never settles holds the tap for ever.
    await pullWithin(() => deps.pull(), Math.max(0, DEPOSIT_TAP_BUDGET_MS - (now() - startedAt)));
  } else {
    // Said, and the rows already held still decide: the tap is not lost.
    logger.warn("push_tap.deposit_not_pulled", { reason: "mailbox_not_serving" });
  }
  const after = await notificationMark(deps.db);
  // No invitations are passed: the ones a pull laid in are held by the opened teller
  // (`OpenedTeller.invitationLaidIn`), which tells them and forgets them on its own interval; no
  // row of this interval holds one (the follow deletes `group_log_invitations_in` and projects the
  // conversation later, outside the pull). An invitation's tap is routed by the extension's
  // `told` hint instead (`depositTapHintRoute`).
  const owed = await owedNotifications(deps.db, deps.selfUserId, before, after);
  const message = [...owed].reverse().find(o => o.messageId !== null);
  if (message) {
    // MUTATION: the room dropped — a room's message opens its group's General.
    return {
      kind: "chat",
      conversationId: message.conversationId,
      roomConversationId: message.roomConversationId,
      messageId: message.messageId,
    };
  }
  if (owed.length > 0) return { kind: "requests" };
  // MUTATION: a guess here (the newest message held) — a tap opens a chat the
  // push was not for, muted or not.
  return { kind: "none" };
}
