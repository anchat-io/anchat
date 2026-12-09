/**
 * An owner created a private group with two members, forgot its
 * only phone within minutes, and recovered with the 12 + 6 words. The profile came back; the
 * group did not — its index entry was owed after a U(0, 6 h) delay on the phone the Forget
 * erased, the recovery read GROUP_INDEX_UNKNOWN, and the way back settled and deleted the keys.
 *
 * - An owned group's entry is put at once; an accepted one keeps its delay (`queue`).
 * - The index is pinned when the words first derive it (the claim alone), so UNKNOWN means
 *   "never had an index", and a pinned index with nothing in it reads EMPTY.
 * - A deliberate Forget puts every owed entry within a bounded window; offline, it goes on.
 * - A co-member re-announces each shared group to an account back from a recovery: exactly one
 *   announcer per group (the owner first, then admins by id; its primary device), once per
 *   recovery link; the recovered device follows the log and asks the announcer to rejoin.
 * - The restore cover is drawn from facts: each step's state, a failure by name.
 */

import { ed25519PublicKey, ed25519Sign, randomBytes } from "@/data/crypto/core";
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import { verifyEd25519Strict } from "@/data/crypto/v2/ed25519Strict";
import { recoveryAnnounceMessage } from "@/data/crypto/v2/glogMember";
import type { RecoveryAnnounce } from "@/infrastructure/grouplog/control";
import { provisionalKeyOf } from "@/infrastructure/grouplog/GroupLogStore";
import { hexOf } from "@/data/crypto/v2/glogWire";
import {
  AccountRestoreRepository,
  beginAccountRestore,
  noteRestoreProfile,
  noteRestoreSnapshot,
  type AccountRestoreFacts,
} from "@/data/repositories/AccountRestoreRepository";
import { makeGroupLogFacade } from "@/infrastructure/grouplog/facade";
import {
  FORGET_FLUSH_GRACE_MS,
  FORGET_FLUSH_WINDOW_MS,
  GroupLogIndex,
  INDEX_PUT_DELAY_MAX_MS,
} from "@/infrastructure/grouplog/GroupLogIndex";
import {
  ANNOUNCES_PER_SENDER,
  GroupLogRuntime,
  recoveryAnnouncerOf,
} from "@/infrastructure/grouplog/GroupLogRuntime";
import { GroupLogReader } from "@/infrastructure/grouplog/GroupLogReader";
import { ProvisionalGroupContradicted } from "@/infrastructure/grouplog/GroupLogApplier";
import { GroupLogStore } from "@/infrastructure/grouplog/GroupLogStore";
import { GroupLogWayBack } from "@/infrastructure/grouplog/wiring";
import {
  deriveGroupKeys,
  GroupKeysSource,
  keepWayBackKeys,
} from "@/infrastructure/grouplog/groupKeys";
import { glogRecoveryKeys } from "@/data/crypto/core";
import { accountRestoreView, RESTORE_STEP_SILENT_MS } from "@/shared/accountRestoreState";

import { GroupLogDouble } from "../helpers/groupLogDouble";
import { accountOf } from "../helpers/groupLogWorld";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

const ME = accountOf("own");
/** The group's admin signing key, as the announcer's admin layer and the log's chain hold it. */
const ADMIN_SEED = new Uint8Array(32).fill(9);
const ADMIN_PUB = ed25519PublicKey(ADMIN_SEED);
const T = 1_800_000_000_000;

let db: TestDb;
beforeEach(() => {
  db = makeTestDb();
});
afterEach(() => db.close());

function followed(logId: Uint8Array, conv: string): void {
  db.raw
    .prepare(
      `INSERT INTO group_logs (conversation_id, log_id, mode, state) VALUES (?, ?, 'prefix', 'live')`,
    )
    .run(conv, hexOf(logId));
}

function indexRig(opts: { random?: () => number } = {}) {
  const now = { ms: T };
  const double = new GroupLogDouble(() => now.ms);
  const R = randomBytes(32);
  const derived = deriveGroupKeys(R, ME);
  const store = new GroupLogStore();
  const index = new GroupLogIndex({
    store,
    transport: double,
    keys: () => derived.index,
    nowMs: () => now.ms,
    random: opts.random ?? (() => 0.5),
  });
  const k = glogRecoveryKeys(R);
  return { now, double, derived, store, index, readKeys: k };
}

const owedRows = () =>
  db.raw.prepare(`SELECT log_id, due_ms FROM group_log_index_puts ORDER BY due_ms`).all() as Array<{
    log_id: string;
    due_ms: number;
  }>;

describe("an owned group's entry is put at once; an accepted one keeps its delay", () => {
  it("queue(now) is due at once, and brings an entry already owed later forward", async () => {
    const { index, now } = indexRig();
    const accepted = randomBytes(32);
    const created = randomBytes(32);
    await db.runInTransaction(async tx => {
      await index.queue(accepted, tx);
      await index.queue(created, tx);
    });
    // Both delayed (random 0.5: 3 h).
    expect(owedRows().map(r => r.due_ms)).toEqual([
      T + INDEX_PUT_DELAY_MAX_MS / 2,
      T + INDEX_PUT_DELAY_MAX_MS / 2,
    ]);
    // MUTATION: `INSERT OR IGNORE` for the owned group — the 3 h delay stands.
    await db.runInTransaction(tx => index.queue(created, tx, { now: true }));
    expect(owedRows().find(r => r.log_id === hexOf(created))?.due_ms).toBe(now.ms);
    expect(owedRows().find(r => r.log_id === hexOf(accepted))?.due_ms).toBe(
      T + INDEX_PUT_DELAY_MAX_MS / 2,
    );
  });
});

