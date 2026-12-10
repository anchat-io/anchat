/**
 * A wait is named, spends no attempt, logs at info (never `outbox.failed`), and
 * is released by its fact (changes 1135 and 1136; the OutboxWait type).
 *
 * The REAL flusher and the REAL repository over SQLite; only the transport and
 * the seal are scripted.
 */
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { makeDeps, makeOutbox } from "../helpers/outbox";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { logger } from "@/infrastructure/logger";
import { StackClosedError } from "@/infrastructure/infraLifetime";
import { DoorSocketError } from "@/infrastructure/delivery/DoorSocketPool";
import {
  HISTORY_LOCKED_REASON,
  RECIPIENT_MAILBOX_FULL,
  RETRY_AFTER_OVER_BOUND,
  SERVER_NAMED_WAIT_BOUND_S,
  serverWaitOverBound,
  waitOf,
} from "@/infrastructure/sync/outboxWait";
import { SYNCED_RETENTION_MS } from "@/infrastructure/sync/OutboxFlusher";
import { REQUEST_NOT_SENT_REASON } from "@/infrastructure/sync/types";
import {
  CircuitOpenError,
  GROWING_WAIT_STEPS_MS,
  OutboxWait,
  RequestNeverSentError,
  RpcError,
  growingWaitMs,
} from "@/infrastructure/sync/types";
import {
  PROFILE_MAIL_NO_SHARED_CONVERSATION,
  PROFILE_MAIL_OP,
  PROFILE_MAIL_RECIPIENT_NOT_PUBLISHED,
  ProfileMailNoSharedConversation,
  type ProfileMailRequest,
  ProfileMailRecipientNotPublished,
  mailPayload,
  mootOfSealedProfileMail,
  prepareProfileMail,
} from "@/infrastructure/profile/profileMail";
import { MAIL_KIND_PROFILE_GRANT, MAIL_KIND_PROFILE_KEYS } from "@/data/crypto/v2/profileGrant";
import { NoSharedConversationError } from "@/core/use-cases/peerTrust/noSharedConversation";
import { SESSION_CONFIRM_KIND } from "@/core/use-cases/session/sessionConfirm";
import {
  ARCHIVE_HANDOVER_OP,
  ArchiveHandOverWaiting,
  HANDOVER_KEY,
  HANDOVER_RELEASED_BY,
  HANDOVER_WAIT,
} from "@/core/use-cases/archive/handOverArchiveKey";
import {
  UploadWaitingForConnection,
  UploadWaitingForSession,
} from "@/core/use-cases/attachments/queuedUploadJob";
import {
  PROFILE_SIGNER_NOT_PUBLISHED,
  ProfileSignerNotPublishedError,
} from "@/infrastructure/profile/profileSigner";

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
/**
 * Waits for `check` up to `ms` of wall time. The bound is a deadline, not a count of 5 ms
 * sleeps: under the full suite's load a sleep runs long and the commit a check waits for lands
 * late, so a 2 s count of sleeps failed a case that passes alone.
 */
async function until(check: () => boolean, ms = 10_000) {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) await sleep(5);
}

let f: LocalDbFixture;
let outbox: OutboxRepository;
let flusher: OutboxFlusher | null = null;
let emitted: { topic: string; payload?: unknown }[] = [];
beforeEach(async () => {
  f = await makeLocalDb();
  outbox = new OutboxRepository(f.db as never, "me");
  jest.spyOn(logger, "warn").mockImplementation(() => {});
  jest.spyOn(logger, "info").mockImplementation(() => {});
  jest.spyOn(logger, "debug").mockImplementation(() => {});
});
afterEach(async () => {
  await flusher?.stop();
  flusher = null;
  await f.close();
  jest.restoreAllMocks();
});

type Row = {
  status: string;
  attempts: number;
  next_attempt_at: string | null;
  failed_reason: string | null;
  terminal: number;
};
const rowOf = (id: string) =>
  f.raw
    .prepare(
      `SELECT status, attempts, next_attempt_at, failed_reason, terminal FROM outbox WHERE outbox_id = ?`,
    )
    .get(id) as Row | undefined;
const calls = (fn: unknown, name: string) =>
  (fn as jest.Mock).mock.calls.filter(c => c[0] === name);

async function enqueue(
  op: string,
  payload: Record<string, unknown>,
  key = `k-${op}-${Math.random()}`,
): Promise<string> {
  const { outbox_id } = await f.db.runInTransaction(tx =>
    outbox.enqueue(tx, { op, idempotency_key: key, payload }),
  );
  return outbox_id;
}
const timerElapsed = (id: string) =>
  f.raw.prepare(`UPDATE outbox SET next_attempt_at = NULL WHERE outbox_id = ?`).run(id);

function startFlusher(
  invoke: (op: string) => Promise<unknown>,
  extra: Record<string, unknown> = {},
) {
  const made = makeDeps(makeOutbox([]), async () => ({}));
  emitted = made.emitted;
  flusher = OutboxFlusher.create(
    {
      ...made.deps,
      outbox,
      rpc: {
        invoke,
        subscribe: () => () => {},
        onStateChange: () => () => {},
        getConnectionState: () => "connected",
      },
      signRetryRequest: async () => ({}),
      db: f.db,
      forgetProfileGrant: async () => {},
      profileMailRefused: async () => {},
      ...extra,
    } as never,
    { maxAttempts: 8, kickDebounceMs: 1 },
  );
  return flusher.start();
}

const budgetRefusal = (details: Record<string, unknown>) =>
  new RpcError({ code: "RATE_LIMITED", message: "r", retryable: true, details });
const rpcErr = (code: string, details?: Record<string, unknown>) =>
  new RpcError({ code: code as never, message: code, retryable: false, details });

