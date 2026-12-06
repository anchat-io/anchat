/**
 * The one entry point that brings a device into protocol.
 *
 * THE ROSTER DECIDES, NOT THE LOCAL KEYS. The account's own chain, verified
 * here as a peer verifies it, says whether this device is listed; everything
 * follows from that verdict:
 *
 *   no roster   a new account: the recovery words, then genesis — committing
 *               to the R_pub THIS DEVICE recorded, and only if the confirmed
 *               vault's key is that one (the security fix under test: a
 *               server's report of a confirmed vault is never, on its own, the
 *               key a new account is bound to).
 *   not listed  a device joining with the seed: record the choice and send
 *               nothing; with no device listed, no-approver.
 *   listed      a member: nothing waits any more; publish prekeys.
 *   revoked     fail closed: publish nothing, say so.
 *
 * Everything below the use case is REAL: every repository on real SQLite with
 * the real migrations, real signed chains served by a fake `roster.chain`, the
 * production `reviewOwnRoster`, `publishGenesis`, `requestJoin` (the choice's
 * approve button) and
 * `publishPrekeys`. Only the network is a fake.
 */
import { ACCEPTED_SESSION_SUITE_BITS } from "@/data/crypto/v2/cipherSuite";
import { memoryDeliveryKeyStore } from "../helpers/deliveryKeyStore";
import { PRODUCTION_POLICY } from "@/data/crypto/v2/rosterPolicy";
import { ServerClock } from "@/infrastructure/time/ServerClock";
import { PRODUCTION_SPK_POLICY } from "@/data/crypto/v2/signedPrekeyPolicy";
import { SignedPrekeyMarkRepository } from "@/data/repositories/SignedPrekeyMarkRepository";
import { resetOffClockDraws } from "@/core/use-cases/deviceIdentity/reconcileSignedPrekey";
import { ensureDeviceIdentity } from "@/core/use-cases/deviceIdentity/ensureDeviceIdentity";
import { requestJoin } from "@/core/use-cases/deviceAdmission/joinAsNewDevice";
import { verifyJoinRequest } from "@/core/use-cases/deviceAdmission/answerJoinRequest";
import { DevicePrekeySecretRepository } from "@/data/repositories/DevicePrekeySecretRepository";
import { JUDGEMENT } from "../helpers/signedPrekeys";
import { OwnDeviceListedRepository } from "@/data/repositories/OwnDeviceListedRepository";
import { OwnHandoverRepository } from "@/data/repositories/OwnHandoverRepository";
import { OwnRosterRepository } from "@/data/repositories/OwnRosterRepository";
import { OwnDeviceCredentialRepository } from "@/data/repositories/OwnDeviceCredentialRepository";
import {
  OwnDeviceAdmissionRepository,
  type AdmissionStatus,
} from "@/data/repositories/OwnDeviceAdmissionRepository";
import { RosterRevokedIdRepository } from "@/data/repositories/RosterRevokedIdRepository";
import { RatchetSessionRepository } from "@/data/repositories/RatchetSessionRepository";
import { GroupRekeyOwedRepository } from "@/data/repositories/GroupRekeyOwedRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { RECOVERY_KDF_PARAMS } from "@/data/crypto/v2/recoveryVault";
import { MAX_DEVICES_PER_ACCOUNT } from "@/data/crypto/v2/rosterPolicy";
import { credentialHash, rosterEntryFor, type SignedRoster } from "@/data/crypto/v2/roster";
import { acceptGenesis, NO_RECOVERY_KEY } from "@/data/crypto/v2/rosterChain";
import { parseRosterBlob } from "@/data/crypto/v2/rosterWire";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { RpcError } from "@/infrastructure/sync/types";
import { makeTestDb, type TestDb } from "../helpers/sqlite";
import {
  cosignerOf,
  genesis,
  next,
  storedKeysOf,
  testAccount,
  testDevice,
  wireOf,
  SERVER_NOW_MS,
} from "../helpers/rosterChain";
import { heldSessionKey, refusingSessionKey } from "../helpers/sessionKey";
import type { SessionKeyGate } from "@/infrastructure/auth/sessionKeyGate";

beforeAll(() => runRngHealthCheck());
beforeEach(() => resetOffClockDraws());

const alice = testAccount("11111111-1111-4111-8111-111111111111", 0x61);
const USER = alice.userId;
const self = testDevice(alice, "ios-SELF", 0xb1);
const other = testDevice(alice, "android-OTHER", 0xb2);
const WRAP = new Uint8Array(32).fill(0x2c);
// A month before the helper chains expire: no expiry refresh on these passes.
const NOW = "2026-09-25T12:00:00.000Z";
const NAME = "iPhone 15";
const R_PUB = alice.recovery.publicKey;
const OTHER_R_PUB = new Uint8Array(32).fill(0x0e);

interface Vault {
  confirmed: boolean;
  recoveryPub: Uint8Array | null;
}

interface World {
  /** The account's chain as `roster.chain` serves it; null = NOT_FOUND. */
  chain: SignedRoster[] | null;
  vault: Vault;
  /**
   * What `prekeys.fetch` serves for THIS device: absent = the
   * server holds no signed prekey for it.
   */
  served?: { spk_id: string; spk_seq: number; spk_accepted_at: string };
  /**
   * What `prekeys.count` says the SERVER holds for this device. Absent
   * = a server holding nothing; "unavailable" = it cannot be asked.
   */
  pools?: { msg: number; call: number } | "unavailable";
  /** The session-key gate; absent = a session on this device's own key. */
  sessionKey?: SessionKeyGate;
  /** The label the account's roster holds for this device; absent = NAME. */
  serverName?: string;
}

