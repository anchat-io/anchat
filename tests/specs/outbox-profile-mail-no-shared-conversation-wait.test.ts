/**
 * Profile mail waiting for a shared conversation is asked about again only when a fact can
 * have changed the answer.
 *
 * The server refuses a profile mail to an account this one shares no conversation with
 * (`no_shared_conversation`), and only a fact changes that: a participant row written in a
 * conversation the recipient is in, a request accepted or a join request taken. Such rows were
 * rechecked at the short growing steps and released by every reconnect and every participant
 * write anywhere: a phone holding many of them kept sending each to be refused again, ahead of
 * the work that could go. Now such a row waits at the long floor
 * from its first wait, a reconnect leaves it, a participant write releases only rows to that
 * conversation's people, and a row nothing released for as long as a wait is kept ends as moot
 * instead of being revived and refused again at every start.
 *
 * The REAL flusher and the REAL repository over SQLite; only the transport is scripted.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { makeDeps, makeOutbox } from "../helpers/outbox";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { OutboxFlusher, SYNCED_RETENTION_MS } from "@/infrastructure/sync/OutboxFlusher";
import { logger } from "@/infrastructure/logger";
import { MAIL_KIND_PROFILE_CHANGED, MAIL_KIND_PROFILE_GRANT } from "@/data/crypto/v2/profileGrant";
import { PROFILE_TIER_CARD } from "@/data/crypto/v2/profileKeys";
import {
  PROFILE_MAIL_NO_SHARED_CONVERSATION,
  PROFILE_MAIL_OP,
  mailPayload,
  mootOfSealedProfileMail,
} from "@/infrastructure/profile/profileMail";
import type { AudienceEntry } from "@/infrastructure/profile/profileAudience";
import {
  JOIN_ADMINS_CHANGED,
  ProfileKeyRepository,
} from "@/data/repositories/ProfileKeyRepository";
import { fakeSealer } from "../helpers/profileFixture";
import { GROWING_WAIT_STEPS_MS, RpcError } from "@/infrastructure/sync/types";

let f: LocalDbFixture;
let outbox: OutboxRepository;
let flusher: OutboxFlusher | null = null;
let invoked: string[];
let forgotten: string[];
beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => undefined);
});
beforeEach(async () => {
  f = await makeLocalDb();
  outbox = new OutboxRepository(f.db as never, "me");
  invoked = [];
  forgotten = [];
  duringSend = null;
  joinMayGo = Promise.resolve();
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

async function until(check: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) await new Promise(r => setTimeout(r, 5));
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

const rowOf = (id: string) =>
  f.raw
    .prepare(`SELECT status, next_attempt_at, failed_reason FROM outbox WHERE outbox_id = ?`)
    .get(id) as
    { status: string; next_attempt_at: string | null; failed_reason: string | null } | undefined;

const grantTo = (recipient: string) => ({
  ...mailPayload({
    mailId: `grant-${recipient}`,
    recipientUserId: recipient,
    recipientDeviceId: `${recipient}-phone`,
    intent: {
      kind: MAIL_KIND_PROFILE_GRANT,
      epoch: 1,
      tier: 2,
      recordedAt: "2026-12-07T10:00:00.000Z",
    },
  }),
  envelope: "AAAA",
});

async function enqueue(payload: Record<string, unknown>, enqueuedAt?: string): Promise<string> {
  const { outbox_id } = await f.db.runInTransaction(tx =>
    outbox.enqueue(tx, {
      op: PROFILE_MAIL_OP,
      idempotency_key: `k-${Math.random()}`,
      payload,
    }),
  );
  if (enqueuedAt) {
    f.raw
      .prepare(`UPDATE outbox SET enqueued_at = ? WHERE outbox_id = ?`)
      .run(enqueuedAt, outbox_id);
  }
  return outbox_id;
}

/** A row already waiting, its floor far off: only a release makes it due. */
function waiting(id: string, reason = PROFILE_MAIL_NO_SHARED_CONVERSATION): void {
  f.raw
    .prepare(
      `UPDATE outbox SET status = 'PENDING', next_attempt_at = ?, failed_reason = ? WHERE outbox_id = ?`,
    )
    .run("2999-01-01T00:00:00.000Z", reason, id);
}