// Every code settleFailure defers without an attempt, plus the controls that it
// must NOT (a business refusal, a sent request that timed out).
const CASES: { name: string; op: string; err: () => Error; wait: boolean }[] = [
  ...[
    "DEVICE_PENDING",
    "DEVICE_PENDING_APPROVAL",
    "DEVICE_NOT_REGISTERED",
    "DEVICE_DENIED",
    "ACCOUNT_NOT_FOUND",
    "ACCOUNT_UNFINISHED",
    "APP_UPDATE_REQUIRED",
    "NAMESPACE_MISCONFIGURED",
    "DEVICE_EXPIRED",
    "DEVICE_UNBOUND",
    "DEVICE_SESSION_MISMATCH",
  ].map(code => ({ name: code, op: "reaction.add", err: () => rpcErr(code), wait: true })),
  {
    name: "a request that never left the device",
    op: "reaction.add",
    err: () => new RequestNeverSentError("x not sent", true, "offline"),
    wait: true,
  },
  {
    name: "an open circuit",
    op: "reaction.add",
    err: () => new CircuitOpenError("open"),
    wait: true,
  },
  // The stack's own end met mid-send (a seam of the closed stack, the door pool
  // stopped under it) is nothing the row did — a wait, no attempt spent, never `outbox.failed`.
  // MUTATION (`isStackEnd` not asked in `waitOf`): both spend an attempt.
  {
    name: "a seam of the closed stack (StackClosedError)",
    op: "reaction.add",
    err: () => new StackClosedError("planeOf"),
    wait: true,
  },
  {
    name: "the door socket pool stopped under the send",
    op: "reaction.add",
    err: () => new DoorSocketError("stopped", "the pool stopped"),
    wait: true,
  },
  {
    name: "this device has no identity yet (an OutboxWait)",
    op: "reaction.add",
    err: () => new OutboxWait("x", "SOME_FACT", 1_000),
    wait: true,
  },
  {
    name: "a peer's prekeys refused under the caller's budget, on any send",
    op: "message.create",
    err: () =>
      new RpcError({
        code: "RATE_LIMITED",
        message: "r",
        retryable: true,
        details: { reason: "prekey_budget", retry_after: 120 },
      }),
    wait: true,
  },
  {
    name: "a peer's device pool over its hour",
    op: "message.create",
    err: () =>
      new RpcError({
        code: "RATE_LIMITED",
        message: "r",
        retryable: true,
        details: { reason: "prekey_target_budget", retry_after: 60 },
      }),
    wait: true,
  },
  {
    name: "a prekey budget refusal with no wait named",
    op: "message.create",
    err: () =>
      new RpcError({
        code: "RATE_LIMITED",
        message: "r",
        retryable: true,
        details: { reason: "prekey_budget" },
      }),
    wait: false,
  },
  {
    name: "RATE_LIMITED on any other op",
    op: "reaction.add",
    err: () => new RpcError({ code: "RATE_LIMITED", message: "r", retryable: true }),
    wait: false,
  },
  // ANY RATE_LIMITED naming a whole retry_after is a wait, whatever its reason.
  {
    // The op is any: the rule reads the refusal, not a list of ops (the table's rows carry
    // no settings payload; the pair code's own row is the case below).
    name: "a pair code's budget refusal",
    op: "reaction.add",
    err: () => budgetRefusal({ reason: "pair_code_budget", retry_after: 1800 }),
    wait: true,
  },
  {
    name: "a budget no list names, with a whole retry_after",
    op: "reaction.add",
    err: () => budgetRefusal({ reason: "some_future_budget", retry_after: 30 }),
    wait: true,
  },
  {
    name: "a RATE_LIMITED naming a retry_after and no reason",
    op: "reaction.add",
    err: () => budgetRefusal({ retry_after: 30 }),
    wait: true,
  },
  ...(
    [
      ["0", 0],
      ["negative", -5],
      ["fractional", 1.5],
      ["a string", "1800"],
      ["null", null],
    ] as const
  ).map(([what, retry_after]) => ({
    name: `a pair-code budget refusal whose retry_after is ${what}`,
    op: "reaction.add",
    err: () => budgetRefusal({ reason: "pair_code_budget", retry_after }),
    wait: false,
  })),
  {
    name: "RATE_LIMITED naming a full mailbox, on an op that has none",
    op: "reaction.add",
    err: () =>
      new RpcError({
        code: "RATE_LIMITED",
        message: "r",
        retryable: true,
        details: { reason: RECIPIENT_MAILBOX_FULL },
      }),
    wait: false,
  },
  {
    name: "VALIDATION_FAILED",
    op: "reaction.add",
    err: () => rpcErr("VALIDATION_FAILED"),
    wait: false,
  },
  {
    name: "TIMEOUT (sent, answer unknown)",
    op: "reaction.add",
    err: () => new RpcError({ code: "TIMEOUT", message: "t", retryable: true }),
    wait: false,
  },
];

describe("the log and the disposition are one classification", () => {
  it.each(CASES)("$name", async ({ op, err, wait }) => {
    // The classification itself: the table above is the table in settleFailure.
    expect(waitOf(err(), { op, sentCalls: 0 }) !== null).toBe(wait);

    const id = await enqueue(op, { x: 1, message_id: "m-1", conversation_id: "c-1" });
    const thrown = err();
    await startFlusher(async () => {
      throw thrown;
    });
    await until(() => rowOf(id)!.status !== "PENDING" || rowOf(id)!.next_attempt_at !== null);
    await until(() => rowOf(id)!.status !== "INFLIGHT");

    const r = rowOf(id)!;
    const spentAttempt = r.attempts > 0 || r.terminal === 1 || r.status === "FAILED";
    const saidWaiting = calls(logger.info, "outbox.waiting").length > 0;
    const saidFailed = calls(logger.warn, "outbox.failed").length > 0;
    // MUTATION: one chain classifying without the other — a wait logged as a
    // failure (or the reverse) makes these three disagree.
    expect(spentAttempt).toBe(!wait);
    expect(saidWaiting).toBe(wait);
    expect(saidFailed).toBe(!wait);
  });
});

describe("the growing floor", () => {
  it("is 10 s, 30 s, 60 s, then 300 s at most", () => {
    expect(GROWING_WAIT_STEPS_MS).toEqual([10_000, 30_000, 60_000, 300_000]);
    expect([0, 1, 2, 3, 4, 40].map(growingWaitMs)).toEqual([
      10_000, 30_000, 60_000, 300_000, 300_000, 300_000,
    ]);
  });
});

const KEYS_MAIL = mailPayload({
  mailId: "mail-1",
  recipientUserId: "peer",
  recipientDeviceId: "peer-1",
  intent: { kind: MAIL_KIND_PROFILE_KEYS },
});