async function setup(world: World) {
  const db: TestDb = makeTestDb();
  /** Every statement, tagged with the transaction it ran in. */
  const statements: Array<{ tx: number; sql: string; args: readonly unknown[] }> = [];
  let txSeq = 0;
  const sent: Array<{ op: string; payload: Record<string, unknown> }> = [];

  const repos = {
    prekeySecrets: new DevicePrekeySecretRepository(db, JUDGEMENT),
    ownRoster: new OwnRosterRepository(db),
    ownCredential: new OwnDeviceCredentialRepository(db),
    admission: new OwnDeviceAdmissionRepository(db),
    listed: new OwnDeviceListedRepository(),
    handover: new OwnHandoverRepository(db as never),
    revokedIds: new RosterRevokedIdRepository(db),
    sessions: new RatchetSessionRepository(db),
    rekeyOwed: new GroupRekeyOwedRepository(db),
    outbox: new OutboxRepository(db, USER),
    signedPrekeyMarks: new SignedPrekeyMarkRepository(db),
  };

  // This device already holds its keys — the ones the helper chains list.
  const keys = storedKeysOf(alice, self, WRAP);
  await repos.prekeySecrets.insertMany([keys.identity], db.tx() as never);
  await repos.ownCredential.record(keys.credential, db.tx() as never);
  // And the delivery key that credential commits to.
  const deliveryKeys = memoryDeliveryKeyStore();
  await deliveryKeys.write("delivery_key_current", { pair: self.delivery, atMs: Date.parse(NOW) });

  const rpc = {
    invoke: async (op: string, payload: Record<string, unknown> = {}) => {
      sent.push({ op, payload });
      switch (op) {
        case "roster.chain": {
          if (!world.chain) {
            // The refusal carries the server's clock too: a genesis is signed after it.
            throw new RpcError({
              code: "NOT_FOUND",
              message: "no_roster",
              details: { server_now_ms: SERVER_NOW_MS },
            });
          }
          const after = payload.after_version as number;
          const links = world.chain.filter(l => l.rosterVersion > after);
          return {
            links: links.map(l => ({ roster_version: l.rosterVersion, ...wireOf(l) })),
            latest_version: Math.max(after, ...world.chain.map(l => l.rosterVersion)),
            account_public_key: toBase64(alice.identity.publicKey),
            server_now_ms: SERVER_NOW_MS,
            succession_version: 1,
            device_names: { [self.deviceId]: world.serverName ?? NAME },
          };
        }
        case "recovery.vault-status":
          return {
            exists: world.vault.confirmed || world.vault.recoveryPub !== null,
            confirmed: world.vault.confirmed,
            recovery_pub: world.vault.recoveryPub ? toBase64(world.vault.recoveryPub) : null,
            kdf_params: RECOVERY_KDF_PARAMS,
          };
        case "prekeys.fetch":
          if (!world.served) {
            throw new RpcError({
              code: "NOT_FOUND",
              message: "no_signed_prekey",
              details: { reason: "no_signed_prekey" },
            });
          }
          // The server serves the pair's advertisement beside it.
          return { session_suites: ACCEPTED_SESSION_SUITE_BITS, ...world.served };
        case "prekeys.count":
          if (world.pools === "unavailable") {
            throw new RpcError({ code: "NOT_CONNECTED", message: "offline", retryable: true });
          }
          return { device_id: payload.device_id, ...(world.pools ?? { msg: 0, call: 0 }) };
        case "device.join-request":
          return { expires_at_ms: Date.parse(NOW) + 10 * 60 * 1000 };
        default:
          throw new Error(`ensure-device-identity: unexpected op ${op}`);
      }
    },
  };

  const deps = {
    db: {
      runInTransaction: async <T>(fn: (tx: never) => Promise<T>) => {
        const id = ++txSeq;
        const base = db.tx();
        return fn({
          ...base,
          execute: (sql: string, args: readonly unknown[] = []) => {
            statements.push({ tx: id, sql, args });
            return base.execute(sql, args);
          },
        } as never);
      },
    },
    ...repos,
    spkPolicy: PRODUCTION_SPK_POLICY,
    accountIdentity: alice.identity,
    wrapKey: WRAP,
    rpc,
    // The server's clock, measured on the chain read every pass starts with.
    clock: new ServerClock(() => SERVER_NOW_MS),
    // The session runs on this device's own gateway key.
    sessionKey: world.sessionKey ?? heldSessionKey(),
    deliveryKeys,
  };

  /** Put this device on the genesis path, as an earlier pass or the words screen left it. */
  const onGenesisPath = (status: AdmissionStatus, recoveryPub: Uint8Array | null) =>
    repos.admission.put(
      {
        user_id: USER,
        device_id: self.deviceId,
        path: "genesis",
        status,
        sealed_nonce_d: null,
        commit_value: null,
        request_payload: null,
        recovery_pub: recoveryPub ? toBase64(recoveryPub) : null,
        expires_at_ms: null,
        execute_after_ms: null,
        created_at: NOW,
        updated_at: NOW,
      },
      db.tx() as never,
    );

  const run = (deviceName = NAME) =>
    ensureDeviceIdentity(
      {
        userId: USER,
        deviceId: self.deviceId,
        nowIso: NOW,
        policy: PRODUCTION_POLICY,
        deviceName,
        platform: "ios",
      },
      deps as never,
    );

  const outboxRows = () =>
    db.raw.prepare(`SELECT op, status, payload FROM outbox ORDER BY enqueued_at`).all() as Array<{
      op: string;
      status: string;
      payload: string;
    }>;

  return { db, repos, sent, statements, onGenesisPath, run, outboxRows, world, deps };
}

