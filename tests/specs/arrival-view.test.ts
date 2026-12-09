/**
 * The arrival screen: a device coming into an existing
 * account — a QR link, a join typed with the 12 words, a recovery — is ONE screen from the start
 * of its way in to the end of its restore, then the permission setup, then the app.
 *
 * Seen on a phone linked by QR: "Receiving…/Finishing…" → a blank cover / "Setting up your
 * account…" → "Adding this phone / Finishing…" → "Approved / Opening your account…" → "Setting
 * up your account…" → "Restoring your account…" → the app. And the restore's profile step
 * spun with no word while it waited for the other phone to come online.
 *
 *   1. every mapping of `arrivalView`, row by row;
 *   2. the three ways in walked state by state, through the real cover (`admissionCover`): never
 *      the app, and never a row that goes back from done;
 *   3. what keeps its own screen;
 *   4. the profile row that names the device to open, and the facts it is read from;
 *   5. the wiring a node suite cannot render, pinned by source.
 *
 * RULE FOR THIS FILE: every assertion traces to that run on a phone, or
 * to an invariant stated in a code comment.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { admissionCover } from "@/infrastructure/crypto/admissionCover";
import type { ThisDeviceStanding } from "@/infrastructure/crypto/deviceStanding";
import type { OwnDeviceAdmissionRow } from "@/data/repositories/OwnDeviceAdmissionRepository";
import type { AccountRestoreFacts } from "@/data/repositories/AccountRestoreRepository";
import {
  accountRestoreView,
  PROFILE_ASK_GRACE_MS,
  restoreReadFor,
  restoreCoverView,
  RESTORE_STEP_SILENT_MS,
  type RestoreRead,
} from "@/shared/accountRestoreState";
import {
  ARRIVAL_WAIT,
  KEYS,
  arrivalView,
  arrivalWaitsOnOther,
  WORDS_PENDING_TITLE,
  linkArrivalView,
  recoveryStartingView,
  wordsArrivalView,
  type ArrivalView,
  type LinkArrivalKind,
  type SettleState,
} from "@/shared/arrivalView";
import type { JoinProgress } from "@/core/use-cases/deviceAdmission/joinAsNewDevice";
import type { RecoveryProgress } from "@/core/use-cases/deviceAdmission/recovery";
import type { AuthStatus } from "@/domain/auth/models";

const DEVICE = "new-phone";
const NOW = 1_800_000_000_000;

function row(over: Partial<OwnDeviceAdmissionRow>): OwnDeviceAdmissionRow {
  return {
    user_id: "u",
    device_id: DEVICE,
    path: "join",
    status: "choosing",
    sealed_nonce_d: null,
    commit_value: null,
    request_payload: null,
    recovery_pub: null,
    expires_at_ms: null,
    execute_after_ms: null,
    created_at: "t",
    updated_at: "t",
    ...over,
  };
}

const admissionOf = (over: Partial<OwnDeviceAdmissionRow>): ThisDeviceStanding => ({
  kind: "admission",
  admission: row(over),
});
const unknown: ThisDeviceStanding = { kind: "unknown" };
const beginning = (path: "join" | "recovery"): ThisDeviceStanding => ({
  kind: "member",
  restore: { phase: "beginning", path },
});
const open = (path: "join" | "recovery"): ThisDeviceStanding => ({
  kind: "member",
  restore: { phase: "open", path },
});
const member: ThisDeviceStanding = { kind: "member", restore: { phase: "none" } };

function facts(over: Partial<AccountRestoreFacts> = {}): AccountRestoreFacts {
  return {
    path: "join",
    startedMs: NOW,
    listed: true,
    profileMs: null,
    profileState: null,
    ownRootHeld: false,
    ownPublishUnsettled: false,
    rootAsk: null,
    ownRootAskSentMs: null,
    // Serving from the start: the grace is counted from the ask alone.
    servingMs: NOW,
    askTakenMs: null,
    snapshotMs: null,
    snapshotError: null,
    index: null,
    logs: [],
    history: null,
    ...over,
  };
}

interface Moment {
  status?: AuthStatus;
  standing: ThisDeviceStanding | null;
  link?: LinkArrivalKind | null;
  join?: JoinProgress | null;
  joinError?: unknown;
  recovery?: RecoveryProgress | null;
  recoveryError?: unknown;
  settle?: SettleState;
  waitSlow?: boolean;
  read?: RestoreRead;
  ended?: "reading" | "stuck";
  nowMs?: number;
  online?: boolean;
}

/** One moment as the gate (and, before the sign-in, the link step) draws it. */
function screen(
  m: Moment,
): { kind: "app" } | { kind: "own" } | { kind: "arrival"; view: ArrivalView } {
  const status = m.status ?? "authenticated";
  const link = m.link ?? null;
  const online = m.online ?? true;
  const nowMs = m.nowMs ?? NOW;
  // A link names the device it drew; a typed phrase drew none (`linkArrival.ts`).
  const cover = admissionCover(
    status,
    m.standing,
    link ? { deviceId: link === "words" || link === "words-account" ? null : DEVICE } : null,
  );
  if (cover === null) {
    const v = linkArrivalView(link, online);
    return v ? { kind: "arrival", view: v } : { kind: "app" };
  }
  const restoreOpen = m.standing?.kind === "member" && m.standing.restore.phase === "open";
  const restore =
    cover.kind === "arriving" && restoreOpen
      ? restoreCoverView(cover.path, m.read ?? { status: "unread" }, {
          nowMs,
          online,
          updating: false,
        })
      : null;
  const v = arrivalView({
    cover,
    standing: m.standing,
    link,
    join: { progress: m.join ?? null, error: m.joinError ?? null },
    recovery: { progress: m.recovery ?? null, error: m.recoveryError ?? null },
    settle: m.settle ?? { phase: "idle", slow: false },
    waitSlow: m.waitSlow ?? false,
    restore,
    ended: m.ended ?? "reading",
    nowMs,
    online,
  });
  return v ? { kind: "arrival", view: v } : { kind: "own" };
}

