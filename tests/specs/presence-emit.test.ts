/**
 * Presence must never churn the message list.
 *
 * `users_changed` drives the message-list FULL re-query (useMessages) and the
 * sender rows it bundles. Presence fires on a heartbeat, so a
 * presence write that touches that topic re-reads and re-enriches the whole
 * 50-row window on a timer, forever, on an idle device.
 *
 * That invariant is stated in `UserRepositories.applyPresenceUpdate` and was
 * honoured on the INCOMING path — while `updatePresence` wrote the device's own
 * status through `updateLocal(..., { status } as any)`, whose emit is exactly
 * `users_changed`. The `as any` was load-bearing: `status` is deliberately
 * absent from that method's allowed columns. Device logs showed the result as a
 * `messages.window_read {"reason":"users-changed"}` every few seconds with the
 * user touching nothing, costing up to 1.4s of user-enrichment per tick.
 *
 * Both directions are asserted here so the guard cannot be honoured on one path
 * and cast away on the other again.
 */
import { UserRepository } from "@/data/repositories/UserRepositories";
import { updatePresence } from "@/core/use-cases/settings";
import { logger } from "@/infrastructure/logger";
import { RequestNeverSentError, RpcError } from "@/infrastructure/sync/types";
import { INTERRUPTED } from "@/infrastructure/sync/suspension";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

let db: TestDb;

beforeEach(() => {
  db = makeTestDb();
  db.raw
    .prepare(
      `INSERT INTO users (user_id, username, is_active, status, created_at, updated_at)
       VALUES ('u1', 'me', 1, 'OFFLINE', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    )
    .run();
});
afterEach(() => db.close());

/** LocalDb's runInTransaction, reduced to what the use case actually needs. */
function txDb(tx: ReturnType<TestDb["tx"]>) {
  return { runInTransaction: async <T>(fn: (t: unknown) => Promise<T>) => fn(tx) };
}

describe("presence never emits users_changed", () => {
  it("own heartbeat writes status and emits only presence_changed:global", async () => {
    const repo = new UserRepository(db);
    const tx = db.tx();

    await updatePresence(
      { userId: "u1", status: "ONLINE" },
      {
        db: txDb(tx) as never,
        userRepo: repo,
        rpc: { invoke: async () => ({ ephemeral: true }) },
      },
    );

    const topics = db.emitted.map(e => e.topic);
    expect(topics).toContain("presence_changed:global");
    expect(topics).not.toContain("users_changed");

    // The write itself must still land — a guard that silently skips the
    // update would also pass the assertion above.
    const row = db.raw.prepare(`SELECT status FROM users WHERE user_id = 'u1'`).get() as {
      status: string;
    };
    expect(row.status).toBe("ONLINE");
  });

  it("a peer's incoming presence frame emits only presence_changed:global", async () => {
    const repo = new UserRepository(db);
    const tx = db.tx();

    await repo.applyPresenceUpdate("u1", "AWAY", "2026-01-02T00:00:00.000Z", tx);

    const topics = db.emitted.map(e => e.topic);
    expect(topics).toEqual(["presence_changed:global"]);
  });

  it("a profile edit still emits users_changed", async () => {
    const repo = new UserRepository(db);
    const tx = db.tx();

    await repo.updateLocal("u1", { display_name: "Renamed" }, tx);

    // The fix must not blunt the topic for the writes that legitimately need
    // it — a profile change has to reach the open message list.
    expect(db.emitted.map(e => e.topic)).toContain("users_changed");
  });
});

describe("a presence ping that did not go out is said by what it was", () => {
  async function failWith(err: unknown) {
    const warn = jest.spyOn(logger, "warn").mockImplementation(() => {});
    const info = jest.spyOn(logger, "info").mockImplementation(() => {});
    try {
      const outcome = await updatePresence(
        { userId: "u1", status: "ONLINE" },
        {
          db: txDb(db.tx()) as never,
          userRepo: new UserRepository(db),
          rpc: {
            invoke: async () => {
              throw err;
            },
          },
        },
      );
      return { outcome, warn: warn.mock.calls, info: info.mock.calls };
    } finally {
      warn.mockRestore();
      info.mockRestore();
    }
  }

  it("offline is a named state at info, not a WARN; the coalescer reasserts on the reconnect", async () => {
    // MUTATION: the old unconditional logger.warn puts the call in `warn`.
    const r = await failWith(new RequestNeverSentError("offline", true, "offline"));
    expect(r.outcome).toBe("publish_failed");
    expect(r.warn.map(c => c[0])).not.toContain("presence.update.failed");
    expect(r.info.map(c => c[0])).toContain("step.not_sent");
  });

  it("a ping the app's suspension cut off is said at info, not a WARN", async () => {
    // MUTATION: the interruption left to the WARN branch — every return from the background warns.
    const r = await failWith(
      new RpcError({ code: INTERRUPTED, message: "suspended", retryable: true }),
    );
    expect(r.outcome).toBe("publish_failed");
    expect(r.warn.map(c => c[0])).not.toContain("presence.update.failed");
    expect(r.info.map(c => c[0])).toContain("step.interrupted");
  });

  it("a ping that timed out while the app ran stays a WARN", async () => {
    const r = await failWith(new RpcError({ code: "TIMEOUT", message: "late", retryable: true }));
    expect(r.warn.map(c => c[0])).toContain("presence.update.failed");
    expect(r.info.map(c => c[0])).not.toContain("step.interrupted");
  });

  it("a refusal or a lost answer stays a WARN", async () => {
    const r = await failWith(
      new RpcError({ code: "AUTH_FORBIDDEN", message: "no", retryable: false }),
    );
    expect(r.outcome).toBe("publish_failed");
    expect(r.warn.map(c => c[0])).toContain("presence.update.failed");
  });
});
