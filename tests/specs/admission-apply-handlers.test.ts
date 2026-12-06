/**
 * The account-topic handlers that alert every device about a join or a
 * recovery.
 *
 * Every account event arrives TWICE: once with its payload, once as an id-only
 * wake copy with no fields at all. A handler that read the empty copy as a
 * fact would write a join request with no device, or a recovery that belongs
 * to nobody — and it would do it on every event. So each handler is fed both
 * copies here: the empty one must change nothing and emit nothing, the full
 * one must write exactly the fact it carries.
 *
 * MUTATION CHECK: each handler's guard (`if (!userId || !deviceId …) return`)
 * is the only thing between `{}` and a write; removing any one of them makes
 * the "{} changes nothing" case for that event fail on `writes` or `emitted`.
 */
import { registerDeviceAdmissionApplyHandlers } from "@/infrastructure/sync/applyHandlers/deviceAdmission";
import type { ApplyHandler, SyncEngine } from "@/infrastructure/sync/SyncEngine";

const USER = "11111111-1111-4111-8111-111111111111";
const DEVICE = "android-new";
const AT_MS = Date.parse("2026-11-01T09:30:00.000Z");

function harness() {
  const handlers = new Map<string, ApplyHandler>();
  const writes: Array<{ method: string; args: unknown[] }> = [];
  const emitted: string[] = [];
  const record =
    (method: string) =>
    async (...args: unknown[]) => {
      // The transaction is the last argument; it is not part of the fact.
      writes.push({ method, args: args.slice(0, -1) });
    };
  registerDeviceAdmissionApplyHandlers(
    {
      registerHandler: (type: string, h: ApplyHandler) => handlers.set(type, h),
    } as unknown as SyncEngine,
    {
      selfUserId: () => USER,
      joinRequests: {
        upsertRequested: record("upsertRequested"),
        markRevealed: record("markRevealed"),
        setStatus: record("setStatus"),
      },
      recoveryState: {
        recordRecovery: record("recordRecovery"),
        recordFailedUnlocks: record("recordFailedUnlocks"),
        recordAcknowledgedThrough: record("recordAcknowledgedThrough"),
      },
    },
  );
  const tx = { emit: (topic: string) => emitted.push(topic) };
  return {
    handlers,
    writes,
    emitted,
    /** `at` is the event's position on the account topic. */
    apply: (
      type: string,
      data: Record<string, unknown>,
      at: { seq: number; server_timestamp: number } = { seq: 7, server_timestamp: AT_MS },
    ) => {
      const h = handlers.get(type);
      if (!h) throw new Error(`no handler for ${type}`);
      return h(data, tx as never, at as never);
    },
  };
}

const EVENTS = [
  "device.join_requested",
  "device.join_challenged",
  "device.join_revealed",
  "device.join_answered",
  "recovery.started",
  "recovery.cancelled",
  "recovery.completed",
  "recovery.unlock_failed",
  "recovery.unlock_acknowledged",
];

describe("the id-only wake copy", () => {
  it("registers a handler for every admission event", () => {
    expect([...harness().handlers.keys()].sort()).toEqual([...EVENTS].sort());
  });

  it.each(EVENTS)("%s: {} changes nothing and alerts no one", async type => {
    const h = harness();
    await h.apply(type, {});
    expect(h.writes).toEqual([]);
    expect(h.emitted).toEqual([]);
  });
});

