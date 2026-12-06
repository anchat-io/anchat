/**
 * OutboxFlusher invariants.
 *
 * These run the REAL flusher — not a reimplementation — against scripted fakes.
 *
 * RULE FOR THIS FILE: every assertion must trace to a shipped bug or to an
 * invariant stated in a code comment. Never to behaviour inferred while writing
 * the test. A test written from inference freezes whatever the
 * code happens to do today, mistakes included. The ticket tag in each title is
 * that trace — keep it when adding cases.
 */
import { CircuitOpenError, RpcError } from "@/infrastructure/sync/types";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import type { OutboxRow } from "@/infrastructure/sync/types";
import { makeRow, makeOutbox, makeDeps, type Invoke } from "../helpers/outbox";

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function flushOnce(rows: OutboxRow[], invoke: Invoke) {
  const outbox = makeOutbox(rows);
  const { deps, emitted } = makeDeps(outbox, invoke);
  const flusher = OutboxFlusher.create(deps as never, { maxAttempts: 8, kickDebounceMs: 1 });

  // Drive the REAL public API. start() ends with kick(), which is the
  // production entry point into the flush loop.
  //
  // Do NOT call flushNow() directly and do NOT stop() early: processRow's catch
  // opens with `if (!this.running) return`, so a stop() racing an in-flight RPC
  // skips handleFailure entirely. That is the graceful-shutdown path — the row
  // is recovered by rehydrateInflightOnBoot — not the failure path under test.
  // Getting this wrong silently produced eight passing-looking no-ops.
  await flusher.start();
  await sleep(30);
  await flusher.stop();
  return { outbox, emitted };
}

// The flusher console.warn's every failure directly (OutboxFlusher.ts:543).
// Expected on these paths; keep it out of the report.
beforeAll(() => {
  jest.spyOn(console, "warn").mockImplementation(() => {});
});

