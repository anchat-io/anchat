/**
 * The arrival screen: a device coming into an existing
 * account — a QR link, a join typed with the 12 words, a recovery with the recovery words — is
 * shown ONE screen from the start to the end of its way in, then the permission setup, then the
 * app. Before, a QR link flipped through six screens ("Receiving…", a blank cover, "Setting up
 * your account…", "Adding this phone / Finishing…", "Approved / Opening your account…",
 * "Restoring your account…").
 *
 * One title per way in, constant ("Adding this phone", "Recovering your account"), and one fixed
 * list of rows per way in; only the rows' states and the footer change:
 *
 *   join      approval · this phone on the account · profile · friends · groups
 *   recovery  recovery · this phone on the account · profile · chats and contacts · groups
 *
 * Every row is drawn from a fact this device holds (the standing, the join or recovery row, the
 * restore's facts) or from the running QR link, so a relaunch lands on the same screen at the
 * same step. Pure, so every mapping is held without a renderer. `null` means: not an arrival
 * state — the screen it always had draws (a join not chosen yet, a refusal, the recovery's word
 * steps and its 24-hour wait, every genesis, a device nothing has placed without a link).
 *
 * Rows never go back: once a row is done it stays done through every later state.
 */

import type { AdmissionCover } from "@/infrastructure/crypto/admissionCover";
import type { ThisDeviceStanding } from "@/infrastructure/crypto/deviceStanding";
import type { RestorePath } from "@/data/repositories/AccountRestoreRepository";
import type { JoinProgress } from "@/core/use-cases/deviceAdmission/joinAsNewDevice";
import type { RecoveryProgress } from "@/core/use-cases/deviceAdmission/recovery";
import { recoveryDueNow } from "@/core/use-cases/deviceAdmission/recoverySteps";
import {
  HISTORY_LABEL,
  SNAPSHOT_LABEL,
  type RestoreCoverView,
  type RestoreStep,
  type RestoreStepState,
} from "./accountRestoreState";
import { joinProblemOf, type FriendlyError } from "./errorMessages";

export type ArrivalPath = RestorePath;

/**
 * The phases of an arrival before its account is listed (`linkArrival.ts`): a running QR link's
 * (`receiving`, `importing`, `finishing`, `joined`), and a typed 12-word phrase's import and
 * sign-in: `words` until the server said whether the phrase has an account (a phrase with none
 * goes on to the new account's signup, so nothing about adding a phone is said yet), then
 * `words-account`, which goes on to the join's own choice.
 */
export type LinkArrivalKind =
  "receiving" | "importing" | "finishing" | "joined" | "words" | "words-account";

export const ARRIVAL_TITLE: Record<ArrivalPath, string> = {
  join: "Adding this phone",
  recovery: "Recovering your account",
};

/** A typed phrase before the server said whether it has an account: nothing join-specific. */
export const WORDS_PENDING_TITLE = "Opening your account";

const LABEL: Record<ArrivalPath, Record<RestoreStep["key"], string>> = {
  join: {
    account: "Your account",
    approval: "Approval from your other device",
    recovery: "Your recovery",
    listed: "This phone is on your account",
    profile: "Your profile",
    snapshot: SNAPSHOT_LABEL.join,
    groups: "Your private groups",
    history: HISTORY_LABEL,
  },
  recovery: {
    account: "Your account",
    approval: "Approval from your other device",
    recovery: "Your recovery",
    listed: "This phone is on your account",
    profile: "Your profile",
    snapshot: SNAPSHOT_LABEL.recovery,
    groups: "Your private groups",
    history: HISTORY_LABEL,
  },
};

/**
 * The rows of each way in. A join's last row waits for its hand-over's history to open
 * ("Your groups"); a recovery has no sibling hand-over to wait for.
 */
export const KEYS: Record<ArrivalPath, RestoreStep["key"][]> = {
  join: ["approval", "listed", "profile", "snapshot", "history"],
  recovery: ["recovery", "listed", "profile", "snapshot", "groups"],
};

/** The words of the first row while it waits, by what it waits for. */
export const ARRIVAL_WAIT = {
  receiving: "Receiving your account…",
  otherPhone: "Waiting for your other phone",
  approveHere: "Open AnChat on one of your other devices and approve this phone.",
  pickCode: "On your other device, pick this code.",
  finishingRecovery: "Finishing the recovery…",
  openingAccount: "Opening your account…",
  startingRecovery: "Starting the recovery…",
} as const;