describe("no roster yet: a new account", () => {
  it("asks for the words while the vault is not confirmed, and enqueues nothing", async () => {
    const w = await setup({ chain: null, vault: { confirmed: false, recoveryPub: null } });
    const result = await w.run();

    expect(result).toMatchObject({ roster: "no-roster", admission: "needs-words" });
    expect(result.error).toBeUndefined();
    expect(await w.repos.admission.find(USER, "fresh")).toMatchObject({
      path: "genesis",
      status: "needs-words",
    });
    expect(w.outboxRows()).toEqual([]);
    w.db.close();
  });

  it("asks for the words when a vault was put but never confirmed", async () => {
    // An app killed before the confirm starts over with new words.
    const w = await setup({ chain: null, vault: { confirmed: false, recoveryPub: R_PUB } });
    await w.onGenesisPath("needs-words", R_PUB);
    expect((await w.run()).admission).toBe("needs-words");
    expect(w.outboxRows()).toEqual([]);
    w.db.close();
  });

  it("publishes version 1 committing to the recorded R_pub, with its credential, in ONE transaction with 'publishing'", async () => {
    const w = await setup({ chain: null, vault: { confirmed: true, recoveryPub: R_PUB } });
    await w.onGenesisPath("needs-words", R_PUB);
    const result = await w.run();

    expect(result.error).toBeUndefined();
    expect(result.admission).toBe("publishing");
    const rows = w.outboxRows();
    expect(rows.map(r => r.op)).toEqual(["roster.publish"]);
    const p = JSON.parse(rows[0].payload);
    expect(p.roster_version).toBe(1);
    expect(p.intent).toEqual({ kind: "genesis" });
    expect(p.credential).toBe(storedKeysOf(alice, self, WRAP).credential.credential);
    // The delivery key the credential commits to rides beside it.
    // MUTATION: the genesis payload carries no delivery key — the server refuses it.
    expect(p.delivery_x25519_pub).toBe(toBase64(self.delivery.x25519Pub));
    expect(p.delivery_mlkem_pub).toBe(toBase64(self.delivery.mlkemPub));
    expect(p.account_public_key).toBe(toBase64(alice.identity.publicKey));

    // The link every verifier will accept as this account's root, committing
    // to the R_pub this device recorded.
    const link = parseRosterBlob(p.roster_blob, p.account_sig, p.cosig);
    expect(acceptGenesis(link, USER, alice.identity.publicKey, null).kind).toBe("extended");
    expect(link.recoveryPub).toEqual(R_PUB);
    expect(link.devices).toEqual([rosterEntryFor(self.credential)]);

    // Version 1 and the status move together.
    // MUTATION: moving `setStatus("publishing")` out of the enqueue's
    // transaction puts the two statements in different transactions.
    const enqueue = w.statements.find(s => s.sql.includes("INSERT OR IGNORE INTO outbox"));
    const status = w.statements.find(
      s => s.sql.includes("UPDATE own_device_admission") && s.args[0] === "publishing",
    );
    expect(enqueue).toBeDefined();
    expect(status).toBeDefined();
    expect(status!.tx).toBe(enqueue!.tx);
    expect((await w.repos.admission.find(USER, "fresh"))?.status).toBe("publishing");
    w.db.close();
  });

  it("publishes version 1 committing to NO recovery key when the owner skipped the words", async () => {
    // Words drawn and put, then skipped: the unconfirmed vault is not a reason
    // to wait for words the owner declined.
    const w = await setup({ chain: null, vault: { confirmed: false, recoveryPub: R_PUB } });
    await w.onGenesisPath("needs-words", NO_RECOVERY_KEY);
    const result = await w.run();

    expect(result.admission).toBe("publishing");
    const rows = w.outboxRows();
    expect(rows.map(r => r.op)).toEqual(["roster.publish"]);
    const p = JSON.parse(rows[0].payload);
    const link = parseRosterBlob(p.roster_blob, p.account_sig, p.cosig);
    expect(acceptGenesis(link, USER, alice.identity.publicKey, null).kind).toBe("extended");
    expect(link.recoveryPub).toEqual(NO_RECOVERY_KEY);
    w.db.close();
  });

  it("refuses a skipped-words genesis over a vault another seed holder confirmed", async () => {
    const w = await setup({ chain: null, vault: { confirmed: true, recoveryPub: R_PUB } });
    await w.onGenesisPath("needs-words", NO_RECOVERY_KEY);
    expect((await w.run()).admission).toBe("refused");
    expect(w.outboxRows()).toEqual([]);
    w.db.close();
  });

  it("asks for proof — and enqueues nothing — when the vault is confirmed but this device recorded no key", async () => {
    // Its data was lost between the confirm and the genesis. The server's
    // word about which key the vault holds is not enough to bind an account.
    // MUTATION: falling back to `vault.recoveryPub` when nothing is recorded
    // publishes a genesis here.
    const w = await setup({ chain: null, vault: { confirmed: true, recoveryPub: R_PUB } });
    await w.onGenesisPath("needs-words", null);
    const result = await w.run();

    expect(result.admission).toBe("needs-proof");
    expect(w.outboxRows()).toEqual([]);
    expect((await w.repos.admission.find(USER, "fresh"))?.status).toBe("needs-proof");
    w.db.close();
  });

  it("asks for proof when this device has no admission row at all", async () => {
    const w = await setup({ chain: null, vault: { confirmed: true, recoveryPub: R_PUB } });
    expect((await w.run()).admission).toBe("needs-proof");
    expect(w.outboxRows()).toEqual([]);
    w.db.close();
  });

  it("REFUSES — and enqueues nothing — when the confirmed vault's key is not the one this device recorded", async () => {
    // THE SECURITY FIX. Another holder of the seed confirmed a vault of their
    // own first: its words are not the owner's. Binding the account to that
    // R would hand them the recovery path for good.
    // MUTATION: removing the `constantTimeEqual(recorded, vault.recoveryPub)`
    // check publishes a genesis committing to the recorded key while the
    // server holds another's vault — or, trusting the server, to theirs.
    const w = await setup({ chain: null, vault: { confirmed: true, recoveryPub: OTHER_R_PUB } });
    await w.onGenesisPath("needs-words", R_PUB);
    const result = await w.run();

    expect(result.admission).toBe("refused");
    expect(w.outboxRows()).toEqual([]);
    expect((await w.repos.admission.find(USER, "fresh"))?.status).toBe("refused");
    w.db.close();
  });

  it("stays refused on the next pass, whatever the vault says then", async () => {
    const w = await setup({ chain: null, vault: { confirmed: true, recoveryPub: R_PUB } });
    await w.onGenesisPath("refused", R_PUB);
    expect((await w.run()).admission).toBe("refused");
    expect(w.outboxRows()).toEqual([]);
    w.db.close();
  });

  it("goes refused when the server refused version 1 (a FAILED outbox row)", async () => {
    // The same link would be refused again: said on screen, not retried in
    // silence.
    const w = await setup({ chain: null, vault: { confirmed: true, recoveryPub: R_PUB } });
    await w.onGenesisPath("needs-words", R_PUB);
    await w.run();
    // As the flusher writes a refusal: FAILED and terminal (`markFailed`).
    w.db.raw.exec(
      `UPDATE outbox SET status = 'FAILED', terminal = 1, failed_reason = 'CONFLICT: no'
        WHERE op = 'roster.publish'`,
    );

    const result = await w.run();
    expect(result.admission).toBe("refused");
    expect(w.outboxRows().map(r => [r.op, r.status])).toEqual([["roster.publish", "FAILED"]]);
    w.db.close();
  });

  it("does not call version 1 refused when its send only ran out of attempts (a PARKED row)", async () => {
    // MUTATION: any FAILED row read as a refusal (isParkedRow dropped) — an
    // account whose publish only waited for the network is told it was refused.
    const w = await setup({ chain: null, vault: { confirmed: true, recoveryPub: R_PUB } });
    await w.onGenesisPath("needs-words", R_PUB);
    await w.run();
    w.db.raw.exec(
      `UPDATE outbox SET status = 'FAILED', terminal = 0, failed_reason = 'MAX_ATTEMPTS_EXCEEDED: TIMEOUT'
        WHERE op = 'roster.publish'`,
    );

    const result = await w.run();
    expect(result.admission).not.toBe("refused");
    w.db.close();
  });

  it("keeps publishing, and enqueues nothing new, while version 1 is still on its way", async () => {
    const w = await setup({ chain: null, vault: { confirmed: true, recoveryPub: R_PUB } });
    await w.onGenesisPath("needs-words", R_PUB);
    await w.run();
    const result = await w.run();
    expect(result.admission).toBe("publishing");
    expect(w.outboxRows()).toHaveLength(1);
    w.db.close();
  });

  it("keeps publishing, and enqueues nothing new, when version 1 LANDED and the prune window passed before the roster was seen", async () => {
    // The ack came (SYNCED) and this device has not yet read its own roster back
    // — it sat in "Setting up" past the retention window. The boot prune took a
    // SYNCED row for debugging only, the reader found "no row at all", and the
    // account published version 1 a second time.
    const w = await setup({ chain: null, vault: { confirmed: true, recoveryPub: R_PUB } });
    await w.onGenesisPath("needs-words", R_PUB);
    await w.run();
    const old = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    w.db.raw
      .prepare(`UPDATE outbox SET status = 'SYNCED', synced_at = ? WHERE op = 'roster.publish'`)
      .run(old);

    const cut = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
    // MUTATION: the genesis clause dropped from `pruneSynced` — the row goes,
    // and the pass below enqueues a second version 1.
    expect((await w.repos.outbox.pruneSynced(cut)).deleted).toBe(0);
    const result = await w.run();

    expect(result.admission).toBe("publishing");
    expect(w.outboxRows().map(r => [r.op, r.status])).toEqual([["roster.publish", "SYNCED"]]);
    w.db.close();
  });

  it("publishes again when 'publishing' is recorded but the enqueue never landed", async () => {
    // MUTATION: returning "publishing" on a missing row leaves the account
    // with no genesis on its way, forever.
    const w = await setup({ chain: null, vault: { confirmed: true, recoveryPub: R_PUB } });
    await w.onGenesisPath("publishing", R_PUB);
    const result = await w.run();

    expect(result.admission).toBe("publishing");
    const rows = w.outboxRows();
    expect(rows.map(r => r.op)).toEqual(["roster.publish"]);
    expect(JSON.parse(rows[0].payload).roster_version).toBe(1);
    w.db.close();
  });
});

