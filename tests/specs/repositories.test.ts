/**
 * Repository invariants against REAL SQLite.
 *
 * These run the real repository classes against an in-memory database carrying
 * the real local schema — the same 17 migrations the app applies on boot. A
 * fake db could not catch a wrong column, a NOT NULL violation, or an
 * ON CONFLICT aimed at the wrong key, which is most of what a repository can
 * get wrong.
 *
 * Deliberately starting with SyncStateRepository and OutboxRepository: the
 * Tier 1 suites drive SyncEngine and OutboxFlusher through FAKES of exactly
 * these two. Whatever the real SQL does was, until now, asserted nowhere — and
 * one of the invariants below (the cursor's MAX guard) is absent from the fake,
 * so the fake is strictly weaker than the thing it stands in for.
 *
 * RULE FOR THIS FILE: every assertion traces to a shipped bug or to an
 * invariant the source states.
 */
import { SyncStateRepository } from "@/data/repositories/SyncStateRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { AttachmentRepository } from "@/data/repositories/AttachmentRepository";
import { makeTestDb, count, type TestDb } from "../helpers/sqlite";

let db: TestDb;
beforeEach(() => {
  db = makeTestDb();
});
afterEach(() => db.close());

describe("SyncStateRepository", () => {
  it("never moves a cursor backwards", async () => {
    const repo = new SyncStateRepository(db);

    await repo.setLastSeq("conversation/c1", 10);
    await repo.setLastSeq("conversation/c1", 5);

    // The ON CONFLICT clause is MAX(existing, excluded) — not a plain
    // assignment. Two pulls for the same topic can land out of order (a slow
    // page returning after a fast one); a plain SET would rewind the cursor and
    // re-apply, or worse, re-deliver events the UI has already shown.
    expect(await repo.getLastSeq("conversation/c1")).toBe(10);
  });

  it("still advances forwards", async () => {
    const repo = new SyncStateRepository(db);

    await repo.setLastSeq("conversation/c1", 10);
    await repo.setLastSeq("conversation/c1", 11);

    // The guard must not be so strict that it freezes the cursor.
    expect(await repo.getLastSeq("conversation/c1")).toBe(11);
  });

  it("reports 0 for a topic it has never seen", async () => {
    const repo = new SyncStateRepository(db);

    // sync.deltas sends `since_seq`; undefined or null here would either skip
    // the backfill or throw at the wire. 0 means "give me everything".
    expect(await repo.getLastSeq("conversation/never-synced")).toBe(0);
  });

  it("keeps topics independent", async () => {
    const repo = new SyncStateRepository(db);

    await repo.setLastSeq("conversation/c1", 10);
    await repo.setLastSeq("conversation/c2", 3);

    expect(await repo.getLastSeq("conversation/c1")).toBe(10);
    expect(await repo.getLastSeq("conversation/c2")).toBe(3);
  });

  it("resetTopic sends a topic back to a full resync", async () => {
    const repo = new SyncStateRepository(db);
    await repo.setLastSeq("conversation/c1", 10);

    await repo.resetTopic("conversation/c1");

    expect(await repo.getLastSeq("conversation/c1")).toBe(0);
  });
});

