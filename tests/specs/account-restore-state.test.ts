/**
 * A join's last arrival row, "Your groups": the screen waits for the in-app update to finish,
 * judged by local facts (`accountRestoreState.ts`), and never closes by itself.
 *
 *   The snapshot finished; the hand-over landed (root, keyring, groups, doors); its
 *   history-key package's parts all arrived, or it said none, or an earlier build's count
 *   carries no package; every conversation the package named reconciled since; nothing
 *   updating now (the header's own signal).
 *
 * RULE FOR THIS FILE: every case traces to the header of `accountRestoreState.ts`.
 */
import type {
  AccountRestoreFacts,
  RestoreHistoryFacts,
} from "@/data/repositories/AccountRestoreRepository";
import type { OwnHandoverFacts } from "@/data/repositories/OwnHandoverRepository";
import {
  RESTORE_STEP_SILENT_MS,
  accountRestoreView,
  restoreCoverView,
  type RestoreStep,
} from "@/shared/accountRestoreState";
import { arrivalView, type ArrivalView } from "@/shared/arrivalView";
import { OWN_HANDOVER_COPY } from "@/shared/ownHandoverCopy";

const NOW = 1_800_000_000_000;
const PROFILE_AT = NOW + 5_000;

/** A hand-over that landed whole: root, keyring, its one group, the doors, its one key part. */
const landed = (over: Partial<OwnHandoverFacts> = {}): OwnHandoverFacts => ({
  expected: {
    fromDeviceId: "old-phone",
    fromDeviceName: "Pixel",
    listedAtMs: NOW,
    askDepositedAtMs: NOW + 1_000,
    completedAtMs: null,
  },
  rootHeld: true,
  keyring: "merged",
  groupsExpected: 1,
  groupsHeld: 1,
  ownDoorsHeld: true,
  keyPartsExpected: 1,
  keyPartsSaid: 1,
  keyPackageComplete: true,
  ...over,
});

function joinFacts(
  history: Partial<RestoreHistoryFacts> = {},
  over: Partial<AccountRestoreFacts> = {},
): AccountRestoreFacts {
  return {
    path: "join",
    startedMs: NOW,
    listed: true,
    profileMs: PROFILE_AT,
    profileState: null,
    ownRootHeld: true,
    ownPublishUnsettled: false,
    rootAsk: { deviceName: "Pixel", depositedMs: NOW + 1_000 },
    ownRootAskSentMs: null,
    servingMs: null,
    askTakenMs: null,
    snapshotMs: NOW + 6_000,
    snapshotError: null,
    index: null,
    logs: [],
    history: { handover: landed(), openOwed: 0, otherDevicesListed: true, ...history },
    ...over,
  };
}

const ctx = (over: Partial<{ nowMs: number; updating: boolean }> = {}) => ({
  nowMs: PROFILE_AT + 1_000,
  online: true,
  updating: false,
  ...over,
});

const historyOf = (v: ReturnType<typeof accountRestoreView>): RestoreStep | undefined =>
  v.kind === "restoring" || v.kind === "failed"
    ? v.steps.find(s => s.key === "history")
    : undefined;

/** The arrival screen of a join with its restore open, drawn from these facts. */
function screen(facts: AccountRestoreFacts, c = ctx()): ArrivalView {
  const restore = restoreCoverView("join", { status: "read", facts }, c);
  const v = arrivalView({
    cover: { kind: "arriving", path: "join" } as never,
    standing: { kind: "member", restore: { phase: "open", path: "join" } },
    link: null,
    join: { progress: null, error: null },
    recovery: { progress: null, error: null },
    settle: { phase: "idle", slow: false },
    waitSlow: false,
    restore,
    ended: "reading",
    nowMs: c.nowMs,
    online: true,
  });
  if (!v) throw new Error("no arrival screen");
  return v;
}

