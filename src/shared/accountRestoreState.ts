/**
 * What the restore's rows of the arrival screen show (`arrivalView`), from the facts
 * the device holds (`AccountRestoreRepository.facts`) and nothing else. Pure, so it is tested
 * on its own.
 *
 * One row per fact, each with its state:
 *   - "This phone is on your account": the roster lists this device;
 *   - "Your profile": applied (or its fields laid), or the server holds none; a refusal of the
 *     own blob fails it by its state's name; a wait (a key on its way, a signer being judged)
 *     is a wait — except a wait for another device of the account to come online, which is
 *     named, with no spinner (`needs-other`);
 *   - "Your friends" on a join, "Your chats and contacts" on a recovery: the snapshot finished,
 *     or failed by name;
 *   - a join only, "Your groups": the update has finished, by local facts — the snapshot
 *     finished; the hand-over landed: root, keyring, as many groups as it said, own doors
 *     (`ownHandoverState`); its history-key package's parts all arrived, or it said none, or
 *     its count came from an earlier build that carries no package; every conversation the
 *     package named reconciled since (`archive_open_owed` empty, whatever stays shut);
 *     nothing updating now, the header's own signal down (`ctx.updating`, the one fact
 *     that is not stored). Done at once when the account lists no other device. A part of it
 *     only another device can send, missing past `RESTORE_STEP_SILENT_MS` after the profile, is
 *     named (`needs-other`, "Waiting for <device>. Open AnChat on it."); the rest past it is
 *     "No answer yet". Either offers the way on; the row never ends by itself;
 *   - a recovery only, "Your private groups": the group index read answered (entries, empty,
 *     unknown, none) and every log it named read; a failed read, or a log that failed, fails it
 *     by name. An empty or unknown index is answered: a group whose entry never landed comes
 *     back when a member announces it, as a "restoring" row of the chat list afterwards.
 *
 * Never a timer that ends anything: a step with no answer after `RESTORE_STEP_SILENT_MS` is
 * named as such ("No answer yet"), and still waits. Offline, the cover says it waits for the
 * network. A failed step ends the cover with its error and a way to continue.
 */

import {
  restoreProfileLost,
  restoreReadFailed,
  restoreStepFailed,
  type FriendlyError,
} from "@/shared/errorMessages";
import type {
  AccountRestoreFacts,
  RestorePath,
} from "@/data/repositories/AccountRestoreRepository";
import { OWN_HANDOVER_COPY } from "@/shared/ownHandoverCopy";
import { ownHandoverState } from "@/shared/ownHandoverState";

/** A step pending this long is named "No answer yet" (it still waits; nothing ends on it). */
export const RESTORE_STEP_SILENT_MS = 90_000;

/** Own-profile states that are a verdict on the blob (a failure), not a wait. */
const PROFILE_REFUSALS: ReadonlySet<string> = new Set([
  "profile-not-the-committed-blob",
  "profile-below-committed-floor",
  "profile-signature-invalid",
  "profile-decrypt-failed",
  "profile-malformed",
  "profile-rolled-back",
  "profile-unsupported-suite",
]);

/**
 * Own-profile verdicts on the signer of the blob served: what ends them is a new
 * blob — the re-publish that follows the root's restore — so they are terminal only once the
 * root is held and no publish is on its way.
 */
const SIGNER_REFUSALS: ReadonlySet<string> = new Set([
  "profile-signed-after-removal",
  "profile-signer-unknown",
]);

/** Own-profile states that end its restore here (ProfileDistribution): terminal, by name. */
const PROFILE_LOST: ReadonlySet<string> = new Set([
  "profile-owner-key-lost",
  "own-blob-unreadable",
  "escrow-unsupported-suite",
]);

/**
 * A device's ask for the root has gone this long with no answer and no word that another device
 * took it up, counted from when that device could first answer it: the profile row names the
 * device to open. Short, so the person learns it while looking; long enough that a sibling
 * online answers first.
 */
export const PROFILE_ASK_GRACE_MS = 10_000;