function arrival(m: Moment): ArrivalView {
  const s = screen(m);
  if (s.kind !== "arrival") throw new Error(`expected the arrival, got ${s.kind}`);
  return s.view;
}

const states = (v: ArrivalView) => v.steps.map(s => [s.key, s.state]);

describe("1. the rows, state by state", () => {
  it("a link receiving: the first row says so, the rest have not begun", () => {
    const v = arrival({ status: "unauthenticated", standing: null, link: "receiving" });
    expect(v.title).toBe("Adding this phone");
    expect(states(v)).toEqual([
      ["approval", "waiting"],
      ["listed", "idle"],
      ["profile", "idle"],
      ["snapshot", "idle"],
      ["history", "idle"],
    ]);
    expect(v.steps[0].detail).toBe(ARRIVAL_WAIT.receiving);
  });

  it.each([
    ["importing, signed out", { status: "unauthenticated" as const, standing: null }],
    ["importing, standing not read", { standing: null }],
    ["finishing, nothing decided", { standing: unknown }],
    ["finishing, the join not chosen", { standing: admissionOf({ status: "choosing" }) }],
    ["finishing, the join requested", { standing: admissionOf({ status: "requested" }) }],
  ])("a link %s: waiting for the other phone, no code", (_name, m) => {
    const v = arrival({ ...m, link: "finishing" });
    expect(v.steps[0]).toMatchObject({ state: "waiting", detail: ARRIVAL_WAIT.otherPhone });
    // MUTATION: the join's code shown under a link — the other phone approves it by its own code.
    expect(v.joinWait).toBeNull();
  });

  it("a join requested without a link: waiting, with the code, the countdown and the ways off", () => {
    const standing = admissionOf({ status: "requested", expires_at_ms: NOW + 600_000 });
    const waiting = arrival({ standing, join: { kind: "waiting", expiresAtMs: null } });
    expect(waiting.steps[0]).toMatchObject({ state: "waiting", detail: ARRIVAL_WAIT.approveHere });
    expect(waiting.joinWait).toEqual({ code: null, expiresAtMs: NOW + 600_000, problem: null });
    const code = arrival({
      standing,
      join: { kind: "code", code: "482913", expiresAtMs: NOW + 300_000 },
    });
    expect(code.steps[0].detail).toBe(ARRIVAL_WAIT.pickCode);
    expect(code.joinWait).toMatchObject({ code: "482913", expiresAtMs: NOW + 300_000 });
  });

  it("approved, or the link joined, and not a member yet: approval done, the listing waits", () => {
    for (const m of [
      { standing: admissionOf({ status: "requested" }), join: { kind: "approved" } as const },
      { standing: admissionOf({ status: "requested" }), link: "joined" as const },
      { standing: unknown, link: "joined" as const },
    ]) {
      expect(states(arrival(m)).slice(0, 2)).toEqual([
        ["approval", "done"],
        ["listed", "waiting"],
      ]);
    }
  });

  it("a recovery due: 'Finishing the recovery…'; completed: done, the listing waits", () => {
    const standing = admissionOf({
      path: "recovery",
      status: "waiting",
      execute_after_ms: NOW - 1,
    });
    const due = arrival({ standing });
    expect(due.title).toBe("Recovering your account");
    expect(due.steps[0]).toMatchObject({
      key: "recovery",
      state: "waiting",
      detail: ARRIVAL_WAIT.finishingRecovery,
    });
    expect(due.steps.map(s => s.key)).toEqual([
      "recovery",
      "listed",
      "profile",
      "snapshot",
      "groups",
    ]);
    expect(states(arrival({ standing, recovery: { kind: "completed" } })).slice(0, 2)).toEqual([
      ["recovery", "done"],
      ["listed", "waiting"],
    ]);
  });

  it("a member beginning: the way in done, the listing waits — failed with the settle", () => {
    expect(states(arrival({ standing: beginning("join") }))).toEqual([
      ["approval", "done"],
      ["listed", "waiting"],
      ["profile", "idle"],
      ["snapshot", "idle"],
      ["history", "idle"],
    ]);
    const failed = arrival({
      standing: beginning("join"),
      settle: { phase: "failed", slow: false },
    });
    expect(failed.steps[1].state).toBe("failed");
    // MUTATION: a failed settle drawn as a spinner — a phone that cannot reach the server spins.
    expect(failed.footer).toEqual({ kind: "settle-failed" });
    const slow = arrival({ standing: beginning("join"), settle: { phase: "running", slow: true } });
    expect(slow.footer).toEqual({ kind: "slow" });
  });

  it("a restore open, its facts not read: listed done, the rest waiting", () => {
    expect(states(arrival({ standing: open("recovery") }))).toEqual([
      ["recovery", "done"],
      ["listed", "done"],
      ["profile", "waiting"],
      ["snapshot", "waiting"],
      ["groups", "waiting"],
    ]);
  });

  it("a restore open, its facts read: the rows are the facts'", () => {
    const f = facts({ profileMs: NOW, snapshotMs: null });
    const v = arrival({ standing: open("join"), read: { status: "read", facts: f } });
    expect(states(v)).toEqual([
      ["approval", "done"],
      ["listed", "done"],
      ["profile", "done"],
      ["snapshot", "waiting"],
      // No hand-over facts in these facts: nothing for the last row to wait on.
      ["history", "done"],
    ]);
    expect(v.footer).toEqual({ kind: "none" });
  });

  it("a step silent for 90 s offers Continue; a failed step its error and Continue", () => {
    const silent = arrival({
      standing: open("join"),
      read: { status: "read", facts: facts({ profileMs: NOW }) },
      nowMs: NOW + RESTORE_STEP_SILENT_MS,
    });
    expect(silent.footer).toEqual({ kind: "continue" });
    const failed = arrival({
      standing: open("join"),
      read: { status: "read", facts: facts({ snapshotError: "VALIDATION_FAILED" }) },
    });
    expect(failed.footer.kind).toBe("restore-failed");
    const unreadable = arrival({ standing: open("join"), read: { status: "failed" } });
    expect(unreadable.footer.kind === "restore-failed" && unreadable.footer.error.code).toBe(
      "RST-006",
    );
  });

  it("the restore ended and the standing still says open: every row done; stuck says so", () => {
    const ended = arrival({
      standing: open("join"),
      read: { status: "read", facts: null },
    });
    expect(ended.steps.every(s => s.state === "done")).toBe(true);
    expect(ended.footer).toEqual({ kind: "none" });
    const stuck = arrival({
      standing: open("join"),
      read: { status: "read", facts: null },
      ended: "stuck",
    });
    expect(stuck.footer).toEqual({ kind: "stuck" });
  });

  it("offline, the screen says it waits for the network, whatever the step", () => {
    expect(arrival({ standing: unknown, link: "finishing", online: false }).offline).toBe(true);
    expect(arrival({ standing: open("join"), online: false }).offline).toBe(true);
    expect(arrival({ standing: open("join") }).offline).toBe(false);
  });
});