describe("every fact holds: the restore is restored", () => {
  it("every fact held: restored; each one missing alone: restoring, the last row waiting", () => {
    expect(accountRestoreView(joinFacts(), ctx())).toEqual({ kind: "restored" });
    const missing: Array<[string, AccountRestoreFacts, ReturnType<typeof ctx>]> = [
      ["the snapshot", joinFacts({}, { snapshotMs: null }), ctx()],
      ["the groups", joinFacts({ handover: landed({ groupsHeld: 0 }) }), ctx()],
      ["the keyring", joinFacts({ handover: landed({ keyring: "not-read" }) }), ctx()],
      ["a part", joinFacts({ handover: landed({ keyPackageComplete: false }) }), ctx()],
      [
        "parts not said",
        joinFacts({
          handover: landed({
            keyPartsSaid: null,
            keyPartsExpected: null,
            keyPackageComplete: false,
          }),
        }),
        ctx(),
      ],
      // MUTATION (the opens not required): the cover goes with public chats still locked.
      ["a chat not opened", joinFacts({ openOwed: 1 }), ctx()],
      ["updating", joinFacts(), ctx({ updating: true })],
    ];
    for (const [name, f, c] of missing) {
      const v = accountRestoreView(f, c);
      expect({ name, kind: v.kind }).toEqual({ name, kind: "restoring" });
      expect({ name, history: historyOf(v)?.state }).toEqual({ name, history: "waiting" });
    }
  });

  it("the hand-over's notice already completed counts as landed; zero parts said is landed", () => {
    const completed = landed({
      expected: { ...landed().expected!, completedAtMs: NOW + 9_000 },
      groupsHeld: 0,
    });
    expect(accountRestoreView(joinFacts({ handover: completed }), ctx()).kind).toBe("restored");
    const noKeys = landed({ keyPartsExpected: 0, keyPackageComplete: false });
    expect(accountRestoreView(joinFacts({ handover: noKeys }), ctx()).kind).toBe("restored");
  });
});

describe("updating, the one fact not stored", () => {
  it("updating at the read keeps the row waiting; down, it ends", () => {
    // MUTATION (`ctx.updating` ignored): the app opens on "Updating…" with rows moving.
    expect(historyOf(accountRestoreView(joinFacts(), ctx({ updating: true })))?.state).toBe(
      "waiting",
    );
    expect(accountRestoreView(joinFacts(), ctx({ updating: false })).kind).toBe("restored");
  });
});

describe("a fact that never comes", () => {
  it("the count not said 90 s after the profile names the other device and offers Continue; before, a plain wait", () => {
    const f = joinFacts({
      handover: landed({ keyPartsSaid: null, keyPartsExpected: null, keyPackageComplete: false }),
    });
    const before = screen(f, ctx({ nowMs: PROFILE_AT + RESTORE_STEP_SILENT_MS - 1 }));
    expect(before.steps.find(s => s.key === "history")).toMatchObject({
      state: "waiting",
      detail: null,
    });
    expect(before.footer).toEqual({ kind: "none" });
    const after = screen(f, ctx({ nowMs: PROFILE_AT + RESTORE_STEP_SILENT_MS }));
    expect(after.steps.find(s => s.key === "history")).toMatchObject({
      state: "needs-other",
      detail: OWN_HANDOVER_COPY.profileWaitsFor("Pixel"),
    });
    expect(after.footer).toEqual({ kind: "continue" });
    // MUTATION (the rename ends the restore): the cover goes by itself after 90 s.
    expect(accountRestoreView(f, ctx({ nowMs: PROFILE_AT + RESTORE_STEP_SILENT_MS })).kind).toBe(
      "restoring",
    );
  });

  it("a wait this device holds (a chat not opened) is 'No answer yet' past 90 s, never the other device", () => {
    const f = joinFacts({ openOwed: 2 });
    const step = historyOf(
      accountRestoreView(f, ctx({ nowMs: PROFILE_AT + RESTORE_STEP_SILENT_MS })),
    );
    expect(step).toMatchObject({ state: "silent", detail: "No answer yet" });
  });

  it("no other device listed: the row is done at once, whatever was not handed", () => {
    const f = joinFacts({
      otherDevicesListed: false,
      handover: landed({
        keyPartsSaid: null,
        keyPartsExpected: null,
        keyPackageComplete: false,
        groupsHeld: 0,
      }),
    });
    // MUTATION (not asked): the row waits for a hand-over nobody can send.
    expect(accountRestoreView(f, ctx()).kind).toBe("restored");
  });

  it("an approver on an earlier build (its count without key parts) completes on the snapshot, the hand-over and nothing updating", () => {
    const f = joinFacts({
      handover: landed({ keyPartsSaid: 0, keyPartsExpected: null, keyPackageComplete: false }),
    });
    // MUTATION (said 0 waited on): the screen waits for parts that never come.
    expect(accountRestoreView(f, ctx()).kind).toBe("restored");
    expect(historyOf(accountRestoreView(f, ctx({ updating: true })))?.state).toBe("waiting");
  });
});