describe("the index is pinned when the words first derive it", () => {
  it("recoveryKeyOpen owes the pin; the claim alone pins it, so a read answers EMPTY, not UNKNOWN", async () => {
    const R = randomBytes(32);
    const now = { ms: T };
    const double = new GroupLogDouble(() => now.ms);
    const store = new GroupLogStore();
    let body: unknown = null;
    const records = {
      put: async (_kind: string, _key: string, b: unknown) => void (body = b),
      read: async () => body as never,
    };
    const groupKeys = new GroupKeysSource({
      records,
      accountId: ME,
      ownRecoveryPub: async () => ed25519PublicKey(R),
    });
    const facade = makeGroupLogFacade({
      selfUserId: ME,
      ownRecoveryPub: async () => ed25519PublicKey(R),
      db,
      records: records as never,
      store,
      groupKeys,
      wayBack: {
        read: async () => null,
        write: async () => undefined,
        remove: async () => undefined,
      },
      nowMs: () => now.ms,
    });
    await facade.recoveryKeyOpen(R, "signup");
    const index = new GroupLogIndex({
      store,
      transport: double,
      keys: () => groupKeys.index(),
      nowMs: () => now.ms,
      random: () => 0,
    });
    const k = glogRecoveryKeys(R);
    // Before the pin, the index is unknown to the server.
    expect((await index.readAnswered(k.indexSign, k.indexKem)).answer).toBe("unknown");
    // No entry due: the run puts the claim alone, and nothing is counted as an entry.
    // MUTATION: the pin not owed at the record's write — the read stays UNKNOWN for an account
    // whose first group's entry never landed, the answer an account with no index gives.
    expect(await index.runDue(db)).toBe(0);
    expect(db.raw.prepare(`SELECT pinned FROM group_log_index_state`).all()).toEqual([
      { pinned: 1 },
    ]);
    now.ms += 61_000;
    expect(await index.readAnswered(k.indexSign, k.indexKem)).toEqual({
      answer: "empty",
      listed: [],
    });
    // Pinned once: the next run puts nothing.
    const puts = double.calls.filter(c => c.fn === "group-index-put").length;
    await index.runDue(db);
    expect(double.calls.filter(c => c.fn === "group-index-put").length).toBe(puts);
  });
});

