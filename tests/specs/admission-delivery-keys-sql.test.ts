/**
 * A device admitted by a JOIN or a RECOVERY is registered with its delivery
 * keys, EXECUTED (migration 0204).
 *
 * The credential commits to the device's delivery key by hash; the keys travel
 * beside it. A genesis and a renewal write them with the credential row in one
 * request. A join (device.join-request → device.approve) and a recovery
 * (recovery.start → recovery.complete) present the credential in one request
 * and register it in another, so the keys wait in the request row in between.
 * Before migration 0204 gave them a place, the approval wrote the credential
 * row with none: prekeys.fetch served an empty commitment, the sender refused
 * the bundle, and no session to a joined or recovered device could be made.
 *
 * The statements are the functions' own — written to tests/vectors/ by each
 * function's Go test, which fails when the code stops producing them
 * (device-join-request-ops, device-approve-ops, recovery-start-ops,
 * recovery-complete-ops) — run in order against a real SQLite with
 * db/schema.server.sql, a commit failing as the host fails it: whole. The
 * device row they leave is then served as prekeys-fetch's `servedBundle` serves
 * it (its commitment recomputed from the stored keys, "" when they are not
 * keys), and the sender's `establishSession` must open a session from it.
 *
 * The refusals (keys missing, keys the credential does not commit to) are the
 * functions' and are held by their Go tests, where nothing is written.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import nacl from "tweetnacl";

import { establishSession, rpcPrekeyBundle } from "@/core/use-cases/session/establishSession";
import { canonicalSignedPrekey } from "@/data/crypto/v2/canonical";
import { ACCEPTED_SESSION_SUITE_BITS, CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import { decodeCredential } from "@/data/crypto/v2/credentialWire";
import { deliveryKeysHash } from "@/data/crypto/v2/deliveryKey";
import { MlKem } from "@/data/crypto/pqc/MlKem";
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import { X25519_BYTES, MLKEM_PUBLIC_BYTES } from "@/data/crypto/v2/pqxdh";
import { genesis, next, testAccount, testDevice } from "../helpers/rosterChain";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");

interface Op {
  kind: "exec" | "query";
  sql: string;
  args?: unknown[];
}
const vector = (name: string): Op[] =>
  (
    JSON.parse(readFileSync(join(ROOT, "tests", "vectors", `${name}-ops.json`), "utf8")) as {
      ops: Op[];
    }[]
  )[0].ops;

const JOIN = vector("device-join-request");
const APPROVE = vector("device-approve");
const START = vector("recovery-start");
const COMPLETE = vector("recovery-complete");

// The parties of the Go tests that wrote the vectors (oh.NewFakeAccount /
// oh.NewFakeDevice mirror these byte for byte).
const alice = testAccount("user-1", 0x11);
const phone = testDevice(alice, "ios-phone", 0x21);
const tablet = testDevice(alice, "android-tablet", 0x22);
const newPhone = testDevice(alice, "ios-new", 0x23);

type Row = Record<string, unknown>;
let db: DatabaseSync;

/** The host's commit: every statement, rolled back whole at the first that fails. */
function commit(ops: Op[]): number[] {
  const affected: number[] = [];
  db.exec("BEGIN");
  for (const op of ops) {
    try {
      const st = db.prepare(op.sql);
      const args = (op.args ?? []) as never[];
      if (op.kind === "query") st.all(...args);
      else affected.push(Number(st.run(...args).changes));
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  db.exec("COMMIT");
  return affected;
}

const one = (sql: string, ...args: unknown[]) =>
  db.prepare(sql).get(...(args as never[])) as Row | undefined;

/** The keys a request row holds. */
const heldBy = (table: "device_join_requests" | "pending_recoveries", device: string) =>
  one(
    `SELECT delivery_x25519_pub, delivery_mlkem_pub FROM ${table} WHERE user_id = 'user-1' AND device_id = ?`,
    device,
  );

/**
 * prekeys-fetch's `servedBundle` for the stored credential row: the commitment
 * recomputed from the keys stored beside it (`oh.ServedDeliveryKeysHash`), ""
 * for a row holding no keys of the right lengths — with a signed prekey the
 * device signed, as the bundle's second half.
 */
function served(row: Row) {
  const x = fromBase64(String(row.delivery_x25519_pub));
  const m = fromBase64(String(row.delivery_mlkem_pub));
  const suite = Number(row.suite);
  const hash =
    x.length === X25519_BYTES && m.length === MLKEM_PUBLIC_BYTES
      ? toBase64(deliveryKeysHash(suite, x, m))
      : "";
  const spk = {
    suite: CURRENT_SUITE.id,
    // What this build draws into its signed prekeys.
    sessionSuites: ACCEPTED_SESSION_SUITE_BITS,
    deviceId: "ios-new",
    spkId: "spk-1",
    spkSeq: 1,
    x25519SpkPub: nacl.box.keyPair.fromSecretKey(new Uint8Array(32).fill(0x31)).publicKey,
    mlkemSpkPub: MlKem.keygenFromSeed(new Uint8Array(64).fill(0x32)).publicKey,
    createdAt: "2026-09-25T11:00:00.000Z",
  };
  return {
    cred_suite: suite,
    ed25519_pub: row.ed25519_pub,
    x25519_pub: row.x25519_pub,
    mlkem_pub: row.mlkem_pub,
    account_sig: row.account_sig,
    cred_created_at: row.created_at,
    expires_at: row.expires_at,
    delivery_keys_hash: hash,
    delivery_x25519_pub: row.delivery_x25519_pub,
    delivery_mlkem_pub: row.delivery_mlkem_pub,
    spk_suite: spk.suite,
    spk_id: spk.spkId,
    spk_seq: spk.spkSeq,
    session_suites: spk.sessionSuites,
    x25519_spk_pub: toBase64(spk.x25519SpkPub),
    mlkem_spk_pub: toBase64(spk.mlkemSpkPub),
    device_sig: toBase64(nacl.sign.detached(canonicalSignedPrekey(spk), newPhone.secretKey)),
    spk_created_at: spk.createdAt,
    opk_exhausted: true,
  };
}

const credentialRow = () =>
  one(`SELECT * FROM device_credentials WHERE user_id = 'user-1' AND device_id = 'ios-new'`);

/** A sender opening a session to the new phone from what the gateway serves. */
function sessionTo(row: Row, peerRoster: ReturnType<typeof genesis>) {
  const self = nacl.box.keyPair.fromSecretKey(new Uint8Array(32).fill(0x41));
  const eph = nacl.box.keyPair.fromSecretKey(new Uint8Array(32).fill(0x42));
  return establishSession(
    {
      peerUserId: "user-1",
      peerDeviceId: "ios-new",
      domain: "msg",
      peerAccountPublicKey: alice.identity.publicKey,
      peerRoster,
      selfKeys: {
        identitySecret: self.secretKey,
        identityPub: self.publicKey,
        ephemeralSecret: eph.secretKey,
        ephemeralPub: eph.publicKey,
      },
      nowMs: Date.parse("2026-09-26T00:00:00.000Z"),
      floor: 1,
    },
    { prekeyBundle: rpcPrekeyBundle({ invoke: jest.fn().mockResolvedValue(served(row)) }) },
  );
}

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
});
afterEach(() => db.close());

