/**
 * A removed device's session, and what proves it is that device's — EXECUTED
 * (migrations 0157, 0158).
 *
 * The statements are the server's own: device.bind's commit
 * (serverless/device-bind/vectors_test.go), the revocation's purge
 * (serverless/oramahost/revokepurge_keys_test.go), device.sessions-owed's read
 * and device.session-ended's commit (their vectors_test.go) — each test there
 * fails when the code stops producing them — run here against
 * db/schema.server.sql. The device keys are the Go side's fixed seeds, so the
 * answer the read gives is handed, as the function serves it, to the client's
 * own proof (`sessionBindingProof.ts`): the same bytes signed by device-bind's
 * message on one side are verified by the revoker's on the other.
 *
 * The contract: a binding keeps the device's signature; a removal keeps the
 * device's three public keys only while a session of it is owed an end, in the
 * purge's own commit and before the credential goes; the read serves both; an
 * end recorded, or the session moved to another device, takes the keys away.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import nacl from "tweetnacl";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { deviceKeysHash } from "@/data/crypto/v2/canonical";
import { parseOwedSession, proveOwedSession } from "@/infrastructure/auth/sessionBindingProof";
import { testSessionKey } from "../helpers/sessionKey";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import { serverSchemaSql } from "../helpers/serverSchema";

type Op = { kind: "exec" | "query"; sql: string; args?: unknown[] };
const ROOT = join(__dirname, "..", "..");
const vectorsOf = (file: string) =>
  new Map(
    (
      JSON.parse(readFileSync(join(ROOT, "tests", "vectors", file), "utf8")) as Array<{
        name: string;
        ops: Op[];
      }>
    ).map(v => [v.name, v.ops]),
  );
const VECTORS = new Map([
  ...vectorsOf("device-bind-ops.json"),
  ...vectorsOf("revoke-purge-ops.json"),
  ...vectorsOf("device-sessions-owed-ops.json"),
  ...vectorsOf("device-session-ended-ops.json"),
  ...vectorsOf("admission-binding-ops.json"),
]);

const USER = "carol";
// The Go vectors' sessions (device-bind's `oh.NewFakeSessionKey('P')`, 'Q'):
// real keys, whose `did` is each key's thumbprint.
const DID_P = testSessionKey("P".charCodeAt(0)).did;
const DID_P2 = testSessionKey("Q".charCodeAt(0)).did;

/** The Go vectors' keys (`vectorKey(b)`: a seed of 32 bytes of `b`), with the credential's other two. */
function deviceOf(b: number) {
  const signing = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(b));
  const keys = {
    suite: CURRENT_SUITE.id,
    ed25519Pub: signing.publicKey,
    x25519Pub: new Uint8Array(32).fill(b + 100),
    mlkemPub: new Uint8Array(1184).fill(b + 200),
  };
  return { keys, keysHash: deviceKeysHash(keys) };
}
const PIXEL = deviceOf(1);
const IOS = deviceOf(2);

let db: DatabaseSync;

