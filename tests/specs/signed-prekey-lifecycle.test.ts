/**
 * A signed prekey's life on the device: numbered, accepted by the server at ITS moment, retired from that
 * moment, refused past the grace, and purged only with proof.
 *
 * Real repositories on real SQLite with the real migrations; only the network
 * and the clock are fakes.
 */
import { ACCEPTED_SESSION_SUITE_BITS } from "@/data/crypto/v2/cipherSuite";
import { DevicePrekeySecretRepository } from "@/data/repositories/DevicePrekeySecretRepository";
import { SignedPrekeyMarkRepository } from "@/data/repositories/SignedPrekeyMarkRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { settlePrekeysPublished } from "@/infrastructure/sync/prekeyPublishAck";
import {
  reconcileSignedPrekey,
  resetOffClockDraws,
} from "@/core/use-cases/deviceIdentity/reconcileSignedPrekey";
import { signedPrekeyPublishKey } from "@/core/use-cases/deviceIdentity/publishPrekeys";
import { readOwnServedBundle } from "@/core/use-cases/deviceIdentity/ownServedSignedPrekey";
import { PRODUCTION_SPK_POLICY, signedPrekeyPolicy } from "@/data/crypto/v2/signedPrekeyPolicy";
import { RpcError } from "@/infrastructure/sync/types";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { movableJudgement } from "../helpers/signedPrekeys";
import { makeTestDb } from "../helpers/sqlite";
import { storedKeysOf, testAccount, testDevice } from "../helpers/rosterChain";

beforeAll(() => runRngHealthCheck());
beforeEach(() => resetOffClockDraws());

const alice = testAccount("11111111-1111-4111-8111-111111111111", 0x61);
const self = testDevice(alice, "ios-SELF", 0xb1);
const USER = alice.userId;
const DEVICE = self.deviceId;
const WRAP = new Uint8Array(32).fill(0x2c);
const HOUR = 60 * 60 * 1000;
const T0 = "2026-10-30T12:00:00.000Z";
const ago = (ms: number) => new Date(Date.parse(T0) - ms).toISOString();

async function world(opts: { graceMs?: number } = {}) {
  const db = makeTestDb();
  const clock = movableJudgement(T0, opts.graceMs);
  const prekeySecrets = new DevicePrekeySecretRepository(db, clock.judgement);
  const marks = new SignedPrekeyMarkRepository(db);
  const outbox = new OutboxRepository(db, USER);
  await prekeySecrets.insertMany([storedKeysOf(alice, self, WRAP).identity], db.tx() as never);
  const inTx = <T>(fn: (tx: never) => Promise<T>) => db.runInTransaction(fn as never) as Promise<T>;

  /** A pair held locally, as `publishPrekeys` leaves it. */
  const hold = async (spkId: string, spkSeq: number, o: { numbered?: boolean } = {}) => {
    await prekeySecrets.insertMany(
      [
        {
          device_id: DEVICE,
          kind: "spk",
          key_id: spkId,
          pool: null,
          sealed_secret: "sealed",
          created_at: "2026-10-30T00:00:00.000Z",
          retired_at: null,
          session_suites: ACCEPTED_SESSION_SUITE_BITS,
        },
      ],
      db.tx() as never,
    );
    if (o.numbered !== false) {
      await marks.insertPending(
        { userId: USER, deviceId: DEVICE, spkId, spkSeq },
        db.tx() as never,
      );
    }
  };
  const accept = (spkId: string, acceptedAt: string) =>
    inTx(tx => marks.accept(USER, DEVICE, spkId, acceptedAt, tx));
  const secretRows = () =>
    db.raw
      .prepare(
        `SELECT key_id, retired_at FROM device_prekey_secrets WHERE kind = 'spk' ORDER BY key_id`,
      )
      .all() as Array<{ key_id: string; retired_at: string | null }>;
  return { db, clock, prekeySecrets, marks, outbox, hold, accept, secretRows, inTx };
}

