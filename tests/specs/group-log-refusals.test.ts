/**
 * What the group log's refusals leave on the device.
 *
 * A private group's create that the log refuses for good is taken back through the same
 * compensation every refused create goes through; a parked one keeps the group.
 * A leave refused for good shows the group again (its overlay went with the refusal) and the
 * person is told why, by name. Any other change the person made (a rename, a role, a removal)
 * refused for good is told the same way (a refused rename said nothing); a
 * change the head already holds is settled, never refused, and never told.
 *
 *   refused  the double answers the create by name (GLOG_MALFORMED): the writer marks the row
 *            refused and says so (`onFailed`, intent `create`, not exhausted); the failure
 *            handler takes the group back (`rollbackFailedGroupConversation`): the conversation,
 *            its participants, the log this device began, the invitation queued behind it.
 *   parked   the double answers GLOG_BUDGET (no answer that refuses the change): the row is
 *            parked, the event is exhausted, and nothing is undone.
 *
 * Real writer and applier over real SQLite (the group-log world); the handler with its UI and
 * infra mocked, as the other failure-handler specs mock them.
 */
const mockAlert = jest.fn();
let mockInfra: unknown;

// The handler tells the person through the app's alert host.
jest.mock("@/shared/alert", () => ({ showAlert: (...args: unknown[]) => mockAlert(...args) }));
jest.mock("@/infrastructure/CompositionRoot", () => ({ getLocalFirstInfra: () => mockInfra }));
jest.mock("@/infrastructure/sync/reconcileConversations", () => ({
  reconcileConversationParticipants: async () => undefined,
}));
jest.mock("@/state/stores/authStore", () => ({
  authStore: { getState: () => ({ userId: "me" }) },
}));
jest.mock("@/features/subscription", () => ({}));
jest.mock("@/features/subscription/components/upgradeCopy", () => ({}));
jest.mock("@/features/settings/services/clockAheadNotice", () => ({
  tellClockAheadOnce: jest.fn(),
}));
jest.mock("@/features/settings/services/rosterRefusalNotice", () => ({
  tellRosterRefusalOnce: () => false,
}));
jest.mock("@/presentation/hooks/useInfraReactivity", () => ({}));
jest.mock("@/features/chats/services/createInvitationsNotice", () => ({}));
jest.mock("@/presentation/hooks/handleRefusedBlock", () => ({
  handleRefusedBlock: async () => undefined,
  onGroupBlockKeptMembership: () => () => {},
}));

import { handleOutboxOpFailed } from "@/presentation/hooks/useOutboxFailureHandler";
import { outboxOpFailedOf } from "@/infrastructure/grouplog/GroupLogWriter";
import {
  GlogBadSignatureError,
  GlogBudgetError,
  GlogMalformedError,
  GlogRateLimitedError,
} from "@/infrastructure/grouplog/transport";
import { logger } from "@/infrastructure/logger";
import { CONV, World, accountOf } from "../helpers/groupLogWorld";