/**
 * A row's state. `idle`: a step of the arrival not begun yet (a dim dot, no spinner).
 * `needs-other`: waiting on something only the person can do — open AnChat on another of their
 * devices (no spinner; the way on is offered at once).
 */
export type RestoreStepState = "done" | "waiting" | "silent" | "failed" | "idle" | "needs-other";

export interface RestoreStep {
  key:
    "account" | "approval" | "recovery" | "listed" | "profile" | "snapshot" | "groups" | "history";
  label: string;
  state: RestoreStepState;
  /** What the row says beside its label. */
  detail: string | null;
  error: FriendlyError | null;
}

export type AccountRestoreView =
  | { kind: "none" }
  | { kind: "restoring"; steps: RestoreStep[]; offline: boolean }
  | { kind: "failed"; steps: RestoreStep[]; error: FriendlyError }
  | { kind: "restored" };

function pending(
  silent: boolean,
  label: string,
  key: RestoreStep["key"],
  silentDetail = "No answer yet",
): RestoreStep {
  return {
    key,
    label,
    state: silent ? "silent" : "waiting",
    detail: silent ? silentDetail : null,
    error: null,
  };
}

/**
 * When this device's ask for the root could first be answered: the later of the ask reaching
 * another device's mailbox (a join's sibling, a recovery's kept device) and this device serving
 * (`servingMs`, its door pool on the server: nothing is delivered here before it). Null while
 * either is not yet so. Counting from the ask alone blamed the other device for this device's
 * own start: a sibling open and working cannot hand anything over before it.
 */
function askAnswerableSince(facts: AccountRestoreFacts): number | null {
  const asked =
    facts.path === "join" ? (facts.rootAsk?.depositedMs ?? null) : facts.ownRootAskSentMs;
  // MUTATION: the ask alone — the sibling is named while this phone cannot take its answer yet.
  if (asked === null || facts.servingMs === null) return null;
  return Math.max(asked, facts.servingMs);
}

/**
 * The profile waits for another device of the account: the root is not held here, and either
 * no device said it took the ask up and the ask has been answerable for `PROFILE_ASK_GRACE_MS`,
 * or a device said so `RESTORE_STEP_SILENT_MS` ago and its root has still not come (it was
 * suspended, or closed, before it sent it) — a join's sibling by name, a recovery's kept devices
 * together. Null while the ask is not out, this device does not serve yet, within the grace, or
 * within the silent window after the word.
 */
function profileNeedsOther(facts: AccountRestoreFacts, nowMs: number): string | null {
  if (facts.ownRootHeld) return null;
  if (facts.askTakenMs !== null) {
    // MUTATION: the word ignored — a sibling that is working on it is named as absent.
    // MUTATION: never named after the word — a sibling put away before its root waits for ever.
    if (nowMs - facts.askTakenMs < RESTORE_STEP_SILENT_MS) return null;
  } else {
    const since = askAnswerableSince(facts);
    // MUTATION: no grace — a sibling online that answers in a second is named as absent first.
    if (since === null || nowMs - since < PROFILE_ASK_GRACE_MS) return null;
  }
  if (facts.path === "join") {
    return facts.rootAsk ? OWN_HANDOVER_COPY.profileWaitsFor(facts.rootAsk.deviceName) : null;
  }
  return OWN_HANDOVER_COPY.profileWaitsForAny;
}

/**
 * When the profile row began waiting: when another device took the ask up; else when the ask
 * could first be answered; else when it reached another device; else the restore's start. "No
 * answer yet" is counted from there, never from the start of the arrival alone: an arrival that
 * took a minute before it could ask was named silent seconds after the ask left.
 */
function profileWaitingSince(facts: AccountRestoreFacts): number {
  return (
    facts.askTakenMs ??
    askAnswerableSince(facts) ??
    facts.rootAsk?.depositedMs ??
    facts.ownRootAskSentMs ??
    facts.startedMs
  );
}