describe("the full payload", () => {
  const JOIN_TOPIC = `join_requests_changed:${USER}`;
  const RECOVERY_TOPIC = `account_recovery_changed:${USER}`;

  it("records a join request with what the owner is shown", async () => {
    const h = harness();
    await h.apply("device.join_requested", {
      device_id: DEVICE,
      display_name: "Pixel 9",
      platform: "android",
      expires_at_ms: 1_758_800_000_000,
      created_at: "2026-09-25T10:00:00.000Z",
    });
    expect(h.writes).toEqual([
      {
        method: "upsertRequested",
        args: [
          {
            user_id: USER,
            device_id: DEVICE,
            display_name: "Pixel 9",
            platform: "android",
            expires_at_ms: 1_758_800_000_000,
            created_at: "2026-09-25T10:00:00.000Z",
          },
          // NOT authoritative: an event only says the request was asked, and
          // may be a replay arriving after its answer. Only the server's
          // pending list may put an answered request back to pending.
          // MUTATION: passing `true` here fails this assertion.
          false,
        ],
      },
    ]);
    expect(h.emitted).toEqual([JOIN_TOPIC]);
  });

  it("does not record a join request whose expiry is missing", async () => {
    // Half a fact: a request with no window would never expire on screen.
    const h = harness();
    await h.apply("device.join_requested", { device_id: DEVICE });
    expect(h.writes).toEqual([]);
  });

  it("does not record a join request whose created_at is missing", async () => {
    // The row is ONE request instance, keyed by `created_at`: an event without
    // it cannot say whether it announces the request this device answered or
    // a new one under the same device id.
    // MUTATION: removing `!createdAt ||` from the guard records it.
    const h = harness();
    await h.apply("device.join_requested", {
      device_id: DEVICE,
      display_name: "Pixel 9",
      platform: "android",
      expires_at_ms: 1_758_800_000_000,
    });
    expect(h.writes).toEqual([]);
    expect(h.emitted).toEqual([]);
  });

  it("marks a request revealed, and only alerts on a challenge", async () => {
    const h = harness();
    await h.apply("device.join_revealed", { device_id: DEVICE });
    expect(h.writes.map(w => [w.method, w.args[0], w.args[1]])).toEqual([
      ["markRevealed", USER, DEVICE],
    ]);

    await h.apply("device.join_challenged", { device_id: DEVICE });
    expect(h.writes).toHaveLength(1);
    expect(h.emitted).toEqual([JOIN_TOPIC, JOIN_TOPIC]);
  });

  it("records an answer, and ignores a status it does not know", async () => {
    const h = harness();
    await h.apply("device.join_answered", { device_id: DEVICE, status: "approved" });
    await h.apply("device.join_answered", { device_id: DEVICE, status: "maybe" });
    expect(h.writes.map(w => [w.method, ...w.args.slice(0, 3)])).toEqual([
      ["setStatus", USER, DEVICE, "approved"],
    ]);
  });

  it("records a withdrawal — the owner's review card goes away", async () => {
    const h = harness();
    await h.apply("device.join_answered", { device_id: DEVICE, status: "withdrawn" });
    // MUTATION: 'withdrawn' left out of the handler's statuses — the card stays.
    expect(h.writes.map(w => [w.method, ...w.args.slice(0, 3)])).toEqual([
      ["setStatus", USER, DEVICE, "withdrawn"],
    ]);
    expect(h.emitted).toEqual([JOIN_TOPIC]);
  });

  it("records a recovery's start, cancellation and completion", async () => {
    const h = harness();
    await h.apply("recovery.started", { device_id: DEVICE, execute_after_ms: 1_758_900_000_000 });
    await h.apply("recovery.cancelled", { device_id: DEVICE });
    await h.apply("recovery.completed", { device_id: DEVICE });
    expect(h.writes.map(w => [w.method, w.args[0], w.args[1]])).toEqual([
      [
        "recordRecovery",
        USER,
        { deviceId: DEVICE, executeAfterMs: 1_758_900_000_000, status: "pending" },
      ],
      [
        "recordRecovery",
        USER,
        { deviceId: DEVICE, executeAfterMs: undefined, status: "cancelled" },
      ],
      [
        "recordRecovery",
        USER,
        { deviceId: DEVICE, executeAfterMs: undefined, status: "completed" },
      ],
    ]);
    expect(h.emitted).toEqual([RECOVERY_TOPIC, RECOVERY_TOPIC, RECOVERY_TOPIC]);
  });

  it("records failed unlocks with their count, including zero, at the event's seq and server time", async () => {
    const h = harness();
    await h.apply("recovery.unlock_failed", { failures: 3 }, { seq: 7, server_timestamp: AT_MS });
    await h.apply(
      "recovery.unlock_failed",
      { failures: 0 },
      { seq: 9, server_timestamp: AT_MS + 1000 },
    );
    // MUTATION: `nowIso()` for the time, or the seq left out — an attempt old on
    // the server would read as one just heard.
    expect(h.writes.map(w => [w.method, w.args[0], w.args[1]])).toEqual([
      ["recordFailedUnlocks", USER, { failures: 3, seq: 7, atIso: "2026-11-01T09:30:00.000Z" }],
      ["recordFailedUnlocks", USER, { failures: 0, seq: 9, atIso: "2026-11-01T09:30:01.000Z" }],
    ]);
  });

  it("says, and does not store, a failure that has no position in the log", async () => {
    // A live frame carries seq 0: stored, it could not be told from a failure
    // the owner already acknowledged. MUTATION: removing the seq guard stores it.
    const h = harness();
    await h.apply("recovery.unlock_failed", { failures: 2 }, { seq: 0, server_timestamp: AT_MS });
    expect(h.writes).toEqual([]);
    expect(h.emitted).toEqual([]);
  });

  it("records the owner's acknowledgement as a high-water mark", async () => {
    const h = harness();
    await h.apply("recovery.unlock_acknowledged", { through_seq: 7 });
    // MUTATION: the seq read off the event (`event.seq`) instead of the payload
    // would acknowledge 12 here, silencing failures the owner never saw.
    await h.apply(
      "recovery.unlock_acknowledged",
      { through_seq: 7 },
      { seq: 12, server_timestamp: AT_MS },
    );
    expect(h.writes.map(w => [w.method, w.args[0], w.args[1]])).toEqual([
      ["recordAcknowledgedThrough", USER, 7],
      ["recordAcknowledgedThrough", USER, 7],
    ]);
    expect(h.emitted).toEqual([RECOVERY_TOPIC, RECOVERY_TOPIC]);
  });

  it.each([0, -1, 2.5, "7", null, undefined])("does not acknowledge through %p", async through => {
    const h = harness();
    await h.apply("recovery.unlock_acknowledged", { through_seq: through });
    expect(h.writes).toEqual([]);
    expect(h.emitted).toEqual([]);
  });

  it("skips an unlock_failed that carries no `failures` key at all", async () => {
    // The wake copy may carry other fields; what makes it a copy is that the
    // count is ABSENT. MUTATION: removing `!("failures" in data)` records it.
    const h = harness();
    await h.apply("recovery.unlock_failed", { device_id: DEVICE });
    expect(h.writes).toEqual([]);
    expect(h.emitted).toEqual([]);
  });

  it("records an unknown count as null, never as zero", async () => {
    // "Someone failed, count unknown" and "nobody failed" are two facts
    // (the rule: a measurement that can be absent never reports zero).
    // MUTATION: `?? 0` / `Number(raw)` in place of the null branch records 0.
    const h = harness();
    await h.apply("recovery.unlock_failed", { failures: null });
    await h.apply("recovery.unlock_failed", { failures: "3" });
    expect(
      h.writes.map(w => [w.method, w.args[0], (w.args[1] as { failures: unknown }).failures]),
    ).toEqual([
      ["recordFailedUnlocks", USER, null],
      ["recordFailedUnlocks", USER, null],
    ]);
    expect(h.emitted).toEqual([RECOVERY_TOPIC, RECOVERY_TOPIC]);
  });
});
