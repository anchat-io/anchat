/**
 * A request waiting behind the account's first publish is sent when that publish ends and the
 * rest of it goes on — never closed as if its parent had simply failed.
 *
 * A first publish refused for its photo had the rest of it queued again by a screen's handler,
 * after the commit that closed it; the flusher's next pass had already closed every request
 * waiting on it PARENT_FAILED — a join request withdrawn, a message request closed — while the
 * name went on to publish. What goes on after a publish that ended is now decided in the
 * transaction that closes it (`settleEndedPublish`), and the waiting rows move to the new row.
 *
 * The real flusher, outbox and key repository over the laned LocalDb; the server scripted.
 */
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { ProfileKeyRepository } from "@/data/repositories/ProfileKeyRepository";
import { PROFILE_FIELDS } from "@/core/use-cases/profile/profileContent";
import {
  queueProfilePublish,
  readProfilePublishPayload,
} from "@/core/use-cases/profile/publishProfile";
import { reconcileOwnProfile } from "@/core/use-cases/profile/reconcileOwnProfile";
import { settleEndedPublish } from "@/core/use-cases/profile/settleEndedPublish";
import { restoreOwnProfileFields } from "@/infrastructure/profile/profileRows";
import { ProfileOwnerKeyLostError } from "@/infrastructure/profile/ProfilePublisher";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { RpcError, type OutboxRow } from "@/infrastructure/sync/types";
import { logger } from "@/infrastructure/logger";
import { makeDeps, makeOutbox } from "../helpers/outbox";
import { makeLanedTestDb, type LanedTestDb } from "../helpers/localDb";
import { fakeSealer } from "../helpers/profileFixture";

const ME = "me";
const G = "g1";

let db: LanedTestDb;
let outbox: OutboxRepository;
let keys: ProfileKeyRepository;
let flusher: OutboxFlusher | null = null;

beforeAll(() => {
  runRngHealthCheck();
  jest.spyOn(console, "log").mockImplementation(() => undefined);
});
beforeEach(async () => {
  for (const m of ["info", "warn", "debug", "error"] as const) {
    jest.spyOn(logger, m).mockImplementation(() => {});
  }
  db = await makeLanedTestDb();
  outbox = new OutboxRepository(db as never, ME);
  keys = new ProfileKeyRepository(db.db as never, fakeSealer);
  db.raw
    .prepare(
      `INSERT INTO users (user_id, username, display_name, bio, profile_picture_url, is_active, status, created_at, updated_at)
       VALUES (?, 'marta', 'Marta K', 'writes', 'ipfs://theirs', 1, 'OFFLINE', 't', 't')`,
    )
    .run(ME);
});
afterEach(async () => {
  await flusher?.stop();
  flusher = null;
  await db.close();
  jest.restoreAllMocks();
});

const giveRoot = () =>
  db.runInTransaction(tx =>
    keys.saveOwn(
      { userId: ME, epoch: 1, root: new Uint8Array(32).fill(3), version: 0, dirty: false },
      tx,
    ),
  );

const settleDeps = () => ({ outbox, keys, restoreOwnFields: restoreOwnProfileFields });

/** A request this account queued behind its first publish. */
async function waitingRequest(parent: string, op = "join-request.create"): Promise<string> {
  return (
    await db.runInTransaction(tx =>
      outbox.enqueue(tx, {
        op,
        idempotency_key: `${op}:1`,
        conversation_id: G,
        parent_outbox_id: parent,
        payload:
          op === "join-request.create"
            ? { conversation_id: G, user_id: ME, participant_id: "p-1", requested_at: "t" }
            : {
                peer_user_id: "peer",
                event_id: "e1",
                own_copy: true,
                body: { conversation_id: "dm1" },
              },
      }),
    )
  ).outbox_id;
}

const rowOf = (id: string) =>
  db.raw
    .prepare(`SELECT status, parent_outbox_id, failed_reason FROM outbox WHERE outbox_id = ?`)
    .get(id) as { status: string; parent_outbox_id: string | null; failed_reason: string | null };