/** The snapshot's row, by the way in: a join's history arrives on its own row ("Your groups"). */
export const SNAPSHOT_LABEL: Record<AccountRestoreFacts["path"], string> = {
  join: "Your friends",
  recovery: "Your chats and contacts",
};

/** A join's last row: the hand-over's history, opened. */
export const HISTORY_LABEL = "Your groups";

/**
 * A join's "Your groups" row (its five facts in the header). `silent` past `RESTORE_STEP_SILENT_MS`
 * from when the profile was applied (or the restore began): a part only the other device can
 * send names it; anything else is "No answer yet".
 */
function historyStep(
  facts: AccountRestoreFacts,
  ctx: { nowMs: number; updating: boolean },
): RestoreStep {
  const done: RestoreStep = {
    key: "history",
    label: HISTORY_LABEL,
    state: "done",
    detail: null,
    error: null,
  };
  const h = facts.history;
  // A fact, not a wait: the account lists no other device, so nobody can hand anything over.
  // MUTATION: not asked — the row waits for a hand-over nobody can send.
  if (!h || h.otherDevicesListed === false) return done;
  const expected = h.handover.expected;
  const handoverLanded =
    expected === null ||
    expected.completedAtMs !== null ||
    ownHandoverState(h.handover).kind === "complete";
  // MUTATION: an earlier build's count (said 0) waited on — the row waits for parts that never
  //   come.
  const keysLanded =
    expected === null ||
    h.handover.keyPartsSaid === 0 ||
    h.handover.keyPartsExpected === 0 ||
    h.handover.keyPackageComplete;
  const snapshotDone = facts.snapshotMs !== null;
  // MUTATION: not required — the cover goes with public chats still locked.
  const opened = h.openOwed === 0;
  // MUTATION: `ctx.updating` ignored — the app opens on "Updating…" and moving rows.
  const quiet = !ctx.updating;
  if (handoverLanded && keysLanded && snapshotDone && opened && quiet) return done;
  const since = facts.profileMs ?? facts.startedMs;
  const silent = ctx.nowMs - since >= RESTORE_STEP_SILENT_MS;
  if (silent && expected !== null && (!handoverLanded || !keysLanded)) {
    return {
      key: "history",
      label: HISTORY_LABEL,
      state: "needs-other",
      detail: OWN_HANDOVER_COPY.profileWaitsFor(expected.fromDeviceName),
      error: null,
    };
  }
  return pending(silent, HISTORY_LABEL, "history");
}