describe("a deliberate Forget puts every owed entry, within a bounded window", () => {
  it("puts entries not yet due, spread over the window, naming each step", async () => {
    const { index, now, double, readKeys } = indexRig({ random: () => 0.9 });
    const logs = [randomBytes(32), randomBytes(32), randomBytes(32)];
    logs.forEach((l, i) => followed(l, `conv-${i}`));
    await db.runInTransaction(async tx => {
      for (const l of logs) await index.queue(l, tx);
    });
    const slept: number[] = [];
    const progress: string[] = [];
    const out = await index.flushOwed(db, {
      timer: () => ({ wait: new Promise<void>(() => undefined), cancel: () => undefined }),
      sleep: async ms => {
        slept.push(ms);
        now.ms += ms;
      },
      onProgress: p => progress.push(`${p.put}/${p.owed}`),
    });
    // MUTATION: only the due entries (`runDue`) — all three were hours away, none would go.
    expect(out).toEqual({ kind: "flushed", put: 3, owed: 3 });
    expect(owedRows()).toEqual([]);
    expect(progress).toEqual(["0/3", "1/3", "2/3", "3/3"]);
    // Within the window: never past FORGET_FLUSH_WINDOW_MS in all.
    expect(slept.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(FORGET_FLUSH_WINDOW_MS);
    expect(slept.reduce((a, b) => a + b, 0)).toBeGreaterThan(0);
    now.ms += 61_000;
    expect((await index.readAnswered(readKeys.indexSign, readKeys.indexKem)).listed).toHaveLength(
      3,
    );
    void double;
  });

  it("offline, the flush ends by name and never throws: the Forget goes on", async () => {
    const { index, double } = indexRig();
    const log = randomBytes(32);
    followed(log, "conv-x");
    await db.runInTransaction(tx => index.queue(log, tx));
    double.indexPut = async () => {
      throw Object.assign(new Error("not connected"), { name: "GlogTransportError" });
    };
    const out = await index.flushOwed(db, {
      sleep: async () => undefined,
      timer: () => ({ wait: new Promise<void>(() => undefined), cancel: () => undefined }),
    });
    expect(out).toEqual({ kind: "failed", put: 0, owed: 1, error: "GlogTransportError" });
    expect(owedRows()).toHaveLength(1);
  });

  it("past its deadline it stops, by name", async () => {
    const { index, now } = indexRig({ random: () => 0.99 });
    const log = randomBytes(32);
    followed(log, "conv-y");
    await db.runInTransaction(tx => index.queue(log, tx));
    const out = await index.flushOwed(db, {
      timer: () => ({ wait: new Promise<void>(() => undefined), cancel: () => undefined }),
      // A sleep that overruns (the phone suspended): the deadline is a fact of the clock.
      sleep: async () => void (now.ms += FORGET_FLUSH_WINDOW_MS + FORGET_FLUSH_GRACE_MS + 1),
    });
    expect(out.kind).toBe("deadline");
  });
});

describe("a co-member re-announces each shared group to an account back from a recovery", () => {
  const OWNER = "acct-owner";
  const ADMIN_A = "acct-a";
  const ADMIN_B = "acct-b";
  const BACK = "acct-back";
  const member = (userId: string, role: string, status = "ACCEPTED") => ({ userId, role, status });

  it("ranks exactly one announcer: the owner first, then admins by id, never the recovered one", () => {
    const members = [
      member(ADMIN_B, "ADMIN"),
      member(OWNER, "OWNER"),
      member(ADMIN_A, "ADMIN"),
      member(BACK, "MEMBER"),
    ];
    expect(recoveryAnnouncerOf(members, BACK)).toBe(OWNER);
    // The owner was the one who lost everything: the lowest admin id announces.
    expect(recoveryAnnouncerOf(members, OWNER)).toBe(ADMIN_A);
    // MUTATION: an invited or a plain member ranked — it holds no admin secret to rejoin with.
    expect(
      recoveryAnnouncerOf([member(OWNER, "OWNER"), member(ADMIN_A, "ADMIN", "INVITED")], OWNER),
    ).toBeNull();
  });

  function announcer(opts: {
    self: string;
    primary: boolean;
    members: Array<{ userId: string; role: string; status: string }>;
    adminSecret?: boolean;
    pool?: { empty: boolean };
    owed?: Array<{ accountId: string; recoveryLink: string }>;
  }) {
    const sent: Array<{ peer: string; type: string; body: Record<string, unknown> }> = [];
    const announced = new Set<string>();
    const logId = randomBytes(32);
    const runtime = new GroupLogRuntime({
      db: { runInTransaction: async (fn: (tx: never) => Promise<unknown>) => fn({} as never) },
      store: {
        liveConversations: async () => ["conv-1"],
        load: async () => ({
          logId,
          state: "live",
          setGen: 1,
          adminGen: 2,
          adminPub: ADMIN_PUB,
          head: { link: { members: opts.members } },
        }),
        adminLayer: async () =>
          opts.adminSecret === false ? null : { setGen: 1, layer: { adminSignSeed: ADMIN_SEED } },
        recoveryAnnounced: async (l: Uint8Array, a: string, r: string) =>
          announced.has(`${hexOf(l)}:${a}:${r}`),
        noteRecoveryAnnounce: async (l: Uint8Array, a: string, r: string) =>
          void announced.add(`${hexOf(l)}:${a}:${r}`),
        recoveryOwed: async () => opts.owed ?? [],
      } as never,
      peers: {
        handDoorFor: async () =>
          opts.pool?.empty
            ? { refused: "DOOR_POOL_EMPTY" }
            : {
                door: { doorId: "door-9", token: "tok", expiresMin: 99, issuerDevice: "dev-9" },
              },
        sendControl: async (
          _tx: unknown,
          peer: string,
          type: string,
          body: Record<string, unknown>,
        ) => {
          sent.push({ peer, type, body });
          return "row";
        },
      } as never,
      roster: { isPrimary: () => opts.primary } as never,
      selfUserId: opts.self,
      nowMs: () => T,
      random: () => 0,
    } as never);
    return { runtime, sent, logId };
  }

  const members = [member(OWNER, "OWNER"), member(ADMIN_A, "ADMIN"), member(BACK, "MEMBER")];

  it("the announcer's primary sends the log, the conversation and a door — once per recovery link", async () => {
    const { runtime, sent, logId } = announcer({ self: OWNER, primary: true, members });
    // MUTATION: never announced (the older code) — the member whose entry never
    // landed is never told of its group again.
    expect(await runtime.announceToRecovered(BACK, "link-1")).toBe(1);
    expect(sent).toEqual([
      {
        peer: BACK,
        type: "group.rejoin-ask",
        body: {
          log_id: hexOf(logId),
          conversation_id: "conv-1",
          door: { door_id: "door-9", token: "tok", expires_min: 99, issuer_device: "dev-9" },
          admin_gen: 2,
          admin_sig: expect.any(String),
        },
      },
    ]);
    // Signed with the group's current admin key, over what the recovered device will check.
    // MUTATION: unsigned — the recovered device cannot tell an admin's announce from anyone's.
    expect(
      verifyEd25519Strict(
        fromBase64(sent[0].body.admin_sig as string),
        recoveryAnnounceMessage({
          logId,
          recoveredAccountId: BACK,
          conversationId: "conv-1",
          doorId: "door-9",
          announcerAccountId: OWNER,
          adminGen: 2,
        }),
        ADMIN_PUB,
      ),
    ).toBe(true);
    // The body carries no owner root, whatever this device holds.
    expect(JSON.stringify(sent[0].body)).not.toMatch(/owner/);
    // MUTATION: no dedupe — a second advance's event re-announces the same recovery.
    expect(await runtime.announceToRecovered(BACK, "link-1")).toBe(0);
    // A later recovery is a new announce.
    expect(await runtime.announceToRecovered(BACK, "link-2")).toBe(1);
  });

  it("the debt outlives a skip: a group skipped for an empty pool is announced on a later pass", async () => {
    const pool = { empty: true };
    const { runtime, sent } = announcer({
      self: OWNER,
      primary: true,
      members,
      pool,
      owed: [{ accountId: BACK, recoveryLink: "link-1" }],
    });
    expect(await runtime.announceOwed()).toBe(0);
    pool.empty = false;
    // MUTATION: one-shot on the event (the code before the review) — skipped for good.
    expect(await runtime.announceOwed()).toBe(1);
    expect(sent).toHaveLength(1);
    expect(await runtime.announceOwed()).toBe(0);
  });

  it("nobody else announces: not a secondary device, not a lower-ranked admin, never to the owner", async () => {
    expect(
      await announcer({ self: OWNER, primary: false, members }).runtime.announceToRecovered(
        BACK,
        "l",
      ),
    ).toBe(0);
    expect(
      await announcer({ self: ADMIN_A, primary: true, members }).runtime.announceToRecovered(
        BACK,
        "l",
      ),
    ).toBe(0);
    // The owner comes back by the root its entry carries; without it its rejoin is refused.
    expect(
      await announcer({ self: ADMIN_A, primary: true, members }).runtime.announceToRecovered(
        OWNER,
        "l",
      ),
    ).toBe(0);
    // An announcer that holds no admin secret cannot judge the rejoin: it says so and sends none.
    expect(
      await announcer({
        self: OWNER,
        primary: true,
        members,
        adminSecret: false,
      }).runtime.announceToRecovered(BACK, "l"),
    ).toBe(0);
  });
});

describe("the restore cover is drawn from facts", () => {
  const base: AccountRestoreFacts = {
    path: "recovery",
    startedMs: T,
    listed: true,
    profileMs: T + 1,
    profileState: null,
    ownRootHeld: false,
    ownPublishUnsettled: false,
    rootAsk: null,
    ownRootAskSentMs: null,
    servingMs: null,
    askTakenMs: null,
    snapshotMs: T + 2,
    snapshotError: null,
    index: { answer: "entries", entries: 2, error: null },
    logs: [
      { logIdHex: "a", conversationId: "c1", source: "index", state: "read", error: null },
      { logIdHex: "b", conversationId: "c2", source: "index", state: "read", error: null },
    ],
    history: null,
  };
  const at = (f: AccountRestoreFacts, ms = T + 1000, online = true) =>
    accountRestoreView(f, { nowMs: ms, online, updating: false });

  it("is restored only when every fact holds", () => {
    expect(at(base)).toEqual({ kind: "restored" });
    // MUTATION: a timer ends the cover — a group whose log is still being read is left behind.
    const reading = {
      ...base,
      logs: [base.logs[0], { ...base.logs[1], state: "reading" as const }],
    };
    expect(at(reading, T + 10 * RESTORE_STEP_SILENT_MS).kind).toBe("restoring");
  });

  it("names a step with no answer, and waits for the network offline", () => {
    const v = at({ ...base, snapshotMs: null }, T + RESTORE_STEP_SILENT_MS, false);
    expect(v.kind).toBe("restoring");
    if (v.kind !== "restoring") throw new Error("unreachable");
    expect(v.offline).toBe(true);
    expect(v.steps.find(s => s.key === "snapshot")).toMatchObject({
      state: "silent",
      detail: "No answer yet",
    });
  });

  it("an empty or unknown index is answered, not waited on; a join has no groups row", () => {
    expect(
      at({ ...base, index: { answer: "unknown", entries: 0, error: null }, logs: [] }),
    ).toEqual({ kind: "restored" });
    const join = at({ ...base, path: "join", index: null, logs: [] });
    expect(join).toEqual({ kind: "restored" });
  });

  it("a failed step ends the cover with its named error", () => {
    const v = at({
      ...base,
      index: { answer: "failed", entries: 0, error: "GLOG_CLOCK" },
      logs: [],
    });
    expect(v.kind).toBe("failed");
    if (v.kind !== "failed") throw new Error("unreachable");
    expect(v.error.code).toBe("RST-003");
    expect(v.error.message).toContain("GLOG_CLOCK");
    const snap = at({ ...base, snapshotMs: null, snapshotError: "TIMEOUT" });
    expect(snap.kind === "failed" && snap.error.code).toBe("RST-002");
    const profile = at({ ...base, profileMs: null, profileState: "profile-signature-invalid" });
    expect(profile.kind === "failed" && profile.error.code).toBe("RST-001");
    // A key on its way is a wait, not a failure.
    expect(at({ ...base, profileMs: null, profileState: "profile-grant-missing" }).kind).toBe(
      "restoring",
    );
  });

  it("the repository reads what the writers recorded, and ends once", async () => {
    const repo = new AccountRestoreRepository(db);
    expect(await repo.facts(ME, "fresh")).toBeNull();
    await db.runInTransaction(async tx => {
      await beginAccountRestore(tx, ME, "recovery", T);
      await tx.execute(
        `INSERT INTO own_device_listed (user_id, device_id, listed_at) VALUES (?, 'd1', 't')`,
        [ME],
      );
    });
    let f = await repo.facts(ME, "fresh");
    expect(f).toMatchObject({ path: "recovery", listed: true, profileMs: null, snapshotMs: null });
    await db.runInTransaction(async tx => {
      await noteRestoreProfile(tx, ME, T + 5);
      await noteRestoreSnapshot(tx, ME, { atMs: 0, error: "TIMEOUT" });
    });
    f = await repo.facts(ME, "fresh");
    expect(f).toMatchObject({ profileMs: T + 5, snapshotError: "TIMEOUT" });
    // A later run that finishes clears the failure.
    await db.runInTransaction(tx => noteRestoreSnapshot(tx, ME, { atMs: T + 9, error: null }));
    f = await repo.facts(ME, "fresh");
    expect(f).toMatchObject({ snapshotMs: T + 9, snapshotError: null });
    expect(await repo.end(ME, "continued", T + 10)).toBe(true);
    expect(await repo.end(ME, "restored", T + 11)).toBe(false);
    expect(await repo.facts(ME, "fresh")).toBeNull();
  });
});

describe("an account that can't be opened here still names its wallet", () => {
  it("the screen with no device and no 6 words says the 12-word phrase opens the wallet anywhere", () => {
    const fs = jest.requireActual<typeof import("fs")>("fs");
    const path = jest.requireActual<typeof import("path")>("path");
    const src = fs.readFileSync(
      path.join(__dirname, "..", "..", "src/features/deviceAdmission/components/JoinAdmission.tsx"),
      "utf8",
    );
    const screen = src.slice(src.indexOf(`title="This account can't be opened here"`));
    // MUTATION: the sentence left out — a person reads that the account is gone and thinks
    // the wallet went with it.
    expect(screen.slice(0, 900)).toMatch(
      /The wallet is still yours: its 12-word phrase opens it in any compatible wallet\./,
    );
  });
});

describe("a provisional follow is re-keyed by what proves its conversation", () => {
  function provisional(logId: Uint8Array, conv: string) {
    followed(logId, conv);
    db.raw
      .prepare(
        `INSERT INTO group_log_provisional (conversation_id, log_id, sender, since_ms) VALUES (?, ?, 'liar', 0)`,
      )
      .run(conv, hexOf(logId));
    db.raw
      .prepare(
        `INSERT INTO group_log_way_back_logs (log_id, conversation_id, source, state, updated_ms) VALUES (?, ?, 'announce', 'read', 0)`,
      )
      .run(hexOf(logId), conv);
  }
  const convOf = (logId: Uint8Array) =>
    (
      db.raw
        .prepare(`SELECT conversation_id FROM group_logs WHERE log_id = ?`)
        .get(hexOf(logId)) as { conversation_id: string } | undefined
    )?.conversation_id;

  it("the first entry it opens: the reader re-keys the log to the proven id and reads on", async () => {
    const logId = randomBytes(32);
    provisional(logId, "conv-wrong");
    const applied: string[] = [];
    const store = new GroupLogStore();
    const reader = new GroupLogReader({
      db,
      store,
      applier: {
        noteServedTail: async () => undefined,
        applyPage: async (conv: string) => {
          applied.push(conv);
          if (conv === "conv-wrong") throw new ProvisionalGroupContradicted(conv, "conv-real");
          return { stopped: null, facts: [] };
        },
      } as never,
      transport: { read: async () => ({ entries: [], tailRev: 0, more: false }) } as never,
      tokens: { readToken: async () => ({}) } as never,
    });
    await reader.catchUp("conv-wrong");
    // MUTATION: the contradiction thrown as it came — the log stays under the announcer's id.
    expect(applied).toEqual(["conv-wrong", "conv-real"]);
    expect(convOf(logId)).toBe("conv-real");
    expect(db.raw.prepare(`SELECT COUNT(*) AS n FROM group_log_provisional`).get()).toEqual({
      n: 0,
    });
    expect(db.raw.prepare(`SELECT conversation_id FROM group_log_way_back_logs`).all()).toEqual([
      { conversation_id: "conv-real" },
    ]);
  });

  it("an index entry: the way back re-keys a provisional follow to the id the entry names", async () => {
    const logId = randomBytes(32);
    provisional(logId, "conv-wrong");
    let held: Uint8Array | null = null;
    const keys = {
      read: async () => held,
      write: async (b: Uint8Array) => void (held = b.slice()),
      remove: async () => void (held = null),
    };
    await keepWayBackKeys(keys, randomBytes(32), T);
    const caught: string[] = [];
    const wb = new GroupLogWayBack({
      db,
      store: new GroupLogStore(),
      keys,
      stack: {
        index: {
          prune: async () => 0,
          readAnswered: async () => ({
            answer: "entries",
            listed: [{ logId, conversationId: "conv-real", ownerRoots: [] }],
          }),
        },
        runtime: { followAfterLoss: async () => true },
        reader: { catchUp: async (c: string) => void caught.push(c) },
        reach: { openRejoinBoxes: async () => [] },
      } as never,
      transport: {} as never,
      tokens: {} as never,
      peers: { isBlocked: async () => false },
      selfUserId: ME,
      nowMs: () => T,
    });
    await wb.run();
    // MUTATION: the announcer's id wins over the index entry — read under the wrong id.
    expect(convOf(logId)).toBe("conv-real");
    expect(caught).toEqual(["conv-real"]);
    // The index row superseded the announce row (one row per log, the index's).
    expect(
      db.raw.prepare(`SELECT source, conversation_id FROM group_log_way_back_logs`).all(),
    ).toEqual([{ source: "index", conversation_id: "conv-real" }]);
  });

  it("an announce never writes over an index row", async () => {
    const store = new GroupLogStore();
    const logId = randomBytes(32);
    await db.runInTransaction(async tx => {
      await store.putWayBackLog(logId, "conv-real", "index", "read", null, 1, tx);
      // MUTATION: ON CONFLICT updates whatever came — a bogus announce fails the cover.
      await store.putWayBackLog(logId, "conv-bogus", "announce", "failed", "X", 2, tx);
    });
    expect(
      db.raw.prepare(`SELECT source, conversation_id, state FROM group_log_way_back_logs`).all(),
    ).toEqual([{ source: "index", conversation_id: "conv-real", state: "read" }]);
  });
});

describe("the Forget's flush holds its bound even when a put never answers", () => {
  it("a put in the air past the deadline ends the flush by name", async () => {
    const { index, double } = indexRig({ random: () => 0 });
    const log = randomBytes(32);
    followed(log, "conv-z");
    await db.runInTransaction(tx => index.queue(log, tx));
    double.indexPut = () => new Promise<void>(() => undefined);
    // MUTATION: the put awaited with no bound — this test never ends.
    const out = await index.flushOwed(db, {
      sleep: async () => undefined,
      timer: () => ({ wait: Promise.resolve(), cancel: () => undefined }),
    });
    expect(out).toEqual({ kind: "deadline", put: 0, owed: 1 });
  });
});

describe("the restore cover's edges", () => {
  const base: AccountRestoreFacts = {
    path: "recovery",
    startedMs: T,
    listed: true,
    profileMs: null,
    profileState: null,
    ownRootHeld: false,
    ownPublishUnsettled: false,
    rootAsk: null,
    ownRootAskSentMs: null,
    servingMs: null,
    askTakenMs: null,
    snapshotMs: T + 2,
    snapshotError: null,
    index: { answer: "empty", entries: 0, error: null },
    logs: [],
    history: null,
  };

  it.each(["profile-owner-key-lost", "own-blob-unreadable", "escrow-unsupported-suite"])(
    "a lost profile (%s) is a named terminal row, never 'No answer yet' for ever",
    state => {
      const v = accountRestoreView(
        { ...base, profileState: state },
        { nowMs: T + 10 * RESTORE_STEP_SILENT_MS, online: true, updating: false },
      );
      // MUTATION: left out — the row spins, then says "No answer yet" with no end.
      expect(v.kind === "failed" && v.error.code).toBe("RST-005");
    },
  );

  it("only a failure the next connect will not cure ends the snapshot step", async () => {
    const { snapshotFailureOf } = await import("@/infrastructure/sync/backfillSnapshot");
    const { RpcError } = await import("@/infrastructure/sync/types");
    // MUTATION: every throw recorded — an offline phone reads "not fully restored".
    expect(
      snapshotFailureOf(new RpcError({ code: "TIMEOUT", message: "", retryable: true } as never)),
    ).toBeNull();
    expect(
      snapshotFailureOf(
        new RpcError({ code: "VALIDATION_FAILED", message: "", retryable: false } as never),
      ),
    ).toBe("VALIDATION_FAILED");
  });

  it("a second recovery on a kept database starts its own cover", async () => {
    const repo = new AccountRestoreRepository(db);
    db.raw
      .prepare(
        `INSERT INTO own_device_listed (user_id, device_id, listed_at) VALUES (?, 'd1', 't')`,
      )
      .run(ME);
    await db.runInTransaction(tx => beginAccountRestore(tx, ME, "recovery", T));
    await repo.end(ME, "restored", T + 1);
    expect(await repo.facts(ME, "fresh")).toBeNull();
    await db.runInTransaction(tx => beginAccountRestore(tx, ME, "recovery", T + 100));
    // MUTATION: begun only once (`WHERE started_ms IS NULL`) — the second recovery has no cover.
    expect(await repo.facts(ME, "fresh")).toMatchObject({ path: "recovery", startedMs: T + 100 });
  });

  it("the cover reads the account's own row only while it is shown", async () => {
    const { readsOnUsersChanged } = await import("@/shared/accountRestoreState");
    // MUTATION: read on every users_changed — a write-lane read per profile write, for ever.
    expect(readsOnUsersChanged(false, { userId: ME }, ME)).toBe(false);
    expect(readsOnUsersChanged(true, { userId: "someone-else" }, ME)).toBe(false);
    expect(readsOnUsersChanged(true, { userId: ME }, ME)).toBe(true);
  });
});

describe("the Forget flush counts only what went, and ends each timer", () => {
  it("a log forgotten here is settled, not counted; every timer is cancelled", async () => {
    const { index } = indexRig({ random: () => 0 });
    const gone = randomBytes(32);
    const kept = randomBytes(32);
    followed(kept, "conv-k");
    await db.runInTransaction(async tx => {
      await index.queue(gone, tx);
      await index.queue(kept, tx);
    });
    let cancelled = 0;
    const out = await index.flushOwed(db, {
      sleep: async () => undefined,
      timer: () => ({
        wait: new Promise<void>(() => undefined),
        cancel: () => void cancelled++,
      }),
    });
    // MUTATION: "unfollowed" counted — the screen says two were saved, one never left.
    expect(out).toEqual({ kind: "flushed", put: 1, owed: 2 });
    // MUTATION: the timer left running — one per put, each until the deadline.
    expect(cancelled).toBe(2);
  });
});

describe("the recovered side: nothing an announce says is believed before the log proves it", () => {
  const ADMIN = "acct-admin";
  const door = {
    doorId: "door-9",
    token: "tok",
    expiresMin: Math.floor(T / 60_000) + 1440,
    issuerDevice: "dev-9",
  };
  const signed = (
    logId: Uint8Array,
    conversationId: string,
    o: { from?: string; seed?: Uint8Array; doorId?: string } = {},
  ): RecoveryAnnounce => {
    const d = { ...door, doorId: o.doorId ?? door.doorId };
    return {
      conversationId,
      door: d,
      adminGen: 2,
      adminSig: ed25519Sign(
        o.seed ?? ADMIN_SEED,
        recoveryAnnounceMessage({
          logId,
          recoveredAccountId: ME,
          conversationId,
          doorId: d.doorId,
          announcerAccountId: o.from ?? ADMIN,
          adminGen: 2,
        }),
      ),
    };
  };
  /** A log row as a follow leaves it: the log's admin key chain read (admin_gen 2). */
  const logRow = (key: string, logId: Uint8Array) =>
    db.raw
      .prepare(
        `INSERT INTO group_logs (conversation_id, log_id, mode, state, admin_gen, admin_pub)
         VALUES (?, ?, 'awaiting', 'live', 2, ?)`,
      )
      .run(key, hexOf(logId), toBase64(ADMIN_PUB));
  const convOf = (logId: Uint8Array) =>
    (
      db.raw
        .prepare(`SELECT conversation_id FROM group_logs WHERE log_id = ?`)
        .get(hexOf(logId)) as { conversation_id: string } | undefined
    )?.conversation_id ?? null;
  const provisionalOf = (conv: string) =>
    db.raw.prepare(`SELECT 1 FROM group_log_provisional WHERE conversation_id = ?`).get(conv) !==
    undefined;

  function rig(
    o: {
      recovering?: boolean;
      sent?: number;
      catchUp?: () => Promise<void>;
      follow?: "not-live" | "refused";
    } = {},
  ) {
    if (o.recovering !== false) {
      db.raw
        .prepare(
          `INSERT INTO account_restore (user_id, path, started_ms) VALUES (?, 'recovery', ?)`,
        )
        .run(ME, T - 86_400_000);
    }
    const commits: Array<() => Promise<unknown>> = [];
    const runtime = new GroupLogRuntime({
      db,
      store: new GroupLogStore(),
      reader: {
        catchUp: async () => {
          await o.catchUp?.();
          return [];
        },
      } as never,
      selfUserId: ME,
      nowMs: () => T,
      random: () => 0,
      afterCommit: (_tx: unknown, work: () => Promise<unknown>) => void commits.push(work),
    } as never);
    const follow = jest
      .spyOn(runtime, "followAfterLoss")
      .mockImplementation(async (logId, key, opts) => {
        if (o.follow) return o.follow;
        logRow(key, logId);
        if (opts?.provisionalSender) {
          db.raw
            .prepare(
              `INSERT INTO group_log_provisional (conversation_id, log_id, sender, since_ms) VALUES (?, ?, ?, 0)`,
            )
            .run(key, hexOf(logId), opts.provisionalSender);
        }
        return "followed";
      });
    const rejoin = jest.spyOn(runtime, "requestRejoin").mockImplementation(async () => o.sent ?? 1);
    const announce = (logId: Uint8Array, a: RecoveryAnnounce, from = ADMIN) =>
      db.runInTransaction(tx =>
        runtime.onControl(
          { userId: from, deviceId: "dev-9" },
          { type: "group.rejoin-ask", logId, announce: a },
          tx,
        ),
      );
    const work = async () => {
      for (const w of commits.splice(0)) await w();
    };
    return { runtime, follow, rejoin, announce, work, commits };
  }
  const stateOf = () =>
    db.raw.prepare(`SELECT state, error FROM group_log_announces_in`).all() as Array<{
      state: string;
      error: string | null;
    }>;

  it("follows under the log's own key, checks the admin's signature, then claims the named id and asks", async () => {
    const r = rig();
    const logId = randomBytes(32);
    await r.announce(logId, signed(logId, "conv-1"));
    await r.work();
    // MUTATION: followed under the announced id — any sender squats a real group's conversation.
    expect(r.follow).toHaveBeenCalledWith(logId, provisionalKeyOf(logId), {
      provisionalSender: ADMIN,
    });
    expect(convOf(logId)).toBe("conv-1");
    // Still provisional until a verified entry confirms the id.
    expect(provisionalOf("conv-1")).toBe(true);
    expect(r.rejoin).toHaveBeenCalledWith("conv-1", [{ userId: ADMIN, viaDoor: door }]);
    expect(stateOf()).toEqual([{ state: "requested", error: null }]);
  });

  it("not signed by the log's admin key: dropped by name, no door adopted or handed, its follow forgotten", async () => {
    const r = rig();
    const logId = randomBytes(32);
    await r.announce(logId, signed(logId, "conv-1", { seed: new Uint8Array(32).fill(4) }));
    await r.work();
    // MUTATION: the signature unchecked — the sender is made a co-member and handed a door.
    expect(r.rejoin).not.toHaveBeenCalled();
    expect(convOf(logId)).toBeNull();
    expect(stateOf()).toEqual([{ state: "dropped", error: "GROUP_ANNOUNCE_NOT_ADMIN" }]);
  });

  it("a squatter cannot take a real group's id: a proven log refuses the claim, the honest announce still asks", async () => {
    const r = rig();
    const real = randomBytes(32);
    logRow("conv-real", real); // followed and proven (not provisional)
    const fake = randomBytes(32);
    await r.announce(fake, signed(fake, "conv-real", { from: "acct-squatter" }), "acct-squatter");
    await r.work();
    expect(convOf(real)).toBe("conv-real");
    expect(convOf(fake)).toBe(provisionalKeyOf(fake));
    expect(r.rejoin).not.toHaveBeenCalled();
    await r.announce(real, signed(real, "conv-real"));
    await r.work();
    // MUTATION: the honest announce dropped CONVERSATION_TAKEN — the group never returns.
    expect(r.rejoin).toHaveBeenCalledWith("conv-real", [{ userId: ADMIN, viaDoor: door }]);
  });

  it("a squatter's provisional claim is evicted by the honest announce of the real log", async () => {
    const r = rig();
    const fake = randomBytes(32);
    await r.announce(fake, signed(fake, "conv-real", { from: "acct-squatter" }), "acct-squatter");
    await r.work();
    expect(convOf(fake)).toBe("conv-real");
    const real = randomBytes(32);
    await r.announce(real, signed(real, "conv-real"));
    await r.work();
    // MUTATION: the provisional holder kept — the real log never gets its id.
    expect(convOf(real)).toBe("conv-real");
    expect(convOf(fake)).toBe(provisionalKeyOf(fake));
  });

  it("a transient failure keeps the announce; the daily pass asks again, and again until a member", async () => {
    let fail = true;
    const r = rig({
      catchUp: async () => {
        if (fail) throw new Error("gateway is starting");
      },
    });
    const logId = randomBytes(32);
    await r.announce(logId, signed(logId, "conv-1"));
    // MUTATION: thrown and forgotten — the group never returns.
    await expect(r.work()).resolves.toBeUndefined();
    expect(stateOf()).toEqual([{ state: "pending", error: null }]);
    fail = false;
    expect(await r.runtime.retryAnnounces()).toBe(1);
    // MUTATION: settled once asked — a rejoin the admin never received is never asked again.
    expect(await r.runtime.retryAnnounces()).toBe(1);
    expect(r.rejoin).toHaveBeenCalledTimes(2);
  });

  it("a rejoin that left nothing (no pool door) stays pending", async () => {
    const r = rig({ sent: 0 });
    const logId = randomBytes(32);
    await r.announce(logId, signed(logId, "conv-1"));
    await r.work();
    // MUTATION: settled whatever was sent — a rejoin never sent is never asked again.
    expect(stateOf()).toEqual([{ state: "pending", error: null }]);
  });

  it("a repeat runs nothing but keeps the freshest door", async () => {
    const r = rig();
    const logId = randomBytes(32);
    await r.announce(logId, signed(logId, "conv-1"));
    expect(r.commits).toHaveLength(1);
    await r.announce(logId, signed(logId, "conv-1", { doorId: "door-fresh" }));
    // MUTATION: re-run on every repeat — a sender drives reads without bound.
    expect(r.commits).toHaveLength(1);
    // MUTATION: the first copy kept — the re-asks go through a door that lapses.
    const kept = db.raw.prepare(`SELECT announce FROM group_log_announces_in`).get() as {
      announce: string;
    };
    expect(JSON.parse(kept.announce).door.door_id).toBe("door-fresh");
  });

  it("takes at most ANNOUNCES_PER_SENDER logs from one sender", async () => {
    const r = rig();
    for (let i = 0; i < ANNOUNCES_PER_SENDER + 1; i++) {
      const logId = randomBytes(32);
      await r.announce(logId, signed(logId, `conv-${i}`));
    }
    // MUTATION: no cap — one account with a door makes the phone follow logs without bound.
    expect(r.commits).toHaveLength(ANNOUNCES_PER_SENDER);
  });

  it("a device that is not back from a recovery drops an announce by name", async () => {
    const r = rig({ recovering: false });
    const logId = randomBytes(32);
    await r.announce(logId, signed(logId, "conv-1"));
    // MUTATION: taken from anyone at any time — any contact could make a phone follow a log.
    expect(r.commits).toHaveLength(0);
  });

  it("a follow refuses a conversation that holds another log, and marks provisional in its own commit", async () => {
    const beginAfterLoss = jest.fn(async (conv: string, logId: Uint8Array) => {
      logRow(conv, logId);
      return { ok: true };
    });
    const runtime = new GroupLogRuntime({
      db,
      store: new GroupLogStore(),
      transport: { read: async () => ({ state: "live", oldestRev: 0, genesis: {}, kept: [] }) },
      tokens: { readToken: async () => ({}) },
      applier: { beginAfterLoss },
      nowMs: () => T,
    } as never);
    logRow("conv-real", randomBytes(32));
    // MUTATION: true for any held conversation — the real group is taken as the announced log's.
    expect(await runtime.followAfterLoss(randomBytes(32), "conv-real")).toBe("refused");
    const logId = randomBytes(32);
    expect(
      await runtime.followAfterLoss(logId, provisionalKeyOf(logId), { provisionalSender: "s" }),
    ).toBe("followed");
    // MUTATION: marked in a later transaction — a crash between leaves it looking proven.
    expect(provisionalOf(provisionalKeyOf(logId))).toBe(true);
  });
});

describe("the way back never settles on a refused follow, and evicts a provisional claim", () => {
  async function wayBackWith(followed: "followed" | "not-live" | "refused", logId: Uint8Array) {
    let held: Uint8Array | null = null;
    const keys = {
      read: async () => held,
      write: async (b: Uint8Array) => void (held = b.slice()),
      remove: async () => void (held = null),
    };
    await keepWayBackKeys(keys, randomBytes(32), T);
    const wb = new GroupLogWayBack({
      db,
      store: new GroupLogStore(),
      keys,
      stack: {
        index: {
          prune: async () => 0,
          readAnswered: async () => ({
            answer: "entries",
            listed: [{ logId, conversationId: "conv-real", ownerRoots: [] }],
          }),
        },
        runtime: {
          followAfterLoss: async (l: Uint8Array, conv: string) => {
            if (followed === "followed") {
              db.raw
                .prepare(
                  `INSERT INTO group_logs (conversation_id, log_id, mode, state) VALUES (?, ?, 'awaiting', 'live')`,
                )
                .run(conv, hexOf(l));
            }
            return followed;
          },
        },
        reader: { catchUp: async () => [] },
        reach: { openRejoinBoxes: async () => [] },
      } as never,
      transport: {} as never,
      tokens: {} as never,
      peers: { isBlocked: async () => false },
      selfUserId: ME,
      nowMs: () => T,
    });
    return { wb, held: () => held };
  }

  it("a refused follow stays unsettled and keeps the R keys", async () => {
    const { wb, held } = await wayBackWith("refused", randomBytes(32));
    // MUTATION: settled as "not live" — the way back deletes the R keys.
    expect(await wb.run()).toBe("waiting");
    expect(held()).not.toBeNull();
    expect(db.raw.prepare(`SELECT state, error FROM group_log_way_back_logs`).all()).toEqual([
      { state: "failed", error: "GROUP_FOLLOW_REFUSED" },
    ]);
  });

  it("a provisional claim of the entry's id goes back to its own key; the indexed log takes it", async () => {
    const real = randomBytes(32);
    const fake = randomBytes(32);
    db.raw
      .prepare(
        `INSERT INTO group_logs (conversation_id, log_id, mode, state) VALUES ('conv-real', ?, 'awaiting', 'live')`,
      )
      .run(hexOf(fake));
    db.raw
      .prepare(
        `INSERT INTO group_log_provisional (conversation_id, log_id, sender, since_ms) VALUES ('conv-real', ?, 'squatter', 0)`,
      )
      .run(hexOf(fake));
    const { wb } = await wayBackWith("followed", real);
    await wb.run();
    // MUTATION: the claim kept — the indexed group's follow is refused and never returns.
    const conv = (l: Uint8Array) =>
      (
        db.raw.prepare(`SELECT conversation_id FROM group_logs WHERE log_id = ?`).get(hexOf(l)) as
          { conversation_id: string } | undefined
      )?.conversation_id;
    expect(conv(real)).toBe("conv-real");
    expect(conv(fake)).toBe(provisionalKeyOf(fake));
  });
});

describe("an own-profile signer refusal on the restore cover", () => {
  const base: AccountRestoreFacts = {
    path: "join",
    startedMs: T,
    listed: true,
    profileMs: null,
    profileState: "profile-signed-after-removal",
    ownRootHeld: true,
    ownPublishUnsettled: false,
    rootAsk: null,
    ownRootAskSentMs: null,
    servingMs: null,
    askTakenMs: null,
    snapshotMs: T + 2,
    snapshotError: null,
    index: null,
    logs: [],
    history: null,
  };
  const at = (f: AccountRestoreFacts) =>
    accountRestoreView(f, {
      nowMs: T + 10 * RESTORE_STEP_SILENT_MS,
      online: true,
      updating: false,
    });

  it.each(["profile-signed-after-removal", "profile-signer-unknown"])(
    "%s with the root held and no publish on its way is terminal, named",
    state => {
      // MUTATION: always a wait — the phone that holds its root spins on "No answer yet".
      expect(at({ ...base, profileState: state }).kind).toBe("failed");
    },
  );

  it("without the root, or with the re-publish on its way, it is still a wait", () => {
    expect(at({ ...base, ownRootHeld: false }).kind).toBe("restoring");
    expect(at({ ...base, ownPublishUnsettled: true }).kind).toBe("restoring");
  });
});