describe("OutboxRepository", () => {
  const op = (over: Record<string, unknown> = {}) => ({
    op: "message.create",
    idempotency_key: "idem-1",
    payload: { hello: "world" },
    conversation_id: "conv-1",
    ...over,
  });

  describe("claiming and settling", () => {
    it("claims a row only out of PENDING", async () => {
      const repo = new OutboxRepository(db, "user-1");
      const { outbox_id } = await repo.enqueue(db.tx() as never, op());

      // The claim is the invariant that stops a settled row being sent twice,
      // whatever a lagging reader handed the flusher.
      expect((await repo.claimForStart(outbox_id)).kind).toBe("claimed");
      await repo.markSynced(outbox_id);
      expect(await repo.claimForStart(outbox_id)).toEqual({ kind: "settled", status: "SYNCED" });
    });

    it("counts an INFLIGHT row as unsettled", async () => {
      const repo = new OutboxRepository(db, "user-1");
      const { outbox_id } = await repo.enqueue(db.tx() as never, op());
      await repo.claimForStart(outbox_id);

      // A claimed row has not been sent until its ack is back. Counting PENDING
      // alone reported "drained" with a request still in the air.
      expect(await repo.countUnsettled()).toBe(1);
      await repo.markSynced(outbox_id);
      expect(await repo.countUnsettled()).toBe(0);
    });
  });

  describe("user scoping [migration 0008]", () => {
    it("ignores a second enqueue of the same (op, idempotency_key)", async () => {
      const repo = new OutboxRepository(db, "user-1");

      const first = await repo.enqueue(db.tx() as never, op());
      // Make the existing row look mid-flight, so a REPLACE would be visible.
      db.raw.prepare(`UPDATE outbox SET attempts = 4 WHERE outbox_id = ?`).run(first.outbox_id);

      await repo.enqueue(db.tx() as never, op());

      // INSERT OR IGNORE. A use case re-firing the same operation — retry after
      // error, double-tap, updateStatus on every focus — must not throw or
      // create a duplicate the server then applies twice.
      expect(count(db, "outbox")).toBe(1);

      // Row COUNT alone does not distinguish IGNORE from REPLACE: both leave
      // one row. REPLACE deletes and re-inserts, so the surviving row carries
      // a NEW outbox_id and a reset attempts — the flusher's in-flight handle
      // would point at a row that no longer exists, and the retry budget would
      // restart on every duplicate enqueue. The ORIGINAL row must survive
      // untouched. (Verified by mutation: swapping IGNORE for REPLACE passes
      // the count assertion and fails these two.)
      const row = db.raw.prepare(`SELECT outbox_id, attempts FROM outbox`).get() as {
        outbox_id: string;
        attempts: number;
      };
      expect(row.outbox_id).toBe(first.outbox_id);
      expect(row.attempts).toBe(4);
    });

    it("peeks nothing at all when there is no current user", async () => {
      const scoped = new OutboxRepository(db, "user-1");
      await scoped.enqueue(db.tx() as never, op());

      const unscoped = new OutboxRepository(db, null);

      // Better to send nothing than to send another user's writes under this
      // session's JWT.
      expect(await unscoped.peekDue(10)).toEqual([]);
    });

    it("never peeks another user's rows", async () => {
      await new OutboxRepository(db, "user-1").enqueue(db.tx() as never, op());
      await new OutboxRepository(db, "user-2").enqueue(
        db.tx() as never,
        op({ idempotency_key: "idem-2" }),
      );

      const rows = await new OutboxRepository(db, "user-1").peekDue(10);

      // After a logout/re-login, the previous user's rows would otherwise retry
      // under the new user's JWT and the server rejects each one
      // ("user_id must match caller").
      expect(rows).toHaveLength(1);
      expect(rows[0].idempotency_key).toBe("idem-1");
    });

    it("never peeks a legacy NULL-user_id row", async () => {
      db.raw
        .prepare(
          `INSERT INTO outbox (outbox_id, op, idempotency_key, payload, status, attempts, enqueued_at, user_id)
           VALUES ('legacy-1', 'message.create', 'legacy-key', '{}', 'PENDING', 0, '2026-01-01T00:00:00Z', NULL)`,
        )
        .run();

      // Migration 0008 wipes these at upgrade time; this filter is the runtime
      // guarantee that a NULL-user_id row can never infect a fresh session.
      expect(await new OutboxRepository(db, "user-1").peekDue(10)).toEqual([]);
    });
  });

  describe("scheduling", () => {
    it("withholds a row whose backoff has not elapsed", async () => {
      const repo = new OutboxRepository(db, "user-1");
      const { outbox_id } = await repo.enqueue(db.tx() as never, op());
      const future = new Date(Date.now() + 60_000).toISOString();

      await repo.scheduleRetry(outbox_id, future, "SERVER_ERROR");

      // Returning it early defeats the backoff and re-hammers a degraded
      // gateway — the retry storm the circuit breaker also exists to stop.
      expect(await repo.peekDue(10)).toEqual([]);
    });

    it("returns the row once the backoff has elapsed", async () => {
      const repo = new OutboxRepository(db, "user-1");
      const { outbox_id } = await repo.enqueue(db.tx() as never, op());
      const past = new Date(Date.now() - 60_000).toISOString();

      await repo.scheduleRetry(outbox_id, past, "SERVER_ERROR");

      expect(await repo.peekDue(10)).toHaveLength(1);
    });

    it("selects the ways out past any number of held rows ahead of them", async () => {
      const repo = new OutboxRepository(db, "user-1");
      for (let i = 0; i < 60; i++) {
        await repo.enqueue(
          db.tx() as never,
          // Rows of no order key: a settings write would be held behind the
          // oldest of its own kind and never reach the batch at all.
          op({ op: "message.create", idempotency_key: `s-${i}`, conversation_id: null }),
        );
      }
      await repo.enqueue(
        db.tx() as never,
        op({ op: "device.revoke", idempotency_key: "revoke-1", conversation_id: null }),
      );
      // The GLOBAL lane's first 50 are all held: a batch read the usual way
      // never reaches the removal behind them.
      expect((await repo.peekDue(50)).some(r => r.op === "device.revoke")).toBe(false);
      // MUTATION: the op filter dropped — 50 held rows again, and the removal
      // of a stolen phone is never sent while the build is refused.
      const ways = await repo.peekDueOfOps(["device.revoke", "account.vanish"], 50);
      expect(ways.map(r => r.idempotency_key)).toEqual(["revoke-1"]);
    });

    it("orders by conversation, then by enqueue time", async () => {
      const repo = new OutboxRepository(db, "user-1");
      // Insert out of order on purpose.
      for (const [id, conv, at] of [
        ["b2", "conv-b", "2026-01-01T00:00:02Z"],
        ["a2", "conv-a", "2026-01-01T00:00:02Z"],
        ["a1", "conv-a", "2026-01-01T00:00:01Z"],
      ]) {
        db.raw
          .prepare(
            `INSERT INTO outbox (outbox_id, op, idempotency_key, payload, status, attempts, conversation_id, enqueued_at, user_id)
             VALUES (?, 'message.create', ?, '{}', 'PENDING', 0, ?, ?, 'user-1')`,
          )
          .run(id, id, conv, at);
      }

      const rows = await repo.peekDue(10);

      // Messages in one chat must reach the server in the order they were
      // written, or a reply can be persisted before the message it answers.
      expect(rows.map(r => r.outbox_id)).toEqual(["a1", "a2", "b2"]);
    });
  });

  describe("finding a roster op by the version it publishes", () => {
    // A roster op's key is the link's hash, so a rebuilt link is a new row the
    // outbox keeps. A re-key waiting on "the revocation that publishes v5"
    // knows the version, never the hash — it must find the row by the payload.
    const revoke = (key: string, version: number) =>
      op({ op: "device.revoke", idempotency_key: key, payload: { roster_version: version } });

    it("finds the row whose payload carries the version, and no other", async () => {
      const repo = new OutboxRepository(db, "user-1");
      await repo.enqueue(db.tx() as never, revoke("user-1:roster:aa", 5));
      await repo.enqueue(db.tx() as never, revoke("user-1:roster:bb", 6));
      await repo.enqueue(
        db.tx() as never,
        op({
          op: "roster.publish",
          idempotency_key: "user-1:roster:cc",
          payload: { roster_version: 7 },
        }),
      );

      expect((await repo.findLatestRosterOp("device.revoke", 5))?.idempotency_key).toBe(
        "user-1:roster:aa",
      );
      expect(await repo.findLatestRosterOp("device.revoke", 7)).toBeNull();
      expect(await repo.findLatestRosterOp("roster.publish", 5)).toBeNull();
    });

    it("answers with the newest of two rows at one version", async () => {
      for (const [id, at] of [
        ["older", "2026-09-25T10:00:00.000Z"],
        ["newer", "2026-09-25T10:05:00.000Z"],
      ]) {
        db.raw
          .prepare(
            `INSERT INTO outbox (outbox_id, op, idempotency_key, payload, status, attempts, enqueued_at, user_id)
             VALUES (?, 'device.revoke', ?, '{"roster_version":5}', 'PENDING', 0, ?, 'user-1')`,
          )
          .run(id, id, at);
      }
      expect(
        (await new OutboxRepository(db, "user-1").findLatestRosterOp("device.revoke", 5))
          ?.outbox_id,
      ).toBe("newer");
    });
  });

  describe("removals still on their way", () => {
    const revoke = (key: string, ids: unknown) =>
      op({ op: "device.revoke", idempotency_key: key, payload: { device_ids: ids } });

    it("names the devices of every device.revoke not yet synced or failed, and how far it got", async () => {
      const repo = new OutboxRepository(db, "user-1");
      await repo.enqueue(db.tx() as never, revoke("r1", ["ios-a", "ios-b"]));
      const inflight = await repo.enqueue(db.tx() as never, revoke("r2", ["ios-c"]));
      const synced = await repo.enqueue(db.tx() as never, revoke("r3", ["ios-d"]));
      const failed = await repo.enqueue(db.tx() as never, revoke("r4", ["ios-e"]));
      const deferred = await repo.enqueue(db.tx() as never, revoke("r5", ["ios-f"]));
      await repo.enqueue(db.tx() as never, op({ idempotency_key: "m1" })); // not a removal
      await repo.claimForStart(inflight.outbox_id);
      await repo.markSynced(synced.outbox_id);
      await repo.markFailed(failed.outbox_id, "AUTH_FORBIDDEN");
      await repo.deferRetry(deferred.outbox_id, new Date().toISOString(), "ACCOUNT_NOT_FOUND");

      expect(await repo.queuedDeviceRemovals("user-1")).toEqual(
        new Map([
          ["ios-a", "sending"],
          ["ios-b", "sending"],
          ["ios-c", "sending"],
          // Held back by the server: told apart from one about to land.
          ["ios-f", "stalled"],
        ]),
      );
    });

    it("counts an empty recorded reason as held back — the flusher's own test", async () => {
      const repo = new OutboxRepository(db, "user-1");
      const row = await repo.enqueue(db.tx() as never, revoke("r1", ["ios-a"]));
      await repo.scheduleRetry(row.outbox_id, new Date().toISOString(), "");
      expect(await repo.queuedDeviceRemovals("user-1")).toEqual(new Map([["ios-a", "stalled"]]));
    });

    it("reads only this user's removals", async () => {
      await new OutboxRepository(db, "user-2").enqueue(db.tx() as never, revoke("r1", ["ios-z"]));
      expect(await new OutboxRepository(db, "user-1").queuedDeviceRemovals("user-1")).toEqual(
        new Map(),
      );
    });

    it("refuses a removal that names no devices rather than hide nothing", async () => {
      const repo = new OutboxRepository(db, "user-1");
      await repo.enqueue(db.tx() as never, revoke("r1", undefined));
      await expect(repo.queuedDeviceRemovals("user-1")).rejects.toThrow(/carries no device_ids/);
    });
  });

  describe("a Free up space still on its way", () => {
    const clear = (key: string, user = "user-1") =>
      new OutboxRepository(db, user).enqueue(
        db.tx() as never,
        op({ op: "storage.clear-attachments", idempotency_key: key, payload: {} }),
      );

    it("is queued from the enqueue until the row is acknowledged — PENDING and INFLIGHT, nothing else", async () => {
      const repo = new OutboxRepository(db, "user-1");
      expect(await repo.hasUnsettledOp("storage.clear-attachments", "user-1")).toBe(false);

      const row = await clear("c1");
      expect(await repo.hasUnsettledOp("storage.clear-attachments", "user-1")).toBe(true);
      await repo.claimForStart(row.outbox_id);
      expect(await repo.hasUnsettledOp("storage.clear-attachments", "user-1")).toBe(true);

      // MUTATION: SYNCED read as queued — the card never gives the button back
      // on its own: the server's own answer (releasing_bytes) is what carries on.
      await repo.markSynced(row.outbox_id);
      expect(await repo.hasUnsettledOp("storage.clear-attachments", "user-1")).toBe(false);
    });

    it("is not queued once refused for good", async () => {
      const repo = new OutboxRepository(db, "user-1");
      const row = await clear("c1");
      await repo.markFailed(row.outbox_id, "TIER_GATE");
      expect(await repo.hasUnsettledOp("storage.clear-attachments", "user-1")).toBe(false);
    });

    it("is this user's and this op's alone", async () => {
      await clear("c1", "user-2");
      await new OutboxRepository(db, "user-1").enqueue(
        db.tx() as never,
        op({ idempotency_key: "m1" }), // a message, not a clearing
      );
      expect(
        await new OutboxRepository(db, "user-1").hasUnsettledOp(
          "storage.clear-attachments",
          "user-1",
        ),
      ).toBe(false);
    });
  });

  describe("boot recovery", () => {
    async function seed(status: string, terminal: number, id: string, user = "user-1") {
      db.raw
        .prepare(
          `INSERT INTO outbox (outbox_id, op, idempotency_key, payload, status, attempts, enqueued_at, user_id, terminal)
           VALUES (?, 'message.create', ?, '{}', ?, 3, '2026-01-01T00:00:00Z', ?, ?)`,
        )
        .run(id, id, status, user, terminal);
    }

    it("returns a row stuck INFLIGHT to PENDING", async () => {
      await seed("INFLIGHT", 0, "stuck");

      await new OutboxRepository(db, "user-1").rehydrateInflightOnBoot();

      // The process was killed mid-flush. Server-side idempotency makes the
      // re-send safe; leaving it INFLIGHT strands the write forever.
      expect(count(db, "outbox", "status = 'PENDING'")).toBe(1);
    });

    it("revives a NON-terminal failure and resets its attempt count", async () => {
      await seed("FAILED", 0, "transient");

      await new OutboxRepository(db, "user-1").rehydrateInflightOnBoot();

      const row = db.raw.prepare(`SELECT * FROM outbox WHERE outbox_id = 'transient'`).get() as {
        status: string;
        attempts: number;
        failed_reason: string | null;
        next_attempt_at: string | null;
      };
      // It merely exhausted retries against a transient outage; a fresh boot
      // may well be on a working network. Attempts reset, or it would fail
      // again immediately.
      expect(row.status).toBe("PENDING");
      expect(row.attempts).toBe(0);
      expect(row.failed_reason).toBeNull();
      expect(row.next_attempt_at).toBeNull();
    });

    it("leaves a TERMINAL failure failed, forever", async () => {
      await seed("FAILED", 1, "rejected");

      const { rehydrated } = await new OutboxRepository(db, "user-1").rehydrateInflightOnBoot();

      // terminal=1 is a permanent business rejection (TIER_GATE,
      // VALIDATION_FAILED, …) or a dead-parent cascade. It can NEVER succeed,
      // so reviving it means re-invoking a doomed op on every single boot for
      // the life of the install.
      expect(count(db, "outbox", "status = 'FAILED' AND terminal = 1")).toBe(1);
      expect(rehydrated).toBe(0);
    });

    it("does not revive the previous user's stuck rows", async () => {
      await seed("INFLIGHT", 0, "theirs", "user-2");

      const { rehydrated } = await new OutboxRepository(db, "user-1").rehydrateInflightOnBoot();

      expect(rehydrated).toBe(0);
      expect(count(db, "outbox", "status = 'INFLIGHT'")).toBe(1);
    });
  });
});