describe("a joined device is registered with its delivery keys", () => {
  // The roster the approval stores: v3 adds the new phone (the Go test's g, v2,
  // then the approval's link).
  const g = genesis(alice, phone);
  const v2 = next(alice, g, { add: [tablet], by: phone });
  const v3 = next(alice, v2, { add: [newPhone], by: phone });

  /** The request, its code transcript completed, then the approval. */
  function joinAndApprove() {
    commit(JOIN);
    // device-join-challenge and device-join-reveal: the approver's nonce and
    // the device's revealed one, which the approval's guard asks for.
    db.exec(
      `UPDATE device_join_requests SET nonce_a = 'a', nonce_d = 'd' WHERE device_id = 'ios-new'`,
    );
    return commit(APPROVE);
  }

  test("the request holds the keys its credential commits to", () => {
    commit(JOIN);
    // MUTATION: device-join-request not storing the keys it was sent.
    expect(heldBy("device_join_requests", "ios-new")).toEqual({
      delivery_x25519_pub: toBase64(newPhone.delivery.x25519Pub),
      delivery_mlkem_pub: toBase64(newPhone.delivery.mlkemPub),
    });
    const stored = one(`SELECT credential FROM device_join_requests WHERE device_id = 'ios-new'`)!;
    expect(decodeCredential(fromBase64(String(stored.credential))).deliveryKeysHash).toEqual(
      newPhone.delivery.hash,
    );
  });

  test("the approval writes them onto the credential row and the request lets go of them", () => {
    const affected = joinAndApprove();
    expect(affected[0]).toBe(1); // the roster landed
    expect(affected[1]).toBe(1); // ... with the credential row

    const row = credentialRow()!;
    // MUTATION: device-approve writing oh.DeliveryKeys{} (the gap).
    expect({ x: row.delivery_x25519_pub, m: row.delivery_mlkem_pub }).toEqual({
      x: toBase64(newPhone.delivery.x25519Pub),
      m: toBase64(newPhone.delivery.mlkemPub),
    });
    // MUTATION: the approved request keeping a second copy.
    expect(heldBy("device_join_requests", "ios-new")).toEqual({
      delivery_x25519_pub: "",
      delivery_mlkem_pub: "",
    });
    expect(one(`SELECT status FROM device_join_requests WHERE device_id = 'ios-new'`)).toEqual({
      status: "approved",
    });
  });

  test("prekeys.fetch serves the commitment the credential signed, and a session to the device opens", async () => {
    joinAndApprove();
    const row = credentialRow()!;
    expect(served(row).delivery_keys_hash).toBe(toBase64(newPhone.delivery.hash));

    const established = await sessionTo(row, v3);

    // MUTATION: the credential row written without keys — the served
    // commitment is "", and the sender refuses the bundle.
    if (!established.ok) throw new Error(`refused: ${established.reason}`);
    expect(established.headerBytes.length).toBeGreaterThan(0);
  });

  test("a row registered without keys (the gap) serves no commitment, and no session opens", async () => {
    joinAndApprove();
    db.exec(
      `UPDATE device_credentials SET delivery_x25519_pub = '', delivery_mlkem_pub = '' WHERE device_id = 'ios-new'`,
    );

    const established = await sessionTo(credentialRow()!, v3);

    // The control: the spec above can see the failure it rules out.
    expect(established.ok).toBe(false);
  });

  test("another device's request that ran out of time lets go of its keys when it is closed", () => {
    db.exec(`INSERT INTO device_join_requests
               (user_id, device_id, credential, request_sig, platform, display_name, commit_value,
                status, created_at, expires_at_ms, delivery_x25519_pub, delivery_mlkem_pub)
             VALUES ('user-1', 'android-old', 'c', 's', 'android', 'Pixel', 'k', 'pending',
                     '2026-09-25T09:00:00.000Z', 1, 'x', 'm')`);

    commit(JOIN);

    // MUTATION: the expiry leaving the keys on a row that will admit nothing.
    expect(one(`SELECT status FROM device_join_requests WHERE device_id = 'android-old'`)).toEqual({
      status: "expired",
    });
    expect(heldBy("device_join_requests", "android-old")).toEqual({
      delivery_x25519_pub: "",
      delivery_mlkem_pub: "",
    });
  });
});