describe("1b. a join's fifth row: its hand-over's history", () => {
  it("a join has five rows, the history last; a recovery keeps its own five", () => {
    // MUTATION (the row left out): the cover goes before the chats' history opened.
    expect(KEYS.join).toEqual(["approval", "listed", "profile", "snapshot", "history"]);
    expect(KEYS.recovery).toEqual(["recovery", "listed", "profile", "snapshot", "groups"]);
  });

  it("a done fifth row stays done: once the restore ended, a relaunch draws every row done", () => {
    // Ended (the read finds no restore in progress), the standing not read again yet: every row
    // done, the fifth included, whatever is updating now.
    const ended = arrival({ standing: open("join"), read: { status: "read", facts: null } });
    expect(states(ended)).toEqual([
      ["approval", "done"],
      ["listed", "done"],
      ["profile", "done"],
      ["snapshot", "done"],
      ["history", "done"],
    ]);
  });
});

describe("2. the ways in, walked: never the app, never a row back", () => {
  function walk(moments: Moment[], endsInApp = true) {
    const views: ArrivalView[] = [];
    moments.forEach((m, i) => {
      const s = screen(m);
      if (i === moments.length - 1 && endsInApp) {
        expect(s.kind).toBe("app");
        return;
      }
      // MUTATION: any gap in the cover — the Chats screen between two steps.
      expect({ at: i, kind: s.kind }).toEqual({ at: i, kind: "arrival" });
      if (s.kind === "arrival") views.push(s.view);
    });
    // One title for the whole way in.
    expect(new Set(views.map(v => v.title)).size).toBe(1);
    // A row once done stays done.
    for (let i = 1; i < views.length; i++) {
      for (const step of views[i - 1].steps) {
        if (step.state !== "done") continue;
        const now = views[i].steps.find(s => s.key === step.key);
        expect({ at: i, key: step.key, state: now?.state }).toEqual({
          at: i,
          key: step.key,
          state: "done",
        });
      }
    }
    return views;
  }

  const restored = facts({ profileMs: NOW, snapshotMs: NOW });

  it("a QR link, from receiving to the app", () => {
    const requested = admissionOf({ status: "requested" });
    walk([
      { status: "unauthenticated", standing: null, link: "receiving" },
      { status: "unauthenticated", standing: null, link: "importing" },
      { standing: null, link: "importing" },
      { standing: unknown, link: "importing" },
      { standing: admissionOf({ status: "choosing" }), link: "finishing" },
      { standing: requested, link: "finishing" },
      { standing: requested, link: "finishing", join: { kind: "approved" } },
      { standing: requested, link: "joined", join: { kind: "approved" } },
      { standing: beginning("join"), link: "joined" },
      { standing: open("join"), link: "joined" },
      { standing: open("join"), link: "joined", read: { status: "read", facts: facts() } },
      {
        standing: open("join"),
        link: "joined",
        read: { status: "read", facts: facts({ profileMs: NOW }) },
      },
      { standing: open("join"), link: "joined", read: { status: "read", facts: null } },
      { standing: member, link: "joined" },
    ]);
    expect(accountRestoreView(restored, { nowMs: NOW, online: true, updating: false })).toEqual({
      kind: "restored",
    });
  });

  it("a link that fell to an ordinary join keeps the same rows, now with the code", () => {
    const requested = admissionOf({ status: "requested" });
    walk(
      [
        { standing: requested, link: "finishing" },
        { standing: requested, link: null, join: { kind: "waiting", expiresAtMs: NOW + 1 } },
        { standing: requested, join: { kind: "code", code: "123456", expiresAtMs: NOW + 1 } },
        { standing: requested, join: { kind: "approved" } },
        { standing: beginning("join") },
      ],
      false,
    );
  });

  it("a join typed with the words, from the request to the app (a relaunch lands on the same rows)", () => {
    const requested = admissionOf({ status: "requested" });
    walk([
      { standing: requested, join: null },
      { standing: requested, join: { kind: "waiting", expiresAtMs: NOW + 600_000 } },
      { standing: requested, join: { kind: "code", code: "482913", expiresAtMs: NOW + 1 } },
      { standing: requested, join: { kind: "approved" } },
      { standing: beginning("join") },
      { standing: open("join") },
      { standing: open("join"), read: { status: "read", facts: facts() } },
      { standing: open("join"), read: { status: "read", facts: null } },
      { standing: member },
    ]);
  });

  it("a recovery, from due to the app", () => {
    const due = admissionOf({ path: "recovery", status: "waiting", execute_after_ms: NOW - 1 });
    walk([
      { standing: due },
      { standing: due, recovery: { kind: "completed" } },
      { standing: beginning("recovery") },
      { standing: open("recovery") },
      {
        standing: open("recovery"),
        read: { status: "read", facts: facts({ path: "recovery", profileMs: NOW }) },
      },
      { standing: open("recovery"), read: { status: "read", facts: null } },
      { standing: member },
    ]);
  });
});