/** One commit as the host runs it: whole, or not at all. */
function run(name: string): Record<string, unknown>[][] {
  const ops = VECTORS.get(name);
  if (!ops) throw new Error(`no vector ${name}`);
  const reads: Record<string, unknown>[][] = [];
  db.exec("BEGIN");
  try {
    for (const op of ops) {
      const st = db.prepare(op.sql);
      const args = (op.args ?? []) as never[];
      if (op.kind === "query") reads.push(st.all(...args) as Record<string, unknown>[]);
      else st.run(...args);
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  return reads;
}

function credential(deviceId: string, d: ReturnType<typeof deviceOf>): void {
  db.prepare(
    `INSERT INTO device_credentials
       (user_id, device_id, ed25519_pub, x25519_pub, mlkem_pub, account_sig, created_at, expires_at, suite)
     VALUES (?, ?, ?, ?, ?, 'sig', '2026-10-01T00:00:00.000Z', '2026-12-30T00:00:00.000Z', ?)`,
  ).run(
    USER,
    deviceId,
    toBase64(d.keys.ed25519Pub),
    toBase64(d.keys.x25519Pub),
    toBase64(d.keys.mlkemPub),
    d.keys.suite,
  );
}

/** device.sessions-owed's answer, shaped as the function shapes each row. */
function owed(): unknown[] {
  return run("carol's sessions owed")[0].map(r => ({
    device_id: r.device_id,
    session_device_id: r.session_device_id,
    binding_sig: r.binding_sig,
    session_key_sig: r.session_key_sig,
    session_key_jwk: r.session_key_jwk,
    device_keys:
      r.ed25519_pub === null
        ? null
        : {
            suite: r.suite,
            ed25519_pub: r.ed25519_pub,
            x25519_pub: r.x25519_pub,
            mlkem_pub: r.mlkem_pub,
          },
  }));
}
const keptKeys = () =>
  (
    db.prepare(`SELECT device_id FROM revoked_device_keys ORDER BY device_id`).all() as Array<{
      device_id: string;
    }>
  ).map(r => r.device_id);
const binding = (deviceId: string) =>
  db
    .prepare(
      `SELECT session_device_id, binding_sig, session_ended_at FROM device_session_bindings
        WHERE user_id = ? AND device_id = ?`,
    )
    .get(USER, deviceId) as
    { session_device_id: string; binding_sig: string; session_ended_at: string | null } | undefined;

/** Carol's roster v2 as the admission vectors' guard names it (`admissionVectorLink`). */
const storeRosterV2 = () =>
  db
    .prepare(
      `INSERT INTO device_rosters (user_id, roster_version, roster_blob, account_sig, created_at, cosig)
       VALUES (?, 2, 'blob', ?, '2026-10-31T00:00:00.000Z', ?)`,
    )
    .run(
      USER,
      toBase64(new TextEncoder().encode("acct")),
      toBase64(new TextEncoder().encode("cosig")),
    );

/** The client's proof of one served session, against the keys its chain listed for the device. */
function proves(served: unknown, listed: Uint8Array): boolean {
  const parsed = parseOwedSession(served);
  if (!parsed.ok) throw new Error(`not a session: ${parsed.reason}`);
  return proveOwedSession(
    parsed.claim,
    { userId: USER, sessionDeviceId: null },
    { kind: "listed", keysHash: listed, inHead: true },
  ).proven;
}

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  // The gateway's own table the purge also clears (orama core/migrations/023_push_devices.sql).
  db.exec(`CREATE TABLE push_devices (
    id TEXT PRIMARY KEY, namespace TEXT NOT NULL, user_id TEXT NOT NULL,
    device_id TEXT NOT NULL, provider TEXT NOT NULL, token_encrypted TEXT NOT NULL,
    platform TEXT, app_version TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    last_seen INTEGER, UNIQUE(namespace, user_id, device_id))`);
  credential("pixel-carol", PIXEL);
  credential("ios-carol", IOS);
});
afterEach(() => db.close());

it("a removed device's session is owed with its own proof, and the client proves it", async () => {
  run("pixel-carol binds did-p");
  run("purge pixel-carol");
  // The credential is gone — every reader of credentials sees the device as gone.
  expect(
    db
      .prepare(`SELECT COUNT(*) AS n FROM device_credentials WHERE device_id = 'pixel-carol'`)
      .get(),
  ).toEqual({ n: 0 });
  const sessions = owed();
  expect(sessions).toHaveLength(1);
  // MUTATION (purge): the keys copied after the credential's delete — nothing
  // is left to copy, `device_keys` is null and nothing can ever be proved.
  // MUTATION (bind): the signature not stored — the proof below fails.
  expect(proves(sessions[0], PIXEL.keysHash)).toBe(true);
  // Against another device's listing, the same answer proves nothing.
  expect(proves(sessions[0], IOS.keysHash)).toBe(false);
});

it("keeps nothing of a removed device that had no session bound", () => {
  run("purge ios-carol");
  // MUTATION: the copy not conditioned on a binding owed — every removed
  // device's keys kept for good.
  expect(keptKeys()).toEqual([]);
  expect(owed()).toEqual([]);
});

it("a purge run again keeps what it kept, and copies nothing once the credential is gone", () => {
  run("pixel-carol binds did-p");
  run("purge pixel-carol");
  run("purge pixel-carol");
  expect(keptKeys()).toEqual(["pixel-carol"]);
  expect(proves(owed()[0], PIXEL.keysHash)).toBe(true);
});

