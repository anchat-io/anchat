/**
 * A sealed grant whose join request has ended is dropped, not tried for ever.
 *
 * A grant is sealed when it is first sent; a row whose send failed keeps its envelope and is
 * sent again. Only a rotation made such a row moot, so a grant sealed for a join request that
 * was since answered, rejected or withdrawn — or for a recipient whose record a newer grant
 * replaced — was retried for ever. The REAL flusher and the REAL repositories over SQLite: the
 * row is closed, and nothing reaches the server.
 *
 * A sealed row may have been delivered already (the server took it, its answer was lost), so one
 * closed because the request ended keeps its record: the admin may hold the card, and the record
 * is what makes its departure owe a new epoch.
 */
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { logger } from "@/infrastructure/logger";
import { settleJoinRequestAdmins } from "@/infrastructure/profile/joinRequestAdmins";
import { readAudience } from "@/infrastructure/profile/profileAudience";
import { mootOfSealedProfileMail } from "@/infrastructure/profile/profileMail";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { makeDeps, makeOutbox } from "../helpers/outbox";
import {
  SELF,
  conversation,
  makeHarness,
  member,
  type Harness,
} from "../helpers/profileDistributionHarness";

beforeAll(() => runRngHealthCheck());

const ADMIN = "group-admin";
const ADMIN_DEVICE = "group-admin-phone";

let h: Harness;
let flusher: OutboxFlusher | null = null;
let invoked: string[] = [];
beforeEach(async () => {
  jest.spyOn(logger, "warn").mockImplementation(() => {});
  jest.spyOn(logger, "info").mockImplementation(() => {});
  invoked = [];
  h = await makeHarness();
  await h.giveRoot(1);
  conversation(h, "pub", "GROUP", ADMIN, { isPublic: true });
  member(h, "pub", ADMIN);
  member(h, "pub", SELF, "PENDING");
  h.db.raw
    .prepare(`UPDATE conversation_participants SET requested_by = user_id WHERE user_id = ?`)
    .run(SELF);
  h.setDevices(ADMIN, [ADMIN_DEVICE]);
  await h.db.runInTransaction(tx =>
    settleJoinRequestAdmins(
      h.keys,
      { row: { outbox_id: "ob", conversation_id: "pub" }, ack: { admin_user_ids: [ADMIN] } },
      tx,
    ),
  );
  await h.dist.reconcile([{ automatic: false, joinRequestOf: "pub" }]);
  // Sealed by an earlier attempt whose send did not land.
  h.db.raw
    .prepare(
      `UPDATE outbox SET payload = json_set(payload, '$.envelope', 'AAAA')
        WHERE op = 'device-mail.send'`,
    )
    .run();
});
afterEach(async () => {
  await flusher?.stop();
  flusher = null;
  await h.db.close();
  jest.restoreAllMocks();
});

async function until(check: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) await new Promise(r => setTimeout(r, 5));
}

const grantRows = () =>
  h.db.raw.prepare(`SELECT status FROM outbox WHERE op = 'device-mail.send'`).all() as Array<{
    status: string;
  }>;
const records = () =>
  (h.db.raw.prepare(`SELECT COUNT(*) AS n FROM profile_grants_out`).get() as { n: number }).n;

async function startFlusher(start = true): Promise<void> {
  const { deps } = makeDeps(makeOutbox([]), async () => ({}));
  flusher = OutboxFlusher.create(
    {
      ...deps,
      outbox: h.outbox,
      db: h.db,
      forgetProfileGrant: (request: never, tx: never) => h.dist.forgetGrant(request, tx),
      profileMailRefused: (mail: never, tx: never) => h.dist.mailRefused(mail, tx),
      // As the app wires it: the audience read fresh, the ledger as committed.
      mootOfSealedProfileMail: (request: never) =>
        mootOfSealedProfileMail(request, {
          selfUserId: SELF,
          keys: h.keys,
          audienceOf: async userId =>
            (await readAudience({ getAll: h.db.getAllFresh }, SELF, [userId])).get(userId) ?? null,
        }),
      rpc: {
        invoke: jest.fn(async (op: string) => {
          invoked.push(op);
          return {};
        }),
        subscribe: () => () => {},
        onStateChange: () => () => {},
        getConnectionState: () => "connected",
      },
    } as never,
    { maxAttempts: 8, kickDebounceMs: 1 },
  );
  if (!start) return;
  await flusher.start();
  flusher.kick();
}