/** What the footer under the rows says and offers. The title never changes. */
export type ArrivalFooter =
  | { kind: "none" }
  /** Settling has run past `SETTLE_SLOW_MS`: "taking longer than usual", and a quiet Remove. */
  | { kind: "slow" }
  /** The identity bootstrap's run did not settle this device: Try again, and Remove. */
  | { kind: "settle-failed" }
  /** A restore step failed by name (RST-00x): its error, and Continue. */
  | { kind: "restore-failed"; error: FriendlyError }
  /** A step has no answer, or waits on another device: "Continue — the rest arrives…". */
  | { kind: "continue" }
  /** The restore ended and the standing still says open (`leaveEndedRestore`): Try again. */
  | { kind: "stuck" };

/** A join waiting for approval without a link: the code, the countdown and the ways off it. */
export interface ArrivalJoinWait {
  code: string | null;
  expiresAtMs: number | null;
  problem: FriendlyError | null;
}

export interface ArrivalView {
  path: ArrivalPath;
  title: string;
  steps: RestoreStep[];
  joinWait: ArrivalJoinWait | null;
  /** What went wrong with the step in progress (a join's check after its approval), or null. */
  problem: FriendlyError | null;
  offline: boolean;
  footer: ArrivalFooter;
}

/** The settle attempt (`useSettleAttempt`): idle when nothing is to settle. */
export interface SettleState {
  phase: "idle" | "running" | "failed";
  /** Running past `SETTLE_SLOW_MS`. */
  slow: boolean;
}

export interface ArrivalInput {
  /** The cover (`admissionCover`); null before the sign-in, where only a link arrives. */
  cover: AdmissionCover;
  standing: ThisDeviceStanding | null;
  /** The running QR link's phase (`linkArrival.ts`), or null. */
  link: LinkArrivalKind | null;
  join: { progress: JoinProgress | null; error: unknown };
  recovery: { progress: RecoveryProgress | null; error: unknown };
  settle: SettleState;
  /**
   * The way in has waited on its other device or its listing past `SETTLE_SLOW_MS`
   * (`arrivalWaitsOnOther`): the footer offers the way off, as a slow settle does.
   */
  waitSlow: boolean;
  /**
   * The restore's rows (`useAccountRestore().view`, `restoreCoverView`), or null once the
   * restore ended. Read only while the standing says a restore is open.
   */
  restore: RestoreCoverView | null;
  /** While the restore ended and the standing still says open: what reading it again said. */
  ended: "reading" | "stuck";
  nowMs: number;
  online: boolean;
}

function step(
  path: ArrivalPath,
  key: RestoreStep["key"],
  state: RestoreStepState,
  detail: string | null = null,
) {
  return { key, label: LABEL[path][key], state, detail, error: null } satisfies RestoreStep;
}

/** The path's rows: the first with its state, `listed` as given, the rest as given (idle). */
function rows(
  path: ArrivalPath,
  first: { state: RestoreStepState; detail?: string | null },
  listed: RestoreStepState = "idle",
  rest: RestoreStepState = "idle",
): RestoreStep[] {
  return KEYS[path].map((key, i) =>
    i === 0
      ? step(path, key, first.state, first.detail ?? null)
      : key === "listed"
        ? step(path, key, listed)
        : step(path, key, rest),
  );
}

function view(
  path: ArrivalPath,
  steps: RestoreStep[],
  input: Pick<ArrivalInput, "online">,
  footer: ArrivalFooter = { kind: "none" },
  joinWait: ArrivalJoinWait | null = null,
): ArrivalView {
  return {
    path,
    title: ARRIVAL_TITLE[path],
    steps,
    joinWait,
    problem: null,
    offline: !input.online,
    footer,
  };
}

/**
 * The states where the way in waits on something this phone cannot hurry — its other phone, or
 * the bootstrap's listing after an approval — with no way off of their own (a QR
 * link offline after the sign-in sat on "Waiting for your other phone" with no Remove for up to
 * ten minutes). Past `SETTLE_SLOW_MS` in one of them the footer offers the way off.
 */