describe("failure handling", () => {
  it("marks a permanently-rejected row FAILED with terminal=1", async () => {
    const { outbox } = await flushOnce([makeRow()], async () => {
      throw new RpcError({ code: "TIER_GATE", message: "nope", retryable: false });
    });

    const failed = outbox.named("markFailed");
    expect(failed).toHaveLength(1);
    // markFailed IS terminal (the boolean is gone), which is what stops
    // rehydrateInflightOnBoot from reviving a doomed row on every single boot; a
    // park is its own call.
    expect(outbox.named("markParked")).toHaveLength(0);
    expect(outbox.named("scheduleRetry")).toHaveLength(0);
  });

  it("emits outbox_op_failed so a compensation handler can roll back", async () => {
    const { emitted } = await flushOnce(
      [makeRow({ op: "conversation.create-direct" })],
      async () => {
        throw new RpcError({ code: "TIER_GATE", message: "nope", retryable: false });
      },
    );

    const ev = emitted.filter(e => e.topic === "outbox_op_failed");
    expect(ev).toHaveLength(1);
    expect((ev[0].payload as { code: string }).code).toBe("TIER_GATE");
    // Never batched: a sync catch-up's batch drops the payload handlers read.
    expect(ev[0].immediate).toBe(true);
  });

  it("lets a write wait, unspent, while this device is lapsed and listed", async () => {
    // A primary waiting for its revive: the server refuses its
    // writes until the revive lands, which the router lets through. The rows
    // are not wrong, and failing them lost every message typed meanwhile.
    // MUTATION: treating DEVICE_EXPIRED as final marks the row FAILED.
    const { outbox, emitted } = await flushOnce([makeRow()], async () => {
      throw new RpcError({ code: "DEVICE_EXPIRED", message: "lapsed", retryable: false });
    });
    expect(outbox.named("deferRetry")).toHaveLength(1);
    expect(outbox.named("markFailed")).toHaveLength(0);
    expect(emitted.filter(e => e.topic === "outbox_op_failed")).toHaveLength(0);
  });

  it.each(["DEVICE_UNBOUND", "DEVICE_SESSION_MISMATCH"] as const)(
    "waits, without an attempt, until this session is bound to this device: %s",
    async code => {
      const { outbox, emitted } = await flushOnce([makeRow({ op: "message.create" })], async () => {
        throw new RpcError({ code, message: code, retryable: true });
      });
      // MUTATION: an ordinary retryable failure — a phone just approved
      // spends its attempts before its binding lands, and its messages fail.
      expect(outbox.named("deferRetry")).toHaveLength(1);
      expect(outbox.named("scheduleRetry")).toHaveLength(0);
      expect(outbox.named("markFailed")).toHaveLength(0);
      expect(emitted.filter(e => e.topic === "outbox_op_failed")).toHaveLength(0);
    },
  );

  it("waits, without an attempt, for an account whose signup never finished,", async () => {
    const { outbox, emitted } = await flushOnce([makeRow({ op: "message.create" })], async () => {
      throw new RpcError({
        code: "ACCOUNT_UNFINISHED",
        message: "account_unfinished",
        retryable: false,
        details: { reason: "account_unfinished" },
      });
    });
    // MUTATION: an ordinary non-retryable refusal — the write is lost, though
    // finalize would have let it through.
    expect(outbox.named("deferRetry")).toHaveLength(1);
    expect(outbox.named("markFailed")).toHaveLength(0);
    expect(emitted.filter(e => e.topic === "outbox_op_failed")).toHaveLength(0);
  });

  it.each(["APP_UPDATE_REQUIRED", "NAMESPACE_MISCONFIGURED"] as const)(
    "waits, without an attempt, while the namespace refuses this build: %s",
    async code => {
      const { outbox, emitted } = await flushOnce([makeRow({ op: "message.create" })], async () => {
        throw new RpcError({ code, message: code, retryable: code === "NAMESPACE_MISCONFIGURED" });
      });
      // MUTATION: failed for good — the updated build finds nothing to send,
      // and the message the banner said is still on this phone is undone.
      expect(outbox.named("deferRetry")).toHaveLength(1);
      expect(outbox.named("scheduleRetry")).toHaveLength(0);
      expect(outbox.named("markFailed")).toHaveLength(0);
      expect(emitted.filter(e => e.topic === "outbox_op_failed")).toHaveLength(0);
    },
  );

  it("while this build is refused, holds every write but the ways out the router takes on any build", async () => {
    const sent: string[] = [];
    const outbox = makeOutbox([
      makeRow({ op: "message.create", outbox_id: "m", conversation_id: "c1" }),
      makeRow({ op: "user-settings.update", outbox_id: "s", conversation_id: null }),
      makeRow({ op: "device.revoke", outbox_id: "r", conversation_id: null }),
    ]);
    const { deps } = makeDeps(outbox, async op => {
      sent.push(op);
      return { ok: true } as never;
    });
    const flusher = OutboxFlusher.create({ ...(deps as object), appRefused: () => true } as never, {
      maxAttempts: 8,
      kickDebounceMs: 1,
    });
    await flusher.start();
    await sleep(30);
    await flusher.stop();
    // MUTATION: everything held — a stolen phone stays on the account until
    // the phone at hand is updated. MUTATION: nothing held — each write
    // refused into its deferral, or spent against a closed socket.
    expect(sent).toEqual(["device.revoke"]);
    expect(outbox.named("markFailed")).toHaveLength(0);
  });

  it("while refused, asks the database for the ways out — never a batch the held rows fill", async () => {
    const sent: string[] = [];
    const held = Array.from({ length: 50 }, (_, i) =>
      makeRow({ op: "user-settings.update", outbox_id: `s${i}`, conversation_id: null }),
    );
    const revoke = makeRow({ op: "device.revoke", outbox_id: "r", conversation_id: null });
    const outbox = makeOutbox([...held, revoke]);
    // As the table answers peekDue(50): the first 50 of the GLOBAL lane.
    (outbox as unknown as { peekDue: () => Promise<OutboxRow[]> }).peekDue = async () => held;
    const { deps } = makeDeps(outbox, async op => {
      sent.push(op);
      return { ok: true } as never;
    });
    const flusher = OutboxFlusher.create({ ...(deps as object), appRefused: () => true } as never, {
      maxAttempts: 8,
      kickDebounceMs: 1,
    });
    await flusher.start();
    await sleep(30);
    await flusher.stop();
    // MUTATION: the usual batch while refused — the removal behind 50 held
    // rows is never sent.
    expect(sent).toEqual(["device.revoke"]);
  });

  it("holds even the ways out while the gateway refuses the socket itself, and a drain does not wait on held rows", async () => {
    const sent: string[] = [];
    const outbox = makeOutbox([
      makeRow({ op: "message.create", outbox_id: "m", conversation_id: "c1" }),
      makeRow({ op: "device.revoke", outbox_id: "r", conversation_id: null }),
    ]);
    // Both rows are due: the repository counts them.
    (outbox as unknown as { countDueOrInflight: () => Promise<number> }).countDueOrInflight =
      async () => 2;
    const { deps } = makeDeps(outbox, async op => {
      sent.push(op);
      return { ok: true } as never;
    });
    const base = deps as { rpc: Record<string, unknown> };
    const flusher = OutboxFlusher.create(
      {
        ...(deps as object),
        rpc: { ...base.rpc, getConnectionState: () => "disconnected" },
        appRefused: () => true,
      } as never,
      { maxAttempts: 8, kickDebounceMs: 1 },
    );
    await flusher.start();
    await sleep(30);
    // MUTATION: the socket's state not asked — the removal spends its attempts
    // as NOT_CONNECTED against a socket the gateway will not open.
    expect(sent).toEqual([]);
    const started = Date.now();
    // MUTATION: held rows counted as due — the background task held to its
    // deadline on every backgrounding, sending nothing.
    const drain = await flusher.drainDue(2_000);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(drain.drained).toBe(true);
    await flusher.stop();
    expect(outbox.named("scheduleRetry")).toHaveLength(0);
  });

  it("schedules a retry for a retryable error instead of failing", async () => {
    const { outbox } = await flushOnce([makeRow()], async () => {
      throw new RpcError({ code: "SERVER_ERROR", message: "boom", retryable: true });
    });

    expect(outbox.named("scheduleRetry")).toHaveLength(1);
    expect(outbox.named("markFailed")).toHaveLength(0);
  });

  it("says when an op's first attempt is held back, once", async () => {
    // A removal the server defers forever must stop reading "Removing…" on a
    // screen that is already open; the row's failed_reason is a column nobody
    // watches, so the flusher says so — once per row.
    const deferred = async () => {
      throw new RpcError({ code: "ACCOUNT_NOT_FOUND", message: "no account", retryable: true });
    };
    const first = await flushOnce([makeRow({ op: "device.revoke" })], deferred);
    const held = first.emitted.filter(e => e.topic === "outbox_op_held_back");
    expect(held).toHaveLength(1);
    expect((held[0].payload as { op: string }).op).toBe("device.revoke");
    // Never batched: a sync catch-up's batch drops the payload its handlers read.
    expect(held[0].immediate).toBe(true);

    // Already held back once: nothing new to say.
    const again = await flushOnce(
      [makeRow({ op: "device.revoke", failed_reason: "ACCOUNT_NOT_FOUND" })],
      deferred,
    );
    expect(again.emitted.filter(e => e.topic === "outbox_op_held_back")).toHaveLength(0);
  });

  it("still emits outbox_op_failed when retries are exhausted", async () => {
    const { outbox, emitted } = await flushOnce([makeRow({ attempts: 8 })], async () => {
      throw new RpcError({ code: "SERVER_ERROR", message: "boom", retryable: true });
    });

    // Parked, not refused: boot sends it again.
    expect(outbox.named("markParked")).toHaveLength(1);
    expect(outbox.named("markFailed")).toHaveLength(0);
    // A write that dies by exhausting retries is just as terminal for local
    // optimistic state as a business rejection — it must not vanish silently.
    expect(emitted.some(e => e.topic === "outbox_op_failed")).toBe(true);
  });

  it("completes the terminal path even if the Failure A probe throws", async () => {
    // The probe exists to observe this path; the stated rule where it lives is
    // that a diagnostic must never be able to break what it observes. Both
    // reads throwing is the worst case — a closed database, a torn-down handle.
    const outbox = makeOutbox([makeRow()]);
    outbox.readStatusOnReadConnection = async () => {
      throw new Error("db closed");
    };
    outbox.readStatusOnWriteConnection = async () => {
      throw new Error("db closed");
    };
    const { deps, emitted } = makeDeps(outbox, async () => {
      throw new RpcError({ code: "TIER_GATE", message: "nope", retryable: false });
    });
    const flusher = OutboxFlusher.create(deps as never, { maxAttempts: 8, kickDebounceMs: 1 });
    await flusher.start();
    await sleep(30);
    await flusher.stop();

    // The row is still terminally failed and the compensation event still fires.
    const failed = outbox.named("markFailed");
    expect(failed).toHaveLength(1);
    expect(outbox.named("markParked")).toHaveLength(0);
    expect(emitted.some(e => e.topic === "outbox_op_failed")).toBe(true);
  });
});