function participant(conversationId: string, userId: string): void {
  f.raw
    .prepare(
      `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, acceptance_status, joined_at, left_at)
       VALUES (?, ?, ?, 'MEMBER', 'PENDING', 't', NULL)`,
    )
    .run(`${conversationId}:${userId}`, conversationId, userId);
}

const refused = () =>
  new RpcError({
    code: "AUTH_FORBIDDEN" as never,
    message: "AUTH_FORBIDDEN",
    retryable: false,
    details: { reason: "no_shared_conversation" },
  });

/** Called inside each send, before the refusal: what happens while the attempt is in flight. */
let duringSend: (() => void | Promise<void>) | null = null;
/** A `join-request.create` is answered once this resolves. */
let joinMayGo: Promise<void> = Promise.resolve();

async function startFlusher(): Promise<OutboxFlusher> {
  const { deps } = makeDeps(makeOutbox([]), async () => ({}));
  const made = OutboxFlusher.create(
    {
      ...deps,
      outbox,
      db: f.db,
      forgetProfileGrant: async (request: { recipientUserId: string }) => {
        forgotten.push(request.recipientUserId);
      },
      profileMailRefused: async () => {},
      rpc: {
        invoke: async (op: string, payload: { recipient_user_id?: string }) => {
          if (op === "join-request.create") {
            await joinMayGo;
            return { admin_user_ids: ["group-admin"] };
          }
          invoked.push(`${op}:${payload.recipient_user_id ?? ""}`);
          const during = duringSend;
          duringSend = null;
          await during?.();
          throw refused();
        },
        subscribe: () => () => {},
        onStateChange: () => () => {},
        getConnectionState: () => "connected",
      },
    } as never,
    { maxAttempts: 8, kickDebounceMs: 1 },
  );
  flusher = made;
  await made.start();
  return made;
}