const photo = () =>
  (
    db.raw.prepare(`SELECT profile_picture_url FROM users WHERE user_id = ?`).get(ME) as {
      profile_picture_url: string | null;
    }
  ).profile_picture_url;

function startFlusher(publishProfile: (row: OutboxRow) => Promise<unknown>, sent: string[]) {
  const { deps } = makeDeps(makeOutbox([]), async () => ({}));
  flusher = OutboxFlusher.create(
    {
      ...deps,
      outbox,
      db,
      emitter: db.emitter,
      publishProfile,
      settleEndedPublish: async (row: OutboxRow, end: never, tx: never) => {
        await settleEndedPublish(tx, row, end, settleDeps());
      },
      recordJoinRequestAdmins: async () => undefined,
      rpc: {
        invoke: async (op: string) => {
          sent.push(op);
          if (op === "join-request.create") return { ok: true, admin_user_ids: [] };
          throw new Error(`unscripted ${op}`);
        },
        subscribe: () => () => {},
        onStateChange: () => () => {},
        getConnectionState: () => "connected",
      },
    } as never,
    { maxAttempts: 8, kickDebounceMs: 1 },
  );
  return flusher.start();
}

async function until(check: () => boolean, ms = 3000): Promise<void> {
  for (let i = 0; i < ms / 5 && !check(); i++) await new Promise(r => setTimeout(r, 5));
}

describe("a first publish refused for its photo", () => {
  it("the name is queued again and the join request waiting on it is SENT, not withdrawn", async () => {
    await giveRoot();
    const first = await db.runInTransaction(tx => reconcileOwnProfile(tx, ME, { outbox, keys }));
    const publishId = (first as { outboxId: string }).outboxId;
    const join = await waitingRequest(publishId);
    const sent: string[] = [];
    let attempt = 0;
    await startFlusher(async row => {
      attempt += 1;
      if (attempt === 1) {
        // The publisher stores what it built over (nothing: expected version 0) before it sends.
        await outbox.updatePayload(row.outbox_id, {
          ...JSON.parse(row.payload),
          sealed: { expected_version: 0 },
        });
        throw new RpcError({
          code: "CONFLICT",
          message: "avatar not owned",
          retryable: false,
          details: { reason: "avatar_not_owned" },
        });
      }
      return { version: 1, epoch: 1, rotated: false };
    }, sent);
    await until(() => rowOf(join).status === "SYNCED" || rowOf(join).status === "FAILED");
    // MUTATION: settled after the commit (no settle in the flusher) — PARENT_FAILED, withdrawn.
    // MUTATION: the waiting rows not moved — the same.
    expect(rowOf(join).status).toBe("SYNCED");
    expect(sent).toContain("join-request.create");
    expect(rowOf(publishId).status).toBe("FAILED");
    // The refused photo is not sent again: the account had published nothing.
    // MUTATION: left on the row — the requeue is refused for it again, for ever.
    expect(photo()).toBeNull();
    expect(attempt).toBe(2);
  });

  it("a message request waiting on it waits on the publish queued in its place", async () => {
    await giveRoot();
    const first = await db.runInTransaction(tx => reconcileOwnProfile(tx, ME, { outbox, keys }));
    const publishId = (first as { outboxId: string }).outboxId;
    const dm = await waitingRequest(publishId, "dm.request");
    await outbox.updatePayload(publishId, {
      ...JSON.parse(
        (
          db.raw.prepare(`SELECT payload FROM outbox WHERE outbox_id = ?`).get(publishId) as {
            payload: string;
          }
        ).payload,
      ),
      sealed: { expected_version: 0 },
    });
    const row = await outbox.findById(publishId);
    const settled = await db.runInTransaction(async tx => {
      await outbox.markFailed(publishId, "CONFLICT: avatar_not_owned", tx);
      return settleEndedPublish(
        tx,
        row as never,
        { kind: "refused", reason: "avatar_not_owned" },
        settleDeps(),
      );
    });
    expect(settled.requeued).toEqual(PROFILE_FIELDS.filter(f => f !== "avatar"));
    expect(settled.moved).toBe(1);
    expect(rowOf(dm)).toMatchObject({ status: "PENDING", parent_outbox_id: settled.outboxId });
  });

  it("a refusal of the whole request queues nothing: what waited ends with it", async () => {
    await giveRoot();
    const first = await db.runInTransaction(tx => reconcileOwnProfile(tx, ME, { outbox, keys }));
    const publishId = (first as { outboxId: string }).outboxId;
    const join = await waitingRequest(publishId);
    const row = await outbox.findById(publishId);
    const settled = await db.runInTransaction(async tx => {
      await outbox.markFailed(publishId, "CONFLICT: taken", tx);
      return settleEndedPublish(
        tx,
        row as never,
        { kind: "refused", reason: "taken" },
        settleDeps(),
      );
    });
    expect(settled).toEqual({ outboxId: null, requeued: [], moved: 0 });
    expect(rowOf(join).parent_outbox_id).toBe(publishId);
  });
});