describe("a recipient device that has not published yet", () => {
  const sealDeps = (sealed: { reason: string } | null, deviceTarget?: () => Promise<unknown>) =>
    ({
      selfUserId: "me",
      selfDeviceId: async () => "me-1",
      keys: {
        getOwnFresh: async () => ({ root: new Uint8Array(32), epoch: 1, version: 1 }),
      },
      audienceOf: async () => null,
      pairCode: async () => ({ code: "", seq: 0 }),
      isIncognito: async () => false,
      directCrypto: {
        deviceTarget: deviceTarget ?? (async () => ({ target: { deviceId: "peer-1" }, trust: {} })),
        sealToDevices: async () => ({
          envelopes: new Map(),
          refused: sealed ? [{ deviceId: "peer-1", reason: sealed.reason }] : [],
          sessions: [],
        }),
        commitSessions: async () => async () => {},
      },
      db: { runInTransaction: async (fn: (tx: unknown) => unknown) => fn({}) },
      deviceNowMs: () => Date.now(),
    }) as never;
  const request = {
    mailId: "mail-1",
    recipientUserId: "me",
    recipientDeviceId: "peer-1",
    intent: { kind: MAIL_KIND_PROFILE_KEYS },
  } as never;

  it("the seal refusing `not-published` throws a named wait", async () => {
    // MUTATION: the generic Error — the row spends an attempt and logs outbox.failed.
    const err = await prepareProfileMail(
      request,
      async () => {},
      sealDeps({ reason: "not-published" }),
    ).catch(e => e);
    expect(err).toBeInstanceOf(ProfileMailRecipientNotPublished);
    expect(err).toBeInstanceOf(OutboxWait);
    expect(err.reason).toBe(PROFILE_MAIL_RECIPIENT_NOT_PUBLISHED);
  });

  it("any other refusal stays an error", async () => {
    const err = await prepareProfileMail(
      request,
      async () => {},
      sealDeps({ reason: "other" }),
    ).catch(e => e);
    expect(err).not.toBeInstanceOf(OutboxWait);
    expect(err.message).toContain("could not be sealed: other");
  });

  it("waits with no attempt, rechecks on a growing floor at debug, and is released by its reason only", async () => {
    const id = await enqueue(PROFILE_MAIL_OP, KEYS_MAIL);
    const other = await enqueue(PROFILE_MAIL_OP, { ...KEYS_MAIL, mail_id: "mail-2" }, "k-other");
    f.raw
      .prepare(
        `UPDATE outbox SET next_attempt_at = ?, failed_reason = 'DEVICE_PENDING' WHERE outbox_id = ?`,
      )
      .run("2999-01-01T00:00:00.000Z", other);
    let n = 0;
    await startFlusher(async () => ({}), {
      prepareProfileMail: async () => {
        n++;
        throw new ProfileMailRecipientNotPublished("peer-1");
      },
    });

    const floors: number[] = [];
    for (let i = 1; i <= 5; i++) {
      await until(
        () => n >= i && rowOf(id)!.next_attempt_at !== null && rowOf(id)!.status === "PENDING",
      );
      const r = rowOf(id)!;
      expect(r.attempts).toBe(0);
      expect(r.failed_reason).toBe(PROFILE_MAIL_RECIPIENT_NOT_PUBLISHED);
      floors.push(Math.round((Date.parse(r.next_attempt_at!) - Date.now()) / 10_000) * 10);
      timerElapsed(id);
      flusher!.kick();
    }
    // 10, 30, 60, 300, 300 seconds (within the rounding of the read).
    expect(floors).toEqual([10, 30, 60, 300, 300]);
    expect(calls(logger.warn, "outbox.failed")).toHaveLength(0);
    // Said once at info, the rechecks at debug.
    expect(calls(logger.info, "outbox.waiting")).toHaveLength(1);
    expect(calls(logger.debug, "outbox.waiting").length).toBeGreaterThanOrEqual(4);

    // Released by its fact: this reason, this recipient.
    await until(() => rowOf(id)!.status === "PENDING" && rowOf(id)!.next_attempt_at !== null);
    await flusher!.stop();
    flusher = null;
    const wrong = await outbox.releaseWaiting({
      reason: PROFILE_MAIL_RECIPIENT_NOT_PUBLISHED,
      op: PROFILE_MAIL_OP,
      payloadPath: "$.recipient_user_id",
      value: "someone-else",
    });
    expect(wrong.updated).toBe(0);
    const right = await outbox.releaseWaiting({
      reason: PROFILE_MAIL_RECIPIENT_NOT_PUBLISHED,
      op: PROFILE_MAIL_OP,
      payloadPath: "$.recipient_user_id",
      value: "peer",
    });
    expect(right.updated).toBe(1);
    expect(rowOf(id)!.next_attempt_at).toBeNull();
    // MUTATION: a release that ignored the reason would have freed this one too.
    expect(rowOf(other)!.next_attempt_at).not.toBeNull();
  });
});

describe("the floor counts consecutive waits only", () => {
  it("a failure that is not a wait starts the next wait over at the first step", async () => {
    const id = await enqueue(PROFILE_MAIL_OP, KEYS_MAIL);
    const script: Array<() => Error> = [
      () => new ProfileMailRecipientNotPublished("peer-1"),
      () => new ProfileMailRecipientNotPublished("peer-1"),
      () => new Error("something else"),
      () => new ProfileMailRecipientNotPublished("peer-1"),
    ];
    let n = 0;
    await startFlusher(async () => ({}), {
      prepareProfileMail: async () => {
        throw script[n++]();
      },
    });
    const floorSeconds = () =>
      Math.round((Date.parse(rowOf(id)!.next_attempt_at!) - Date.now()) / 10_000) * 10;
    const floors: number[] = [];
    for (let i = 1; i <= script.length; i++) {
      await until(
        () => n >= i && rowOf(id)!.status === "PENDING" && rowOf(id)!.next_attempt_at !== null,
      );
      floors.push(floorSeconds());
      timerElapsed(id);
      flusher!.kick();
    }
    // 10, 30, then the unknown error's own backoff, then the first step again.
    // MUTATION: the count not reset on a non-wait — the last would read 60.
    expect(floors[0]).toBe(10);
    expect(floors[1]).toBe(30);
    expect(floors[3]).toBe(10);
  });
});

describe("an account with no shared conversation", () => {
  it("the roster fetch refusing it becomes a named wait in the seal", async () => {
    const deps = {
      selfUserId: "me",
      selfDeviceId: async () => "me-1",
      keys: { getOwnFresh: async () => ({ root: new Uint8Array(32), epoch: 1, version: 1 }) },
      audienceOf: async () => null,
      pairCode: async () => ({ code: "", seq: 0 }),
      isIncognito: async () => false,
      directCrypto: {
        deviceTarget: async () => {
          throw new NoSharedConversationError("peer");
        },
        sealToDevices: async () => ({ envelopes: new Map(), refused: [], sessions: [] }),
        commitSessions: async () => async () => {},
      },
      db: { runInTransaction: async (fn: (tx: unknown) => unknown) => fn({}) },
      deviceNowMs: () => Date.now(),
    } as never;
    const err = await prepareProfileMail(
      {
        mailId: "m",
        recipientUserId: "me",
        recipientDeviceId: "peer-1",
        intent: { kind: MAIL_KIND_PROFILE_KEYS },
      } as never,
      async () => {},
      deps,
    ).catch(e => e);
    // MUTATION: no catch — it reaches the unknown-error path and spends attempts.
    expect(err).toBeInstanceOf(ProfileMailNoSharedConversation);
    expect(err.reason).toBe(PROFILE_MAIL_NO_SHARED_CONVERSATION);
  });

  it("a sealed row the server answers `no_shared_conversation` waits and is never refused", async () => {
    const id = await enqueue(PROFILE_MAIL_OP, { ...KEYS_MAIL, envelope: "AAAA" });
    await startFlusher(async () => {
      throw rpcErr("AUTH_FORBIDDEN", { reason: "no_shared_conversation" });
    });
    await until(() => rowOf(id)!.next_attempt_at !== null && rowOf(id)!.status === "PENDING");
    const r = rowOf(id)!;
    expect(r).toMatchObject({
      status: "PENDING",
      attempts: 0,
      terminal: 0,
      failed_reason: PROFILE_MAIL_NO_SHARED_CONVERSATION,
    });
    expect(emitted.filter(e => e.topic === "outbox_op_failed")).toHaveLength(0);
    expect(calls(logger.warn, "outbox.failed")).toHaveLength(0);
  });

  it("another AUTH_FORBIDDEN on the same op stays a refusal", async () => {
    const id = await enqueue(PROFILE_MAIL_OP, { ...KEYS_MAIL, envelope: "AAAA" });
    await startFlusher(async () => {
      throw rpcErr("AUTH_FORBIDDEN", { reason: "blocked" });
    });
    await until(() => rowOf(id)!.status === "FAILED");
    expect(rowOf(id)).toMatchObject({ status: "FAILED", terminal: 1 });
  });

  it("the account's own accepted request, once synced, releases the mail waiting for it", async () => {
    const mail = await enqueue(PROFILE_MAIL_OP, { ...KEYS_MAIL, envelope: "AAAA" });
    f.raw
      .prepare(
        `UPDATE outbox SET status='PENDING', next_attempt_at = ?, failed_reason = ? WHERE outbox_id = ?`,
      )
      .run("2999-01-01T00:00:00.000Z", PROFILE_MAIL_NO_SHARED_CONVERSATION, mail);
    const accept = await enqueue("message-request.accept", { conversation_id: "c-1" });
    const invoked: string[] = [];
    await startFlusher(async op => {
      invoked.push(op);
      return { ok: true };
    });
    await until(() => rowOf(accept)!.status === "SYNCED");
    // MUTATION: no release on the synced accept — the mail sits at its floor.
    await until(() => invoked.includes(PROFILE_MAIL_OP));
    expect(invoked).toContain(PROFILE_MAIL_OP);
  });
});