describe("the server accepted a pair: its moment is recorded and the older pairs retire from it", () => {
  it("retires every older pair at the successor's acceptance, and no newer one", async () => {
    const w = await world();
    await w.hold("spk-1", 1);
    await w.hold("spk-2", 2);
    await w.hold("spk-3", 3);

    const outcome = await w.accept("spk-2", ago(5 * HOUR));

    // MUTATION: retiring every other pair would retire spk-3, drawn after.
    expect(outcome).toEqual({ kind: "accepted", seq: 2, retired: 1 });
    expect(w.secretRows()).toEqual([
      { key_id: "spk-1", retired_at: ago(5 * HOUR) },
      { key_id: "spk-2", retired_at: null },
      { key_id: "spk-3", retired_at: null },
    ]);
    expect((await w.marks.list(USER, DEVICE)).map(m => [m.spk_id, m.accepted_at])).toEqual([
      ["spk-3", null],
      ["spk-2", ago(5 * HOUR)],
      ["spk-1", null],
    ]);
  });

  it("keeps the FIRST moment when the same acceptance is heard again (ack, then a boot read)", async () => {
    const w = await world();
    await w.hold("spk-1", 1);
    await w.hold("spk-2", 2);
    await w.accept("spk-2", ago(5 * HOUR));

    const again = await w.accept("spk-2", ago(1 * HOUR));

    // MUTATION: overwriting would restart the predecessor's grace each time it is heard.
    expect(again).toMatchObject({ kind: "already", retired: 0 });
    expect(w.secretRows().find(r => r.key_id === "spk-1")?.retired_at).toBe(ago(5 * HOUR));
    expect((await w.marks.list(USER, DEVICE)).find(m => m.spk_id === "spk-2")?.accepted_at).toBe(
      ago(5 * HOUR),
    );
  });

  it("retires a pair published before numbering existed (no mark at all)", async () => {
    const w = await world();
    await w.hold("spk-legacy", 0, { numbered: false });
    await w.hold("spk-1", 1);
    await w.accept("spk-1", ago(2 * HOUR));
    expect(w.secretRows().find(r => r.key_id === "spk-legacy")?.retired_at).toBe(ago(2 * HOUR));
  });

  it("settles nothing for a pair this device no longer holds, and says so", async () => {
    const w = await world();
    expect(await w.accept("spk-gone", ago(HOUR))).toEqual({ kind: "unknown" });
  });
});

describe("the publish's ack (settlePrekeysPublished)", () => {
  const payload = (spkId: string) => ({
    device_id: DEVICE,
    signed_prekey: { spk_id: spkId },
  });

  it("records the server's moment with the row's SYNCED, and retires the older pair", async () => {
    const w = await world();
    await w.hold("spk-1", 1);
    await w.hold("spk-2", 2);
    await w.inTx(tx =>
      settlePrekeysPublished(
        w.marks,
        {
          row: { outbox_id: "o1", user_id: USER },
          payload: payload("spk-2"),
          ack: { ok: true, spk_published: true, spk_accepted_at: ago(HOUR) },
        } as never,
        tx,
      ),
    );
    expect(w.secretRows()[0]).toEqual({ key_id: "spk-1", retired_at: ago(HOUR) });
  });

  it("is nothing for a one-time-prekey top-up", async () => {
    const w = await world();
    const out = await w.inTx(tx =>
      settlePrekeysPublished(
        w.marks,
        {
          row: { outbox_id: "o1", user_id: USER },
          payload: { device_id: DEVICE },
          ack: {},
        } as never,
        tx,
      ),
    );
    expect(out).toBeNull();
  });

  it("throws on an ack that does not say when, and writes nothing", async () => {
    const w = await world();
    await w.hold("spk-1", 1);
    await w.hold("spk-2", 2);
    // MUTATION: accepting without the moment starts no grace, and the old pair is kept forever.
    await expect(
      w.inTx(tx =>
        settlePrekeysPublished(
          w.marks,
          {
            row: { outbox_id: "o1", user_id: USER },
            payload: payload("spk-2"),
            ack: { ok: true, spk_published: true },
          } as never,
          tx,
        ),
      ),
    ).rejects.toThrow(/does not say when/);
    expect(w.secretRows().every(r => r.retired_at === null)).toBe(true);
  });
});