const count = (w: World, table: string, where = "conversation_id = ?") =>
  (
    w.devices
      .get("own")!
      .db.raw.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`)
      .get(CONV) as { n: number }
  ).n;

/** The owner's world with its create answered by `refusal`, and one invitation queued behind it. */
async function createAnswered(refusal: Error): Promise<World> {
  const w = new World();
  w.double.create = async () => {
    throw refusal;
  };
  await w.create();
  await w.invite("own", "m1");
  const own = w.devices.get("own")!;
  mockInfra = { db: own.db, outboxRepo: own.outbox, groupLogStore: own.store };
  return w;
}

beforeEach(() => mockAlert.mockClear());

describe("a private group's create the log answers", () => {
  it("refused for good: the group is taken back by the refused-create compensation, and the person told", async () => {
    // MUTATION: the writer's refusal not handed on (`onFailed`), or the handler not routing a
    // refused `grp.log-append` create to the group rollback — the group stays on the screen,
    // a group that exists nowhere else.
    const w = await createAnswered(new GlogMalformedError("refused by the test"));
    expect(count(w, "conversations")).toBe(1);
    expect(count(w, "group_logs")).toBe(1);
    expect(await w.pump("own")).toBe(true);
    expect(w.failures).toEqual([
      expect.objectContaining({
        user: "own",
        intent: "create",
        code: "GLOG_MALFORMED",
        exhausted: false,
        conversationId: CONV,
      }),
    ]);
    await handleOutboxOpFailed(outboxOpFailedOf(w.failures[0]));
    for (const t of [
      "conversations",
      "conversation_participants",
      "group_logs",
      "group_log_member_secrets",
      "group_log_overlay",
      "group_log_invitations_out",
      "outbox",
    ]) {
      expect({ t, n: count(w, t) }).toEqual({ t, n: 0 });
    }
    expect(mockAlert).toHaveBeenCalledWith(
      "Couldn't create group",
      expect.stringContaining("GRP-039"),
    );
  });

  it("parked (no refusal): the group, its log and its queued invitation stay", async () => {
    // MUTATION: an exhausted event compensated like a refusal — the group a later boot would
    // create is deleted with what was typed into it.
    const w = await createAnswered(new GlogBudgetError("no tokens"));
    expect(await w.pump("own")).toBe(true);
    expect(w.failures).toEqual([
      expect.objectContaining({ intent: "create", code: "GLOG_BUDGET", exhausted: true }),
    ]);
    await handleOutboxOpFailed(outboxOpFailedOf(w.failures[0]));
    expect(count(w, "conversations")).toBe(1);
    expect(count(w, "group_logs")).toBe(1);
    const owner = `conversation_id = ? AND user_id = '${accountOf("own")}'`;
    expect(count(w, "conversation_participants", owner)).toBe(1);
    expect(count(w, "outbox")).toBe(2);
    expect(mockAlert).not.toHaveBeenCalled();
  });

  it("rate limited past what the call sits through: deferred by the server's wait, no attempt spent, nothing refused", async () => {
    // MUTATION: the limit read as a refusal (markFailed) or a lost answer (an attempt spent,
    // the outbox's own backoff) — the server's retry_after ignored.
    const w = await createAnswered(
      new GlogRateLimitedError("group-log-create", 45_000, "per_ip", "rate limit exceeded"),
    );
    await w.pump("own");
    expect(w.outcomes.at(-1)?.outcome).toBe("retry");
    expect(w.failures).toEqual([]);
    const row = w.devices
      .get("own")!
      .db.raw.prepare(
        `SELECT status, attempts, failed_reason, next_attempt_at FROM outbox WHERE op = 'grp.log-append' ORDER BY enqueued_at, rowid LIMIT 1`,
      )
      .get() as {
      status: string;
      attempts: number;
      failed_reason: string;
      next_attempt_at: string;
    };
    expect(row.status).toBe("PENDING");
    expect(row.attempts).toBe(0);
    expect(row.failed_reason).toBe("GLOG_RATE_LIMITED");
    expect(Date.parse(row.next_attempt_at)).toBe(w.clock + 45_000);
    expect(count(w, "conversations")).toBe(1);
  });

  it("never takes back a group whose genesis landed here, whatever event names it", async () => {
    // MUTATION: the log's own guard dropped — a private group has no server_seq, so the old
    // guard alone would delete a live group on any refused-create event.
    const w = new World();
    await w.create();
    await w.quiesce();
    const own = w.devices.get("own")!;
    mockInfra = { db: own.db, outboxRepo: own.outbox, groupLogStore: own.store };
    await handleOutboxOpFailed({
      op: "grp.log-append",
      code: "GLOG_MALFORMED",
      message: "GLOG_MALFORMED",
      reason: null,
      exhausted: false,
      conversationId: CONV,
      outboxId: "o-stray",
      intent: "create",
    } as never);
    expect(count(w, "conversations")).toBe(1);
    expect(count(w, "group_logs")).toBe(1);
  });
});

describe("a private group's leave the log refuses", () => {
  it("the group shows again, and the person is told the refusal by name", async () => {
    // MUTATION: a refused leave not routed to its notice — the group comes back without a word.
    const w = new World();
    await w.create();
    await w.quiesce();
    await w.invite("own", "m1");
    await w.quiesce();
    expect(await w.deliver("m1")).toBe(true);
    await w.accept("m1");
    await w.quiesce();
    const m1 = w.devices.get("m1")!;
    mockInfra = { db: m1.db, outboxRepo: m1.outbox, groupLogStore: m1.store };
    w.double.append = async () => {
      throw new GlogBadSignatureError("refused by the test");
    };
    await w.enqueue("m1", { kind: "leave" });
    expect(await w.pump("m1")).toBe(true);
    const f = w.failures.find(x => x.user === "m1")!;
    expect(f).toMatchObject({ intent: "leave", code: "GLOG_BAD_SIGNATURE", exhausted: false });
    await handleOutboxOpFailed(outboxOpFailedOf(f));
    expect(mockAlert).toHaveBeenCalledWith(
      "Couldn't leave group",
      expect.stringMatching(
        /You haven't left this group: the server refused it \(GLOG_BAD_SIGNATURE\).*GRP-040/,
      ),
    );
  });
});

describe("a private group's own change the log refuses, or already holds", () => {
  async function ownGroup(): Promise<World> {
    const w = new World();
    await w.create();
    await w.quiesce();
    const own = w.devices.get("own")!;
    mockInfra = { db: own.db, outboxRepo: own.outbox, groupLogStore: own.store };
    return w;
  }

  it("a rename refused for good is said by name: nothing changed, and why", async () => {
    // MUTATION: the failure handler's private-change branch dropped — the screen returned as if
    // the rename had worked, and nothing more was said.
    const w = await ownGroup();
    w.double.append = async () => {
      throw new GlogBadSignatureError("refused by the test");
    };
    const warn = jest.spyOn(logger, "warn");
    await w.enqueue("own", { kind: "settings", settings: { name: "Renamed" } });
    expect(await w.pump("own")).toBe(true);
    const f = w.failures.find(x => x.user === "own")!;
    expect(f).toMatchObject({ intent: "settings", code: "GLOG_BAD_SIGNATURE", exhausted: false });
    // A real refusal keeps its WARN (only the superseded end is quieted).
    expect(warn.mock.calls.filter(([m]) => m === "glog.change_refused")).toHaveLength(1);
    warn.mockRestore();
    await handleOutboxOpFailed(outboxOpFailedOf(f));
    expect(mockAlert).toHaveBeenCalledWith(
      "Change not made",
      expect.stringMatching(
        /The group's details weren't changed: the server refused it \(GLOG_BAD_SIGNATURE\).*GRP-042/,
      ),
    );
  });

  it("a superseded change names the log's refusal; a group gone meanwhile says nothing", async () => {
    const refused = {
      op: "grp.log-append",
      code: "GROUP_CHANGE_SUPERSEDED",
      message: "GROUP_CHANGE_SUPERSEDED",
      reason: "GROUP_AUTHOR_NOT_ALLOWED",
      exhausted: false,
      conversationId: CONV,
      outboxId: "o-1",
      intent: "role",
    } as never;
    const w = await ownGroup();
    await handleOutboxOpFailed(refused);
    expect(mockAlert).toHaveBeenCalledWith(
      "Change not made",
      expect.stringMatching(
        /The member's role wasn't changed: the group changed before your request was sent \(GROUP_CHANGE_SUPERSEDED: GROUP_AUTHOR_NOT_ALLOWED\)\. Try again\..*GRP-042/,
      ),
    );
    mockAlert.mockClear();
    w.devices
      .get("own")!
      .db.raw.prepare(`UPDATE group_logs SET state = 'left' WHERE conversation_id = ?`)
      .run(CONV);
    await handleOutboxOpFailed(refused);
    expect(mockAlert).not.toHaveBeenCalled();
  });

  it("a rekey another queue already made is superseded — said once at info, never refused, never told", async () => {
    // MUTATION (writer): the superseded end said through `failed` — the WARN
    // `glog.change_refused {"code":"GROUP_CHANGE_SUPERSEDED"}` seen on a phone.
    // MUTATION (handler): a superseded change logged as `…_change_refused` at WARN.
    const w = await ownGroup();
    const info = jest.spyOn(logger, "info").mockImplementation(() => undefined);
    const warn = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    try {
      const afterRev = w.double.tailOf(w.logId!);
      // Two queues of the same rekey (two own devices, here one): the first lands, the second
      // meets its entry.
      await w.enqueue("own", { kind: "rekey", cause: "periodic", afterRev });
      await w.enqueue("own", { kind: "rekey", cause: "periodic", afterRev });
      expect(await w.pump("own")).toBe(true);
      expect(await w.pump("own")).toBe(true);
      const outcomes = w.outcomes.filter(o => o.user === "own").map(o => o.outcome);
      expect(outcomes.slice(-2)).toEqual(["landed", "superseded"]);
      expect(warn.mock.calls.filter(([m]) => String(m).startsWith("glog.change_"))).toEqual([]);
      expect(info.mock.calls.filter(([m]) => m === "glog.change_superseded")).toEqual([
        [
          "glog.change_superseded",
          {
            conversation_id: CONV,
            intent: "rekey",
            reason: "GROUP_REKEY_NOT_NEEDED",
            detail: null,
          },
        ],
      ]);
      const f = w.failures.find(x => x.user === "own")!;
      expect(f).toMatchObject({
        intent: "rekey",
        code: "GROUP_CHANGE_SUPERSEDED",
        reason: "GROUP_REKEY_NOT_NEEDED",
        exhausted: false,
      });
      await handleOutboxOpFailed(outboxOpFailedOf(f));
      expect(mockAlert).not.toHaveBeenCalled();
      // A change the person made and the head no longer allows: told (it did not happen), and
      // logged as the expected end it is, at info.
      await handleOutboxOpFailed({ ...outboxOpFailedOf(f), intent: "role" });
      expect(mockAlert).toHaveBeenCalledTimes(1);
      expect(
        info.mock.calls.filter(([m]) => m === "outbox_failure.private_group_change_superseded"),
      ).toHaveLength(1);
      expect(warn.mock.calls.filter(([m]) => String(m).startsWith("outbox_failure."))).toEqual([]);
    } finally {
      info.mockRestore();
      warn.mockRestore();
    }
  });

  it("a duty the device owes on its own (a rekey) is never told; a parked change undoes and says nothing", async () => {
    const w = await ownGroup();
    void w;
    for (const p of [
      { intent: "rekey", exhausted: false },
      { intent: "settings", exhausted: true },
    ]) {
      await handleOutboxOpFailed({
        op: "grp.log-append",
        code: "GLOG_BUDGET",
        message: "GLOG_BUDGET",
        reason: null,
        conversationId: CONV,
        outboxId: "o-2",
        ...p,
      } as never);
    }
    expect(mockAlert).not.toHaveBeenCalled();
  });

  it("the same rename queued twice: the first lands, the second meets a head that already says so, and is settled, not refused", async () => {
    // MUTATION: the builder's "already so" dropped — the second is refused GROUP_KIND_DIFF
    // ("settings change nothing") and told as a failure.
    const w = await ownGroup();
    await w.enqueue("own", { kind: "settings", settings: { name: "Renamed" } });
    await w.enqueue("own", { kind: "settings", settings: { name: "Renamed" } });
    expect(await w.pump("own")).toBe(true);
    expect(await w.pump("own")).toBe(true);
    const outcomes = w.outcomes.filter(o => o.user === "own").map(o => o.outcome);
    expect(outcomes.slice(-2)).toEqual(["landed", "already-so"]);
    expect(w.failures).toEqual([]);
    expect(count(w, "group_log_overlay")).toBe(0);
    const synced = w.devices
      .get("own")!
      .db.raw.prepare(`SELECT status FROM outbox WHERE op = 'grp.log-append' ORDER BY rowid`)
      .all() as Array<{ status: string }>;
    expect(synced.every(r => r.status === "SYNCED")).toBe(true);
  });
});