describe("AttachmentRepository.listByConversation", () => {
  // The read behind a profile's Media / Files tabs; the full rules (shown, erased,
  // paging) are in conversation-attachments-repository.test.ts. Here: its SQL runs
  // against the real schema and keeps out what the chat no longer shows.
  it("lists a live message's media, never a deleted message's, nothing of an erased chat", async () => {
    const at = "2026-11-01T00:00:00.000Z";
    db.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
         VALUES ('dm', 'DIRECT', 'me', ?, ?)`,
      )
      .run(at, at);
    for (const [id, seq, deleted] of [
      ["m1", 1, null],
      ["m2", 2, at],
    ] as const) {
      db.raw
        .prepare(
          `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content,
                                 sent_at, deleted_at, created_seq)
           VALUES (?, 'dm', 'peer', 'anc3:x', ?, ?, ?)`,
        )
        .run(id, at, deleted, seq);
      db.raw
        .prepare(
          `INSERT INTO message_attachments (attachment_id, message_id, attachment_type,
                                            encrypted_file_url, uploaded_at, client_upload_status)
           VALUES (?, ?, 'IMAGE', 'f', ?, 'UPLOADED')`,
        )
        .run(`a-${id}`, id, at);
    }
    const repo = new AttachmentRepository(db);

    const page = await repo.listByConversation("dm", ["IMAGE"], { limit: 10 });
    expect(page.rows.map(r => r.attachment_id)).toEqual(["a-m1"]);

    db.raw
      .prepare(
        `INSERT INTO conversation_wipes (conversation_id, user_id, reason, armed_at)
         VALUES ('dm', 'me', 'peer_vanished', ?)`,
      )
      .run(at);
    expect((await repo.listByConversation("dm", ["IMAGE"], { limit: 10 })).rows).toEqual([]);
  });
});