describe("calls that never reached the server", () => {
  it("DEFERS on an open circuit without consuming an attempt", async () => {
    const { outbox } = await flushOnce([makeRow()], async () => {
      throw new CircuitOpenError("circuit open");
    });

    // Counting these against maxAttempts would drop the write during a long
    // cold spell even though the server never saw a single real attempt.
    expect(outbox.named("deferRetry")).toHaveLength(1);
    expect(outbox.named("scheduleRetry")).toHaveLength(0);
    expect(outbox.named("markFailed")).toHaveLength(0);
  });

  it("retries AUTH_REQUIRED with backoff rather than pausing the queue", async () => {
    const { outbox } = await flushOnce([makeRow()], async () => {
      throw new RpcError({ code: "AUTH_REQUIRED", message: "no jwt", retryable: false });
    });

    // Nothing else calls resume(), so pausing on a boot-race AUTH_REQUIRED
    // would freeze the outbox for the rest of the session.
    expect(outbox.named("scheduleRetry")).toHaveLength(1);
    expect(outbox.named("markFailed")).toHaveLength(0);
  });
});

describe("success path", () => {
  // A leave the server confirmed ends the exceptions that waited on it: while the
  // op was pending, the device kept them in case the leave was refused.
  async function flushRecordingSql(row: OutboxRow) {
    const executed: string[] = [];
    const outbox = makeOutbox([row]);
    const { deps } = makeDeps(outbox, async () => ({ ok: true }));
    deps.db = {
      runInTransaction: async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          execute: async (sql: string) => {
            executed.push(sql);
            return { rowsAffected: 0 };
          },
          emit: () => {},
        }),
    };
    const flusher = OutboxFlusher.create(deps as never, { maxAttempts: 8, kickDebounceMs: 1 });
    await flusher.start();
    await sleep(30);
    await flusher.stop();
    return { outbox, executed };
  }

  it("ends the exceptions a confirmed leave was waiting on", async () => {
    const { outbox, executed } = await flushRecordingSql(
      makeRow({
        op: "participant.remove",
        user_id: "user-1",
        payload: JSON.stringify({ conversation_id: "conv-1", target_user_id: "user-1" }),
      }),
    );

    expect(outbox.named("markSynced")).toHaveLength(1);
    expect(executed.some(sql => sql.includes("DELETE FROM conversation_privacy_exceptions"))).toBe(
      true,
    );
    // SYNCED and the cleanup share one transaction, so a failed cleanup leaves the
    // op unsynced and it is sent again rather than losing the cleanup.
    expect(outbox.named("markSynced")[0].args[1]).toBeDefined();
  });

  it("touches no exception for an op that ends no membership", async () => {
    const { outbox, executed } = await flushRecordingSql(makeRow());

    expect(executed.some(sql => sql.includes("conversation_privacy_exceptions"))).toBe(false);
    expect(outbox.named("markSynced")[0].args[1]).toBeUndefined();
  });

  it("marks the row SYNCED", async () => {
    const { outbox } = await flushOnce([makeRow()], async () => ({ ok: true }));

    expect(outbox.named("markSynced")).toHaveLength(1);
    expect(outbox.named("markFailed")).toHaveLength(0);
  });

  it("does not report drained while a row is still in flight", async () => {
    // Measured on a Forget: "drained" came back ~130ms after the send, the ack
    // took 910ms, and the logout that trusted it stopped the flusher with the
    // request still in the air. A claimed row is INFLIGHT, not sent.
    let inFlight = false;
    let acked = false;
    const outbox = makeOutbox([makeRow()]);
    outbox.countUnsettled = async () => (acked ? 0 : 1);
    const { deps } = makeDeps(outbox, async () => {
      inFlight = true;
      await sleep(150);
      acked = true;
      return { ok: true };
    });
    const flusher = OutboxFlusher.create(deps as never, { maxAttempts: 8, kickDebounceMs: 1 });
    await flusher.start();

    const started = Date.now();
    const result = await flusher.flushAndWait(2000);

    expect(inFlight).toBe(true);
    expect(acked).toBe(true);
    expect(result).toEqual({ drained: true, leftover: 0 });
    expect(Date.now() - started).toBeGreaterThanOrEqual(100);
    await flusher.stop();
  });

  it("does not send a row whose claim matched nothing", async () => {
    const outbox = makeOutbox([makeRow()]);
    // The row was settled between the select and the claim. On device this was
    // the read connection serving a row the write connection had already marked
    // SYNCED, and the send went out a second time.
    outbox.loseClaims();
    let sent = 0;
    const { deps } = makeDeps(outbox, async () => {
      sent++;
      return { ok: true };
    });
    const flusher = OutboxFlusher.create(deps as never, { maxAttempts: 8, kickDebounceMs: 1 });

    await flusher.start();
    await sleep(30);
    await flusher.stop();

    expect(sent).toBe(0);
    expect(outbox.named("markSynced")).toHaveLength(0);
    expect(outbox.named("markFailed")).toHaveLength(0);
  });

  it("mirrors idempotency_key into the request nonce", async () => {
    let seen: Record<string, unknown> | null = null;
    await flushOnce([makeRow({ idempotency_key: "pin-abc" })], async (_op, payload) => {
      seen = payload;
      return { ok: true };
    });

    expect(seen).not.toBeNull();
    // Several serverless functions read their idempotency token from the body
    // nonce. Without this, replays of the same op share an empty nonce, the
    // server dedups on a stable key, and the write silently no-ops.
    expect(seen!.nonce).toBe("pin-abc");
  });
});