export function accountRestoreView(
  facts: AccountRestoreFacts | null,
  ctx: { nowMs: number; online: boolean; updating: boolean },
): AccountRestoreView {
  if (!facts) return { kind: "none" };
  const silent = ctx.nowMs - facts.startedMs >= RESTORE_STEP_SILENT_MS;
  const steps: RestoreStep[] = [];

  steps.push(
    facts.listed
      ? {
          key: "listed",
          label: "This phone is on your account",
          state: "done",
          detail: null,
          error: null,
        }
      : pending(silent, "This phone is on your account", "listed"),
  );

  const profileLabel = "Your profile";
  if (facts.profileMs !== null) {
    steps.push({ key: "profile", label: profileLabel, state: "done", detail: null, error: null });
  } else if (facts.profileState === "profile-not-published") {
    steps.push({
      key: "profile",
      label: profileLabel,
      state: "done",
      detail: "Nothing was saved yet",
      error: null,
    });
  } else if (facts.profileState !== null && PROFILE_LOST.has(facts.profileState)) {
    // The profile cannot come back here (its key is lost, the server's copy is unreadable, or
    // this build cannot open the escrow): a named terminal row, never "No answer yet" for ever.
    // MUTATION: left out — a lost profile spins, then shows "No answer yet" with no end.
    steps.push({
      key: "profile",
      label: profileLabel,
      state: "failed",
      detail: facts.profileState,
      error: restoreProfileLost(facts.profileState),
    });
  } else if (
    facts.profileState !== null &&
    SIGNER_REFUSALS.has(facts.profileState) &&
    facts.ownRootHeld &&
    !facts.ownPublishUnsettled
  ) {
    // The own blob's signer was removed (or cannot be vouched for) and this device holds the
    // root with no publish on its way: nothing will replace that blob here — terminal, named. Without the root, or with a publish queued, the restore of the root
    // and its re-publish (or `profile-owner-key-lost`) are still to come: a wait.
    // MUTATION: always a wait — a phone that holds its root spins on "No answer yet" for ever.
    steps.push({
      key: "profile",
      label: profileLabel,
      state: "failed",
      detail: facts.profileState,
      error: restoreStepFailed("profile", facts.profileState),
    });
  } else if (facts.profileState !== null && PROFILE_REFUSALS.has(facts.profileState)) {
    steps.push({
      key: "profile",
      label: profileLabel,
      state: "failed",
      detail: facts.profileState,
      error: restoreStepFailed("profile", facts.profileState),
    });
  } else {
    const other = profileNeedsOther(facts, ctx.nowMs);
    steps.push(
      other !== null
        ? { key: "profile", label: profileLabel, state: "needs-other", detail: other, error: null }
        : facts.ownRootHeld
          ? // The answer has arrived and the profile is being applied: a spinner, no text.
            // "No answer yet" here said the opposite of what had happened.
            // MUTATION: judged silent like any wait — "No answer yet" with the root in hand.
            { key: "profile", label: profileLabel, state: "waiting", detail: null, error: null }
          : // A recovery's profile comes from the server's escrow first: its silence is the
            // server's.
            pending(
              // MUTATION: counted from the arrival's start — named silent seconds after the ask.
              ctx.nowMs - profileWaitingSince(facts) >= RESTORE_STEP_SILENT_MS,
              profileLabel,
              "profile",
              facts.path === "recovery" ? "No answer from the server yet" : undefined,
            ),
    );
  }

  const chatsLabel = SNAPSHOT_LABEL[facts.path];
  if (facts.snapshotMs !== null) {
    steps.push({ key: "snapshot", label: chatsLabel, state: "done", detail: null, error: null });
  } else if (facts.snapshotError !== null) {
    steps.push({
      key: "snapshot",
      label: chatsLabel,
      state: "failed",
      detail: facts.snapshotError,
      error: restoreStepFailed("snapshot", facts.snapshotError),
    });
  } else {
    steps.push(pending(silent, chatsLabel, "snapshot"));
  }

  if (facts.path === "join") steps.push(historyStep(facts, ctx));

  if (facts.path === "recovery") {
    const groupsLabel = "Your private groups";
    const idx = facts.index;
    if (!idx) {
      steps.push(pending(silent, groupsLabel, "groups"));
    } else if (idx.answer === "failed") {
      const detail = idx.error ?? "INDEX_READ_FAILED";
      steps.push({
        key: "groups",
        label: groupsLabel,
        state: "failed",
        detail,
        error: restoreStepFailed("index", detail),
      });
    } else if (idx.answer !== "entries") {
      steps.push({
        key: "groups",
        label: groupsLabel,
        state: "done",
        detail:
          idx.answer === "none"
            ? "This account keeps no list of groups"
            : "None were saved for recovery; a group comes back when one of its members is online",
        error: null,
      });
    } else {
      const failed = facts.logs.find(l => l.state === "failed");
      const read = facts.logs.filter(l => l.state === "read").length;
      if (failed) {
        const detail = failed.error ?? "GROUP_READ_FAILED";
        steps.push({
          key: "groups",
          label: groupsLabel,
          state: "failed",
          detail,
          error: restoreStepFailed("group", detail),
        });
      } else if (read >= idx.entries && facts.logs.length >= idx.entries) {
        steps.push({
          key: "groups",
          label: groupsLabel,
          state: "done",
          detail: `${idx.entries} found`,
          error: null,
        });
      } else {
        const p = pending(silent, groupsLabel, "groups");
        steps.push({ ...p, detail: p.detail ?? `${read} of ${idx.entries} read` });
      }
    }
  }

  const failedStep = steps.find(s => s.state === "failed");
  if (failedStep?.error) return { kind: "failed", steps, error: failedStep.error };
  if (steps.every(s => s.state === "done")) return { kind: "restored" };
  return { kind: "restoring", steps, offline: !ctx.online };
}