describe("the session's gateway key", () => {
  it("a device that has not taken its session's key names itself to nobody: no join request", async () => {
    const gate = refusingSessionKey({ kind: "sign-in", reason: "session-on-another-key" });
    const w = await setup({
      chain: [genesis(alice, other)],
      vault: { confirmed: true, recoveryPub: R_PUB },
      sessionKey: gate,
    });
    const result = await w.run();

    // MUTATION: the claim after beginJoinIfIdle — the request goes through a
    // session on another device's `did`, and its approval admits that one.
    expect(result.sessionKey).toEqual({ kind: "sign-in", reason: "session-on-another-key" });
    expect(result.error).toBe("session key: sign-in:session-on-another-key");
    expect(w.sent.map(s => s.op)).toEqual(["roster.chain"]);
    expect(await w.repos.admission.find(USER, "fresh")).toBeNull();
    expect(gate.asked).toEqual([{ kind: "claim", deviceId: self.deviceId }]);
    w.db.close();
  });

  it("a listed device takes its key before it publishes, and a refusal publishes nothing", async () => {
    const held = heldSessionKey();
    const w = await setup({
      chain: [genesis(alice, self)],
      vault: { confirmed: true, recoveryPub: R_PUB },
      sessionKey: held,
    });
    expect((await w.run()).error).toBeUndefined();
    // It already held its keys: no new identity was asked for.
    expect(held.asked).toEqual([{ kind: "claim", deviceId: self.deviceId }]);

    const refused = await setup({
      chain: [genesis(alice, self)],
      vault: { confirmed: true, recoveryPub: R_PUB },
      sessionKey: refusingSessionKey({ kind: "refuse", takenBy: "ios-other" }),
    });
    expect((await refused.run()).sessionKey).toEqual({ kind: "refuse", takenBy: "ios-other" });
    expect(refused.outboxRows()).toEqual([]);
    expect(refused.sent.map(s => s.op)).toEqual(["roster.chain"]);
    w.db.close();
    refused.db.close();
  });
});