describe("a profile mail refused for want of a shared conversation", () => {
  it("waits at the long floor from its first wait, and passes in between do not send it", async () => {
    const id = await enqueue(grantTo("rita"));
    const sync = await startFlusher();
    await until(() => rowOf(id)?.failed_reason === PROFILE_MAIL_NO_SHARED_CONVERSATION);
    const floor = Date.parse(rowOf(id)!.next_attempt_at!) - Date.now();
    // MUTATION: the first growing step — due again in ten seconds, refused again.
    expect(floor).toBeGreaterThan(GROWING_WAIT_STEPS_MS[GROWING_WAIT_STEPS_MS.length - 1] - 5_000);
    for (let i = 0; i < 5; i++) {
      sync.kick();
      await sleep(10);
    }
    expect(invoked).toEqual([`${PROFILE_MAIL_OP}:rita`]);
  });

  it("a reconnect leaves it waiting; a row waiting for the connection is released", async () => {
    const mail = await enqueue(grantTo("rita"));
    waiting(mail);
    const other = await enqueue(grantTo("sam"));
    waiting(other, "NOT_SENT");
    // MUTATION: released too — each reconnect sends every such row to be refused again.
    await outbox.clearBackoffForCurrentUser();
    expect(rowOf(mail)?.next_attempt_at).toBe("2999-01-01T00:00:00.000Z");
    expect(rowOf(other)?.next_attempt_at).toBeNull();
  });

  it("a participant write releases only the rows to that conversation's people", async () => {
    const toRita = await enqueue(grantTo("rita"));
    const toSam = await enqueue(grantTo("sam"));
    waiting(toRita);
    waiting(toSam);
    // Rita's join request lands in the group: her row is written there; Sam is in no such group.
    participant("pub", "rita");
    const sync = await startFlusher();
    // MUTATION: released by the reason alone — Sam's mail is sent to be refused again.
    sync.releaseOnNextPass({
      reason: PROFILE_MAIL_NO_SHARED_CONVERSATION,
      op: PROFILE_MAIL_OP,
      payloadPath: "$.recipient_user_id",
      participantOf: "pub",
    });
    await until(() => invoked.length > 0);
    await sleep(30);
    expect(invoked).toEqual([`${PROFILE_MAIL_OP}:rita`]);
    expect(rowOf(toSam)?.next_attempt_at).toBe("2999-01-01T00:00:00.000Z");
  });

  it("a release while its attempt is in flight makes it due at once, not at the long floor", async () => {
    const id = await enqueue(grantTo("rita"));
    const { outbox_id: join } = await f.db.runInTransaction(tx =>
      outbox.enqueue(tx, {
        op: "join-request.create",
        idempotency_key: "k-join",
        conversation_id: "pub",
        payload: {
          conversation_id: "pub",
          user_id: "me",
          participant_id: "p-1",
          requested_at: "2026-12-07T10:00:00.000Z",
        },
      }),
    );
    // The join request lands (in its own lane) while the grant is on the wire: the release
    // its landing makes finds no waiting row, and the server's refusal was made before it.
    let letJoinGo!: () => void;
    joinMayGo = new Promise(resolve => (letJoinGo = resolve));
    duringSend = async () => {
      letJoinGo();
      await until(() => rowOf(join)?.status === "SYNCED");
      await sleep(10);
    };
    await startFlusher();
    // MUTATION: the release not stamped — the second try waits five minutes.
    await until(() => invoked.length >= 2);
    expect(invoked).toEqual([`${PROFILE_MAIL_OP}:rita`, `${PROFILE_MAIL_OP}:rita`]);
    // Refused again with nothing released meanwhile: now it waits at the long floor. Waited for
    // as that floor: the first refusal already left a due time (now), so a wait for any due time
    // passed before the second refusal was written.
    const floorMs = () => {
      const at = rowOf(id)?.next_attempt_at;
      return at ? Date.parse(at) - Date.now() : 0;
    };
    await until(() => floorMs() > 60_000);
    await sleep(30);
    expect(invoked).toHaveLength(2);
    expect(Date.parse(rowOf(id)!.next_attempt_at!) - Date.now()).toBeGreaterThan(60_000);
  });

  it("a requester's waiting grant to a join admin is released by that request's facts", async () => {
    // A sibling device of the requester: the admins the server named are kept, the requester
    // holds no participant row of them.
    const toAdmin = await enqueue(grantTo("ada"));
    const toOther = await enqueue(grantTo("sam"));
    waiting(toAdmin);
    waiting(toOther);
    f.raw
      .prepare(`INSERT INTO profile_join_admins (conversation_id, admin_user_id) VALUES (?, ?)`)
      .run("pub", "ada");
    // MUTATION: participants alone — the admin's grant never matches and waits its floor.
    const { updated } = await outbox.releaseWaiting({
      reason: PROFILE_MAIL_NO_SHARED_CONVERSATION,
      op: PROFILE_MAIL_OP,
      payloadPath: "$.recipient_user_id",
      participantOf: "pub",
    });
    expect(updated).toBe(1);
    expect(rowOf(toAdmin)?.next_attempt_at).toBeNull();
    expect(rowOf(toOther)?.next_attempt_at).toBe("2999-01-01T00:00:00.000Z");
  });

  it("the admins kept for a join request say so, naming the conversation", async () => {
    const heard: unknown[] = [];
    f.emitter.on(JOIN_ADMINS_CHANGED, p => heard.push(p));
    const keys = new ProfileKeyRepository(f.db as never, fakeSealer);
    // MUTATION: not said — a sibling that reads the admins later has nothing release their mail.
    await f.db.runInTransaction(tx => keys.replaceJoinAdmins("pub", ["ada"], tx));
    expect(heard).toEqual([{ conversationId: "pub" }]);
  });

  it("past the events horizon it ends as moot, its grant forgotten, never parked", async () => {
    const old = new Date(Date.now() - SYNCED_RETENTION_MS - 60_000).toISOString();
    const id = await enqueue(grantTo("rita"), old);
    await startFlusher();
    // MUTATION: parked (FAILED, revived at every start) — the row is still there.
    // The row goes, then the close is logged: wait for both, never for the first alone.
    await until(
      () =>
        rowOf(id) === undefined &&
        (logger.info as jest.Mock).mock.calls.some(c => c[0] === "outbox.profile_mail_moot"),
    );
    expect(rowOf(id)).toBeUndefined();
    expect(forgotten).toEqual(["rita"]);
    const moot = (logger.info as jest.Mock).mock.calls.filter(
      c => c[0] === "outbox.profile_mail_moot",
    );
    expect(moot.map(c => (c[1] as { reason: string }).reason)).toEqual(["no-shared-conversation"]);
  });
});

