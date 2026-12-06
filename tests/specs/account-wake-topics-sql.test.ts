/**
 * Every wake is a topic wake, and the account's wakes reach its standing
 * devices alone.
 *
 * Previously eight kinds of wake (a public group's message, an invitation,
 * a join request, a Space, the badge, a low prekey pool, a subscription, a
 * security alert) were sent to the ACCOUNT through Orama's `push_devices`
 * (account ↔ provider token), each payload naming the account
 * (`recipientUserId`). Now each goes to every standing device of the account
 * that named an alert topic on its mailbox row, one push per device, the
 * device's tag `t` in it and no account.
 *
 * The statement that reads those devices (oh.AccountPushDevicesSQL) and every
 * wake type's legs are written to tests/vectors/account-wake-topics.json by
 * serverless/oramahost/pushdevices_vectors_test.go, which fails when the code
 * stops producing them. Here the statement is EXECUTED against the server
 * schema, and the legs are held to the contract.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");

interface Vectors {
  devices_sql: string;
  test_tag: string;
  types: string[];
  wakes: { type: string; legs: { provider: string; data: Record<string, unknown> }[] }[];
}
const V = JSON.parse(
  readFileSync(join(ROOT, "tests", "vectors", "account-wake-topics.json"), "utf8"),
) as Vectors;

const FUTURE = "2099-01-01T00:00:00.000Z";
const PAST = "2001-01-01T00:00:00.000Z";
const hex = (c: string, n: number) => c.repeat(n);

let db: DatabaseSync;

function credential(user: string, device: string, expiresAt: string) {
  db.prepare(
    `INSERT INTO device_credentials (user_id, device_id, ed25519_pub, x25519_pub, mlkem_pub,
       account_sig, created_at, expires_at) VALUES (?, ?, 'e', 'x', 'm', 's', ?, ?)`,
  ).run(user, device, PAST, expiresAt);
}

let mailboxSeq = 0;
function mailbox(user: string, device: string, topic = hex("a", 64), provider = "apns") {
  mailboxSeq++;
  db.prepare(
    `INSERT INTO mailboxes (mailbox_id, user_id, device_id, push_topic_id, created_min,
       push_provider, push_tag) VALUES (?, ?, ?, ?, 1, ?, ?)`,
  ).run(
    mailboxSeq.toString(16).padStart(32, "0"),
    user,
    device,
    topic,
    topic === "" ? "" : provider,
    topic === "" ? "" : `${device.padEnd(16, "0")}`.slice(0, 16),
  );
}

function roster(user: string, version: number, primary: string) {
  db.prepare(
    `INSERT INTO device_rosters (user_id, roster_version, roster_blob, account_sig, created_at)
     VALUES (?, ?, ?, 's', ?)`,
  ).run(user, version, JSON.stringify({ primary_device_id: primary }), PAST);
}

/** The devices an account wake goes to: (user, device) pairs, as the statement reads them. */
function devices(users: string[], device = ""): string[] {
  const rows = db
    .prepare(
      `SELECT d.user_id || '/' || m.device_id AS who FROM (${V.devices_sql}) d
         JOIN mailboxes m ON m.push_tag = d.push_tag AND m.user_id = d.user_id`,
    )
    .all(JSON.stringify(users), device, device) as { who: string }[];
  return rows.map(r => r.who);
}

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  mailboxSeq = 0;
});
afterEach(() => db.close());

describe("the devices an account wake goes to", () => {
  test("a standing device that named a topic, and no other", () => {
    credential("u1", "phone", FUTURE);
    mailbox("u1", "phone");
    // A device that named no topic yet.
    credential("u1", "tablet", FUTURE);
    mailbox("u1", "tablet", "");
    // A companion whose credential lapsed in a drawer.
    credential("u1", "drawer", PAST);
    mailbox("u1", "drawer");
    // A device the account revoked, whose credential a lost purge left.
    credential("u1", "stolen", FUTURE);
    mailbox("u1", "stolen");
    db.prepare(
      `INSERT INTO revoked_devices (user_id, device_id, revoked_at) VALUES ('u1', 'stolen', ?)`,
    ).run(PAST);
    // A mailbox with no credential at all (a pending device has none).
    mailbox("u1", "pending");
    roster("u1", 1, "phone");
    // MUTATION: the lapse, the revocation or the credential dropped from
    // PushStandingSQL — a phone lapsed, revoked or never admitted is woken.
    expect(devices(["u1"])).toEqual(["u1/phone"]);
  });

  test("a lapsed PRIMARY keeps its wakes while it waits for its revive", () => {
    credential("u1", "primary", PAST);
    mailbox("u1", "primary");
    credential("u1", "companion", PAST);
    mailbox("u1", "companion");
    roster("u1", 1, "companion");
    roster("u1", 2, "primary"); // the NEWEST link names the primary
    // MUTATION: an older link's primary read, or the primary rule dropped.
    expect(devices(["u1"])).toEqual(["u1/primary"]);
  });

  test("every account of a chunk in one statement, each its own; one device when named", () => {
    for (const [u, d] of [
      ["u1", "a"],
      ["u2", "b"],
      ["u3", "c"],
    ]) {
      credential(u, d, FUTURE);
      mailbox(u, d, hex(d, 64));
    }
    credential("u1", "a2", FUTURE);
    mailbox("u1", "a2", hex("e", 64), "ntfy");
    expect(devices(["u1", "u2"]).sort()).toEqual(["u1/a", "u1/a2", "u2/b"]);
    // MUTATION: the device filter dropped — a low pool wakes every device.
    expect(devices(["u1"], "a2")).toEqual(["u1/a2"]);
    expect(devices(["u2"], "a2")).toEqual([]);
  });
});

describe("every wake is addressed to a device, never to an account", () => {
  test("every type of the builder is in the vectors", () => {
    expect(V.wakes.map(w => w.type).sort()).toEqual([...V.types].sort());
  });

  test.each(V.wakes.map(w => [w.type, w] as const))("%s", (_type, wake) => {
    expect(wake.legs.length).toBeGreaterThan(0);
    for (const leg of wake.legs) {
      // MUTATION: the tag dropped, or the account put back on any leg.
      expect(leg.data.t).toBe(V.test_tag);
      expect(leg.data).not.toHaveProperty("recipientUserId");
      for (const key of Object.keys(leg.data)) {
        expect(key.toLowerCase()).not.toMatch(/user|account|wallet/);
      }
    }
  });
});
