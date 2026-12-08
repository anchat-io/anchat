/**
 * A grant to a join admin that waits for a shared conversation goes the moment the join
 * request lands.
 *
 * Profile mail whose recipient's keys the server would not serve waits by name
 * (`no-shared-conversation`) for the fact that changes it. A pending join request is that fact
 * for the group's owner and admins: the server serves the requester their keys and carries its
 * mail to them while the request is pending (KeyAccess). Only an accepted request released the
 * wait, so a grant sealed before the request landed (a re-request, another pass's grant) sat
 * at its growing floor — minutes — or until the next start of the app.
 *
 * The REAL flusher and the REAL repository over SQLite; only the transport is scripted.
 */
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { makeDeps, makeOutbox } from "../helpers/outbox";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { logger } from "@/infrastructure/logger";
import { MAIL_KIND_PROFILE_GRANT } from "@/data/crypto/v2/profileGrant";
import {
  PROFILE_MAIL_NO_SHARED_CONVERSATION,
  PROFILE_MAIL_OP,
  mailPayload,
} from "@/infrastructure/profile/profileMail";

let f: LocalDbFixture;
let outbox: OutboxRepository;
let flusher: OutboxFlusher | null = null;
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

async function until(check: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) await new Promise(r => setTimeout(r, 5));
}

const statusOf = (id: string) =>
  (
    f.raw.prepare(`SELECT status FROM outbox WHERE outbox_id = ?`).get(id) as
      { status: string } | undefined
  )?.status;

async function enqueue(op: string, payload: Record<string, unknown>): Promise<string> {
  const { outbox_id } = await f.db.runInTransaction(tx =>
    outbox.enqueue(tx, { op, idempotency_key: `k-${op}-${Math.random()}`, payload }),
  );
  return outbox_id;
}

const GRANT_TO_ADMIN = mailPayload({
  mailId: "grant-1",
  recipientUserId: "group-admin",
  recipientDeviceId: "group-admin-phone",
  intent: {
    kind: MAIL_KIND_PROFILE_GRANT,
    epoch: 1,
    tier: 2,
    recordedAt: "2026-12-07T10:00:00.000Z",
  },
});

describe("a grant to a join admin waiting for a shared conversation", () => {
  it("is released when this account's join request is synced", async () => {
    const mail = await enqueue(PROFILE_MAIL_OP, { ...GRANT_TO_ADMIN, envelope: "AAAA" });
    f.raw
      .prepare(
        `UPDATE outbox SET status = 'PENDING', next_attempt_at = ?, failed_reason = ?
          WHERE outbox_id = ?`,
      )
      .run("2999-01-01T00:00:00.000Z", PROFILE_MAIL_NO_SHARED_CONVERSATION, mail);
    const request = await enqueue("join-request.create", {
      conversation_id: "pub",
      user_id: "me",
      participant_id: "p-1",
      requested_at: "2026-12-07T10:00:00.000Z",
    });
    const invoked: string[] = [];
    const { deps } = makeDeps(makeOutbox([]), async () => ({}));
    flusher = OutboxFlusher.create(
      {
        ...deps,
        outbox,
        db: f.db,
        forgetProfileGrant: async () => {},
        profileMailRefused: async () => {},
        rpc: {
          invoke: async (op: string) => {
            invoked.push(op);
            return op === "join-request.create" ? { admin_user_ids: ["group-admin"] } : {};
          },
          subscribe: () => () => {},
          onStateChange: () => () => {},
          getConnectionState: () => "connected",
        },
      } as never,
      { maxAttempts: 8, kickDebounceMs: 1 },
    );
    await flusher.start();
    flusher.kick();
    await until(() => statusOf(request) === "SYNCED");
    // MUTATION: the join request not among the ops that make a shared conversation — the grant
    //   sits at its floor.
    await until(() => invoked.includes(PROFILE_MAIL_OP));
    expect(invoked).toEqual(["join-request.create", PROFILE_MAIL_OP]);
  });
});