describe("a sealed change notice released from its wait is judged again before it goes", () => {
  const notice = {
    mailId: "n-1",
    recipientUserId: "rita",
    recipientDeviceId: "rita-phone",
    intent: { kind: MAIL_KIND_PROFILE_CHANGED, epoch: 1 },
  } as const;
  const judge = (entry: AudienceEntry | null) =>
    mootOfSealedProfileMail(notice, {
      selfUserId: "me",
      keys: {
        getOwnFresh: async () => null,
        grantedOutAt: async () => null,
      } as never,
      audienceOf: async () => entry,
    });
  const holder: AudienceEntry = {
    userId: "rita",
    tier: PROFILE_TIER_CARD,
    acceptedDirect: false,
    askedByOwner: false,
    coMember: true,
    blocked: false,
  };

  it("moot once the recipient is out of the audience or blocked; still owed otherwise", async () => {
    // MUTATION: not judged — a notice sealed before the recipient left goes to them all the same.
    expect(await judge(null)).toBe("not-in-audience");
    expect(await judge({ ...holder, blocked: true })).toBe("blocked");
    expect(await judge(holder)).toBeNull();
  });
});

describe("a sealed mail ended unanswered after a try whose answer was lost", () => {
  it("keeps its record: the server may have taken that try", async () => {
    const old = new Date(Date.now() - SYNCED_RETENTION_MS - 60_000).toISOString();
    const id = await enqueue(grantTo("rita"), old);
    f.raw.prepare(`UPDATE outbox SET attempts = 1 WHERE outbox_id = ?`).run(id);
    await startFlusher();
    // The row goes, then the close is logged: wait for both, never for the first alone.
    await until(
      () =>
        rowOf(id) === undefined &&
        (logger.info as jest.Mock).mock.calls.some(c => c[0] === "outbox.profile_mail_moot"),
    );
    // MUTATION: forgotten — a holder that got the key is never rotated out.
    expect(forgotten).toEqual([]);
    const moot = (logger.info as jest.Mock).mock.calls.filter(
      c => c[0] === "outbox.profile_mail_moot",
    );
    expect(moot.map(c => c[1] as { reason: string; recordKept: boolean })).toEqual([
      expect.objectContaining({ reason: "no-shared-conversation", recordKept: true }),
    ]);
  });
});

describe("every writer of participant rows releases what waits for those people", () => {
  const src = (file: string) => readFileSync(join(__dirname, "..", "..", "src", file), "utf8");

  it("the projections that say only the conversation's own topic say the release topic too", () => {
    // A group log's members and rooms, a rejoin a backfill restored: their rows can make a
    // shared conversation, and they never said `PARTICIPANTS_CHANGED`.
    // MUTATION: a projection's emit removed — its new members' waiting mail sits at the floor.
    const emits = (file: string) =>
      src(file).match(/tx\.emit\(PARTICIPANT_ROWS_PROJECTED, \{ conversationId/g)?.length ?? 0;
    expect(emits("infrastructure/grouplog/projection.ts")).toBe(2);
    expect(emits("infrastructure/sync/backfillSnapshot.ts")).toBe(1);
  });

  it("the release listens to participant writes, projections and kept join admins alike", () => {
    // MUTATION: a topic left out — the facts it says release nothing.
    expect(src("infrastructure/CompositionRoot.ts")).toMatch(
      /\[PARTICIPANTS_CHANGED, PARTICIPANT_ROWS_PROJECTED, JOIN_ADMINS_CHANGED\]\.map\(topic =>\s*emitter\.on\(topic,[\s\S]{0,400}participantOf: conversationId/,
    );
  });
});