describe("the device that sealed it (seen on a phone)", () => {
  it("names this device on every op carrying ciphertext it sealed, and on no other", async () => {
    // A removed phone coming back online flushed everything it had queued, and
    // every contact received rows nobody could open. The server can refuse only
    // what says which device made it.
    const seen: Record<string, unknown> = {};
    await flushOnce(
      [
        makeRow({ outbox_id: "o1", op: "message.create", payload: "{}" }),
        makeRow({ outbox_id: "o3", op: "message.edit", payload: "{}" }),
        makeRow({ outbox_id: "o4", op: "reaction.add", payload: "{}" }),
      ],
      async (op, payload) => {
        seen[op] = payload.sender_device_id;
        return {};
      },
    );
    expect(seen).toEqual({
      "message.create": "ios-this",
      "message.edit": "ios-this",
      "reaction.add": undefined,
    });
  });

  it("names the deciding device on a privacy exception, which the server judges a grant by", async () => {
    // A grant is refused when ANOTHER device decided that exception since the
    // grant's base_seq; the server records the device it is told, and takes the
    // id only from the session that device proved.
    let seen: unknown = "unset";
    await flushOnce(
      [makeRow({ op: "conversation.privacy-exception-set", payload: '{"base_seq":3}' })],
      async (_op, payload) => {
        seen = payload.sender_device_id;
        return {};
      },
    );
    expect(seen).toBe("ios-this");
  });

  it("gives up for good on a device the server says was removed, and says so", async () => {
    const { outbox, emitted } = await flushOnce(
      [makeRow({ op: "message.create", payload: "{}" })],
      async () => {
        throw new RpcError({
          code: "DEVICE_REVOKED",
          message: "this device was removed from your account",
          retryable: false,
        });
      },
    );
    expect(outbox.named("markFailed")).toHaveLength(1);
    expect(outbox.named("markParked")).toHaveLength(0);
    expect(emitted.some(e => e.topic === "outbox_op_failed")).toBe(true);
  });

  it("sends nothing while this device waits to be admitted", async () => {
    // OutboxFlusher.outboxHold: the server refuses a pending device every
    // write, and each refusal is one it cannot retry — so a write sent now is a
    // write lost. Held, not failed: the row stays PENDING for after approval.
    const outbox = makeOutbox([makeRow({ op: "message.create", payload: "{}" })]);
    let invoked = 0;
    const { deps } = makeDeps(outbox, async () => {
      invoked += 1;
      return {};
    });
    const flusher = OutboxFlusher.create({ ...deps, outboxHold: () => "all" as const } as never, {
      maxAttempts: 8,
      kickDebounceMs: 1,
    });
    await flusher.start();
    await sleep(30);
    await flusher.stop();

    expect(invoked).toBe(0);
    expect(outbox.named("markFailed")).toHaveLength(0);
    expect(outbox.named("scheduleRetry")).toHaveLength(0);
  });
});