describe("3. what keeps its own screen", () => {
  it.each([
    ["a join not chosen yet", { status: "choosing" }],
    ["a denial", { status: "denied" }],
    ["an expiry", { status: "expired" }],
    ["nobody to approve", { status: "no-approver" }],
    ["an account full", { status: "device-limit" }],
    ["a request withdrawn", { status: "withdrawn" }],
  ] as const)("%s", (_name, over) => {
    expect(screen({ standing: admissionOf(over) }).kind).toBe("own");
  });

  it("a recovery not due, or one whose check failed, is its own 24-hour screen", () => {
    expect(
      screen({
        standing: admissionOf({
          path: "recovery",
          status: "waiting",
          execute_after_ms: NOW + 3_600_000,
        }),
      }).kind,
    ).toBe("own");
    expect(
      screen({
        standing: admissionOf({ path: "recovery", status: "waiting", execute_after_ms: NOW - 1 }),
        recoveryError: new Error("offline"),
      }).kind,
    ).toBe("own");
    for (const status of ["cancelled", "stale", "device-limit"] as const) {
      expect(screen({ standing: admissionOf({ path: "recovery", status }) }).kind).toBe("own");
    }
  });

  it("a genesis, and a device nothing has placed without a link, never arrive", () => {
    for (const status of ["needs-words", "needs-proof", "publishing", "refused"] as const) {
      expect(screen({ standing: admissionOf({ path: "genesis", status }) }).kind).toBe("own");
      expect(
        screen({ standing: admissionOf({ path: "genesis", status }), link: "finishing" }).kind,
      ).toBe("own");
    }
    expect(screen({ standing: unknown }).kind).toBe("own");
    expect(screen({ standing: null }).kind).toBe("own");
  });

  it("the link step's own screens: connecting, the code, a sign-in to retry, a failure", () => {
    // Not arrival phases: the store holds none for them (`linkArrival.ts`).
    expect(linkArrivalView(null, true)).toBeNull();
  });
});