/**
 * The cover before its facts are read: the standing says a restore is open, and the
 * facts' read has not answered yet. Every step of that path waits — the cover never shows the
 * app, or an empty screen, for the moment the read takes.
 */
export function unreadRestoreView(
  path: AccountRestoreFacts["path"],
  ctx: { online: boolean },
): Extract<AccountRestoreView, { kind: "restoring" }> {
  const steps: RestoreStep[] = [
    pending(false, "This phone is on your account", "listed"),
    pending(false, "Your profile", "profile"),
    pending(false, SNAPSHOT_LABEL[path], "snapshot"),
  ];
  if (path === "join") steps.push(pending(false, HISTORY_LABEL, "history"));
  if (path === "recovery") steps.push(pending(false, "Your private groups", "groups"));
  return { kind: "restoring", steps, offline: !ctx.online };
}

/**
 * The facts could not be read (`restore.read_failed`): the cover says so, by name, with the way
 * on — never a timer, and never the steps as if they were waiting.
 */
export const RESTORE_READ_FAILED_VIEW: Extract<AccountRestoreView, { kind: "failed" }> = {
  kind: "failed",
  steps: [],
  error: restoreReadFailed,
};

/**
 * What the facts' read answered. Three facts, three states: not read yet, read (a
 * restore in progress, or none), and a read that failed — which used to leave the facts null,
 * the same bytes as "no restore", and so showed the app.
 */
export type RestoreRead =
  | { status: "unread" }
  | { status: "read"; facts: AccountRestoreFacts | null }
  | { status: "failed" };

/** What the restoring cover draws, or null when there is nothing of it to draw (the read says none). */
export type RestoreCoverView = Extract<AccountRestoreView, { kind: "restoring" | "failed" }>;

/**
 * The cover's content for a restore the standing says is open (`path`). Whether the cover shows
 * is the standing's (`admissionCover`); this only fills it.
 */
export function restoreCoverView(
  path: RestorePath,
  read: RestoreRead,
  ctx: { nowMs: number; online: boolean; updating: boolean },
): RestoreCoverView | null {
  if (read.status === "unread") return unreadRestoreView(path, ctx);
  // MUTATION: a failed read taken for "no restore" — the app shows over a restore in progress.
  if (read.status === "failed") return RESTORE_READ_FAILED_VIEW;
  const view = accountRestoreView(read.facts, ctx);
  // Ended (restored, or continued) or none: the standing, read again on the same change, takes
  // the cover away.
  return view.kind === "restoring" || view.kind === "failed" ? view : null;
}

/**
 * A `users_changed` is read by the cover only while it is shown, and only for the account's own
 * row (a write-lane read on every profile write of every account, for ever).
 */
export function readsOnUsersChanged(active: boolean, payload: unknown, userId: string): boolean {
  return active && (payload as { userId?: string } | undefined)?.userId === userId;
}

/** A read of the facts, stamped with the restore it was read for (the path the standing named). */
export interface StampedRestoreRead {
  forPath: RestorePath | null;
  read: RestoreRead;
}

/**
 * The read the arrival screen may draw for the restore the standing names now (`path`): one read
 * for THAT restore, or none yet. A read made before the restore opened ("none in progress") is
 * not an answer about it — taken as one, every row drew done for the moment the next read took,
 * the ended-restore check read "still open" and said stuck, then the rows went back to spinners.
 */
export function restoreReadFor(path: RestorePath | null, stamped: StampedRestoreRead): RestoreRead {
  // MUTATION: the stamp not compared — a read from before the restore opened draws it ended.
  return stamped.forPath === path ? stamped.read : { status: "unread" };
}