describe("a publish ended by a lost root", () => {
  const queue = (fields: Parameters<typeof queueProfilePublish>[0]["fields"]) =>
    db.runInTransaction(tx => queueProfilePublish({ userId: ME, fields }, { outbox }, tx));

  it("its fields are queued again under the new root, the waiting request with them, and it is sent", async () => {
    const { outbox_id: publishId } = await queue(["display_name", "bio"]);
    const join = await waitingRequest(publishId);
    const sent: string[] = [];
    let attempt = 0;
    await startFlusher(async () => {
      attempt += 1;
      if (attempt === 1) {
        // The root was found lost on the way: one was minted above the server's.
        await giveRoot();
        throw new ProfileOwnerKeyLostError(ME, "lost");
      }
      return { version: 2, epoch: 2, rotated: false };
    }, sent);
    await until(() => rowOf(join).status === "SYNCED" || rowOf(join).status === "FAILED");
    // MUTATION: the lost root's close not settled — the edit is dropped, the request withdrawn.
    expect(rowOf(join).status).toBe("SYNCED");
    const requeued = (
      db.raw
        .prepare(`SELECT payload FROM outbox WHERE op = 'profile.publish' AND outbox_id != ?`)
        .all(publishId) as Array<{ payload: string }>
    ).map(r => readProfilePublishPayload(r.payload).fields);
    expect(requeued).toEqual([["display_name", "bio"]]);
  });

  it("never a blank profile, never a rotation alone, never without a root", async () => {
    const lost = async (fields: Parameters<typeof queueProfilePublish>[0]["fields"]) => {
      const { outbox_id } = await queue(fields);
      const row = await outbox.findById(outbox_id);
      return db.runInTransaction(async tx => {
        await outbox.markFailed(outbox_id, "PROFILE_OWNER_KEY_LOST: lost", tx);
        return settleEndedPublish(tx, row as never, { kind: "root-lost" }, settleDeps());
      });
    };
    expect((await lost(["display_name"])).outboxId).toBeNull(); // no root
    await giveRoot();
    db.raw.prepare(`UPDATE users SET username = NULL WHERE user_id = ?`).run(ME);
    // MUTATION: the name not required — a recovered phone's empty row is signed.
    expect((await lost(["display_name"])).outboxId).toBeNull();
    db.raw.prepare(`UPDATE users SET username = 'marta' WHERE user_id = ?`).run(ME);
    const { outbox_id: rotationId } = await db.runInTransaction(tx =>
      queueProfilePublish({ userId: ME, fields: [], rotateFrom: 1 }, { outbox }, tx),
    );
    const rotationRow = await outbox.findById(rotationId);
    const rotation = await db.runInTransaction(async tx => {
      await outbox.markFailed(rotationId, "PROFILE_OWNER_KEY_LOST: lost", tx);
      return settleEndedPublish(tx, rotationRow as never, { kind: "root-lost" }, settleDeps());
    });
    expect(rotation.outboxId).toBeNull();
  });
});