describe("a confirm the server refuses presence for", () => {
  const confirmPayload = {
    mail_id: "mc-1",
    recipient_user_id: "peer",
    recipient_device_id: "peer-1",
    kind: SESSION_CONFIRM_KIND,
    session_id: "s-1",
    envelope: "AAAA",
  };

  it("is moot like the local rule: discarded, said at info, no failure event", async () => {
    const id = await enqueue(PROFILE_MAIL_OP, confirmPayload);
    await startFlusher(async () => {
      throw rpcErr("AUTH_FORBIDDEN", { reason: "presence_not_shared" });
    });
    await until(
      () => rowOf(id) === undefined && calls(logger.info, "outbox.session_confirm_moot").length > 0,
    );
    // MUTATION: the branch removed — the row is refused for good and the user is told.
    expect(rowOf(id)).toBeUndefined();
    expect(calls(logger.info, "outbox.session_confirm_moot")).toHaveLength(1);
    expect(calls(logger.warn, "outbox.failed")).toHaveLength(0);
    expect(emitted.filter(e => e.topic === "outbox_op_failed")).toHaveLength(0);
  });

  it("a confirm answered `no_shared_conversation` is moot too, never a wait", async () => {
    const id = await enqueue(PROFILE_MAIL_OP, confirmPayload);
    await startFlusher(async () => {
      throw rpcErr("AUTH_FORBIDDEN", { reason: "no_shared_conversation" });
    });
    // The row goes before the moot line is written: wait for both, or a loaded run reads the log
    // a moment early.
    await until(
      () => rowOf(id) === undefined && calls(logger.info, "outbox.session_confirm_moot").length > 0,
    );
    // MUTATION: the mapping not limited to profile-mail kinds — the confirm waits.
    expect(rowOf(id)).toBeUndefined();
    expect(calls(logger.info, "outbox.session_confirm_moot")).toHaveLength(1);
  });

  it("a profile mail refused for presence is still a refusal", async () => {
    const id = await enqueue(PROFILE_MAIL_OP, { ...KEYS_MAIL, envelope: "AAAA" });
    await startFlusher(async () => {
      throw rpcErr("AUTH_FORBIDDEN", { reason: "presence_not_shared" });
    });
    await until(() => rowOf(id)?.status === "FAILED");
    expect(rowOf(id)).toMatchObject({ status: "FAILED", terminal: 1 });
  });
});

const handOverRow = (group: string) => ({
  conversation_id: group,
  [HANDOVER_KEY]: { user_ids: ["newcomer"], group_id: group },
});

describe(" a hand-over's wait is named per cause and freed by its own fact", () => {
  it("is an OutboxWait with a plain reason; retryNow is a recheck of 0; unreachable is not one", () => {
    const wait = new ArchiveHandOverWaiting("membership-unknown");
    expect(wait).toBeInstanceOf(OutboxWait);
    expect(waitOf(wait, { op: ARCHIVE_HANDOVER_OP, sentCalls: 0 })).toBe(wait);
    expect(wait.reason).toBe(HANDOVER_WAIT.MEMBERSHIP_UNKNOWN);
    expect(new ArchiveHandOverWaiting("link-pending", true).recheckMs).toBe(0);
  });

  it("a wait takes no attempt in the flusher; `unreachable` spends one", async () => {
    const waiting = await enqueue(ARCHIVE_HANDOVER_OP, handOverRow("g-1"), "h-wait");
    let reason: "membership-unknown" | "unreachable" = "membership-unknown";
    await startFlusher(async () => ({}), {
      prepareArchiveHandOver: async () => ({ kind: "wait", reason }),
    });
    await until(() => rowOf(waiting)!.failed_reason !== null);
    expect(rowOf(waiting)).toMatchObject({
      status: "PENDING",
      attempts: 0,
      failed_reason: "membership-unknown",
    });
    reason = "unreachable";
    timerElapsed(waiting);
    flusher!.kick();
    await until(() => rowOf(waiting)!.attempts === 1);
    // MUTATION: unreachable thrown as the wait — no attempt would be spent.
    expect(rowOf(waiting)!.attempts).toBe(1);
  });

  // Rows are told apart by the conversation they hand a key over for: every one belongs to the
  // group g-1 (the link's), and a release shows by the row being prepared again.
  let prepared: string[] = [];
  beforeEach(() => {
    prepared = [];
  });
  const preparing = (reasonOf: (conversationId: string) => string) => ({
    prepareArchiveHandOver: async (input: { conversationId: string }) => {
      prepared.push(input.conversationId);
      return { kind: "wait", reason: reasonOf(input.conversationId) };
    },
  });
  const enqueueFor = async (conv: string, reason: string, group = "g-1") => {
    const { outbox_id } = await f.db.runInTransaction(tx =>
      outbox.enqueue(tx, {
        op: ARCHIVE_HANDOVER_OP,
        idempotency_key: `h-${conv}`,
        conversation_id: conv,
        payload: {
          conversation_id: conv,
          [HANDOVER_KEY]: { user_ids: ["newcomer"], group_id: group },
        },
      }),
    );
    await outbox.deferRetry(outbox_id, "2999-01-01T00:00:00.000Z", reason);
    return outbox_id;
  };
  const REASON_OF: Record<string, string> = {
    membership: HANDOVER_WAIT.MEMBERSHIP_UNKNOWN,
    chain: HANDOVER_WAIT.CHAIN_UNVERIFIED,
    link: HANDOVER_WAIT.LINK_PENDING,
    key: HANDOVER_WAIT.NO_KEY_HELD,
    roster: HANDOVER_WAIT.ROSTER_BEHIND,
  };

  it("the link landing frees a newcomer waiting for the membership, the chain or the link — not the rest", async () => {
    for (const conv of Object.keys(REASON_OF)) await enqueueFor(conv, REASON_OF[conv]);
    const link = await enqueue(
      "group-state.publish",
      { seq: 2, link_blob: "b", author_sig: "s" },
      "l-1",
    );
    f.raw.prepare(`UPDATE outbox SET conversation_id = 'g-1' WHERE outbox_id = ?`).run(link);
    await startFlusher(
      async () => ({ ok: true }),
      preparing(c => REASON_OF[c]),
    );
    await until(() => rowOf(link)!.status === "SYNCED");
    await until(() => prepared.length >= 3);
    await sleep(40);
    // MUTATION: only `link-pending` named for the link — the newcomer waiting for the
    // membership waits out its floor (the regression).
    expect([...prepared].sort()).toEqual(["chain", "link", "membership"]);
  });

  it("the key arriving frees the hand-overs waiting for it, once for a burst", async () => {
    await enqueueFor("key", HANDOVER_WAIT.NO_KEY_HELD);
    await enqueueFor("link", HANDOVER_WAIT.LINK_PENDING);
    await enqueueFor("key-elsewhere", HANDOVER_WAIT.NO_KEY_HELD);
    await startFlusher(
      async () => ({}),
      preparing(c => (c === "link" ? "link-pending" : "no-key-held")),
    );
    const release = jest.spyOn(outbox, "releaseWaiting");
    for (let i = 0; i < 5; i++) {
      flusher!.releaseOnNextPass({
        reason: HANDOVER_RELEASED_BY.keyArrived,
        op: ARCHIVE_HANDOVER_OP,
        conversationId: "key",
      });
    }
    await until(() => prepared.includes("key"));
    await sleep(40);
    // MUTATION: the key naming another cause — this row would not be freed.
    expect(prepared).toEqual(["key"]);
    // A burst of one event is ONE release (the pass takes the keyed request once).
    expect(release).toHaveBeenCalledTimes(1);
  });
});

