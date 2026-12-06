/**
 * Whether the "Set up your phone" step shows now — the decision,
 * pure, so every case can be held without a renderer. Modelled on the first-run
 * lock warning it replaces: a gate over the app, not a login step.
 *
 * It shows only when EVERY fact is a known "yes". `reason` names the first that
 * says no, in this order, so each stays its own answer in a log and in a test:
 *
 *   - an account is signed in;
 *   - the account's mark on this install is `unseen` (`seen` is the owner having
 *     answered it; `unknown`, not read yet or unreadable, is not permission to
 *     ask again);
 *   - the permission cards have been read (`unknown` is not "nothing to ask") and
 *     at least one of them asks something (`nothing_to_ask`: every permission
 *     already granted or not on this platform — the caller writes the mark, so
 *     the step never shows for it; App Lock is not counted). The
 *     cards decide only BEFORE the step was first shown for the account
 *     (`shownOnce`, latched by the caller per rootId): once shown, granting every
 *     prompt from the step's own cards must not close it under the owner — neither `none` nor `unknown` decides any more, and only
 *     Continue (the mark `seen`) ends it;
 *   - the device is a member of its account (live, and the roster lists it), so
 *     the step comes AFTER the recovery words, a join or a recovery. Not the
 *     session's binding: the step is the next screen after the arrival cover,
 *     with no app frame between, and a permission granted before the
 *     binding is registered when it lands (`useOramaPushRegistration`);
 *   - nothing covers or occupies the app: no admission cover, no other cover
 *     (lock screen, removed-device notice, duress hold), no call, and not the
 *     App Lock screen the step's own App Lock card opens. These hide it for the
 *     moment only, shown once or not: it comes back when they are gone.
 */
import type { PermissionStatus } from "@/infrastructure/permissions";
import { cardActionFor } from "./setupCardList";

export type SetupMark = "unseen" | "seen" | "unknown";

/** Whether the permission cards ask anything: read from each card's status. */
export type SetupCards = "needed" | "none" | "unknown";

export interface SetupInput {
  signedIn: boolean;
  mark: SetupMark;
  cards: SetupCards;
  /** The step has been shown for this account in this process: the cards no longer decide. */
  shownOnce: boolean;
  member: boolean;
  admissionCover: boolean;
  appCovered: boolean;
  callActive: boolean;
  onAppLockScreen: boolean;
}

export type SetupHiddenReason =
  | "no_account"
  | "already_seen"
  | "mark_unknown"
  | "cards_unknown"
  | "nothing_to_ask"
  | "not_member"
  | "admission_cover"
  | "covered"
  | "call_active"
  | "on_app_lock_screen";

export type SetupVerdict = { show: true } | { show: false; reason: SetupHiddenReason };

const hidden = (reason: SetupHiddenReason): SetupVerdict => ({ show: false, reason });

export function permSetupVerdict(input: SetupInput): SetupVerdict {
  if (!input.signedIn) return hidden("no_account");
  if (input.mark === "seen") return hidden("already_seen");
  if (input.mark === "unknown") return hidden("mark_unknown");
  // MUTATION: the cards read once shown — granting the last prompt closes the step unanswered.
  if (!input.shownOnce) {
    if (input.cards === "unknown") return hidden("cards_unknown");
    if (input.cards === "none") return hidden("nothing_to_ask");
  }
  if (!input.member) return hidden("not_member");
  if (input.admissionCover) return hidden("admission_cover");
  if (input.appCovered) return hidden("covered");
  if (input.callActive) return hidden("call_active");
  if (input.onAppLockScreen) return hidden("on_app_lock_screen");
  return { show: true };
}

/** Which account the step has been shown for (in this process), if any. */
export interface ShownLatch {
  rootId: string | null;
}

/** Whether the step has been shown for `rootId`: another account's latch is not its. */
export function shownOnceFor(latch: ShownLatch, rootId: string | null): boolean {
  return rootId !== null && latch.rootId === rootId;
}

/**
 * The latch after a verdict (`shown`: it said show): set for `rootId` the first time the step shows; otherwise
 * unchanged (the same object, so a React state update is a no-op). A hidden verdict never
 * clears it — a cover, a call or the App Lock screen take the step down for the moment only.
 */
export function nextShownLatch(
  latch: ShownLatch,
  rootId: string | null,
  shown: boolean,
): ShownLatch {
  if (!shown || rootId === null || latch.rootId === rootId) return latch;
  return { rootId };
}

/**
 * The permission cards' statuses (App Lock is not one of them): any not read yet is
 * `unknown`; any the step would offer something for (`cardActionFor` other than
 * "none") is `needed`; otherwise there is nothing to ask.
 */
export function setupCardsNeed(statuses: readonly (PermissionStatus | null)[]): SetupCards {
  if (statuses.some(s => s === null)) return "unknown";
  // MUTATION: `every` — one card left to ask, and the step is skipped and marked.
  return statuses.some(s => s !== null && cardActionFor(s) !== "none") ? "needed" : "none";
}