describe("a retired pair opens bootstraps only for the grace after its successor was accepted", () => {
  it("opens a current pair and a pair inside the grace, and refuses it at the grace, by name", async () => {
    const w = await world();
    await w.hold("spk-1", 1);
    await w.hold("spk-2", 2);
    expect((await w.prekeySecrets.openableSignedPrekey(DEVICE, "spk-1")).kind).toBe("open");

    // spk-2 accepted 23h59m before the server's now: spk-1 is inside its grace.
    await w.accept("spk-2", ago(24 * HOUR - 60_000));
    expect((await w.prekeySecrets.openableSignedPrekey(DEVICE, "spk-1")).kind).toBe("open");

    // A minute later it is exactly 24h.
    w.clock.advance(60_000);
    // MUTATION: `>` for `>=`, the phone's clock, or the draw time instead of the
    // acceptance time moves this edge.
    expect(await w.prekeySecrets.openableSignedPrekey(DEVICE, "spk-1")).toEqual({
      kind: "retired",
      retiredAt: ago(24 * HOUR - 60_000),
    });
    // The current pair is never refused for age.
    expect((await w.prekeySecrets.openableSignedPrekey(DEVICE, "spk-2")).kind).toBe("open");
  });

  it("names a pair it does not hold `gone`, apart from `retired`", async () => {
    const w = await world();
    expect(await w.prekeySecrets.openableSignedPrekey(DEVICE, "spk-nope")).toEqual({
      kind: "gone",
    });
  });

  it("tells a listener about every refusal, never about an opening", async () => {
    const w = await world();
    await w.hold("spk-1", 1);
    await w.hold("spk-2", 2);
    await w.accept("spk-2", ago(30 * HOUR));
    const heard: Array<[string, string]> = [];
    w.prekeySecrets.onSignedPrekeyRefused((id, kind) => heard.push([id, kind]));

    await w.prekeySecrets.openableSignedPrekey(DEVICE, "spk-2");
    await w.prekeySecrets.openableSignedPrekey(DEVICE, "spk-1");
    await w.prekeySecrets.openableSignedPrekey(DEVICE, "spk-nope");

    expect(heard).toEqual([
      ["spk-1", "retired"],
      ["spk-nope", "gone"],
    ]);
  });

  it("uses the development grace when the build sets one", async () => {
    const dev = signedPrekeyPolicy({ rotationPeriodMs: null, graceMs: 5 * 60_000 });
    const w = await world({ graceMs: dev.graceMs });
    await w.hold("spk-1", 1);
    await w.hold("spk-2", 2);
    await w.accept("spk-2", ago(6 * 60_000));
    expect((await w.prekeySecrets.openableSignedPrekey(DEVICE, "spk-1")).kind).toBe("retired");
  });
});

describe("purge and discard", () => {
  it("purges only a RETIRED pair: its secret, its mark and the handshakes answered over it", async () => {
    const w = await world();
    await w.hold("spk-1", 1);
    await w.hold("spk-2", 2);
    await w.db.execute(
      `INSERT INTO answered_handshakes (spk_id, session_id, peer_user_id, peer_device_id, answered_at)
       VALUES ('spk-1', 's1', 'p', 'd', ?), ('spk-2', 's2', 'p', 'd', ?)`,
      [T0, T0],
    );
    await w.accept("spk-2", ago(30 * HOUR));

    // The current pair is refused, whatever the caller believed.
    expect(await w.inTx(tx => w.marks.purge(USER, DEVICE, "spk-2", tx))).toBe(false);
    expect(await w.inTx(tx => w.marks.purge(USER, DEVICE, "spk-1", tx))).toBe(true);

    expect(w.secretRows().map(r => r.key_id)).toEqual(["spk-2"]);
    expect((await w.marks.list(USER, DEVICE)).map(m => m.spk_id)).toEqual(["spk-2"]);
    expect(
      (
        w.db.raw.prepare(`SELECT spk_id FROM answered_handshakes`).all() as Array<{
          spk_id: string;
        }>
      ).map(r => r.spk_id),
    ).toEqual(["spk-2"]);
  });

  it("discards a pending pair's secret with its mark", async () => {
    const w = await world();
    await w.hold("spk-1", 1);
    await w.inTx(tx => w.marks.discard(USER, DEVICE, "spk-1", tx));
    expect(w.secretRows()).toEqual([]);
    expect(await w.marks.list(USER, DEVICE)).toEqual([]);
  });
});