describe(" no row polls for ever", () => {
  const oldRow = async (op: string, payload: Record<string, unknown>) => {
    const id = await enqueue(op, payload);
    const old = new Date(Date.now() - SYNCED_RETENTION_MS - 60_000).toISOString();
    f.raw.prepare(`UPDATE outbox SET enqueued_at = ? WHERE outbox_id = ?`).run(old, id);
    return id;
  };

  it("a growing wait older than the events horizon is PARKED, not refused, and a boot revives it", async () => {
    const id = await oldRow(PROFILE_MAIL_OP, KEYS_MAIL);
    await startFlusher(async () => ({}), {
      prepareProfileMail: async () => {
        throw new ProfileMailRecipientNotPublished("peer-1");
      },
    });
    // The row is parked, then the failure is said: wait for both, never for the first alone.
    await until(
      () => rowOf(id)!.status === "FAILED" && emitted.some(e => e.topic === "outbox_op_failed"),
    );
    // MUTATION: the age check removed — it would sit PENDING for ever.
    expect(rowOf(id)).toMatchObject({ status: "FAILED", terminal: 0 });
    expect(rowOf(id)!.failed_reason).toBe(`WAIT_EXPIRED: ${PROFILE_MAIL_RECIPIENT_NOT_PUBLISHED}`);
    expect(emitted.filter(e => e.topic === "outbox_op_failed")).toHaveLength(1);
    expect(emitted.find(e => e.topic === "outbox_op_failed")!.payload).toMatchObject({
      exhausted: true,
    });
    await flusher!.stop();
    flusher = null;
    await outbox.rehydrateInflightOnBoot();
    expect(rowOf(id)!.status).toBe("PENDING");
  });

  it("a wait that is not growing (the connection) is never parked by age", async () => {
    const id = await oldRow("reaction.add", { x: 1, message_id: "m-1", conversation_id: "c-1" });
    await startFlusher(async () => {
      throw new RequestNeverSentError("x not sent", true, "offline");
    });
    await until(() => rowOf(id)!.failed_reason === REQUEST_NOT_SENT_REASON);
    expect(rowOf(id)).toMatchObject({ status: "PENDING", attempts: 0 });
  });
});

describe(" waits are counted per reason", () => {
  it("a wait for another cause starts at the first step, not at the last one's", async () => {
    const id = await enqueue(PROFILE_MAIL_OP, KEYS_MAIL);
    const script: Array<() => Error> = [
      () => new ProfileMailRecipientNotPublished("peer-1"),
      () => new ProfileMailRecipientNotPublished("peer-1"),
      // Another growing wait from the first step (a wait for a shared conversation names a
      // long floor of its own).
      () => new ProfileSignerNotPublishedError("peer", "peer-1", "x"),
    ];
    let n = 0;
    await startFlusher(async () => ({}), {
      prepareProfileMail: async () => {
        throw script[n++]();
      },
    });
    const floors: number[] = [];
    for (let i = 1; i <= script.length; i++) {
      await until(
        () => n >= i && rowOf(id)!.status === "PENDING" && rowOf(id)!.next_attempt_at !== null,
      );
      floors.push(Math.round((Date.parse(rowOf(id)!.next_attempt_at!) - Date.now()) / 10_000) * 10);
      timerElapsed(id);
      flusher!.kick();
    }
    // MUTATION: a count per row — the third would read 60.
    expect(floors).toEqual([10, 30, 10]);
  });
});

describe("a prekey budget refusal waits the time the server names", () => {
  it("the wait is the refusal's retry_after, under its own reason", () => {
    const wait = waitOf(
      new RpcError({
        code: "RATE_LIMITED",
        message: "r",
        retryable: true,
        details: { reason: "prekey_target_budget", retry_after: 90 },
      }),
      { op: "message.create", sentCalls: 0 },
    );
    // MUTATION: an ordinary failure — the outbox spends its attempts inside the
    // hour and parks the message until the next boot.
    expect(wait).toMatchObject({ reason: "prekey_target_budget", recheckMs: 90_000 });
  });
});

describe(" uploads wait through the same rule", () => {
  it("an upload waiting for the connection or for the session is a wait, with the reasons they had", () => {
    const conn = waitOf(new UploadWaitingForConnection(), {
      op: "attachment.upload",
      sentCalls: 0,
    });
    const session = waitOf(new UploadWaitingForSession(), {
      op: "attachment.upload",
      sentCalls: 0,
    });
    expect(conn).toMatchObject({ reason: REQUEST_NOT_SENT_REASON, recheckMs: 30_000 });
    expect(session).toMatchObject({ reason: "SESSION_MISMATCH", recheckMs: 30_000 });
  });
});