describe("a genesis on its way sends its version 1 alone", () => {
  it("roster.publish goes; the signup's profile waits for the roster", async () => {
    const outbox = makeOutbox([
      makeRow({ outbox_id: "p", op: "profile.publish", payload: "{}" }),
      makeRow({ outbox_id: "r", op: "roster.publish", payload: "{}" }),
    ]);
    const invoked: string[] = [];
    const { deps } = makeDeps(outbox, async (op: string) => {
      invoked.push(op);
      return {};
    });
    const flusher = OutboxFlusher.create(
      { ...deps, outboxHold: () => "genesis-only" as const } as never,
      { maxAttempts: 8, kickDebounceMs: 1 },
    );
    await flusher.start();
    await sleep(30);
    await flusher.stop();
    // MUTATION: selecting with peekDue in the genesis hold sends profile.publish too.
    expect(invoked).toEqual(["roster.publish"]);
  });
});

describe("block ops (tickets 3173, 3179)", () => {
  const T = "2026-10-08T10:00:00.000Z";
  const groupBlock = makeRow({
    op: "block.group",
    conversation_id: "g1",
    user_id: "user-1",
    payload: JSON.stringify({
      change_id: "GB1",
      user_id: "user-1",
      conversation_id: "g1",
      blocked_at: T,
      member_seq: 4,
      member_pending: false,
    }),
  });
  async function flushBlock(ack: unknown) {
    const outbox = makeOutbox([groupBlock]);
    const { deps, emitted } = makeDeps(outbox, async () => ack);
    const flusher = OutboxFlusher.create(deps as never, { maxAttempts: 8, kickDebounceMs: 1 });
    await flusher.start();
    await sleep(30);
    await flusher.stop();
    return { outbox, emitted, applied: deps.blockRepo.applied };
  }

  // A block op is never SYNCED while its pair still reads as this device's
  // pending intent: the stamp and the SYNCED mark are one transaction.
  it("the ack stamps the pair in the transaction that marks the op SYNCED", async () => {
    const { outbox, applied } = await flushBlock({
      state: "active",
      server_seq: 7,
      membership: "left",
    });
    const synced = outbox.named("markSynced");
    expect(synced).toHaveLength(1);
    expect(applied).toHaveLength(1);
    expect(applied[0].method).toBe("stampOwn");
    expect(applied[0].pair).toMatchObject({
      kind: "GROUP",
      server_seq: 7,
      owner_user_id: "user-1",
    });
    expect(synced[0].args[1]).toBe(applied[0].tx);
  });

  // "blocked and out" and "blocked, still in" are two facts. The
  // device left locally when it blocked; a stale leave must not stay hidden.
  it("a group blocked while its member stayed in says so", async () => {
    const { emitted } = await flushBlock({
      state: "active",
      server_seq: 7,
      membership: "still_in",
    });
    expect(emitted).toContainEqual({
      topic: "group_block_kept_membership",
      payload: { conversationId: "g1" },
    });
  });

  it("a group block ends the member's exceptions only when the server says they are out", async () => {
    // The exceptions wait for the confirmation; the leave the server
    // refused as stale left the member in, exceptions and all.
    const executedOn = async (left: boolean) => {
      const outbox = makeOutbox([groupBlock]);
      const { deps } = makeDeps(outbox, async () => ({
        state: "active",
        server_seq: 7,
        membership: left ? "left" : "still_in",
      }));
      const sql: string[] = [];
      deps.db.runInTransaction = async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({ execute: async (q: string) => sql.push(q), emit: () => {} });
      const flusher = OutboxFlusher.create(deps as never, { maxAttempts: 8, kickDebounceMs: 1 });
      await flusher.start();
      await sleep(30);
      await flusher.stop();
      return sql.some(q => q.includes("conversation_privacy_exceptions"));
    };
    expect(await executedOn(true)).toBe(true);
    expect(await executedOn(false)).toBe(false);
  });

  // A member already out is not "still in" — no alert.
  it("a group blocked by someone already out of it says nothing", async () => {
    const { emitted } = await flushBlock({
      state: "active",
      server_seq: 7,
      membership: "not_member",
    });
    expect(emitted.map(e => e.topic)).not.toContain("group_block_kept_membership");
  });

  // An ended block (unblocked before this landed) is not "blocked — you're
  // still in it": the user is simply in a group they no longer block.
  it("a stale leave of a block already ended says nothing", async () => {
    const { emitted } = await flushBlock({
      state: "ended",
      server_seq: 7,
      membership: "still_in",
    });
    expect(emitted.map(e => e.topic)).not.toContain("group_block_kept_membership");
  });

  it("a group blocked and left says nothing more", async () => {
    const { emitted } = await flushBlock({
      state: "active",
      server_seq: 7,
      membership: "left",
    });
    expect(emitted.map(e => e.topic)).not.toContain("group_block_kept_membership");
  });
});