describe("a sealed grant to a join admin", () => {
  it("is sent while the request is pending", async () => {
    await startFlusher();
    await until(() => grantRows()[0]?.status === "SYNCED");
    expect(invoked).toEqual(["device-mail.send"]);
  });

  it("is dropped once the request was withdrawn, its record kept", async () => {
    h.db.raw
      .prepare(`UPDATE conversation_participants SET left_at = 't9' WHERE user_id = ?`)
      .run(SELF);
    await startFlusher();
    await until(() => grantRows().length === 0);
    // MUTATION: the epoch alone judged — the grant is sent to an admin the requester no longer
    //   asks anything, and retried for as long as it fails.
    expect(grantRows()).toHaveLength(0);
    expect(invoked).toEqual([]);
    expect(records()).toBe(1);
  });

  it("delivered, its answer lost, then the request rejected: the epoch still owes a rotation", async () => {
    // The sealed grant reached the admin; the answer never came back, so the row stands.
    h.db.raw
      .prepare(
        `UPDATE conversation_participants SET acceptance_status = 'REJECTED' WHERE user_id = ?`,
      )
      .run(SELF);
    await startFlusher();
    await until(() => grantRows().length === 0);
    await flusher!.stop();
    flusher = null;
    await h.dist.reconcile([{ automatic: true }]);
    // MUTATION: the record forgotten with the moot row — the admin who holds the card is no
    //   holder, the epoch is never marked, and the next edit is readable with the old key.
    expect((await h.keys.getOwnFresh(SELF))?.dirty).toBe(true);
  });

  it("not sealed yet and the request ended: dropped with its record, nothing left the device", async () => {
    h.db.raw.prepare(`UPDATE outbox SET payload = json_remove(payload, '$.envelope')`).run();
    h.db.raw
      .prepare(`UPDATE conversation_participants SET left_at = 't9' WHERE user_id = ?`)
      .run(SELF);
    await startFlusher();
    // The row goes, then its record: wait for both, never for the first alone.
    await until(() => grantRows().length === 0 && records() === 0);
    expect(invoked).toEqual([]);
    expect(records()).toBe(0);
  });

  it("about to park while a newer grant replaced its record: closed, not parked in front of it", async () => {
    h.db.raw.prepare(`UPDATE profile_grants_out SET sent_at = '2026-11-02T13:00:00.000Z'`).run();
    h.db.raw.prepare(`UPDATE outbox SET attempts = 7`).run();
    const row = h.db.raw.prepare(`SELECT * FROM outbox WHERE op = 'device-mail.send'`).get();
    // Not started: nothing else tries the row meanwhile.
    await startFlusher(false);
    await (
      flusher as unknown as {
        parkExhausted: (r: unknown, c: string, m: string, why: string) => Promise<void>;
      }
    ).parkExhausted(row, "MAX_ATTEMPTS", "x", "MAX_ATTEMPTS: x");
    // MUTATION: parked whatever it owes — every later grant to the device waits for a restart.
    expect(grantRows()).toHaveLength(0);
  });

  it("is dropped when a newer grant to the same device replaced its record", async () => {
    h.db.raw.prepare(`UPDATE profile_grants_out SET sent_at = '2026-11-02T13:00:00.000Z'`).run();
    await startFlusher();
    await until(() => grantRows().length === 0);
    expect(invoked).toEqual([]);
    // The newer record is another mail's, and stays.
    expect(records()).toBe(1);
  });
});