describe(" a profile signer is released by its facts", () => {
  it("is freed by the reason, for the account's own rows, and not another cause", async () => {
    const a = await enqueue("profile.publish", { user_id: "me" }, "pp-1");
    const b = await enqueue("profile.publish", { user_id: "me" }, "pp-2");
    await outbox.deferRetry(a, "2999-01-01T00:00:00.000Z", PROFILE_SIGNER_NOT_PUBLISHED);
    await outbox.deferRetry(b, "2999-01-01T00:00:00.000Z", "DEVICE_PENDING");
    const out = await outbox.releaseWaiting({
      reason: PROFILE_SIGNER_NOT_PUBLISHED,
      payloadPath: "$.user_id",
      value: "me",
    });
    expect(out.updated).toBe(1);
    expect(rowOf(a)!.next_attempt_at).toBeNull();
    expect(rowOf(b)!.next_attempt_at).not.toBeNull();
  });
});

describe(" a row's waits are forgotten when it ends", () => {
  const held = () => (flusher as unknown as { waitsOfRow: Map<string, unknown> }).waitsOfRow;
  /**
   * The row waits once, then `final` answers. Waited for by facts, never by a clock: the wait
   * is held once the flusher says the row waits (`outbox_waiting:<op>`, emitted after the row
   * holds it), and a test of a moot row waits for the row's close (`outbox.profile_mail_moot`).
   * A wall-clock bound ran out under the full suite's load.
   */
  const waitThen = async (final: () => unknown) => {
    const id = await enqueue(PROFILE_MAIL_OP, KEYS_MAIL);
    let n = 0;
    let waited!: () => void;
    const waiting = new Promise<void>(r => (waited = r));
    const made = makeDeps(makeOutbox([]), async () => ({}));
    await startFlusher(async () => ({}), {
      prepareProfileMail: async () => {
        n++;
        if (n === 1) throw new ProfileMailRecipientNotPublished("peer-1");
        return final();
      },
      emitter: {
        ...made.deps.emitter,
        emit: (topic: string, payload?: unknown) => {
          made.deps.emitter.emit(topic, payload);
          if (topic === `outbox_waiting:${PROFILE_MAIL_OP}`) waited();
        },
      },
    });
    await waiting;
    expect(held().has(id)).toBe(true);
    timerElapsed(id);
    flusher!.kick();
    return id;
  };

  it("moot (discarded)", async () => {
    let closed!: () => void;
    const moot = new Promise<void>(r => (closed = r));
    jest.spyOn(logger, "info").mockImplementation((event: string) => {
      if (event === "outbox.profile_mail_moot") closed();
    });
    const id = await waitThen(() => ({ kind: "moot", reason: "device-gone" }));
    await moot;
    expect(rowOf(id)).toBeUndefined();
    // MUTATION: no forgetting on a discard — the entry stays for the life of the flusher.
    expect(held().has(id)).toBe(false);
  });

  it("refused for good", async () => {
    const id = await waitThen(() => ({
      kind: "sealed",
      wire: {
        mail_id: "mail-1",
        recipient_user_id: "peer",
        recipient_device_id: "peer-1",
        kind: MAIL_KIND_PROFILE_KEYS,
        envelope: "AAAA",
      },
    }));
    flusher!.kick();
    const rpcFails = (flusher as unknown as { deps: { rpc: { invoke: unknown } } }).deps.rpc;
    rpcFails.invoke = async () => {
      throw rpcErr("VALIDATION_FAILED");
    };
    await until(() => rowOf(id)!.status === "FAILED");
    // The wait is forgotten after the row's commit: wait for that fact too (see `parked by age`).
    await until(() => !held().has(id));
    expect(held().has(id)).toBe(false);
  });

  it("synced", async () => {
    const id = await waitThen(() => ({
      kind: "sealed",
      wire: {
        mail_id: "mail-1",
        recipient_user_id: "peer",
        recipient_device_id: "peer-1",
        kind: MAIL_KIND_PROFILE_KEYS,
        envelope: "AAAA",
      },
    }));
    await until(() => rowOf(id)!.status === "SYNCED");
    // The wait is forgotten after the row's commit: wait for that fact too (see `parked by age`).
    await until(() => !held().has(id));
    expect(held().has(id)).toBe(false);
  });

  it("parked by age", async () => {
    const id = await enqueue(PROFILE_MAIL_OP, KEYS_MAIL);
    await startFlusher(async () => ({}), {
      prepareProfileMail: async () => {
        throw new ProfileMailRecipientNotPublished("peer-1");
      },
    });
    // The wait is held before the row's deferral commits, and `outbox_waiting` is said after
    // it: wait for that. Moved on at the hold, the deferral landed over the edit below, the row
    // was not due again for ten seconds, and the test ran past its timeout under load.
    await until(() => emitted.some(e => e.topic === `outbox_waiting:${PROFILE_MAIL_OP}`));
    expect(held().has(id)).toBe(true);
    f.raw
      .prepare(`UPDATE outbox SET enqueued_at = ?, next_attempt_at = NULL WHERE outbox_id = ?`)
      .run(new Date(Date.now() - SYNCED_RETENTION_MS - 60_000).toISOString(), id);
    flusher!.kick();
    await until(() => rowOf(id)!.status === "FAILED");
    // The wait is forgotten after the row's commit: wait for that fact, not for the status
    // alone (under load the check ran between the two and failed). A wait that is never
    // forgotten still fails here, when the bound runs out.
    await until(() => !held().has(id));
    expect(held().has(id)).toBe(false);
  });
});

// Seen in CI: a release and the attempt it freed in the same millisecond read as
// "landed while it ran" with clock times, and every freed hand-over was prepared
// twice. The order of those facts is a counter, compared strictly.
describe("a fact an attempt in flight missed is ordered by a counter, never a clock", () => {
  const src = require("fs").readFileSync(
    require("path").join(__dirname, "..", "..", "src/infrastructure/sync/OutboxFlusher.ts"),
    "utf8",
  ) as string;

  it("the link landing and the key collected take the next fact number", () => {
    expect(src).toContain("this.linkLandedAt.set(row.conversation_id, ++this.factSeq);");
    expect(src).toContain("this.archiveKeysCollectedAt.set(conversationId, ++this.factSeq);");
    expect(src).not.toMatch(/(linkLandedAt|archiveKeysCollectedAt)\.set\([^)]*Date\.now\(\)/);
  });

  it("an attempt counts a fact as missed only when it is later than its start", () => {
    expect(src.match(/const startedAt = this\.factSeq;/g)).toHaveLength(2);
    expect(src).not.toMatch(/landed >= startedAt/);
    expect(src.match(/landed > startedAt/g)).toHaveLength(2);
  });
});