export function arrivalWaitsOnOther(
  cover: AdmissionCover,
  standing: ThisDeviceStanding | null,
  join: JoinProgress | null,
): boolean {
  if (cover?.kind === "arriving") return standing?.kind !== "member";
  return (
    cover?.kind === "admission" &&
    cover.admission.path === "join" &&
    cover.admission.status === "requested" &&
    join?.kind === "approved"
  );
}

/**
 * The settle attempt failed: the row it was on fails with it, and the footer says so. A settle,
 * or a wait on the other device, past `SETTLE_SLOW_MS`: the way off.
 */
function withSettle(v: ArrivalView, input: Pick<ArrivalInput, "settle" | "waitSlow">): ArrivalView {
  const { settle } = input;
  if (settle.phase === "failed") {
    const at = v.steps.findIndex(s => s.state === "waiting" || s.state === "silent");
    const steps = v.steps.map((s, i) => (i === at ? { ...s, state: "failed" as const } : s));
    return { ...v, steps, footer: { kind: "settle-failed" } };
  }
  // MUTATION: only a running settle — a link offline after its sign-in has no way off.
  if ((settle.phase === "running" && settle.slow) || input.waitSlow) {
    return { ...v, footer: { kind: "slow" } };
  }
  return v;
}

/** A link before its account is listed: what its first row says. */
function linkFirstRow(link: LinkArrivalKind): { state: RestoreStepState; detail: string } {
  if (link === "receiving") return { state: "waiting", detail: ARRIVAL_WAIT.receiving };
  // A typed phrase: the account opens here, and the join's own choice follows.
  if (link === "words" || link === "words-account") {
    return { state: "waiting", detail: ARRIVAL_WAIT.openingAccount };
  }
  return { state: "waiting", detail: ARRIVAL_WAIT.otherPhone };
}

/** A member with a restore open: the restore's rows, behind the done first row. */
function restoreRows(path: ArrivalPath, input: ArrivalInput): ArrivalView {
  const done = step(path, KEYS[path][0], "done");
  if (input.restore === null) {
    // Ended, and the standing that takes the cover away is read again (`leaveEndedRestore`).
    const steps = KEYS[path].map(key => step(path, key, "done"));
    return view(path, steps, input, input.ended === "stuck" ? { kind: "stuck" } : { kind: "none" });
  }
  // The standing lists this device: its row is done whatever the facts' read says yet.
  const fromFacts = new Map(input.restore.steps.map(s => [s.key, s]));
  const steps = KEYS[path].map(key => {
    if (key === KEYS[path][0]) return done;
    if (key === "listed") return step(path, "listed", "done");
    // A read that failed names no rows: they wait, and the footer says why.
    return fromFacts.get(key) ?? step(path, key, "waiting");
  });
  if (input.restore.kind === "failed") {
    return view(path, steps, input, { kind: "restore-failed", error: input.restore.error });
  }
  // MUTATION: no way on for a silent or another-device row — a spinner with no way out.
  const quiet = steps.some(s => s.state === "silent" || s.state === "needs-other");
  return view(path, steps, input, quiet ? { kind: "continue" } : { kind: "none" });
}