describe("reconcileSignedPrekey: the device and the server agree on the pair", () => {
  type Served = {
    spk_id: string;
    spk_seq: number;
    spk_accepted_at: string;
    session_suites?: number;
  } | null;

  async function reconcileWith(
    w: Awaited<ReturnType<typeof world>>,
    served: Served | "fail",
    forced = false,
  ) {
    const rpc = {
      invoke: async (op: string) => {
        if (op !== "prekeys.fetch") throw new Error(`unexpected ${op}`);
        if (served === "fail") throw new Error("offline");
        if (!served) {
          throw new RpcError({
            code: "NOT_FOUND",
            message: "no_signed_prekey",
            details: { reason: "no_signed_prekey" },
          });
        }
        // The server serves the pair's advertisement beside it:
        // this build's own set unless a case says otherwise.
        return { session_suites: ACCEPTED_SESSION_SUITE_BITS, ...served };
      },
    };
    return reconcileSignedPrekey({ userId: USER, deviceId: DEVICE, forced }, {
      db: { runInTransaction: w.inTx },
      marks: w.marks,
      outbox: w.outbox,
      rpc,
      clock: { nowMs: () => Date.parse(T0) },
      policy: PRODUCTION_SPK_POLICY,
    } as never);
  }

  const enqueuePublish = async (w: Awaited<ReturnType<typeof world>>, spkId: string) => {
    const { outbox_id } = await w.inTx(tx =>
      w.outbox.enqueue(tx, {
        op: "prekeys.publish",
        idempotency_key: signedPrekeyPublishKey(USER, DEVICE, spkId),
        payload: { device_id: DEVICE },
      }),
    );
    return outbox_id;
  };

  it("draws the first pair as number 1", async () => {
    const w = await world();
    const r = await reconcileWith(w, null);
    expect(r.draw).toEqual({ seq: 1, why: "first" });
  });

  it("promotes a pair the server holds that the ack never told us, from the server's moment", async () => {
    const w = await world();
    await w.hold("spk-1", 1);
    await w.accept("spk-1", ago(40 * HOUR));
    await w.hold("spk-2", 2);
    await enqueuePublish(w, "spk-2");

    // The publish landed, the ack was lost: the served bundle names spk-2.
    const r = await reconcileWith(w, {
      spk_id: "spk-2",
      spk_seq: 2,
      spk_accepted_at: ago(3 * HOUR),
    });

    expect(r.plan.kind).toBe("promote");
    expect(r.draw).toBeNull();
    expect(w.secretRows()).toEqual([
      { key_id: "spk-1", retired_at: ago(3 * HOUR) },
      { key_id: "spk-2", retired_at: null },
    ]);
  });

  it("waits for a pending pair whose publish is still queued", async () => {
    const w = await world();
    await w.hold("spk-1", 1);
    await enqueuePublish(w, "spk-1");
    const r = await reconcileWith(w, null);
    expect(r.plan).toEqual({ kind: "wait", why: "publish-pending" });
    expect(r.draw).toBeNull();
  });

  it("discards a pending pair whose publish was refused for good, and draws above the server's number", async () => {
    const w = await world();
    await w.hold("spk-2", 2);
    const id = await enqueuePublish(w, "spk-2");
    await w.outbox.markFailed(id, "CONFLICT spk_seq_stale");

    const r = await reconcileWith(w, { spk_id: "spk-srv", spk_seq: 9, spk_accepted_at: ago(HOUR) });

    // MUTATION: keeping the dead pending pair blocks every later rotation for good.
    expect(r.draw).toEqual({ seq: 10, why: "dead-publish" });
    expect(w.secretRows()).toEqual([]);
    expect(await w.marks.list(USER, DEVICE)).toEqual([]);
  });

  it("does not guess about the server when it cannot be asked: a pair that is not due stays", async () => {
    const w = await world();
    await w.hold("spk-1", 1);
    await w.accept("spk-1", ago(2 * HOUR));
    const r = await reconcileWith(w, "fail");
    expect(r).toMatchObject({ plan: { kind: "keep" }, served: "unknown", draw: null });
  });

  it("rotates a pair older than the period, numbered one above", async () => {
    const w = await world();
    await w.hold("spk-1", 1);
    await w.accept("spk-1", ago(25 * HOUR));
    const r = await reconcileWith(w, {
      spk_id: "spk-1",
      spk_seq: 1,
      spk_accepted_at: ago(25 * HOUR),
    });
    expect(r.draw).toEqual({ seq: 2, why: "due" });
  });

  it("a forced rotation on a real mismatch happens once, and not again inside the hour", async () => {
    const w = await world();
    await w.hold("spk-4", 4);
    await w.accept("spk-4", ago(2 * HOUR));
    const mismatch: Served = { spk_id: "spk-x", spk_seq: 9, spk_accepted_at: ago(HOUR) };

    const first = await reconcileWith(w, mismatch, true);
    const second = await reconcileWith(w, mismatch, true);

    expect(first.draw).toEqual({ seq: 10, why: "forced" });
    // MUTATION: no floor — the next refused bootstrap draws another pair.
    expect(second.draw).toBeNull();
    expect(second.plan).toEqual({ kind: "wait", why: "too-soon" });
  });

  it("rotates at once when this build's accepted set differs from the served pair's", async () => {
    // The served pair is ours, young, and advertises {1} (a build from before the cut),
    // {1, 2}, or (a v4 pair) none: this build accepts {2} — it draws a new pair now, not
    // at the next period.
    // MUTATION: the comparison removed from planSignedPrekey — `keep`.
    expect(ACCEPTED_SESSION_SUITE_BITS).toBe(0b10);
    for (const set of [0b01, 0b11, 0]) {
      resetOffClockDraws();
      const w = await world();
      await w.hold("spk-4", 4);
      await w.accept("spk-4", ago(2 * HOUR));
      const r = await reconcileWith(w, {
        spk_id: "spk-4",
        spk_seq: 4,
        spk_accepted_at: ago(2 * HOUR),
        session_suites: set,
      });
      expect(r.draw).toEqual({ seq: 5, why: "suites-changed" });
    }
  });

  it("asks nothing of a served answer without session_suites: unknown, never a guess", async () => {
    const w = await world();
    await w.hold("spk-4", 4);
    await w.accept("spk-4", ago(2 * HOUR));
    const rpc = {
      invoke: async () => ({ spk_id: "spk-4", spk_seq: 4, spk_accepted_at: ago(2 * HOUR) }),
    } as unknown as Parameters<typeof readOwnServedBundle>[0];
    expect(await readOwnServedBundle(rpc, USER, DEVICE)).toMatchObject({ kind: "unknown" });
  });

  it("a forced check whose served bundle is ours changes nothing", async () => {
    const w = await world();
    await w.hold("spk-4", 4);
    await w.accept("spk-4", ago(2 * HOUR));
    const r = await reconcileWith(
      w,
      { spk_id: "spk-4", spk_seq: 4, spk_accepted_at: ago(2 * HOUR) },
      true,
    );
    expect(r.plan).toEqual({ kind: "keep" });
    expect(r.draw).toBeNull();
  });
});