describe("a session confirm row", () => {
  const confirmRow = (extra: Record<string, unknown> = {}) =>
    makeRow({
      op: "device-mail.send",
      conversation_id: null,
      payload: JSON.stringify({
        mail_id: "mail-1",
        recipient_user_id: "bob",
        recipient_device_id: "pixel-b",
        kind: "session.confirm",
        session_id: "s-1",
        ...extra,
      }),
    });

  async function run(row: OutboxRow, prepare: (...a: never[]) => Promise<unknown>) {
    const outbox = makeOutbox([row]);
    const sent: Array<Record<string, unknown>> = [];
    const { deps } = makeDeps(outbox, async (_op: string, payload: unknown) => {
      sent.push(payload as Record<string, unknown>);
      return {};
    });
    (deps as { prepareSessionConfirm: unknown }).prepareSessionConfirm = prepare;
    const flusher = OutboxFlusher.create(deps as never, { maxAttempts: 8, kickDebounceMs: 1 });
    await flusher.start();
    await sleep(30);
    await flusher.stop();
    return { outbox, sent };
  }

  it("seals once at send, stores what it sealed, and sends it as this device", async () => {
    const prepare = jest.fn(
      async (_input: unknown, store: (tx: unknown, s: unknown) => Promise<void>) => {
        await store({}, { mail_id: "mail-1", envelope: "ENV" });
        return {
          kind: "sealed",
          wire: {
            mail_id: "mail-1",
            recipient_user_id: "bob",
            recipient_device_id: "pixel-b",
            kind: "session.confirm",
            envelope: "ENV",
          },
        };
      },
    );
    const { outbox, sent } = await run(confirmRow(), prepare);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(outbox.named("updatePayload")).toHaveLength(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ envelope: "ENV", sender_device_id: "ios-this" });
  });

  it("sends what is stored, never a second seal", async () => {
    const prepare = jest.fn();
    const { sent } = await run(confirmRow({ envelope: "STORED" }), prepare);
    // MUTATION: sealed again on a retry — a second message on the session.
    expect(prepare).not.toHaveBeenCalled();
    expect(sent[0]).toMatchObject({ envelope: "STORED" });
  });

  it("removes a confirm that became moot, without a send", async () => {
    const { outbox, sent } = await run(confirmRow(), async () => ({
      kind: "moot",
      reason: "already-sent",
    }));
    expect(sent).toEqual([]);
    expect(outbox.named("discard")).toHaveLength(1);
  });
});