export function arrivalView(input: ArrivalInput): ArrivalView | null {
  const { cover, standing, link } = input;

  // A typed phrase the server has not placed yet: one neutral row, no join's title (it may be a
  // new account's signup that follows). Answered before the sign-in, so after it only for a
  // standing not read yet.
  // MUTATION: drawn as a join — "Adding this phone" for a phrase that has no account.
  if (
    link === "words" &&
    (cover === null || (cover.kind === "arriving" && standing?.kind !== "member"))
  ) {
    return wordsPendingView(input.online);
  }

  // Before the sign-in only a link arrives; the link step draws this same screen. A joined link
  // with nothing to cover is a member with nothing to restore: the app.
  if (cover === null) {
    if (link === null || link === "joined") return null;
    return view("join", rows("join", linkFirstRow(link)), input);
  }

  if (cover.kind === "admission") {
    const row = cover.admission;
    if (row.path === "join" && row.status === "requested") {
      const progress = input.join.progress;
      if (progress?.kind === "approved") {
        // The bootstrap that lists it may keep failing (offline): said, with the way off.
        // MUTATION: the error hidden — the listing spins with no word.
        const v = withSettle(
          view("join", rows("join", { state: "done" }, "waiting"), input),
          input,
        );
        return { ...v, problem: joinProblemOf(input.join.error).problem };
      }
      const code = progress?.kind === "code" ? progress.code : null;
      const expiresAtMs =
        progress && (progress.kind === "waiting" || progress.kind === "code")
          ? (progress.expiresAtMs ?? row.expires_at_ms)
          : row.expires_at_ms;
      return view(
        "join",
        rows("join", {
          state: "waiting",
          detail: code ? ARRIVAL_WAIT.pickCode : ARRIVAL_WAIT.approveHere,
        }),
        input,
        { kind: "none" },
        { code, expiresAtMs, problem: joinProblemOf(input.join.error).problem },
      );
    }
    if (row.path === "recovery" && row.status === "waiting") {
      const progress = input.recovery.progress;
      if (progress?.kind === "completed") {
        return view("recovery", rows("recovery", { state: "done" }, "waiting"), input);
      }
      const executeAfterMs =
        progress?.kind === "waiting" ? progress.executeAfterMs : row.execute_after_ms;
      // Due (an account with no device to stop it, or a recovery that came due while away) and
      // nothing went wrong: the hook completes it now. A wait to describe, or a check that
      // failed, is the recovery's own screen.
      const due = progress?.kind !== "waiting" && recoveryDueNow(executeAfterMs, input.nowMs);
      if (due && input.recovery.error == null) {
        return view(
          "recovery",
          rows("recovery", { state: "waiting", detail: ARRIVAL_WAIT.finishingRecovery }),
          input,
        );
      }
    }
    return null;
  }

  if (cover.kind !== "arriving") return null;
  const path = cover.path;

  if (standing?.kind === "member") {
    if (standing.restore.phase === "open") return restoreRows(path, input);
    // Listed, its join or recovery not settled here yet: the bootstrap settles it.
    return withSettle(view(path, rows(path, { state: "done" }, "waiting"), input), input);
  }

  // A QR link before its device is listed (no standing yet, nothing decided, or its join row).
  const approved = link === "joined" || input.join.progress?.kind === "approved";
  const first = approved ? { state: "done" as const } : linkFirstRow(link ?? "finishing");
  const v = withSettle(view(path, rows(path, first, approved ? "waiting" : "idle"), input), input);
  return approved ? { ...v, problem: joinProblemOf(input.join.error).problem } : v;
}

/**
 * Before the sign-in only a QR link arrives (no cover while signed out):
 * the link's own step draws this, the same screen the gate draws once signed in.
 */
export function linkArrivalView(link: LinkArrivalKind | null, online: boolean): ArrivalView | null {
  return arrivalView({
    cover: null,
    standing: null,
    link,
    join: { progress: null, error: null },
    recovery: { progress: null, error: null },
    settle: { phase: "idle", slow: false },
    waitSlow: false,
    restore: null,
    ended: "reading",
    nowMs: 0,
    online,
  });
}

/**
 * The recovery being started, after the recovery words (`RecoveryFlow`'s "starting"): the
 * same screen the recovery is drawn on once it is due, its first row waiting.
 */
export function recoveryStartingView(online: boolean): ArrivalView {
  return view(
    "recovery",
    rows("recovery", { state: "waiting", detail: ARRIVAL_WAIT.startingRecovery }),
    { online },
  );
}

/**
 * A typed 12-word phrase being imported and signed in (`RestoreMnemonicStep`): neutral until the
 * server said the phrase has an account, then "Adding this phone", its first row waiting, the
 * rest not begun — the screen the gate keeps after the sign-in.
 */
export function wordsArrivalView(accountFound: boolean, online: boolean): ArrivalView {
  if (!accountFound) return wordsPendingView(online);
  return view("join", rows("join", linkFirstRow("words-account")), { online });
}

/** Before the server said whether the phrase has an account (`WORDS_PENDING_TITLE`). */
function wordsPendingView(online: boolean): ArrivalView {
  return {
    ...view("join", [step("join", "account", "waiting", ARRIVAL_WAIT.openingAccount)], { online }),
    title: WORDS_PENDING_TITLE,
  };
}