describe("a recovered device is registered with its delivery keys", () => {
  // The recovery link both vectors were made from: the new phone added, the
  // lost phone removed, under R.
  const g = genesis(alice, phone);
  const recovery = next(alice, g, { add: [newPhone], remove: ["ios-phone"], by: "recovery" });

  test("the start holds the keys, the completion writes them onto the credential row and lets go of them", () => {
    commit(START);
    // MUTATION: recovery-start not holding the keys it was sent.
    expect(heldBy("pending_recoveries", "ios-new")).toEqual({
      delivery_x25519_pub: toBase64(newPhone.delivery.x25519Pub),
      delivery_mlkem_pub: toBase64(newPhone.delivery.mlkemPub),
    });

    const affected = commit(COMPLETE);
    expect(affected[0]).toBe(1); // the roster landed
    expect(affected[1]).toBe(1); // ... with the credential row

    const row = credentialRow()!;
    // MUTATION: recovery-complete writing oh.DeliveryKeys{} (the gap).
    expect({ x: row.delivery_x25519_pub, m: row.delivery_mlkem_pub }).toEqual({
      x: toBase64(newPhone.delivery.x25519Pub),
      m: toBase64(newPhone.delivery.mlkemPub),
    });
    // MUTATION: the completed recovery keeping a second copy.
    expect(heldBy("pending_recoveries", "ios-new")).toEqual({
      delivery_x25519_pub: "",
      delivery_mlkem_pub: "",
    });
  });

  test("prekeys.fetch serves the commitment the credential signed, and a session to the device opens", async () => {
    commit(START);
    commit(COMPLETE);
    const row = credentialRow()!;
    expect(served(row).delivery_keys_hash).toBe(toBase64(newPhone.delivery.hash));

    const established = await sessionTo(row, recovery);

    if (!established.ok) throw new Error(`refused: ${established.reason}`);
    expect(established.headerBytes.length).toBeGreaterThan(0);
  });

  test("the start's withdrawal of the phone's join request takes the keys that request held", () => {
    db.exec(`INSERT INTO device_join_requests
               (user_id, device_id, credential, request_sig, platform, display_name, commit_value,
                status, created_at, expires_at_ms, delivery_x25519_pub, delivery_mlkem_pub)
             VALUES ('user-1', 'ios-new', 'c', 's', 'ios', 'iPhone', 'k', 'pending',
                     '2026-09-25T10:00:00.000Z', 1, 'x', 'm')`);

    commit(START);

    // MUTATION: the withdrawal leaving the keys on a row that will admit nothing.
    expect(one(`SELECT status FROM device_join_requests WHERE device_id = 'ios-new'`)).toEqual({
      status: "withdrawn",
    });
    expect(heldBy("device_join_requests", "ios-new")).toEqual({
      delivery_x25519_pub: "",
      delivery_mlkem_pub: "",
    });
  });
});