describe("a full mailbox is a wait", () => {
  const SEALED_GRANT = (epoch = 9) => ({
    ...mailPayload({
      mailId: "grant-1",
      recipientUserId: "peer",
      recipientDeviceId: "peer-1",
      intent: {
        kind: MAIL_KIND_PROFILE_GRANT,
        epoch,
        tier: 1,
        recordedAt: "2026-11-05T10:00:00.000Z",
      },
    }),
    envelope: "AgkJ",
  });
  const fullMailbox = () =>
    new RpcError({
      code: "RATE_LIMITED",
      message: "recipient_mailbox_full",
      retryable: true,
      details: { reason: RECIPIENT_MAILBOX_FULL },
    });

  it("classifies only the server's named bound on device mail, never the gateway's own rate limit", () => {
    const ctx = { op: PROFILE_MAIL_OP, sentCalls: 1, mailKind: MAIL_KIND_PROFILE_GRANT };
    const wait = waitOf(fullMailbox(), ctx);
    expect(wait).toBeInstanceOf(OutboxWait);
    expect(wait).toMatchObject({ reason: RECIPIENT_MAILBOX_FULL, growing: true });
    // MUTATION: any RATE_LIMITED on device mail waits — the gateway's limit is read as a full mailbox.
    expect(
      waitOf(new RpcError({ code: "RATE_LIMITED", message: "r", retryable: true }), ctx),
    ).toBeNull();
  });

  it("holds the row with no attempt, never parks it and never says outbox.failed, however often it is refused", async () => {
    const id = await enqueue(PROFILE_MAIL_OP, SEALED_GRANT());
    let n = 0;
    await startFlusher(async () => {
      n++;
      throw fullMailbox();
    });
    for (let i = 1; i <= 10; i++) {
      await until(
        () => n >= i && rowOf(id)!.status === "PENDING" && rowOf(id)!.next_attempt_at !== null,
      );
      timerElapsed(id);
      flusher!.kick();
    }
    const r = rowOf(id)!;
    // MUTATION: RATE_LIMITED left a failure — attempts spent, parked after 8, outbox.failed each time.
    expect(r.attempts).toBe(0);
    expect(r.status).not.toBe("FAILED");
    expect(r.terminal).toBe(0);
    expect(r.failed_reason).toBe(RECIPIENT_MAILBOX_FULL);
    expect(calls(logger.warn, "outbox.failed")).toHaveLength(0);
    expect(calls(logger.info, "outbox.waiting")).toHaveLength(1);
  });

  it("is not released by a reconnect, which says nothing of the recipient's mailbox", async () => {
    const full = await enqueue(PROFILE_MAIL_OP, SEALED_GRANT());
    const offline = await enqueue(PROFILE_MAIL_OP, {
      ...SEALED_GRANT(),
      recipient_device_id: "peer-2",
    });
    await outbox.deferRetry(full, "2999-01-01T00:00:00.000Z", RECIPIENT_MAILBOX_FULL);
    await outbox.deferRetry(offline, "2999-01-01T00:00:00.000Z", REQUEST_NOT_SENT_REASON);
    await outbox.clearBackoffForCurrentUser();
    // MUTATION: the exemption removed — every return to the app sends each such mail again.
    expect(rowOf(full)!.next_attempt_at).toBe("2999-01-01T00:00:00.000Z");
    expect(rowOf(offline)!.next_attempt_at).toBeNull();
  });

  it("closes a sealed grant for an epoch a rotation replaced as moot, sending nothing", async () => {
    await enqueue(PROFILE_MAIL_OP, SEALED_GRANT(8));
    const forgotten: unknown[] = [];
    const sent: string[] = [];
    await startFlusher(
      async op => {
        sent.push(op);
        return {};
      },
      {
        mootOfSealedProfileMail: async () => "epoch-superseded",
        forgetProfileGrant: async (request: unknown) => void forgotten.push(request),
      },
    );
    await until(() => calls(logger.info, "outbox.profile_mail_moot").length > 0);
    // MUTATION: a sealed row skips the moot check — the old epoch's grant takes a slot and is sent.
    expect(sent).toEqual([]);
    expect(forgotten).toHaveLength(1);
    expect(calls(logger.warn, "outbox.failed")).toHaveLength(0);
    expect(calls(logger.info, "outbox.profile_mail_moot")).toHaveLength(1);
    expect(calls(logger.info, "outbox.profile_mail_moot")[0][1]).toMatchObject({
      kind: MAIL_KIND_PROFILE_GRANT,
      reason: "epoch-superseded",
    });
  });

  it("sends a sealed grant whose epoch still stands, exactly as sealed", async () => {
    const id = await enqueue(PROFILE_MAIL_OP, SEALED_GRANT(9));
    const sent: Array<Record<string, unknown>> = [];
    await startFlusher(
      async (_op, payload?: unknown) => {
        sent.push(payload as Record<string, unknown>);
        return {};
      },
      { mootOfSealedProfileMail: async () => null },
    );
    await until(() => rowOf(id)!.status === "SYNCED");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ mail_id: "grant-1", kind: "profile.grant", envelope: "AgkJ" });
  });
});

describe("mootOfSealedProfileMail", () => {
  const grant = (epoch: number): ProfileMailRequest => ({
    mailId: "g",
    recipientUserId: "peer",
    recipientDeviceId: "peer-1",
    intent: {
      kind: MAIL_KIND_PROFILE_GRANT,
      epoch,
      tier: 1 as const,
      recordedAt: "2026-11-05T10:00:00.000Z",
    },
  });
  const RECORDED = "2026-11-05T10:00:00.000Z";
  const keys = (epoch: number | null, recordedAt: string | null) => ({
    getOwnFresh: async () =>
      epoch === null ? null : { root: new Uint8Array(32), epoch, version: 1 },
    grantedOutAt: async () => recordedAt,
  });
  const entry = (tier: 1 | 2) => ({
    userId: "peer",
    tier,
    acceptedDirect: false,
    askedByOwner: true,
    coMember: false,
    blocked: false,
  });
  const deps = (
    epoch: number | null,
    over: { tier?: 1 | 2 | null; recordedAt?: string | null } = {},
  ) => ({
    selfUserId: "me",
    keys: keys(epoch, over.recordedAt === undefined ? RECORDED : over.recordedAt) as never,
    audienceOf: async () => (over.tier === null ? null : entry(over.tier ?? 1)),
  });

  it("is moot when the owner's current epoch is not the epoch granted", async () => {
    expect(await mootOfSealedProfileMail(grant(8), deps(9))).toBe("epoch-superseded");
    // MUTATION: the comparison dropped — every sealed grant is closed, none is ever delivered.
    expect(await mootOfSealedProfileMail(grant(9), deps(9))).toBeNull();
    // No root here is no statement about the epoch: the bytes are sealed already.
    expect(await mootOfSealedProfileMail(grant(9), deps(null))).toBeNull();
  });

  it("is moot when the recipient no longer needs it: out of the audience, another tier, its record replaced", async () => {
    // The join request it was made for ended: the admin is in nobody's audience any more.
    // MUTATION: the epoch alone — a grant for a request that ended is tried for ever.
    expect(await mootOfSealedProfileMail(grant(9), deps(9, { tier: null }))).toBe(
      "not-in-audience",
    );
    expect(await mootOfSealedProfileMail(grant(9), deps(9, { tier: 2 }))).toBe("audience-changed");
    // A newer grant to the same device (a new request, a want answered again) says it instead.
    expect(
      await mootOfSealedProfileMail(grant(9), deps(9, { recordedAt: "2026-11-06T10:00:00.000Z" })),
    ).toBe("grant-superseded");
    expect(await mootOfSealedProfileMail(grant(9), deps(9, { recordedAt: null }))).toBe(
      "grant-superseded",
    );
  });

  it("asks nothing of any other kind", async () => {
    const wants = {
      mailId: "w",
      recipientUserId: "peer",
      recipientDeviceId: "peer-1",
      intent: { kind: "profile.keys" as const },
    };
    expect(await mootOfSealedProfileMail(wants, deps(99, { tier: null }))).toBeNull();
  });
});