describe("a roster exists", () => {
  /** Nothing in the outbox and no op on the wire that names the account's devices. */
  const asksNobody = (w: Awaited<ReturnType<typeof setup>>) =>
    expect(w.sent.map(s => s.op)).not.toContain("device.join-request");

  it("records the choice and sends NOTHING when the roster does not list this device", async () => {
    const w = await setup({
      chain: [genesis(alice, other)],
      vault: { confirmed: true, recoveryPub: R_PUB },
    });
    const result = await w.run();

    // MUTATION: `requestJoin` on the first pass — every device is alerted and a
    // slot of the day is spent before the owner has said which way in.
    expect(result).toMatchObject({ roster: "missing", admission: "choosing" });
    asksNobody(w);
    expect(await w.repos.admission.find(USER, "fresh")).toMatchObject({
      device_id: self.deviceId,
      path: "join",
      status: "choosing",
      // Nothing to re-send and nothing to open: no nonce, no signed request.
      sealed_nonce_d: null,
      commit_value: null,
      request_payload: null,
      expires_at_ms: null,
    });
    // A joining device publishes nothing of its own.
    expect(w.outboxRows()).toEqual([]);
    w.db.close();
  });

  it("stays on the choice across passes: nothing is asked later by itself either", async () => {
    const w = await setup({
      chain: [genesis(alice, other)],
      vault: { confirmed: true, recoveryPub: R_PUB },
    });
    await w.run();
    w.sent.length = 0;
    expect((await w.run()).admission).toBe("choosing");
    expect((await w.run()).admission).toBe("choosing");
    asksNobody(w);
    w.db.close();
  });

  it("a genesis that lost the race to another device's lands on the choice too", async () => {
    const w = await setup({
      chain: [genesis(alice, other)],
      vault: { confirmed: true, recoveryPub: R_PUB },
    });
    await w.onGenesisPath("publishing", R_PUB);
    const result = await w.run();

    expect(result.admission).toBe("choosing");
    expect(await w.repos.admission.find(USER, "fresh")).toMatchObject({
      path: "join",
      status: "choosing",
      recovery_pub: null,
    });
    asksNobody(w);
    w.db.close();
  });

  it("with no device on the verified head there is no choice: no-approver, and still no request", async () => {
    // The account's only device removed itself: the head lists nobody.
    const g = genesis(alice, other);
    const w = await setup({
      chain: [g, next(alice, g, { remove: [other.deviceId], by: other })],
      vault: { confirmed: true, recoveryPub: R_PUB },
    });
    const result = await w.run();

    // MUTATION: `choosing` whatever the head lists — an owner whose phone was
    // Forgotten is offered an approval no device can give.
    expect(result).toMatchObject({ roster: "missing", admission: "no-approver" });
    asksNobody(w);
    expect(await w.repos.admission.find(USER, "fresh")).toMatchObject({
      path: "join",
      status: "no-approver",
      request_payload: null,
    });
    w.db.close();
  });

  it("a choice made while a device existed becomes no-approver when the head no longer lists one", async () => {
    const g = genesis(alice, other);
    const w = await setup({ chain: [g], vault: { confirmed: true, recoveryPub: R_PUB } });
    expect((await w.run()).admission).toBe("choosing");

    w.world.chain = [g, next(alice, g, { remove: [other.deviceId], by: other })];
    w.sent.length = 0;
    expect((await w.run()).admission).toBe("no-approver");
    expect((await w.repos.admission.find(USER, "fresh"))?.status).toBe("no-approver");
    asksNobody(w);
    w.db.close();
  });

  it("an account already full is told so on the first screen, with no choice the server would refuse", async () => {
    // A head listing as many devices as an account may hold.
    const g = genesis(alice, other);
    let chain = [g];
    for (let i = 1; i < MAX_DEVICES_PER_ACCOUNT; i++) {
      const d = testDevice(alice, `android-FULL-${i}`, 0xc0 + i);
      chain = [...chain, next(alice, chain[chain.length - 1], { add: [d], by: other })];
    }
    const w = await setup({ chain, vault: { confirmed: true, recoveryPub: R_PUB } });
    // MUTATION: `choosing` whatever the count — the owner chooses a way in and is
    // refused only after it, as on the device.
    expect((await w.run()).admission).toBe("device-limit");
    expect((await w.repos.admission.find(USER, "fresh"))?.status).toBe("device-limit");
    asksNobody(w);
    w.db.close();
  });

  it("an account that was full when this phone asked offers the choice again once it has room", async () => {
    const g = genesis(alice, other);
    const w = await setup({ chain: [g], vault: { confirmed: true, recoveryPub: R_PUB } });
    expect((await w.run()).admission).toBe("choosing");
    // The server refused the request as DEVICE_LIMIT (joinAsNewDevice); the
    // head this pass verifies lists one device, so there is room now.
    await w.db.execute(`UPDATE own_device_admission SET status = 'device-limit'`);
    w.sent.length = 0;
    // MUTATION: the device-limit branch removed — the phone stays on "full"
    // with no way to ask after a device was removed.
    expect((await w.run()).admission).toBe("choosing");
    expect((await w.repos.admission.find(USER, "fresh"))?.status).toBe("choosing");
    // Nothing is sent until the owner asks.
    asksNobody(w);
    w.db.close();
  });

  it("approving from another device sends exactly one request the approver verifies, and the waiting state follows", async () => {
    const w = await setup({
      chain: [genesis(alice, other)],
      vault: { confirmed: true, recoveryPub: R_PUB },
    });
    await w.run();
    asksNobody(w);

    // The choice screen's "Approve from another device" (`askAgain`).
    const asked = await requestJoin(
      {
        userId: USER,
        cosigner: cosignerOf(alice, self),
        displayName: NAME,
        platform: "ios",
        nowIso: NOW,
        deliveryKeys: self.delivery,
      },
      {
        db: w.deps.db as never,
        rpc: w.deps.rpc as never,
        admission: w.repos.admission,
        wrapKey: WRAP,
        sessionKey: w.deps.sessionKey,
      },
    );
    expect(asked).toBe("requested");
    const requests = w.sent.filter(s => s.op === "device.join-request");
    expect(requests).toHaveLength(1);
    const p = requests[0].payload;
    expect(p.device_id).toBe(self.deviceId);
    expect(
      verifyJoinRequest(
        {
          device_id: p.device_id as string,
          credential: p.credential as string,
          request_sig: p.request_sig as string,
          commit: p.commit as string,
          created_at: p.created_at as string,
          platform: "ios",
          display_name: NAME,
          nonce_a: null,
          nonce_d: null,
          status: "pending",
          expires_at_ms: 0,
        },
        USER,
        alice.identity.publicKey,
      ).kind,
    ).toBe("verified");
    expect(await w.repos.admission.find(USER, "fresh")).toMatchObject({
      path: "join",
      status: "requested",
    });

    // Under way: a later pass does not ask again.
    w.sent.length = 0;
    expect((await w.run()).admission).toBe("requested");
    asksNobody(w);
    w.db.close();
  });

  it("choosing the recovery instead sends no request: the recovery row it starts is left to its own screen", async () => {
    const w = await setup({
      chain: [genesis(alice, other)],
      vault: { confirmed: true, recoveryPub: R_PUB },
    });
    await w.run();
    // What `startRecovery` leaves when the words were typed (the recovery's own
    // calls are tested in recovery.test.ts).
    await w.repos.admission.put(
      {
        user_id: USER,
        device_id: self.deviceId,
        path: "recovery",
        status: "waiting",
        sealed_nonce_d: null,
        commit_value: null,
        request_payload: null,
        recovery_pub: null,
        expires_at_ms: null,
        execute_after_ms: Date.parse(NOW) + 24 * 3600 * 1000,
        created_at: NOW,
        updated_at: NOW,
      },
      w.db.tx() as never,
    );
    w.sent.length = 0;
    expect((await w.run()).admission).toBe("waiting");
    asksNobody(w);
    w.db.close();
  });

  it("clears what was waiting and publishes prekeys once the roster lists this device", async () => {
    const g = genesis(alice, self);
    const w = await setup({ chain: [g], vault: { confirmed: true, recoveryPub: R_PUB } });
    await w.onGenesisPath("publishing", R_PUB);
    const result = await w.run();

    expect(result.error).toBeUndefined();
    expect(result.roster).toBe("current");
    expect(result.admission).toBeUndefined();
    expect(await w.repos.admission.find(USER, "fresh")).toBeNull();
    // The moment it became a device of the account, written once.
    expect(
      w.db.raw.prepare(`SELECT user_id, device_id, listed_at FROM own_device_listed`).all(),
    ).toEqual([{ user_id: USER, device_id: self.deviceId, listed_at: NOW }]);
    // Both pools drawn from empty, and a signed prekey with the first batch.
    expect(result.prekeyBatches.map(b => b.pool)).toContain("msg");
    expect(result.prekeyBatches.map(b => b.pool)).toContain("call");
    expect(result.prekeyBatches[0].signedPrekeyId).not.toBeNull();
    const ops = w.outboxRows().map(r => r.op);
    expect(ops.length).toBeGreaterThan(0);
    expect(new Set(ops)).toEqual(new Set(["prekeys.publish"]));
    // Named as the account already knows it: no rename.
    expect(result.renamed).toBeUndefined();
    w.db.close();
  });

  it("a device that JOINED by approval is owed the hand-over from the head's primary, once (items 8, 12)", async () => {
    const g = genesis(alice, other);
    const w = await setup({
      chain: [g, next(alice, g, { add: [self], by: other })],
      vault: { confirmed: true, recoveryPub: R_PUB },
    });
    const joining = (path: "join" | "genesis") =>
      w.repos.admission.put(
        {
          user_id: USER,
          device_id: self.deviceId,
          path,
          status: path === "join" ? "requested" : "publishing",
          sealed_nonce_d: null,
          commit_value: null,
          request_payload: null,
          recovery_pub: null,
          expires_at_ms: null,
          execute_after_ms: null,
          created_at: NOW,
          updated_at: NOW,
        },
        w.db.tx() as never,
      );
    await joining("join");
    expect((await w.run()).roster).toBe("current");
    const owed = () =>
      w.db.raw
        .prepare(`SELECT user_id, from_device_id, from_device_name FROM own_handover_in`)
        .all();
    // The primary is the device that hands the account over; the roster names no label for it.
    expect(owed()).toEqual([
      { user_id: USER, from_device_id: other.deviceId, from_device_name: "" },
    ]);
    // A later pass finds it listed again: nothing more.
    await w.run();
    expect(owed()).toHaveLength(1);
    // A join that restores from siblings is covered by "Restoring your account…".
    // MUTATION: not begun — the app shows an empty chat list while the restore is on its way.
    expect(
      w.db.raw.prepare(`SELECT path, ended_ms FROM account_restore WHERE user_id = ?`).all(USER),
    ).toEqual([{ path: "join", ended_ms: null }]);
    w.db.close();
  });

  it("a device that was a member before this build (no join on record) is owed no hand-over", async () => {
    const g = genesis(alice, other);
    const w = await setup({
      chain: [g, next(alice, g, { add: [self], by: other })],
      vault: { confirmed: true, recoveryPub: R_PUB },
    });
    expect((await w.run()).roster).toBe("current");
    // MUTATION (recorded for every path): every phone already in the account shows the notice
    // and waits for a hand-over nobody owes it.
    expect(w.db.raw.prepare(`SELECT COUNT(*) AS n FROM own_handover_in`).get()).toEqual({ n: 0 });
    // Nor any restore: nothing was brought back.
    expect(w.db.raw.prepare(`SELECT COUNT(*) AS n FROM account_restore`).get()).toEqual({ n: 0 });
    w.db.close();
  });

  it("renames A -> B -> A as three writes, and a launch does not queue the same rename twice", async () => {
    const world: World = {
      chain: [genesis(alice, self)],
      vault: { confirmed: true, recoveryPub: R_PUB },
      serverName: "A",
    };
    const w = await setup(world);
    const renames = () =>
      w
        .outboxRows()
        .filter(r => r.op === "device.rename")
        .map(r => JSON.parse(r.payload).device_name);
    const settle = () => w.db.raw.prepare(`UPDATE outbox SET status = 'SYNCED'`).run();

    await w.run("B"); // the server holds A: rename to B
    await w.run("B"); // the same label again before it lands: not queued twice
    expect(renames()).toEqual(["B"]);
    settle();
    world.serverName = "B";
    // MUTATION: a key built from the label drops this as a duplicate of the first A.
    await w.run("A");
    settle();
    world.serverName = "A";
    await w.run("B");
    expect(renames()).toEqual(["B", "A", "B"]);
    w.db.close();
  });

  it("tops up on the server's count, not on the secrets this phone holds", async () => {
    const w = await setup({
      chain: [genesis(alice, self)],
      vault: { confirmed: true, recoveryPub: R_PUB },
    });
    await w.run(); // a new device: 100 msg and 30 call secrets drawn and queued
    w.db.raw.prepare(`UPDATE outbox SET status = 'SYNCED'`).run();
    const queuedBefore = w.outboxRows().length;

    // Fetches no handshake followed drained the server; the phone still holds
    // every secret. MUTATION: counting the local secrets draws nothing here.
    w.world.pools = { msg: 4, call: 30 };
    const result = await w.run();

    expect(result.error).toBeUndefined();
    expect(result.prekeyBatches.filter(b => b.pool === "msg").map(b => b.drawn)).toEqual([90, 6]);
    expect(result.prekeyBatches.filter(b => b.pool === "call")).toEqual([]);
    expect(w.outboxRows().length).toBeGreaterThan(queuedBefore);
    expect(result.oneTimePrekeys?.pools.map(p => [p.pool, p.server, p.local])).toEqual([
      ["msg", 4, 100],
      ["call", 30, 30],
    ]);
    w.db.close();
  });

  it("draws nothing and says so when the server's count cannot be read (never 'full', never 0)", async () => {
    const w = await setup({
      chain: [genesis(alice, self)],
      vault: { confirmed: true, recoveryPub: R_PUB },
      pools: "unavailable",
    });
    const result = await w.run();

    expect(result.error).toMatch(/one-time prekey count unavailable/);
    expect(result.oneTimePrekeys?.pools.map(p => p.server)).toEqual([null, null]);
    expect(result.prekeyBatches.filter(b => b.signedPrekeyId === null)).toEqual([]);
    w.db.close();
  });

  it("publishes prekeys that say the day, never the moment this pass ran", async () => {
    // `prekeys.fetch` serves the ids and `created_at` to anyone signed in.
    const w = await setup({
      chain: [genesis(alice, self)],
      vault: { confirmed: true, recoveryPub: R_PUB },
    });
    await w.run();
    const payloads = w
      .outboxRows()
      .filter(r => r.op === "prekeys.publish")
      .map(r => JSON.parse(r.payload) as Record<string, unknown>);
    expect(payloads.length).toBeGreaterThan(0);
    const stamp = String(Date.parse(NOW));
    for (const p of payloads) {
      expect(p.created_at).toBe("2026-09-25T00:00:00.000Z");
      const ids = [
        ...(p.signed_prekey ? [(p.signed_prekey as { spk_id: string }).spk_id] : []),
        ...((p.one_time_prekeys as Array<{ opk_id: string }> | undefined) ?? []).map(o => o.opk_id),
      ];
      expect(ids.length).toBeGreaterThan(0);
      for (const id of ids) expect(id).not.toContain(stamp);
    }
    w.db.close();
  });

  // The signed prekey is numbered, published alone,
  // promoted from the server's own moment, and rotated on the server's clock — on
  // every run, which is every launch, background ones included.
  describe("the signed prekey", () => {
    const listed = () => ({
      chain: [genesis(alice, self)],
      vault: { confirmed: true, recoveryPub: R_PUB },
    });
    const spkPublishes = (w: Awaited<ReturnType<typeof setup>>) =>
      w
        .outboxRows()
        .filter(r => r.op === "prekeys.publish")
        .map(r => JSON.parse(r.payload) as Record<string, unknown>)
        .filter(p => p.signed_prekey);
    const markRows = (w: Awaited<ReturnType<typeof setup>>) =>
      w.db.raw
        .prepare(`SELECT spk_id, spk_seq, accepted_at FROM signed_prekey_marks ORDER BY spk_seq`)
        .all() as Array<{ spk_id: string; spk_seq: number; accepted_at: string | null }>;

    it("publishes the first pair as number 1, alone: one-time prekeys ride in their own requests", async () => {
      const w = await setup(listed());
      await w.run();

      const publishes = spkPublishes(w);
      expect(publishes).toHaveLength(1);
      expect((publishes[0].signed_prekey as { spk_seq: number }).spk_seq).toBe(1);
      // MUTATION: batching them lets a refused rotation take the pool with it.
      expect(publishes[0].one_time_prekeys).toBeUndefined();
      const opkOnly = w
        .outboxRows()
        .map(r => JSON.parse(r.payload) as Record<string, unknown>)
        .filter(p => p.one_time_prekeys);
      expect(opkOnly.length).toBeGreaterThan(0);
      expect(opkOnly.every(p => p.signed_prekey === undefined)).toBe(true);
      expect(markRows(w)).toEqual([
        {
          spk_id: (publishes[0].signed_prekey as { spk_id: string }).spk_id,
          spk_seq: 1,
          accepted_at: null,
        },
      ]);
      w.db.close();
    });

    it("draws nothing more while the first publish is still queued (a second launch before it flushed)", async () => {
      const w = await setup(listed());
      await w.run();
      await w.run();
      expect(spkPublishes(w)).toHaveLength(1);
      w.db.close();
    });

    it("promotes the pair from the server's own moment when the ack never arrived", async () => {
      const w = await setup(listed());
      await w.run();
      const spkId = (spkPublishes(w)[0].signed_prekey as { spk_id: string }).spk_id;
      const acceptedAt = new Date(SERVER_NOW_MS - 3 * 60 * 60 * 1000).toISOString();
      w.world.served = { spk_id: spkId, spk_seq: 1, spk_accepted_at: acceptedAt };

      await w.run();

      expect(markRows(w)).toEqual([{ spk_id: spkId, spk_seq: 1, accepted_at: acceptedAt }]);
      expect(spkPublishes(w)).toHaveLength(1);
      w.db.close();
    });

    it("rotates once the pair is older than the period on the server's clock, numbered above", async () => {
      const w = await setup(listed());
      await w.run();
      const spkId = (spkPublishes(w)[0].signed_prekey as { spk_id: string }).spk_id;
      const old = new Date(SERVER_NOW_MS - 25 * 60 * 60 * 1000).toISOString();
      w.world.served = { spk_id: spkId, spk_seq: 1, spk_accepted_at: old };
      await w.run(); // promotes it, 25 hours old

      await w.run(); // due now

      const seqs = spkPublishes(w).map(p => (p.signed_prekey as { spk_seq: number }).spk_seq);
      expect(seqs).toEqual([1, 2]);
      w.db.close();
    });

    it("does not rotate a pair younger than the period", async () => {
      const w = await setup(listed());
      await w.run();
      const spkId = (spkPublishes(w)[0].signed_prekey as { spk_id: string }).spk_id;
      w.world.served = {
        spk_id: spkId,
        spk_seq: 1,
        spk_accepted_at: new Date(SERVER_NOW_MS - 23 * 60 * 60 * 1000).toISOString(),
      };
      await w.run();
      await w.run();
      expect(spkPublishes(w)).toHaveLength(1);
      w.db.close();
    });
  });

  it("fails closed when the roster revoked this device: an error, and nothing published", async () => {
    const g = genesis(alice, self);
    const withOther = next(alice, g, { add: [other], by: self });
    const out = next(alice, withOther, { remove: [self.deviceId], by: other });
    const w = await setup({
      chain: [g, withOther, out],
      vault: { confirmed: true, recoveryPub: R_PUB },
    });
    const result = await w.run();

    expect(result.roster).toBe("revoked");
    expect(result.error).toMatch(/device revoked/);
    expect(result.prekeyBatches).toEqual([]);
    expect(w.outboxRows()).toEqual([]);
    expect(w.sent.map(s => s.op)).toEqual(["roster.chain"]);
    w.db.close();
  });
});
