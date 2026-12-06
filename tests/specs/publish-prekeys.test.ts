/**
 * `publishPrekeys` — a rotation is numbered, queued with its secret in one
 * transaction, and retires nothing by itself.
 *
 * The keys' `created_at` is served to anyone signed in, so it is the day. The previous signed prekey is NOT retired by a draw: its grace runs
 * from the SERVER's acceptance of the new one, which the publish's ack (or the
 * bundle the server serves) tells the device — `SignedPrekeyMarkRepository.accept`.
 */
import { ACCEPTED_SESSION_SUITE_BITS } from "@/data/crypto/v2/cipherSuite";
import { publishPrekeys } from "@/core/use-cases/deviceIdentity/publishPrekeys";
import { DevicePrekeySecretRepository } from "@/data/repositories/DevicePrekeySecretRepository";
import { SignedPrekeyMarkRepository } from "@/data/repositories/SignedPrekeyMarkRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { canonicalSignedPrekey } from "@/data/crypto/v2/canonical";
import { verifyEd25519Strict } from "@/data/crypto/v2/ed25519Strict";
import { fromBase64 } from "@/data/crypto/utils/encoding";
import { JUDGEMENT } from "../helpers/signedPrekeys";
import { makeTestDb } from "../helpers/sqlite";
import { storedKeysOf, testAccount, testDevice } from "../helpers/rosterChain";

beforeAll(() => runRngHealthCheck());

const alice = testAccount("11111111-1111-4111-8111-111111111111", 0x61);
const self = testDevice(alice, "ios-SELF", 0xb1);
const WRAP = new Uint8Array(32).fill(0x2c);
const DAY = "2026-10-14T00:00:00.000Z";

async function world() {
  const db = makeTestDb();
  const prekeySecrets = new DevicePrekeySecretRepository(db, JUDGEMENT);
  const signedPrekeyMarks = new SignedPrekeyMarkRepository(db);
  const outbox = new OutboxRepository(db, alice.userId);
  await prekeySecrets.insertMany([storedKeysOf(alice, self, WRAP).identity], db.tx() as never);
  const deps = {
    db: { runInTransaction: <T>(fn: (tx: never) => Promise<T>) => fn(db.tx() as never) },
    prekeySecrets,
    signedPrekeyMarks,
    outbox,
    wrapKey: WRAP,
  };
  const rotate = (spk: string, spkSeq: number) =>
    publishPrekeys(
      {
        userId: alice.userId,
        deviceId: self.deviceId,
        createdAt: DAY,
        pool: "msg",
        remaining: 1_000,
        rotate: { spkSeq },
        nextKeyId: () => spk,
      },
      deps as never,
    );
  return { db, deps, rotate, signedPrekeyMarks };
}

const payloadsOf = (db: ReturnType<typeof makeTestDb>) =>
  (
    db.raw.prepare(`SELECT payload FROM outbox WHERE op = 'prekeys.publish'`).all() as Array<{
      payload: string;
    }>
  ).map(r => JSON.parse(r.payload) as Record<string, unknown>);

it("dates the keys by the day and numbers the pair in the bytes the device signed", async () => {
  const { db, rotate } = await world();
  await rotate("spk-1", 1);

  const [payload] = payloadsOf(db);
  expect(payload.created_at).toBe(DAY);
  const spk = payload.signed_prekey as Record<string, string | number>;
  expect(spk.spk_seq).toBe(1);
  // The advertisement is published beside the pair: the set
  // this build accepts, the one it signed.
  // MUTATION: `session_suites` left out of the payload — the server stores 0 and
  // every peer refuses the pair as a v4 prekey (`no-session-suites`).
  expect(spk.session_suites).toBe(ACCEPTED_SESSION_SUITE_BITS);
  // MUTATION: signing without the number (or a different one) leaves a pair the
  // server's number does not bind: the peer reconstructs the bytes from the
  // served spk_seq, so this fails to verify.
  const bytes = canonicalSignedPrekey({
    suite: spk.suite as number,
    sessionSuites: spk.session_suites as number,
    deviceId: self.deviceId,
    spkId: "spk-1",
    spkSeq: spk.spk_seq as number,
    x25519SpkPub: fromBase64(spk.x25519_spk_pub as string),
    mlkemSpkPub: fromBase64(spk.mlkem_spk_pub as string),
    createdAt: DAY,
  });
  expect(
    verifyEd25519Strict(fromBase64(spk.device_sig as string), bytes, self.credential.ed25519Pub),
  ).toBe(true);
  const wrongNumber = canonicalSignedPrekey({
    suite: spk.suite as number,
    sessionSuites: spk.session_suites as number,
    deviceId: self.deviceId,
    spkId: "spk-1",
    spkSeq: 2,
    x25519SpkPub: fromBase64(spk.x25519_spk_pub as string),
    mlkemSpkPub: fromBase64(spk.mlkem_spk_pub as string),
    createdAt: DAY,
  });
  expect(
    verifyEd25519Strict(
      fromBase64(spk.device_sig as string),
      wrongNumber,
      self.credential.ed25519Pub,
    ),
  ).toBe(false);
  db.close();
});

it("records the pair PENDING with its secret and its publish, and retires nothing (grace is the server's)", async () => {
  const { db, rotate, signedPrekeyMarks } = await world();
  await rotate("spk-1", 1);
  await rotate("spk-2", 2);

  // MUTATION: retiring the previous pair at the draw starts its grace before the
  // server accepted the successor, so a pair is refused while it is still served.
  const spks = db.raw
    .prepare(
      `SELECT key_id, created_at, retired_at FROM device_prekey_secrets WHERE kind = 'spk' ORDER BY key_id`,
    )
    .all();
  expect(spks).toEqual([
    { key_id: "spk-1", created_at: DAY, retired_at: null },
    { key_id: "spk-2", created_at: DAY, retired_at: null },
  ]);
  expect(await signedPrekeyMarks.list(alice.userId, self.deviceId)).toEqual([
    {
      user_id: alice.userId,
      device_id: self.deviceId,
      spk_id: "spk-2",
      spk_seq: 2,
      accepted_at: null,
    },
    {
      user_id: alice.userId,
      device_id: self.deviceId,
      spk_id: "spk-1",
      spk_seq: 1,
      accepted_at: null,
    },
  ]);
  expect(payloadsOf(db).map(p => (p.signed_prekey as { spk_seq: number }).spk_seq)).toEqual([1, 2]);
  db.close();
});

it("publishes a rotation alone: no one-time prekeys ride in the request that may be refused", async () => {
  const { db, rotate } = await world();
  await rotate("spk-1", 1);
  const [payload] = payloadsOf(db);
  expect(payload.one_time_prekeys).toBeUndefined();
  db.close();
});

it("never writes the moment a phone ran into a publish (only the day leaves it)", async () => {
  const { db, rotate } = await world();
  await rotate("spk-1", 1);
  expect(JSON.stringify(payloadsOf(db)).split(DAY).join("")).not.toMatch(/T\d\d:\d\d:\d\d\.\d+Z/);
  db.close();
});