describe("a RATE_LIMITED that names when to come back is waited out", () => {
  const PAIR_CODE = { user_id: "me", invite_code: "ABCD2345", pair_code_attempt: 1 };

  it("the wait is the retry_after, under the refusal's reason, or RATE_LIMITED when it names none", () => {
    const ctx = { op: "user-settings.rotate-stealth-code", sentCalls: 1 };
    expect(
      waitOf(budgetRefusal({ reason: "pair_code_budget", retry_after: 1800 }), ctx),
    ).toMatchObject({ reason: "pair_code_budget", recheckMs: 1_800_000, growing: false });
    expect(waitOf(budgetRefusal({ retry_after: 7 }), ctx)).toMatchObject({
      reason: "RATE_LIMITED",
      recheckMs: 7_000,
    });
  });

  it("holds a pair code PENDING with no attempt through 20 refusals, never parked, and sends it once the wait has passed", async () => {
    const id = await enqueue("user-settings.rotate-stealth-code", PAIR_CODE);
    let n = 0;
    let refusing = true;
    await startFlusher(async () => {
      n++;
      if (refusing) throw budgetRefusal({ reason: "pair_code_budget", retry_after: 1800 });
      return { ok: true };
    });
    for (let i = 1; i <= 20; i++) {
      await until(
        () => n >= i && rowOf(id)!.status === "PENDING" && rowOf(id)!.next_attempt_at !== null,
      );
      const r = rowOf(id)!;
      // The server's half hour, not the outbox's backoff.
      expect(Date.parse(r.next_attempt_at!) - Date.now()).toBeGreaterThan(1_790_000);
      timerElapsed(id);
      flusher!.kick();
    }
    await until(() => n >= 21 && rowOf(id)!.next_attempt_at !== null);
    const r = rowOf(id)!;
    // MUTATION: the reason list again (prekey only) — attempts spent, parked after 8.
    expect(r).toMatchObject({
      status: "PENDING",
      attempts: 0,
      terminal: 0,
      failed_reason: "pair_code_budget",
    });
    expect(calls(logger.warn, "outbox.failed")).toHaveLength(0);
    // Said to the screen that shows when the code becomes active.
    expect(emitted.some(e => e.topic === "outbox_waiting:user-settings.rotate-stealth-code")).toBe(
      true,
    );

    // The wait passes: the row goes and lands.
    refusing = false;
    timerElapsed(id);
    flusher!.kick();
    await until(() => rowOf(id)!.status === "SYNCED");
    expect(rowOf(id)!.status).toBe("SYNCED");
  });
});

describe("a server-named wait past a day parks by name, it is never waited", () => {
  const PAIR_CODE = { user_id: "me", invite_code: "ABCD2345", pair_code_attempt: 1 };
  const ctx = { op: "user-settings.rotate-stealth-code", sentCalls: 1 };

  it("at the bound a wait; one second past it no wait, and named over the bound", () => {
    const at = budgetRefusal({
      reason: "pair_code_budget",
      retry_after: SERVER_NAMED_WAIT_BOUND_S,
    });
    expect(waitOf(at, ctx)).toMatchObject({ recheckMs: SERVER_NAMED_WAIT_BOUND_S * 1_000 });
    expect(serverWaitOverBound(at)).toBeNull();
    // A wrong unit: milliseconds where the server means seconds.
    const past = budgetRefusal({ reason: "pair_code_budget", retry_after: 1_800_000 });
    // MUTATION: the bound dropped — the row waits 20 days, its order key's writes behind it.
    expect(waitOf(past, ctx)).toBeNull();
    expect(serverWaitOverBound(past)).toMatchObject({
      reason: "pair_code_budget",
      seconds: 1_800_000,
    });
  });

  it("the row is PARKED under RETRY_AFTER_OVER_BOUND, said as an error, and boot sends it again", async () => {
    jest.spyOn(logger, "error").mockImplementation(() => {});
    const id = await enqueue("user-settings.rotate-stealth-code", PAIR_CODE);
    await startFlusher(async () => {
      throw budgetRefusal({ reason: "pair_code_budget", retry_after: 1_800_000 });
    });
    await until(() => rowOf(id)!.status === "FAILED");
    // MUTATION: the over-bound refusal treated as a plain failure — retried on the backoff,
    // attempt by attempt, with nothing said of the number the server named.
    expect(rowOf(id)).toMatchObject({
      status: "FAILED",
      terminal: 0,
      failed_reason: `${RETRY_AFTER_OVER_BOUND}: pair_code_budget 1800000s`,
    });
    expect(calls(logger.error, "outbox.wait_over_bound")).toHaveLength(1);
    expect(calls(logger.warn, "outbox.failed")).toHaveLength(0);
    await flusher!.stop();
    flusher = null;
    expect(await outbox.rehydrateInflightOnBoot()).toMatchObject({ rehydrated: 1 });
    expect(rowOf(id)!.status).toBe("PENDING");
  });
});

describe("a group-state rebase that meets the lock", () => {
  it("holds the row HISTORY_LOCKED, the unlock sends it, and nothing is compensated", async () => {
    const id = await enqueue("group-state.publish", {
      conversation_id: "g-1",
      seq: 3,
      link_blob: "b",
      author_sig: "s",
    });
    let unlocked = false;
    const rebases: string[] = [];
    const sends: string[] = [];
    await startFlusher(
      async op => {
        sends.push(op);
        throw rpcErr("CONFLICT");
      },
      {
        rebaseGroupStateLink: async () => {
          rebases.push(unlocked ? "unlocked" : "locked");
          return unlocked ? { kind: "rebased", seq: 4 } : { kind: "locked" };
        },
      },
    );
    await until(() => rowOf(id)!.failed_reason === HISTORY_LOCKED_REASON);
    // MUTATION: `locked` treated as `cannot` — the row refused, its compensation run.
    expect(rowOf(id)).toMatchObject({
      status: "PENDING",
      attempts: 0,
      terminal: 0,
      failed_reason: HISTORY_LOCKED_REASON,
    });
    expect(emitted.filter(e => e.topic === "outbox_op_failed")).toHaveLength(0);
    expect(rebases).toEqual(["locked"]);

    // The unlock releases it (`HISTORY_UNLOCKED` → `releaseOnNextPass`): sent again, refused
    // for the lost link again, and the rebase signs the change on the head that won.
    unlocked = true;
    flusher!.releaseOnNextPass({ reason: HISTORY_LOCKED_REASON });
    await until(() => rowOf(id)!.status === "FAILED");
    expect(sends).toEqual(["group-state.publish", "group-state.publish"]);
    expect(rebases).toEqual(["locked", "unlocked"]);
  });
});