it("an end recorded marks the binding and takes the keys with it", () => {
  run("pixel-carol binds did-p");
  run("purge pixel-carol");
  run("ios-carol ended pixel-carol's did-p");
  expect(binding("pixel-carol")?.session_ended_at).toEqual(expect.any(String));
  // MUTATION: the keys left — they outlive the one session they were kept for.
  expect(keptKeys()).toEqual([]);
  expect(owed()).toEqual([]);
});

it("a session moved to another device of the account is owed by no one, and the keys go", () => {
  // The pixel's install, its AnChat keys made again over a hardware key the
  // Keychain kept: the session is ios-carol's now.
  run("pixel-carol binds did-p");
  run("purge pixel-carol");
  run("ios-carol binds did-p");
  expect(binding("pixel-carol")).toBeUndefined();
  expect(binding("ios-carol")?.session_device_id).toBe(DID_P);
  expect(keptKeys()).toEqual([]);
  expect(owed()).toEqual([]);
});

it("a binding made again over a new session replaces its proof with it", () => {
  run("pixel-carol binds did-p");
  run("pixel-carol binds did-p2");
  run("purge pixel-carol");
  const [served] = owed();
  expect((served as { session_device_id: string }).session_device_id).toBe(DID_P2);
  // MUTATION: the proof kept from the first session — the binding on file
  // names DID_P2 under a signature over DID_P, which proves nothing.
  expect(proves(served, PIXEL.keysHash)).toBe(true);
});

it("a removed device binds nothing more, and its owed session keeps its proof", () => {
  run("pixel-carol binds did-p");
  run("purge pixel-carol");
  run("pixel-carol binds did-p2");
  expect(binding("pixel-carol")?.session_device_id).toBe(DID_P);
  expect(proves(owed()[0], PIXEL.keysHash)).toBe(true);
});

it("a binding left with no proof takes it on the device's next bind of the same session", () => {
  // Bound through the device-bind deployed in the minutes before this one,
  // after migration 0157: the column's default.
  db.prepare(
    `INSERT INTO device_session_bindings (user_id, device_id, session_device_id, bound_at)
     VALUES (?, 'pixel-carol', ?, '2026-10-31T00:00:00.000Z')`,
  ).run(USER, DID_P);
  run("pixel-carol binds did-p");
  run("purge pixel-carol");
  // MUTATION: the update only on a new session — the row keeps '' and the
  // device's removal can never be proved.
  expect(proves(owed()[0], PIXEL.keysHash)).toBe(true);
});

// The commit that ADMITS a device writes its binding, from
// the proof it made when it asked — so a device approved (or recovered, or the
// first one) and removed before it ever called device.bind is still owed its
// session's end, proved. It used to have none, and stayed an active device at
// the gateway that no device of the account would end.
it("a device admitted and removed before it ever bound is owed its session end, proved by both keys", () => {
  storeRosterV2();
  run("admit ios-carol through did-n");
  const row = binding("ios-carol");
  expect(row?.session_device_id).toBe(testSessionKey("N".charCodeAt(0)).did);
  run("purge ios-carol");
  const sessions = owed();
  // MUTATION (admission): no binding written — nothing is owed, and the
  // removed device's session is never ended.
  expect(sessions).toHaveLength(1);
  expect(proves(sessions[0], IOS.keysHash)).toBe(true);
});

it("an admission whose roster did not land binds nothing", () => {
  run("admit ios-carol through did-n");
  // MUTATION: the binding not guarded by the roster row — a losing approval
  // leaves a binding for a device no stored roster lists.
  expect(binding("ios-carol")).toBeUndefined();
});

it("an admission takes its session from another device of the account, with that one's kept keys", () => {
  storeRosterV2();
  // pixel-carol was bound to the session the new device asks through (no
  // honest install does this: a new identity takes a new key) and removed.
  db.prepare(
    `INSERT INTO device_session_bindings (user_id, device_id, session_device_id, binding_sig, bound_at)
     VALUES (?, 'pixel-carol', ?, 'x', '2026-10-31T00:00:00.000Z')`,
  ).run(USER, testSessionKey("N".charCodeAt(0)).did);
  run("purge pixel-carol");
  expect(keptKeys()).toEqual(["pixel-carol"]);
  run("admit ios-carol through did-n");
  // One device per session.
  expect(binding("pixel-carol")).toBeUndefined();
  expect(keptKeys()).toEqual([]);
  expect(binding("ios-carol")).toBeDefined();
});