describe("room.delete's ack", () => {
  it("confirms the delete in the transaction that marks it SYNCED: nothing may restore the room after", async () => {
    const outbox = makeOutbox([
      makeRow({
        op: "room.delete",
        conversation_id: "g1",
        payload: JSON.stringify({ room_id: "room-1", deleted_at: "2026-10-24T10:00:00.000Z" }),
      }),
    ]);
    const { deps } = makeDeps(outbox, async () => ({}));
    const confirmed: { roomId: string; tx: unknown }[] = [];
    (deps as { roomRepo: unknown }).roomRepo = {
      confirmDeleted: async (roomId: string, tx: unknown) => void confirmed.push({ roomId, tx }),
    };
    const flusher = OutboxFlusher.create(deps as never, { maxAttempts: 8, kickDebounceMs: 1 });
    await flusher.start();
    await sleep(30);
    await flusher.stop();

    // MUTATION: the ack not confirming — an erase that cancels outbox rows, or
    // a refusal of a stale retry, restores a room the server deleted.
    const synced = outbox.named("markSynced");
    expect(confirmed.map(c => c.roomId)).toEqual(["room-1"]);
    expect(synced[0].args[1]).toBe(confirmed[0].tx);
  });
});

describe("the account's vanish ends it at the ack's commit", () => {
  it("an acked account.vanish latches its account as ended; another op does not", async () => {
    const ended = await import("@/infrastructure/account/accountEnded");
    ended.__resetAccountEndedForTests();
    await flushOnce([makeRow({ op: "message.create", user_id: "u-other" } as never)], async () => ({
      ok: true,
    }));
    expect(ended.accountEndedReason("u-other")).toBeNull();
    await flushOnce(
      [makeRow({ op: "account.vanish", conversation_id: null, user_id: "u-gone" } as never)],
      async () => ({ ok: true }),
    );
    // MUTATION: not latched — the stack runs on and each request logs an ERROR.
    expect(ended.accountEndedReason("u-gone")).toBe("vanished");
    ended.__resetAccountEndedForTests();
  });
});

describe("a row in flight when its account ended", () => {
  it("is put back by name, no attempt spent — never 'Unknown error — retryable'", async () => {
    const { AccountEndedError } = await import("@/infrastructure/account/accountEnded");
    const { outbox } = await flushOnce([makeRow()], async () => {
      throw new AccountEndedError("u-1", "vanished", "message.create");
    });
    // MUTATION: an attempt spent (`scheduleRetry`) on an account that no longer exists.
    expect(outbox.named("scheduleRetry")).toHaveLength(0);
    expect(outbox.named("deferRetry")).toHaveLength(1);
  });
});
