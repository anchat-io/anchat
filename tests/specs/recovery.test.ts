/**
 * Recovery — when no device of the account is left (4).
 *
 * R is the one key besides a device that can change the roster, so every step
 * here is about R: that the vault's R is the one the VERIFIED chain commits to
 * (a server could return some other vault), that a refused R does not linger
 * in memory, that the recovery link is one every verifier will extend its
 * chain with, and that the cancel a device sends names the exact pending link.
 *
 * The vault is a real one sealed by the production `prepareRecoveryVault` and
 * served by an in-memory vault server; the chains are real signed chains.
 */
import {
  advanceRecovery,
  cancelRecovery,
  RecoveryThrottledError,
  RecoveryWordsWrongError,
  startRecovery,
  unlockRecoveryKey,
} from "@/core/use-cases/deviceAdmission/recovery";
import { hasDevicesToKeep, recoveryDueNow } from "@/core/use-cases/deviceAdmission/recoverySteps";
import { prepareRecoveryVault } from "@/core/use-cases/deviceAdmission/genesis";
import {
  AdmissionAccountMismatchError,
  admissionInfraFor,
} from "@/core/use-cases/deviceAdmission/admissionAccount";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as vaultModule from "@/data/crypto/v2/recoveryVault";
import { recoveryKeyFromSeed, type RecoveryKeyPair } from "@/data/crypto/v2/recoveryVault";
import { extendChain } from "@/data/crypto/v2/rosterChain";
import { parseRosterBlob } from "@/data/crypto/v2/rosterWire";
import { recoveryCancelBytes } from "@/data/crypto/v2/deviceActionSignatures";
import { verifyDeviceSignature } from "@/data/crypto/v2/joinProtocol";
import { OwnDeviceAdmissionRepository } from "@/data/repositories/OwnDeviceAdmissionRepository";
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { RpcError } from "@/infrastructure/sync/types";
import { GatewayAdmissionPendingError } from "@/infrastructure/auth/gatewayAdmissionState";
import { makeTestDb, type TestDb } from "../helpers/sqlite";
import { fastKdf, recoveryServer } from "../helpers/recoveryServer";
import { cosignerOf, genesis, headOf, next, testAccount, testDevice } from "../helpers/rosterChain";
import { heldSessionKey, refusingSessionKey } from "../helpers/sessionKey";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";

beforeAll(() => runRngHealthCheck());
afterEach(() => jest.restoreAllMocks());

const USER = "11111111-1111-4111-8111-111111111111";
const alice = testAccount(USER, 0x31);
const phone = testDevice(alice, "ios-PHONE", 0x81);
const tablet = testDevice(alice, "android-TABLET", 0x82);
const newPhone = testDevice(alice, "ios-NEW", 0x83);
const SEED = new Uint8Array(64).fill(0x5e);
const NOW = "2026-09-25T10:00:00.000Z";
/** When the recovery link is signed: server time, after the head's. */
const ISSUED_AT = "2026-09-26T00:00:00.000Z";
const NEXT_EXPIRES = "2026-10-26T00:00:00.000Z";

/** The account's R, as the vault would return it: the helper account's recovery key. */
const R: () => RecoveryKeyPair = () => recoveryKeyFromSeed(new Uint8Array(32).fill(0x31 ^ 0xaa));

/** A confirmed vault put by the production code; returns its words and R_pub. */
async function confirmedVault() {
  const server = recoveryServer();
  const kdf = fastKdf();
  const db = makeTestDb();
  const admission = new OwnDeviceAdmissionRepository(db);
  // The words are created on the genesis path; recording R_pub off it throws.
  await admission.put(
    {
      user_id: USER,
      device_id: newPhone.deviceId,
      path: "genesis",
      status: "needs-words",
      sealed_nonce_d: null,
      commit_value: null,
      request_payload: null,
      recovery_pub: null,
      expires_at_ms: null,
      execute_after_ms: null,
      created_at: NOW,
      updated_at: NOW,
    },
    db.tx() as never,
  );
  const prepared = await prepareRecoveryVault(
    { userId: USER, seed: SEED, nowIso: NOW },
    {
      rpc: { invoke: server.invoke } as never,
      kdf,
      db: { runInTransaction: async <T>(fn: (tx: never) => Promise<T>) => fn(db.tx() as never) },
      admission,
    },
  );
  db.close();
  await server.invoke("recovery.vault-confirm", {});
  // The vault is all this spec needs: the R it holds is let go here, as a screen would.
  prepared.recoveryKey.discard();
  return { server, kdf, ...prepared };
}