describe("the labels", () => {
  it("a join: its fourth row is 'Your friends', its fifth 'Your groups'; a recovery's rows are unchanged", () => {
    const join = screen(joinFacts({ openOwed: 1 }));
    // MUTATION (a label edited): the owner's words are not the screen's.
    expect(join.steps.map(s => s.label)).toEqual([
      "Approval from your other device",
      "This phone is on your account",
      "Your profile",
      "Your friends",
      "Your groups",
    ]);
    const recovery = restoreCoverView(
      "recovery",
      { status: "unread" },
      { nowMs: NOW, online: true, updating: false },
    );
    expect(recovery?.steps.map(s => [s.key, s.label])).toEqual([
      ["listed", "This phone is on your account"],
      ["profile", "Your profile"],
      ["snapshot", "Your chats and contacts"],
      ["groups", "Your private groups"],
    ]);
  });

  it("the waiting detail reuses the profile's words for the other device", () => {
    expect(OWN_HANDOVER_COPY.profileWaitsFor("Pixel")).toBe(
      "Waiting for Pixel. Open AnChat on it.",
    );
  });
});

describe("the facts, read from the device", () => {
  it("a join's history: the hand-over's count and parts, the owed opens, the roster's other devices", async () => {
    const { makeLocalDb } = await import("../helpers/localDb");
    const { AccountRestoreRepository } =
      await import("@/data/repositories/AccountRestoreRepository");
    const { OwnHandoverRepository } = await import("@/data/repositories/OwnHandoverRepository");
    const f = await makeLocalDb();
    const ME = "me";
    f.raw
      .prepare(`INSERT INTO account_restore (user_id, path, started_ms) VALUES (?, 'join', ?)`)
      .run(ME, NOW);
    f.raw
      .prepare(
        `INSERT INTO own_roster_seen (user_id, roster_version, device_ids, seen_at) VALUES (?, 2, 'old,new', 't')`,
      )
      .run(ME);
    const handover = new OwnHandoverRepository(f.db as never);
    await f.db.runInTransaction(async tx => {
      await handover.expect(ME, { deviceId: "old", deviceName: "Pixel" }, NOW, tx);
      await handover.keyPartsSaid(ME, 2, tx);
      await handover.keyPartApplied({ packageId: "p1", partIndex: 1, partCount: 2 }, tx);
    });
    f.raw
      .prepare(`INSERT INTO archive_open_owed (conversation_id, created_at) VALUES ('g', 't')`)
      .run();
    const repo = new AccountRestoreRepository(f.db as never);
    let facts = await repo.facts(ME, "fresh");
    expect(facts?.history).toMatchObject({
      openOwed: 1,
      otherDevicesListed: true,
      handover: { keyPartsSaid: 1, keyPartsExpected: 2, keyPackageComplete: false },
    });
    // The package's second part: complete. A second package of one part: complete on its own.
    await f.db.runInTransaction(tx =>
      handover.keyPartApplied({ packageId: "p1", partIndex: 2, partCount: 2 }, tx),
    );
    facts = await repo.facts(ME, "fresh");
    expect(facts?.history?.handover.keyPackageComplete).toBe(true);
    // This device alone on the roster: nobody can hand over.
    f.raw.prepare(`UPDATE own_roster_seen SET device_ids = 'new' WHERE user_id = ?`).run(ME);
    expect((await repo.facts(ME, "fresh"))?.history?.otherDevicesListed).toBe(false);
    await f.close();
  });
});