describe("4. the profile row names the device to open", () => {
  const at = (f: AccountRestoreFacts, nowMs: number) =>
    accountRestoreView(f, { nowMs, online: true, updating: false });
  const profile = (f: AccountRestoreFacts, nowMs: number) => {
    const v = at(f, nowMs);
    if (v.kind !== "restoring" && v.kind !== "failed") throw new Error(v.kind);
    return v.steps.find(s => s.key === "profile");
  };

  it("a join: after the grace, 'Waiting for <device>. Open AnChat on it.', no spinner", () => {
    const f = facts({ rootAsk: { deviceName: "Pixel 8", depositedMs: NOW } });
    // MUTATION: no grace — a sibling online that answers in a second is named as absent first.
    expect(profile(f, NOW + PROFILE_ASK_GRACE_MS - 1)?.state).toBe("waiting");
    expect(profile(f, NOW + PROFILE_ASK_GRACE_MS)).toMatchObject({
      state: "needs-other",
      detail: "Waiting for Pixel 8. Open AnChat on it.",
    });
    // The way on at once: the screen's Continue, not after 90 s.
    const v = arrival({
      standing: open("join"),
      read: { status: "read", facts: f },
      nowMs: NOW + PROFILE_ASK_GRACE_MS,
    });
    expect(v.footer).toEqual({ kind: "continue" });
  });

  it("not before the ask is in the sibling's mailbox, and never once the root is held", () => {
    expect(
      profile(facts({ rootAsk: { deviceName: "Pixel 8", depositedMs: null } }), NOW + 60_000)
        ?.state,
    ).toBe("waiting");
    // MUTATION: the root not read — a profile on its way from a root that arrived reads as absent.
    expect(
      profile(
        facts({ ownRootHeld: true, rootAsk: { deviceName: "Pixel 8", depositedMs: NOW } }),
        NOW + 60_000,
      )?.state,
    ).toBe("waiting");
    // A sibling with no name in the roster is "your other device".
    expect(
      profile(facts({ rootAsk: { deviceName: " ", depositedMs: NOW } }), NOW + 60_000)?.detail,
    ).toBe("Waiting for your other device. Open AnChat on it.");
  });

  it("once the answer has arrived, a spinner and no text while the profile is applied", () => {
    // MUTATION: judged silent like any wait — "No answer yet" with the root in hand.
    expect(
      profile(
        facts({ ownRootHeld: true, rootAsk: { deviceName: "Pixel 8", depositedMs: NOW } }),
        NOW + 10 * RESTORE_STEP_SILENT_MS,
      ),
    ).toMatchObject({ state: "waiting", detail: null });
    expect(
      profile(facts({ path: "recovery", ownRootHeld: true }), NOW + 10 * RESTORE_STEP_SILENT_MS),
    ).toMatchObject({ state: "waiting", detail: null });
  });

  it("'No answer yet' is counted from when the row began waiting, not from the arrival's start", () => {
    // The ask reached the sibling 85 s in; at 90 s it is within its grace and only waits.
    const asked = NOW + 85_000;
    const f = facts({ rootAsk: { deviceName: "Pixel 8", depositedMs: asked } });
    // MUTATION: counted from the arrival's start — named silent seconds after the ask.
    expect(profile(f, NOW + RESTORE_STEP_SILENT_MS)).toMatchObject({
      state: "waiting",
      detail: null,
    });
    expect(profile(f, asked + PROFILE_ASK_GRACE_MS)?.state).toBe("needs-other");
    // No ask out yet: the restore's start is when the row began waiting.
    const notAsked = facts({ rootAsk: { deviceName: "Pixel 8", depositedMs: null } });
    expect(profile(notAsked, NOW + RESTORE_STEP_SILENT_MS - 1)?.state).toBe("waiting");
    expect(profile(notAsked, NOW + RESTORE_STEP_SILENT_MS)).toMatchObject({
      state: "silent",
      detail: "No answer yet",
    });
  });

  it("an ask out before this phone serves is not counted until it serves", () => {
    // The ask reached the sibling at once; this phone's door pool reached the server 30 s later:
    // the sibling could hand nothing over before it.
    const serving = NOW + 30_000;
    const f = facts({ rootAsk: { deviceName: "Pixel 8", depositedMs: NOW }, servingMs: null });
    // MUTATION (the ask alone): the sibling is named while this phone cannot take its answer.
    expect(profile(f, NOW + 60_000)).toMatchObject({ state: "waiting", detail: null });
    const served = { ...f, servingMs: serving };
    expect(profile(served, serving + PROFILE_ASK_GRACE_MS - 1)).toMatchObject({
      state: "waiting",
      detail: null,
    });
    // No word from the sibling past the grace after serving: it is named.
    expect(profile(served, serving + PROFILE_ASK_GRACE_MS)).toMatchObject({
      state: "needs-other",
      detail: "Waiting for Pixel 8. Open AnChat on it.",
    });
    // An ask that left after this phone served is counted from the ask.
    const later = facts({
      rootAsk: { deviceName: "Pixel 8", depositedMs: serving + 5_000 },
      servingMs: serving,
    });
    expect(profile(later, serving + PROFILE_ASK_GRACE_MS)?.state).toBe("waiting");
    expect(profile(later, serving + 5_000 + PROFILE_ASK_GRACE_MS)?.state).toBe("needs-other");
    // A recovery's ask to a kept device the same.
    const rec = facts({ path: "recovery", ownRootAskSentMs: NOW, servingMs: null });
    expect(profile(rec, NOW + 60_000)?.state).toBe("waiting");
    expect(profile({ ...rec, servingMs: serving }, serving + PROFILE_ASK_GRACE_MS)?.state).toBe(
      "needs-other",
    );
  });

  it("an ask another device took up is a wait; the device is named only if no root came in the silent window after its word", () => {
    const taken = NOW + 3_000;
    const f = facts({
      rootAsk: { deviceName: "Pixel 8", depositedMs: NOW },
      askTakenMs: taken,
    });
    // MUTATION (the word ignored): a sibling that is working on it is named as absent.
    expect(profile(f, NOW + PROFILE_ASK_GRACE_MS)).toMatchObject({
      state: "waiting",
      detail: null,
    });
    expect(profile(f, taken + RESTORE_STEP_SILENT_MS - 1)).toMatchObject({
      state: "waiting",
      detail: null,
    });
    // Acked, past the silent window, no root: the sibling said it began and then went quiet
    // (put away before its root left).
    // MUTATION (never named after the word): the new phone waits for ever on a suspended sibling.
    expect(profile(f, taken + RESTORE_STEP_SILENT_MS)).toMatchObject({
      state: "needs-other",
      detail: "Waiting for Pixel 8. Open AnChat on it.",
    });
    // The root arrived: a spinner while the profile is applied, however long after the word.
    expect(profile({ ...f, ownRootHeld: true }, taken + 10 * RESTORE_STEP_SILENT_MS)).toMatchObject(
      { state: "waiting", detail: null },
    );
    // A word on a recovery the same.
    const rec = facts({ path: "recovery", ownRootAskSentMs: NOW, askTakenMs: taken });
    expect(profile(rec, NOW + PROFILE_ASK_GRACE_MS)?.state).toBe("waiting");
    expect(profile(rec, taken + RESTORE_STEP_SILENT_MS)).toMatchObject({
      state: "needs-other",
      detail: "Waiting for one of your other devices. Open AnChat on it.",
    });
  });

  it("a recovery: the escrow's silence is the server's; an ask to a kept device names them", () => {
    const rec = facts({ path: "recovery" });
    expect(profile(rec, NOW + RESTORE_STEP_SILENT_MS)).toMatchObject({
      state: "silent",
      detail: "No answer from the server yet",
    });
    expect(profile({ ...rec, ownRootAskSentMs: NOW }, NOW + PROFILE_ASK_GRACE_MS)).toMatchObject({
      state: "needs-other",
      detail: "Waiting for one of your other devices. Open AnChat on it.",
    });
    // The escrow's terminal verdicts stay terminal.
    expect(profile({ ...rec, profileState: "escrow-unsupported-suite" }, NOW)?.state).toBe(
      "failed",
    );
    expect(profile({ ...rec, profileState: "profile-owner-key-lost" }, NOW)?.state).toBe("failed");
  });

  it("the facts are read from what the device holds: the hand-over's ask, a kept device's ask", async () => {
    const { makeTestDb } = await import("../helpers/sqlite");
    const {
      AccountRestoreRepository,
      beginAccountRestore,
      noteRestoreAskTaken,
      noteRestoreServing,
    } = await import("@/data/repositories/AccountRestoreRepository");
    const db = makeTestDb();
    try {
      const repo = new AccountRestoreRepository(db);
      await db.runInTransaction(tx => beginAccountRestore(tx, "me", "join", NOW));
      expect(await repo.facts("me", "fresh")).toMatchObject({
        rootAsk: null,
        ownRootAskSentMs: null,
      });
      db.raw
        .prepare(
          `INSERT INTO own_handover_in (user_id, from_device_id, from_device_name, listed_at_ms,
             ask_deposited_at_ms) VALUES ('me', 'sib', 'Pixel 8', ?, ?)`,
        )
        .run(NOW, NOW + 5);
      const syncedAt = new Date(NOW + 7).toISOString();
      const insert = db.raw.prepare(
        `INSERT INTO outbox (outbox_id, op, idempotency_key, payload, status, attempts,
           enqueued_at, user_id, synced_at) VALUES (?, 'dm.control', ?, '{}', ?, 0, 't', ?, ?)`,
      );
      // Another account's ask, a pending one, and another kind of mail are not this fact.
      insert.run("o1", "profile.want:other:own:sib", "SYNCED", "me", syncedAt);
      insert.run("o2", "profile.want:me:own:sib2", "PENDING", "me", null);
      insert.run("o3", "profile.want:me:full:sib", "SYNCED", "me", syncedAt);
      expect(await repo.facts("me", "fresh")).toMatchObject({
        rootAsk: { deviceName: "Pixel 8", depositedMs: NOW + 5 },
        ownRootAskSentMs: null,
      });
      insert.run("o4", "profile.want:me:own:sib", "SYNCED", "me", syncedAt);
      expect((await repo.facts("me", "fresh"))?.ownRootAskSentMs).toBe(NOW + 7);
      // Serving and the word: none yet, then each recorded once.
      expect(await repo.facts("me", "fresh")).toMatchObject({ servingMs: null, askTakenMs: null });
      await db.runInTransaction(async tx => {
        await noteRestoreServing(tx, "me", NOW + 20);
        await noteRestoreServing(tx, "me", NOW + 99);
        expect(await noteRestoreAskTaken(tx, "me", NOW + 30)).toBe(true);
        expect(await noteRestoreAskTaken(tx, "me", NOW + 98)).toBe(false);
      });
      expect(await repo.facts("me", "fresh")).toMatchObject({
        servingMs: NOW + 20,
        askTakenMs: NOW + 30,
      });
    } finally {
      db.close();
    }
  });

  it("a pool on the server with no time recorded served from the restore's start; nothing is written on an ended restore", async () => {
    const { makeTestDb } = await import("../helpers/sqlite");
    const { AccountRestoreRepository, beginAccountRestore, noteRestoreAskTaken } =
      await import("@/data/repositories/AccountRestoreRepository");
    const db = makeTestDb();
    try {
      const repo = new AccountRestoreRepository(db);
      await db.runInTransaction(tx => beginAccountRestore(tx, "me", "join", NOW));
      const listed = db.raw.prepare(
        `INSERT INTO own_device_listed (user_id, device_id, listed_at) VALUES (?, ?, 't')`,
      );
      listed.run("me", "new");
      // Another device of the account listed here too (an earlier install's row, a sibling).
      listed.run("me", "sib");
      // This install's own device: the one it holds its identity for.
      db.raw
        .prepare(
          `INSERT INTO device_prekey_secrets (device_id, kind, key_id, sealed_secret, created_at)
           VALUES ('new', 'identity', 'k', 's', 't')`,
        )
        .run();
      const pool = db.raw.prepare(
        `INSERT INTO account_records_local (record_id, kind, key, epoch, version, set_at, body)
         VALUES (?, 'door-pool', ?, 1, ?, 1, '{}')`,
      );
      // Another listed device's pool on the server, and this one's not yet, are not this fact.
      // MUTATION (any listed id): the sibling's pool reads as this phone serving.
      pool.run("r1", "sib", 3);
      pool.run("r2", "new", 0);
      expect((await repo.facts("me", "fresh"))?.servingMs).toBeNull();
      db.raw.prepare(`UPDATE account_records_local SET version = 1 WHERE record_id = 'r2'`).run();
      expect((await repo.facts("me", "fresh"))?.servingMs).toBe(NOW);
      await repo.end("me", "restored", NOW + 1);
      await db.runInTransaction(async tx => {
        expect(await noteRestoreAskTaken(tx, "me", NOW + 2)).toBe(false);
      });
    } finally {
      db.close();
    }
  });
});