/** Capture the key `unlockRecoveryKey` builds from the opened vault. */
function captureOpenedKey(): { key: RecoveryKeyPair | null } {
  const real = vaultModule.recoveryKeyFromSeed;
  const box: { key: RecoveryKeyPair | null } = { key: null };
  jest.spyOn(vaultModule, "recoveryKeyFromSeed").mockImplementation(seed => {
    box.key = real(seed);
    return box.key;
  });
  return box;
}

describe("unlockRecoveryKey", () => {
  it("returns R when the words are right and R is the one the chain commits to", async () => {
    const v = await confirmedVault();
    const key = await unlockRecoveryKey(
      { seed: SEED, words: v.words, expectedRecoveryPub: v.recoveryPub },
      { rpc: { invoke: v.server.invoke } as never, kdf: v.kdf },
    );
    expect(key.publicKey).toEqual(v.recoveryPub);
  });

  it("refuses an R the verified chain does not commit to, and zeroes it before throwing", async () => {
    // The server served a vault that opens — but its key is not the chain's
    // R_pub. Signing a recovery with it would be refused by every verifier;
    // and the refused key must not stay in memory.
    // MUTATION: removing the `expectedRecoveryPub` comparison returns the key;
    // removing the two `fill(0)` calls leaves the captured key non-zero.
    const v = await confirmedVault();
    const opened = captureOpenedKey();
    await expect(
      unlockRecoveryKey(
        { seed: SEED, words: v.words, expectedRecoveryPub: alice.recovery.publicKey },
        { rpc: { invoke: v.server.invoke } as never, kdf: v.kdf },
      ),
    ).rejects.toThrow(/not the one this account's roster commits to/);
    expect(opened.key).not.toBeNull();
    expect(opened.key!.seed.every(b => b === 0)).toBe(true);
    expect(opened.key!.secretKey.every(b => b === 0)).toBe(true);
  });

  it("refuses a vault whose key is not the R_pub the server serves beside it", async () => {
    const v = await confirmedVault();
    v.server.stored = { ...v.server.stored!, recovery_pub: toBase64(alice.recovery.publicKey) };
    await expect(
      unlockRecoveryKey(
        { seed: SEED, words: v.words, expectedRecoveryPub: null },
        { rpc: { invoke: v.server.invoke } as never, kdf: v.kdf },
      ),
    ).rejects.toThrow(/not the one this account's roster commits to/);
  });

  it("names wrong words as wrong words", async () => {
    const v = await confirmedVault();
    const wrong = [...v.words];
    wrong[0] = wrong[0] === "abandon" ? "ability" : "abandon";
    await expect(
      unlockRecoveryKey(
        { seed: SEED, words: wrong, expectedRecoveryPub: v.recoveryPub },
        { rpc: { invoke: v.server.invoke } as never, kdf: v.kdf },
      ),
    ).rejects.toBeInstanceOf(RecoveryWordsWrongError);
  });

  it("names a throttle with the server's wait", async () => {
    // One attempt per 10 s is not a lock, and not wrong words: the screen
    // says "wait", for as long as the server says.
    // MUTATION: ignoring `details.retry_after_ms` reports the 10 s default.
    const v = await confirmedVault();
    v.server.failNextUnlock(
      new RpcError({
        code: "RATE_LIMITED",
        message: "one recovery attempt per 10 seconds",
        retryable: true,
        details: { retry_after_ms: 4_200 },
      }),
    );
    const err = await unlockRecoveryKey(
      { seed: SEED, words: v.words, expectedRecoveryPub: v.recoveryPub },
      { rpc: { invoke: v.server.invoke } as never, kdf: v.kdf },
    ).catch(e => e);
    expect(err).toBeInstanceOf(RecoveryThrottledError);
    expect((err as RecoveryThrottledError).retryAfterMs).toBe(4_200);
  });

  it("waits the 10 s default when the throttle names no wait", async () => {
    const v = await confirmedVault();
    v.server.failNextUnlock(new RpcError({ code: "RATE_LIMITED", message: "slow down" }));
    const err = await unlockRecoveryKey(
      { seed: SEED, words: v.words, expectedRecoveryPub: v.recoveryPub },
      { rpc: { invoke: v.server.invoke } as never, kdf: v.kdf },
    ).catch(e => e);
    expect((err as RecoveryThrottledError).retryAfterMs).toBe(10_000);
  });

  it("refuses an account with no confirmed vault before running the KDF", async () => {
    const server = recoveryServer();
    const kdf = fastKdf();
    await expect(
      unlockRecoveryKey(
        {
          seed: SEED,
          words: ["abandon", "ability", "able", "about", "above", "absent"],
          expectedRecoveryPub: null,
        },
        { rpc: { invoke: server.invoke } as never, kdf },
      ),
    ).rejects.toThrow(/no confirmed recovery vault/);
    expect(kdf).not.toHaveBeenCalled();
  });
});

describe("startRecovery", () => {
  const g = genesis(alice, phone);
  const withTablet = next(alice, g, { add: [tablet], by: phone });

  function harness(executeAfterMs = Date.parse(NOW) + 24 * 3600 * 1000) {
    const db = makeTestDb();
    const admission = new OwnDeviceAdmissionRepository(db);
    const sent: Array<{ op: string; payload: Record<string, unknown> }> = [];
    return {
      db,
      admission,
      sent,
      deps: {
        db: { runInTransaction: async <T>(fn: (tx: never) => Promise<T>) => fn(db.tx() as never) },
        rpc: {
          invoke: async (op: string, payload: Record<string, unknown>) => {
            sent.push({ op, payload });
            return { execute_after_ms: executeAfterMs };
          },
        } as never,
        admission,
        accountIdentity: alice.identity,
        sessionKey: heldSessionKey(),
      },
    };
  }

  it("starts only through a session on the gateway key this device took", async () => {
    const h = harness();
    const gate = refusingSessionKey({ kind: "renew", reason: "unrecorded" });
    // MUTATION: no claim before `recovery.start` — the completion admits the
    // session it was started through, on a `did` an earlier device used.
    await expect(
      startRecovery(
        {
          userId: USER,
          head: headOf(alice, [g, withTablet]),
          recoveryKey: R(),
          cosigner: cosignerOf(alice, newPhone),
          keepDeviceIds: [],
          nowIso: NOW,
          issuedAt: ISSUED_AT,
          rosterExpiresAt: NEXT_EXPIRES,
          deliveryKeys: newPhone.delivery,
        },
        { ...h.deps, sessionKey: gate },
      ),
    ).rejects.toThrow(/recovery held: session key renew:unrecorded/);
    expect(h.sent).toEqual([]);
    expect(gate.asked).toEqual([{ kind: "proveBinding", deviceId: newPhone.deviceId }]);
    h.db.close();
  });

  it("builds a recovery-authorized link that extends the head, revoking every device not kept", async () => {
    // MUTATION: signing with anything but R (or building on anything but
    // head.hash) makes `extendChain` refuse the link.
    const head = headOf(alice, [g, withTablet]);
    const h = harness();
    await startRecovery(
      {
        userId: USER,
        head,
        recoveryKey: R(),
        cosigner: cosignerOf(alice, newPhone),
        keepDeviceIds: [tablet.deviceId],
        nowIso: NOW,
        issuedAt: ISSUED_AT,
        rosterExpiresAt: NEXT_EXPIRES,
        deliveryKeys: newPhone.delivery,
      },
      h.deps,
    );

    expect(h.sent.map(s => s.op)).toEqual(["recovery.start"]);
    const p = h.sent[0].payload;
    const link = parseRosterBlob(
      p.roster_blob as string,
      p.account_sig as string,
      p.cosig as string,
    );
    expect(extendChain(head, link, alice.identity.publicKey).kind).toBe("extended");
    expect(link.authorization).toEqual({ kind: "recovery" });
    expect(link.devices.map(d => d.deviceId)).toEqual([tablet.deviceId, newPhone.deviceId]);
    expect(link.revoked).toEqual([
      { deviceId: phone.deviceId, revokedAt: ISSUED_AT, profileAtRemoval: { state: "unverified" } },
    ]);
    // The server registers the new device's credential with the pending link.
    expect(p.credential).toBe(toBase64(cosignerOf(alice, newPhone).credentialBytes));
    h.db.close();
  });

  it("a recovery's removals commit to no profile ('unverified'), sent once", async () => {
    const head = headOf(alice, [g, withTablet]);
    const h = harness();
    await startRecovery(
      {
        userId: USER,
        head,
        recoveryKey: R(),
        cosigner: cosignerOf(alice, newPhone),
        keepDeviceIds: [],
        nowIso: NOW,
        issuedAt: ISSUED_AT,
        rosterExpiresAt: NEXT_EXPIRES,
        deliveryKeys: newPhone.delivery,
      },
      h.deps,
    );
    // The recovering device reads nothing while pending, so it verified nothing: the chain rule
    // refuses a recovery link that claims otherwise (the known residual).
    expect(h.sent.map(s => s.op)).toEqual(["recovery.start"]);
    const link = parseRosterBlob(
      h.sent[0].payload.roster_blob as string,
      h.sent[0].payload.account_sig as string,
      h.sent[0].payload.cosig as string,
    );
    expect(link.revoked.map(r => r.profileAtRemoval)).toEqual([
      { state: "unverified" },
      { state: "unverified" },
    ]);
    h.db.close();
  });

  it("carries the delivery keys its credential commits to", async () => {
    const h = harness();
    await startRecovery(
      {
        userId: USER,
        head: headOf(alice, [g, withTablet]),
        recoveryKey: R(),
        cosigner: cosignerOf(alice, newPhone),
        keepDeviceIds: [],
        nowIso: NOW,
        issuedAt: ISSUED_AT,
        rosterExpiresAt: NEXT_EXPIRES,
        deliveryKeys: newPhone.delivery,
      },
      h.deps,
    );
    // MUTATION: the keys left out — recovery-start refuses the start
    // `delivery_keys_missing`, and the completion would have nothing to register.
    expect({
      x: h.sent[0].payload.delivery_x25519_pub,
      m: h.sent[0].payload.delivery_mlkem_pub,
    }).toEqual({
      x: toBase64(newPhone.delivery.x25519Pub),
      m: toBase64(newPhone.delivery.mlkemPub),
    });
    h.db.close();
  });

  it("starts nothing with delivery keys its credential does not commit to", async () => {
    const h = harness();
    // MUTATION: the check removed — a start the server refuses by name.
    await expect(
      startRecovery(
        {
          userId: USER,
          head: headOf(alice, [g, withTablet]),
          recoveryKey: R(),
          cosigner: cosignerOf(alice, newPhone),
          keepDeviceIds: [],
          nowIso: NOW,
          issuedAt: ISSUED_AT,
          rosterExpiresAt: NEXT_EXPIRES,
          deliveryKeys: tablet.delivery,
        },
        h.deps,
      ),
    ).rejects.toThrow(/delivery_keys_mismatch/);
    expect(h.sent).toEqual([]);
    h.db.close();
  });

  it("does NOT zero R — the caller drops it once the server has taken the link", async () => {
    // A start refused in transit is retried with the same R, not a second
    // unlock (another counted attempt, another alert).
    // MUTATION: zeroing `recoveryKey` inside startRecovery fails this.
    const head = headOf(alice, [g, withTablet]);
    const h = harness();
    const key = R();
    await startRecovery(
      {
        userId: USER,
        head,
        recoveryKey: key,
        cosigner: cosignerOf(alice, newPhone),
        keepDeviceIds: [],
        nowIso: NOW,
        issuedAt: ISSUED_AT,
        rosterExpiresAt: NEXT_EXPIRES,
        deliveryKeys: newPhone.delivery,
      },
      h.deps,
    );
    expect(key.secretKey.some(b => b !== 0)).toBe(true);
    expect(key.seed.some(b => b !== 0)).toBe(true);
    h.db.close();
  });

  it("records this device as waiting on the recovery path, until the server's time", async () => {
    const head = headOf(alice, [g, withTablet]);
    const due = Date.parse(NOW) + 24 * 3600 * 1000;
    const h = harness(due);
    const res = await startRecovery(
      {
        userId: USER,
        head,
        recoveryKey: R(),
        cosigner: cosignerOf(alice, newPhone),
        keepDeviceIds: [],
        nowIso: NOW,
        issuedAt: ISSUED_AT,
        rosterExpiresAt: NEXT_EXPIRES,
        deliveryKeys: newPhone.delivery,
      },
      h.deps,
    );
    expect(res).toEqual({ executeAfterMs: due });
    expect(await h.admission.find(USER, "fresh")).toMatchObject({
      device_id: newPhone.deviceId,
      path: "recovery",
      status: "waiting",
      execute_after_ms: due,
    });
    h.db.close();
  });

  // An account whose only device was Forgotten has nothing to keep
  // and nobody to stop the recovery; the server makes it due at the moment it
  // starts, and the row records that deadline, not a day.
  it("starts from a head that lists no device: a link of the new device alone, due at the server's now", async () => {
    const gone = next(alice, g, { remove: [phone.deviceId], by: phone });
    const head = headOf(alice, [g, gone]);
    expect(head.roster.devices).toEqual([]);
    expect(hasDevicesToKeep(head.roster.devices)).toBe(false);
    const startedAt = Date.parse(NOW);
    const h = harness(startedAt);
    const res = await startRecovery(
      {
        userId: USER,
        head,
        recoveryKey: R(),
        cosigner: cosignerOf(alice, newPhone),
        keepDeviceIds: [],
        nowIso: NOW,
        issuedAt: ISSUED_AT,
        rosterExpiresAt: NEXT_EXPIRES,
        deliveryKeys: newPhone.delivery,
      },
      h.deps,
    );

    const p = h.sent[0].payload;
    const link = parseRosterBlob(
      p.roster_blob as string,
      p.account_sig as string,
      p.cosig as string,
    );
    expect(extendChain(head, link, alice.identity.publicKey).kind).toBe("extended");
    expect(link.devices.map(d => d.deviceId)).toEqual([newPhone.deviceId]);
    // The earlier revocations stand; nobody new is revoked.
    expect(link.revoked).toEqual(head.roster.revoked);
    expect(res).toEqual({ executeAfterMs: startedAt });
    expect(await h.admission.find(USER, "fresh")).toMatchObject({
      path: "recovery",
      status: "waiting",
      execute_after_ms: startedAt,
    });
    h.db.close();
  });

  it("records nothing when the server refuses the start", async () => {
    // Nothing is pending on the server, so nothing waits here.
    const head = headOf(alice, [g, withTablet]);
    const h = harness();
    h.deps.rpc = {
      invoke: async () => {
        throw new RpcError({ code: "CONFLICT", message: "recovery_pending" });
      },
    } as never;
    await expect(
      startRecovery(
        {
          userId: USER,
          head,
          recoveryKey: R(),
          cosigner: cosignerOf(alice, newPhone),
          keepDeviceIds: [],
          nowIso: NOW,
          issuedAt: ISSUED_AT,
          rosterExpiresAt: NEXT_EXPIRES,
          deliveryKeys: newPhone.delivery,
        },
        h.deps,
      ),
    ).rejects.toThrow(/recovery_pending/);
    expect(await h.admission.find(USER, "fresh")).toBeNull();
    h.db.close();
  });

  it("refuses to bring back a device id the chain ever revoked", async () => {
    const out = next(alice, withTablet, { remove: [tablet.deviceId], by: phone });
    const head = headOf(alice, [g, withTablet, out]);
    const h = harness();
    await expect(
      startRecovery(
        {
          userId: USER,
          head,
          recoveryKey: R(),
          cosigner: cosignerOf(alice, tablet),
          keepDeviceIds: [],
          nowIso: NOW,
          issuedAt: ISSUED_AT,
          rosterExpiresAt: NEXT_EXPIRES,
          deliveryKeys: tablet.delivery,
        },
        h.deps,
      ),
    ).rejects.toThrow(/revoked and can never be active again/);
    expect(h.sent).toEqual([]);
    h.db.close();
  });
});

describe("advanceRecovery", () => {
  const DUE = Date.parse(NOW) + 24 * 3600 * 1000;

  async function harness(
    complete: () => unknown,
    pending: Record<string, unknown> | null = {},
    becomeActive: () => Promise<void> = async () => {},
  ) {
    const db = makeTestDb();
    const admission = new OwnDeviceAdmissionRepository(db);
    await admission.put(
      {
        user_id: USER,
        device_id: newPhone.deviceId,
        path: "recovery",
        status: "waiting",
        sealed_nonce_d: null,
        commit_value: null,
        request_payload: null,
        recovery_pub: null,
        expires_at_ms: null,
        execute_after_ms: DUE,
        created_at: NOW,
        updated_at: NOW,
      },
      db.tx() as never,
    );
    const ops: string[] = [];
    /** What the session's admission at the gateway was asked. */
    const gateway: string[] = [];
    /** Each deletion of the profile escrow's opening key, with why. */
    const escrowKeyDeleted: string[] = [];
    return {
      db,
      admission,
      ops,
      gateway,
      escrowKeyDeleted,
      run: (nowMs = DUE + 1) =>
        advanceRecovery(
          { userId: USER, deviceId: newPhone.deviceId, nowMs, nowIso: NOW },
          {
            db: {
              runInTransaction: async <T>(fn: (tx: never) => Promise<T>) => fn(db.tx() as never),
            },
            rpc: {
              invoke: async (op: string) => {
                ops.push(op);
                if (op === "recovery.status") {
                  return {
                    pending:
                      pending === null
                        ? null
                        : {
                            device_id: newPhone.deviceId,
                            roster_version: 3,
                            pending_hash: toBase64(new Uint8Array(32).fill(7)),
                            execute_after_ms: DUE,
                            cancelled: false,
                            completed: false,
                            ...pending,
                          },
                  };
                }
                return complete();
              },
            } as never,
            admission,
            gateway: {
              becomeActive: async () => {
                gateway.push("becomeActive");
                await becomeActive();
              },
            },
            escrowOpeningKey: {
              discardOpeningKey: async why => void escrowKeyDeleted.push(why),
            },
          },
        ),
    };
  }

  it("a recovery that ends without this device deletes the escrow's opening key; a completed one keeps it", async () => {
    // MUTATION: the key left on cancel — a cancelled recovery's device keeps a key that opens
    // the account's profile escrow for 30 days.
    const cancelled = await harness(conflict("recovery_cancelled"));
    expect(await cancelled.run()).toEqual({ kind: "cancelled" });
    expect(cancelled.escrowKeyDeleted).toEqual(["recovery-cancelled"]);
    const stale = await harness(() => ({}), { stale: true });
    expect(await stale.run()).toEqual({ kind: "stale" });
    expect(stale.escrowKeyDeleted).toEqual(["recovery-stale"]);
    const full = await harness(() => {
      throw new RpcError({ code: "DEVICE_LIMIT", message: "device_limit" });
    });
    expect(await full.run()).toEqual({ kind: "device-limit" });
    expect(full.escrowKeyDeleted).toEqual(["recovery-device-limit"]);
    // Completed: the key is what the restore opens the escrow with — kept.
    const done = await harness(() => ({}));
    expect(await done.run()).toEqual({ kind: "completed" });
    expect(done.escrowKeyDeleted).toEqual([]);
    // Replaced by another recovery (no row of ours on file): its purpose ended.
    const replaced = await harness(() => ({}), null);
    expect(await replaced.run()).toEqual({ kind: "completed" });
    expect(replaced.escrowKeyDeleted).toEqual(["recovery-replaced"]);
    // Waiting: nothing ends, nothing is deleted.
    const waiting = await harness(() => ({}));
    expect(await waiting.run(DUE - 1)).toMatchObject({ kind: "waiting" });
    expect(waiting.escrowKeyDeleted).toEqual([]);
  });

  const conflict = (reason: string) => () => {
    throw new RpcError({ code: "CONFLICT", message: reason, details: { reason } });
  };

  it("keeps waiting before the server's time, without asking to complete", async () => {
    const h = await harness(() => ({}));
    expect(await h.run(DUE - 1)).toEqual({ kind: "waiting", executeAfterMs: DUE });
    expect(h.ops).toEqual(["recovery.status"]);
    h.db.close();
  });

  // A recovery with no device to stop it is due the moment it
  // started; the first check completes it, with no waiting screen in between.
  it("completes at the very moment it is due, and not a millisecond before", async () => {
    const h = await harness(() => ({}));
    expect(await h.run(DUE - 1)).toEqual({ kind: "waiting", executeAfterMs: DUE });
    expect(await h.run(DUE)).toEqual({ kind: "completed" });
    expect(h.ops).toEqual(["recovery.status", "recovery.status", "recovery.complete"]);
    h.db.close();
  });

  it("completes when due", async () => {
    const h = await harness(() => ({}));
    expect(await h.run()).toEqual({ kind: "completed" });
    expect(h.ops).toEqual(["recovery.status", "recovery.complete"]);
    h.db.close();
  });

  // A recovery that completes is two admissions, as an approval is.
  // The token held is the restricted one until a refresh after the gateway's
  // admission, so "completed" waits for the session to have become a full one.
  it("reports completion only once the session has become a full one at the gateway", async () => {
    const h = await harness(
      () => ({}),
      {},
      async () => {
        throw new GatewayAdmissionPendingError();
      },
    );
    // MUTATION: returning completed without asking the gateway.
    await expect(h.run()).rejects.toBeInstanceOf(GatewayAdmissionPendingError);
    expect(h.gateway).toEqual(["becomeActive"]);
    h.db.close();
  });

  it("asks the gateway when the status already reports OUR recovery completed", async () => {
    const h = await harness(() => ({}), { completed: true });
    expect(await h.run()).toEqual({ kind: "completed" });
    expect(h.gateway).toEqual(["becomeActive"]);
    expect(h.ops).toEqual(["recovery.status"]);
    h.db.close();
  });

  it("does not ask the gateway for a recovery that is not ours, waiting or refused", async () => {
    const notOurs = await harness(() => ({}), null);
    expect(await notOurs.run()).toEqual({ kind: "completed" });
    expect(notOurs.gateway).toEqual([]);
    notOurs.db.close();

    for (const pending of [{ cancelled: true }, { stale: true }]) {
      const h = await harness(() => ({}), pending);
      await h.run();
      expect(h.gateway).toEqual([]);
      h.db.close();
    }
    const waiting = await harness(() => ({}));
    await waiting.run(DUE - 1);
    expect(waiting.gateway).toEqual([]);
    waiting.db.close();

    const refused = await harness(conflict("recovery_cancelled"));
    await refused.run();
    expect(refused.gateway).toEqual([]);
    refused.db.close();
  });

  it("keeps waiting on recovery_not_due — the server's clock is the one that counts", async () => {
    const h = await harness(conflict("recovery_not_due"));
    expect(await h.run()).toEqual({ kind: "waiting", executeAfterMs: DUE });
    expect((await h.admission.find(USER, "fresh"))?.status).toBe("waiting");
    h.db.close();
  });

  it("records a cancellation the server reports on complete", async () => {
    const h = await harness(conflict("recovery_cancelled"));
    expect(await h.run()).toEqual({ kind: "cancelled" });
    expect((await h.admission.find(USER, "fresh"))?.status).toBe("cancelled");
    h.db.close();
  });

  it("records a recovery the chain moved past as stale", async () => {
    const h = await harness(conflict("recovery_stale"));
    expect(await h.run()).toEqual({ kind: "stale" });
    expect((await h.admission.find(USER, "fresh"))?.status).toBe("stale");
    h.db.close();
  });

  it("throws any other refusal rather than reading it as one of the three", async () => {
    const h = await harness(conflict("something_else"));
    await expect(h.run()).rejects.toThrow(/something_else/);
    expect((await h.admission.find(USER, "fresh"))?.status).toBe("waiting");
    h.db.close();
  });

  it("records a cancellation the status already reports, without trying to complete", async () => {
    const h = await harness(() => ({}), { cancelled: true });
    expect(await h.run()).toEqual({ kind: "cancelled" });
    expect(h.ops).toEqual(["recovery.status"]);
    expect((await h.admission.find(USER, "fresh"))?.status).toBe("cancelled");
    h.db.close();
  });
});

describe("cancelRecovery", () => {
  const PENDING_HASH = new Uint8Array(32).fill(0x3c);

  function harness(pending: Record<string, unknown> | null) {
    const enqueued: Array<{
      op: string;
      idempotency_key: string;
      payload: Record<string, unknown>;
    }> = [];
    const cleared: string[] = [];
    return {
      enqueued,
      cleared,
      deps: {
        db: {
          runInTransaction: async <T>(fn: (tx: never) => Promise<T>) =>
            fn({ emit: () => {} } as never),
        },
        rpc: {
          invoke: async () => ({
            pending: pending && {
              device_id: newPhone.deviceId,
              roster_version: 3,
              pending_hash: toBase64(PENDING_HASH),
              execute_after_ms: 0,
              cancelled: false,
              completed: false,
              ...pending,
            },
          }),
        } as never,
        outbox: {
          clearRefused: async (_tx: unknown, op: string, key: string) => {
            cleared.push(`${op} ${key}`);
          },
          enqueue: async (_tx: unknown, row: (typeof enqueued)[number]) => {
            enqueued.push(row);
            return { outbox_id: `ob-${enqueued.length}` };
          },
        } as never,
      },
    };
  }

  it("signs over the exact pending roster, with this device's key", async () => {
    // Bound to `pending_hash`, so it cancels this recovery and no later one.
    // MUTATION: signing without the pending hash (or with another key) fails
    // the verification below.
    const h = harness({});
    const queued = await cancelRecovery(
      { userId: USER, cosigner: cosignerOf(alice, phone), nowIso: NOW },
      h.deps,
    );

    expect(h.enqueued).toHaveLength(1);
    const row = h.enqueued[0];
    expect(row.op).toBe("recovery.cancel");
    // Keyed by the recovery as the alert names it: the alert reads
    // this row to say "Cancelling…" and, once it lands, "cancelled". A refused
    // cancel of the same recovery is cleared first.
    expect(row.idempotency_key).toBe(`${USER}:recovery-cancel:${newPhone.deviceId}:0`);
    expect(h.cleared).toEqual([`recovery.cancel ${row.idempotency_key}`]);
    expect(queued).toEqual({ baseVersion: 2, outboxId: "ob-1" });
    expect(row.payload.approver_device_id).toBe(phone.deviceId);
    const bytes = recoveryCancelBytes({
      suite: CURRENT_SUITE.id,
      userId: USER,
      pendingRosterHash: PENDING_HASH,
      createdAt: NOW,
    });
    expect(
      verifyDeviceSignature(
        fromBase64(row.payload.sig as string),
        bytes,
        phone.credential.ed25519Pub,
      ),
    ).toBe(true);
    // And not over any other pending link.
    const other = recoveryCancelBytes({
      suite: CURRENT_SUITE.id,
      userId: USER,
      pendingRosterHash: new Uint8Array(32).fill(0x3d),
      createdAt: NOW,
    });
    expect(
      verifyDeviceSignature(
        fromBase64(row.payload.sig as string),
        other,
        phone.credential.ed25519Pub,
      ),
    ).toBe(false);
  });

  it("refuses when there is nothing pending to cancel", async () => {
    for (const pending of [null, { cancelled: true }, { completed: true }]) {
      const h = harness(pending);
      await expect(
        cancelRecovery({ userId: USER, cosigner: cosignerOf(alice, phone), nowIso: NOW }, h.deps),
      ).rejects.toThrow(/no pending recovery/);
      expect(h.enqueued).toEqual([]);
    }
  });
});

describe("the recovery screens' two decisions", () => {
  it("asks which devices to keep only when the verified head lists one", () => {
    // MUTATION: always true shows "Keep any devices?" over an empty list.
    expect(hasDevicesToKeep([])).toBe(false);
    expect(hasDevicesToKeep([{ deviceId: "a" }])).toBe(true);
  });

  it("calls a recovery due at its deadline, never on an absent one", () => {
    // MUTATION: `<` instead of `<=` — an account with no device waits a screen
    // it has nothing to wait for; an absent deadline read as 0 is "due".
    expect(recoveryDueNow(1_000, 1_000)).toBe(true);
    expect(recoveryDueNow(1_000, 1_001)).toBe(true);
    expect(recoveryDueNow(1_000, 999)).toBe(false);
    expect(recoveryDueNow(null, 1_000_000)).toBe(false);
  });
});

describe("one account per admission action", () => {
  const OTHER = "22222222-2222-4222-8222-222222222222";
  const infraOf = (owner: string | null) => ({ selfUserId: () => owner, marker: owner });

  it("hands back the infra only when it is the account the action acts for", () => {
    const infra = infraOf(USER);
    expect(admissionInfraFor(infra, USER)).toBe(infra);
  });

  it("refuses by name when the open infra is another account's, or none's", () => {
    // An R opened for one account was recorded through another's infra,
    // and every member of a private group refused the account's accept.
    // MUTATION: the comparison dropped — the other account's infra is handed back.
    for (const owner of [OTHER, null]) {
      let thrown: unknown = null;
      try {
        admissionInfraFor(infraOf(owner), USER);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(AdmissionAccountMismatchError);
      expect((thrown as AdmissionAccountMismatchError).code).toBe("ADMISSION_ACCOUNT_MISMATCH");
      // No account id in the message: it reaches the logs.
      expect((thrown as Error).message).not.toContain(USER);
      expect((thrown as Error).message).not.toContain(OTHER);
    }
  });

  it("every admission action of the hook writes through the infra of the account it acts for", () => {
    // MUTATION: an action back on `getLocalFirstInfra()` — it writes with one account's seed
    // into whatever account's infra is open.
    const hook = readFileSync(
      join(__dirname, "../../src/presentation/hooks/useDeviceAdmission.ts"),
      "utf8",
    );
    const calls = hook.match(/getLocalFirstInfra\(\)/g) ?? [];
    // The helper itself, and the screen's unmount, which deletes a Keychain key and writes no
    // database (`discardOpeningKey`).
    expect(calls).toHaveLength(2);
    expect(hook).toContain("return admissionInfraFor(getLocalFirstInfra(), userId);");
    expect(hook).toMatch(/getLocalFirstInfra\(\)\s*\.profileEscrow\.discardOpeningKey/);
    for (const action of [
      "prepareRecoveryVault(",
      "proveRecoveryVault(",
      "confirmRecoveryVault(",
      "skipRecoveryWords(",
      "advanceJoin(",
      "requestJoin(",
      "unlockRecoveryKey(",
      "startRecovery(",
      "advanceRecovery(",
      "refreshOwnRoster(",
    ]) {
      expect(hook).toContain(action);
    }
    expect((hook.match(/infraFor\(/g) ?? []).length).toBeGreaterThanOrEqual(11);
  });
});