describe("5. the wiring", () => {
  const root = join(__dirname, "..", "..");
  const read = (p: string) => readFileSync(join(root, p), "utf8");

  it("the gate draws the arrival from ONE place, and reads every feed of it once", () => {
    const gate = read("src/providers/DeviceAdmissionGate.tsx");
    // MUTATION: a second site — the screen remounts (and flips) when one gives way to the other.
    expect(gate.match(/<ArrivalCover\b/g)).toHaveLength(1);
    for (const hook of [
      "useLinkArrival()",
      "useJoinProgress(",
      "useRecoveryFlow(",
      "useAccountRestore(",
      "useSettleAttempt(",
    ]) {
      expect({ hook, n: gate.split(hook).length - 1 }).toEqual({ hook, n: 1 });
    }
  });

  it("the join and recovery screens no longer poll, nor draw the steps the arrival draws", () => {
    const joinScreen = read("src/features/deviceAdmission/components/JoinAdmission.tsx");
    expect(joinScreen).not.toContain("useLinkedJoinFinishing");
    expect(joinScreen).not.toContain("useJoinProgress(");
    expect(joinScreen).not.toContain("Opening your account…");
    const recovery = read("src/features/deviceAdmission/components/RecoveryStatus.tsx");
    expect(recovery).not.toContain("useRecoveryFlow(");
    expect(recovery).not.toContain("Recovery complete");
    expect(recovery).not.toContain("Finishing the recovery…");
    expect(
      existsSync(join(root, "src/features/deviceAdmission/components/RestoringAccountScreen.tsx")),
    ).toBe(false);
  });

  it("the link step draws the same arrival screen before the sign-in", () => {
    const step = read("src/features/deviceLink/components/LinkAcceptStep.tsx");
    expect(step).toContain("<ArrivalScreen view={arrivalScreen} actions={null} />");
    expect(step).not.toContain('label="Finishing…"');
  });

  it("a join's ask for the root reaching a sibling re-reads the restore", () => {
    const dist = read("src/infrastructure/profile/ProfileDistribution.ts");
    expect(dist).toMatch(
      /askDeposited\(self, mail\.recipientDeviceId, this\.now\(\), tx\);[\s\S]{0,300}tx\.emit\(GROUP_RESTORE_CHANGED\)/,
    );
    const hook = read("src/presentation/hooks/useAccountRestore.ts");
    expect(hook).toContain("infra.emitter.on(OWN_HANDOVER_CHANGED");
  });

  it("the restore reads the header's updating signal as it stands, and again on each change", () => {
    const hook = read("src/presentation/hooks/useAccountRestore.ts");
    // MUTATION (not listened to): the last row waits for a fact that already fell.
    expect(hook).toMatch(
      /watchUpdating\(infra\.emitter, next => \{[^}]*void readFacts\(\)\.catch\(fail\);\s*\}\);/,
    );
    expect(hook).toMatch(/accountRestoreView\(next, \{[\s\S]{0,80}updating: updatingNow/);
    expect(hook).toMatch(/restoreCoverView\(path, read, \{ nowMs, online, updating \}\)/);
  });

  it("a failed escrow look is asked again on reconnect and on return", () => {
    const root2 = read("src/infrastructure/CompositionRoot.ts");
    expect(root2).toContain('profileDistribution.restoreOwnRootIfMissing("connected")');
    expect(root2).toContain('profileDistribution.restoreOwnRootIfMissing("foreground")');
  });
});

describe("the link's arrival follows its account", () => {
  it("a joined link is dropped when another account (or none) is signed in", async () => {
    const { authStore } = await import("@/state/stores/authStore");
    const { linkArrivalStore } = await import("@/features/deviceLink/linkArrival");
    const before = authStore.getState();
    authStore.setState({ ...before, status: "authenticated", userId: "me" });
    linkArrivalStore.set({ kind: "joined", deviceId: DEVICE, userId: "me" });
    authStore.setState({ ...before, status: "authenticated", userId: "me" });
    expect(linkArrivalStore.get()?.kind).toBe("joined");
    // MUTATION: kept — a later sign-in on this phone reads an arrival that is not its own.
    authStore.setState({ ...before, status: "unauthenticated", userId: null });
    expect(linkArrivalStore.get()).toBeNull();
    // Importing: its account is not named in the auth store yet, so it stays.
    linkArrivalStore.set({ kind: "importing", deviceId: DEVICE, userId: "me" });
    authStore.setState({ ...before, status: "loading", userId: null });
    expect(linkArrivalStore.get()?.kind).toBe("importing");
    linkArrivalStore.set(null);
  });
});

describe("the typed 12 words, and the recovery words, from their loading step on", () => {
  it("the phrase's import, once its account is found, draws 'Adding this phone', its first row waiting", () => {
    const v = wordsArrivalView(true, true);
    expect(v.title).toBe("Adding this phone");
    expect(states(v)).toEqual([
      ["approval", "waiting"],
      ["listed", "idle"],
      ["profile", "idle"],
      ["snapshot", "idle"],
      ["history", "idle"],
    ]);
    expect(v.steps[0].detail).toBe(ARRIVAL_WAIT.openingAccount);
    // Before the sign-in the store's phase draws the same screen.
    expect(linkArrivalView("words-account", true)).toEqual(v);
  });

  it("the recovery being started draws 'Recovering your account', its first row waiting", () => {
    const v = recoveryStartingView(true);
    expect(v.title).toBe("Recovering your account");
    expect(states(v)).toEqual([
      ["recovery", "waiting"],
      ["listed", "idle"],
      ["profile", "idle"],
      ["snapshot", "idle"],
      ["groups", "idle"],
    ]);
    expect(v.steps[0].detail).toBe(ARRIVAL_WAIT.startingRecovery);
  });

  it("the phrase's way to its choice is one screen: no blank cover, no 'Setting up your account…'", () => {
    // MUTATION: the phrase not in the arrival store — a blank cover, then "Setting up your
    // account…", between the phrase's step and the join's choice.
    for (const m of [
      { status: "unauthenticated" as const, standing: null },
      { standing: null },
      { standing: unknown },
    ]) {
      const s = screen({ ...m, link: "words-account" });
      expect(s.kind).toBe("arrival");
      if (s.kind === "arrival") expect(s.view).toEqual(wordsArrivalView(true, true));
    }
    // The choice itself (approval or the recovery words) is the person's own screen; a genesis
    // (an account whose signup never finished) keeps its own steps.
    expect(
      screen({ standing: admissionOf({ status: "choosing" }), link: "words-account" }).kind,
    ).toBe("own");
    expect(
      screen({
        standing: admissionOf({ path: "genesis", status: "needs-words" }),
        link: "words-account",
      }).kind,
    ).toBe("own");
    // A request sent from the choice is the arrival again, on the same rows.
    const requested = screen({
      standing: admissionOf({ status: "requested" }),
      link: "words-account",
    });
    expect(requested.kind === "arrival" && requested.view.title).toBe("Adding this phone");
  });

  it("the phrase's arrival ends with a failed import, and with its account signed out", async () => {
    const { authStore } = await import("@/state/stores/authStore");
    const { linkArrivalStore, wordsArrivalEnded, wordsArrivalStarted } =
      await import("@/features/deviceLink/linkArrival");
    const { wordsArrivalLookedUp } = await import("@/features/deviceLink/linkArrival");
    const before = authStore.getState();
    wordsArrivalStarted();
    expect(linkArrivalStore.get()).toEqual({ kind: "words", deviceId: null, userId: null });
    wordsArrivalEnded(null);
    expect(linkArrivalStore.get()).toBeNull();
    // No account for the phrase: the new account's signup follows, and this is no arrival.
    wordsArrivalStarted();
    wordsArrivalLookedUp(false);
    expect(linkArrivalStore.get()).toBeNull();
    wordsArrivalStarted();
    wordsArrivalLookedUp(true);
    expect(linkArrivalStore.get()?.kind).toBe("words-account");
    authStore.setState({ ...before, status: "authenticated", userId: "me" });
    wordsArrivalEnded("me");
    expect(linkArrivalStore.get()).toEqual({ kind: "words-account", deviceId: null, userId: "me" });
    // MUTATION: kept — the next account signed in on this phone is covered as arriving.
    authStore.setState({ ...before, status: "unauthenticated", userId: null });
    expect(linkArrivalStore.get()).toBeNull();
  });

  it("wired: the phrase's step, its import, and the recovery's start draw the arrival; signup does not", () => {
    const root = join(__dirname, "..", "..");
    const read = (p: string) => readFileSync(join(root, p), "utf8");
    const step = read("src/features/auth/components/RestoreMnemonicStep.tsx");
    expect(step).toContain("<ArrivalScreen");
    expect(step).toContain("wordsArrivalView(");
    expect(step).not.toContain("Restoring wallet…");
    const flow = read("src/features/deviceAdmission/components/RecoveryFlow.tsx");
    expect(flow).toContain("recoveryStartingView(");
    expect(flow).not.toContain('label="Starting the recovery…"');
    const auth = read("src/features/auth/hooks/useAuthFlow.ts");
    const restore = auth.slice(auth.indexOf("const handleRestoreMnemonic"));
    expect(restore.slice(0, 1200)).toContain("wordsArrivalStarted();");
    expect(restore.slice(0, 1200)).toContain("wordsArrivalEnded(signedIn);");
    // Only the typed restore: a new account's signup steps stay as they are.
    expect(auth.match(/wordsArrivalStarted\(\)/g)).toHaveLength(1);
    const create = auth.slice(
      auth.indexOf("const handleCreateWallet"),
      auth.indexOf("const restoreFromPhrase"),
    );
    expect(create).not.toContain("wordsArrival");
  });
});

describe("late reads, slow ways in, and the wiring", () => {
  it("a restore that opens never draws a read from before it: no 'all done', no stuck, no row back", () => {
    // The gate read the facts at sign-in (no restore yet: none). The standing's read of the open
    // restore lands before the facts' next read.
    const stale = { forPath: null, read: { status: "read" as const, facts: null } };
    const fresh = { forPath: "join" as const, read: { status: "read" as const, facts: facts() } };
    const at = (stamped: typeof stale | typeof fresh, standing: ThisDeviceStanding) =>
      arrival({ standing, read: restoreReadFor("join", stamped) });
    const sequence = [
      arrival({ standing: beginning("join") }),
      at(stale, open("join")),
      at(fresh, open("join")),
    ];
    // MUTATION: the stamp not compared — the stale "none" draws every row done (and the ended
    // check says stuck), then the rows go back to spinners.
    expect(sequence[1].steps.every(s => s.state === "done")).toBe(false);
    expect(sequence[1].footer).toEqual({ kind: "none" });
    for (let i = 1; i < sequence.length; i++) {
      for (const step of sequence[i - 1].steps.filter(s => s.state === "done")) {
        expect(sequence[i].steps.find(s => s.key === step.key)?.state).toBe("done");
      }
    }
  });

  it("a way in waiting on its other device offers the way off past the slow mark", () => {
    const requested = admissionOf({ status: "requested" });
    // QR offline after the sign-in: the join row choosing, the chain unreachable.
    const m = { standing: admissionOf({ status: "choosing" }), link: "finishing" as const };
    // MUTATION: only a running settle — "Waiting for your other phone" with no Remove for minutes.
    expect(arrival({ ...m, waitSlow: true }).footer).toEqual({ kind: "slow" });
    expect(arrival(m).footer).toEqual({ kind: "none" });
    // Approved, the listing failing again and again: said, and the way off.
    const approved = arrival({
      standing: requested,
      join: { kind: "approved" },
      joinError: new Error("network"),
      waitSlow: true,
    });
    // MUTATION: the error hidden — the listing spins with no word.
    expect(approved.problem).not.toBeNull();
    expect(approved.footer).toEqual({ kind: "slow" });
    const cover = (st: ThisDeviceStanding, link: boolean) =>
      admissionCover("authenticated", st, link ? { deviceId: DEVICE } : null);
    expect(arrivalWaitsOnOther(cover(m.standing, true), m.standing, null)).toBe(true);
    expect(arrivalWaitsOnOther(cover(requested, false), requested, { kind: "approved" })).toBe(
      true,
    );
    // A request with its code has its own ways off; a settle has its own slow mark.
    expect(
      arrivalWaitsOnOther(cover(requested, false), requested, {
        kind: "waiting",
        expiresAtMs: null,
      }),
    ).toBe(false);
    expect(arrivalWaitsOnOther(cover(beginning("join"), false), beginning("join"), null)).toBe(
      false,
    );
  });

  it("a typed phrase the server has not placed is neutral — no 'Adding this phone' before a signup", () => {
    const pending = wordsArrivalView(false, true);
    expect(pending.title).toBe(WORDS_PENDING_TITLE);
    expect(states(pending)).toEqual([["account", "waiting"]]);
    // MUTATION: drawn as a join — a phrase with no account says "Adding this phone" first.
    const before = screen({ status: "unauthenticated", standing: null, link: "words" });
    expect(before.kind === "arrival" && before.view.title).toBe(WORDS_PENDING_TITLE);
    const found = screen({ status: "unauthenticated", standing: null, link: "words-account" });
    expect(found.kind === "arrival" && found.view.title).toBe("Adding this phone");
  });

  it("the arrival ends once the standing reads a member with nothing to restore", async () => {
    const { arrivalSettled, linkArrivalStore } = await import("@/features/deviceLink/linkArrival");
    for (const kind of ["joined", "words", "words-account"] as const) {
      linkArrivalStore.set({ kind, deviceId: null, userId: null });
      arrivalSettled();
      // MUTATION: kept for the process — a later stack's unread standing draws "Adding this phone".
      expect(linkArrivalStore.get()).toBeNull();
    }
    // A link still on its way is not over.
    linkArrivalStore.set({ kind: "finishing", deviceId: DEVICE, userId: null });
    arrivalSettled();
    expect(linkArrivalStore.get()?.kind).toBe("finishing");
    linkArrivalStore.set(null);
    const gate = readFileSync(
      join(__dirname, "../../src/providers/DeviceAdmissionGate.tsx"),
      "utf8",
    );
    expect(gate).toContain("if (settledMember) arrivalSettled();");
  });

  it("wired: the restore reads only while one is open; a late 'stuck' is dropped; the link's waits are bounded", () => {
    const read = (p: string) => readFileSync(join(__dirname, "../..", p), "utf8");
    const hook = read("src/presentation/hooks/useAccountRestore.ts");
    // MUTATION: every member reads the facts on each foreground and restore event.
    expect(hook).toContain("if (!infra || !userId || !path) return;");
    expect(hook).toContain("}, [infra, userId, path]);");
    expect(hook).toContain("const read = restoreReadFor(path, stamped);");
    const gate = read("src/providers/DeviceAdmissionGate.tsx");
    expect(gate).toContain(
      'if (left === "stuck" && generation.current === mine) setPhase("stuck");',
    );
    const link = read("src/features/deviceLink/linkSessions.ts");
    // MUTATION: a wait with no deadline and no signal — it outlives the link session.
    expect(link).toContain("async function waitForInfra(signal: AbortSignal, deadlineMs: number)");
    expect(link).not.toMatch(/waitForInfra\(\)/);
    expect(link).toContain('if (signal.aborted || Date.now() >= deadlineMs) return "other";');
    const machine = read("src/core/use-cases/deviceLink/acceptLink.ts");
    expect(machine).toContain("deps.verifyChain(grant, signal, windowEnd)");
    expect(machine).toContain("deps.requestJoin(device.deviceId, watch.signal, windowEnd)");
  });
});
