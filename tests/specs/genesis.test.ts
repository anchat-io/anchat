/**
 * The first device of a new account: the recovery words.
 *
 * Genesis commits to the `R_pub` THIS DEVICE recorded — never to the key the
 * server reports back. So the record must be made before the vault leaves the
 * device: recorded after the put, a server (or another seed holder) could
 * answer in between with a vault of its own, and the device would have nothing
 * to tell the two apart by. And a device that lost its record proves the
 * vault's key by opening it with the words.
 *
 * Real SQLite for the admission row, a real vault sealed by the production
 * code, served back by an in-memory vault server (`helpers/recoveryServer`).
 */
import { wordlist } from "@scure/bip39/wordlists/english.js";

import {
  confirmRecoveryVault,
  prepareRecoveryVault,
  proveRecoveryVault,
  RecoveryKeyDiscardedError,
  skipRecoveryWords,
} from "@/core/use-cases/deviceAdmission/genesis";
import { NO_RECOVERY_KEY } from "@/data/crypto/v2/rosterChain";
import { RecoveryWordsWrongError } from "@/core/use-cases/deviceAdmission/recovery";
import * as vaultModule from "@/data/crypto/v2/recoveryVault";
import {
  deriveRecoveryKeys,
  openRecoveryVault,
  RECOVERY_KDF_PARAMS,
  recoveryKeyFromSeed,
  verifierHash,
} from "@/data/crypto/v2/recoveryVault";
import { normalizeRecoveryWords } from "@/data/crypto/v2/recoveryWords";
import { OwnDeviceAdmissionRepository } from "@/data/repositories/OwnDeviceAdmissionRepository";
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import { ed25519KeyPairFromSeed } from "@/data/crypto/core";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { makeTestDb, type TestDb } from "../helpers/sqlite";
import { fastKdf, recoveryServer } from "../helpers/recoveryServer";

beforeAll(() => runRngHealthCheck());

const USER = "11111111-1111-4111-8111-111111111111";
const DEVICE = "ios-FIRST";
const NOW = "2026-09-25T10:00:00.000Z";
const SEED = new Uint8Array(64).fill(0x5e);

let db: TestDb;
let admission: OwnDeviceAdmissionRepository;

beforeEach(async () => {
  db = makeTestDb();
  admission = new OwnDeviceAdmissionRepository(db);
  // Where `ensureDeviceIdentity` leaves a new account: on the genesis path,
  // waiting for the words.
  await admission.put(
    {
      user_id: USER,
      device_id: DEVICE,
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
});
afterEach(() => {
  db.close();
  jest.restoreAllMocks();
});

function harness() {
  const server = recoveryServer();
  const kdf = fastKdf();
  /** Every side effect, in the order it happened. */
  const order: string[] = [];
  const groupKeyOpens: Array<{ pub: string; moment: string }> = [];
  const escrowOpens: Array<{ pub: string; moment: string }> = [];
  const deps = {
    rpc: {
      invoke: async (op: string, payload?: Record<string, unknown>) => {
        order.push(`rpc:${op}`);
        return server.invoke(op, payload);
      },
    } as never,
    kdf,
    db: { runInTransaction: async <T>(fn: (tx: never) => Promise<T>) => fn(db.tx() as never) },
    admission: {
      setRecoveryPub: async (
        ...args: Parameters<OwnDeviceAdmissionRepository["setRecoveryPub"]>
      ) => {
        order.push("admission:setRecoveryPub");
        return admission.setRecoveryPub(...args);
      },
    },
    // What an open R hands the group log (the R it was handed, as a public key,
    // and at which moment), recorded apart from `order` so the rest reads as it did.
    groupKeys: {
      recoveryKeyOpen: async (seed: Uint8Array, moment: string) => {
        groupKeyOpens.push({ pub: toBase64(ed25519KeyPairFromSeed(seed).publicKey), moment });
      },
    },
    // What an open R hands the profile-root escrow (the escrow key's record).
    profileEscrow: {
      recoveryKeyOpen: async (seed: Uint8Array, moment: string) => {
        escrowOpens.push({ pub: toBase64(ed25519KeyPairFromSeed(seed).publicKey), moment });
      },
    },
  };
  return { server, kdf, order, deps, groupKeyOpens, escrowOpens };
}

const recorded = async () => (await admission.find(USER, "fresh"))?.recovery_pub ?? null;

describe("skipRecoveryWords", () => {
  it("records no recovery key as what the genesis commits to, and sends nothing", async () => {
    const h = harness();
    await skipRecoveryWords({ userId: USER, nowIso: NOW }, h.deps);
    expect(h.order).toEqual(["admission:setRecoveryPub"]);
    const row = await admission.find(USER, "fresh");
    expect(fromBase64(row!.recovery_pub!)).toEqual(NO_RECOVERY_KEY);
  });
});

describe("prepareRecoveryVault", () => {
  it("records R_pub on this device BEFORE the vault leaves it", async () => {
    // MUTATION: moving the setRecoveryPub transaction after `recovery.vault-put`
    // reverses this order.
    const h = harness();
    const prepared = await prepareRecoveryVault({ userId: USER, seed: SEED, nowIso: NOW }, h.deps);

    expect(h.order).toEqual(["admission:setRecoveryPub", "rpc:recovery.vault-put"]);
    expect(await recorded()).toBe(toBase64(prepared.recoveryPub));
    expect(h.server.stored?.recovery_pub).toBe(toBase64(prepared.recoveryPub));
  });

  it("puts nothing when this device is not on the genesis path", async () => {
    // MUTATION: dropping the rowsAffected check in `setRecoveryPub` lets the
    // vault leave the device with no local R_pub to hold the server to.
    const h = harness();
    await db.tx().execute(`DELETE FROM own_device_admission WHERE user_id = ?`, [USER]);
    await expect(
      prepareRecoveryVault({ userId: USER, seed: SEED, nowIso: NOW }, h.deps),
    ).rejects.toThrow(/not on the genesis path/);
    expect(h.order).toEqual(["admission:setRecoveryPub"]);
    expect(h.server.stored).toBeFalsy();
  });

  it("records nothing and puts nothing if the KDF fails", async () => {
    const h = harness();
    h.kdf.mockRejectedValueOnce(new Error("native argon2 unavailable"));
    await expect(
      prepareRecoveryVault({ userId: USER, seed: SEED, nowIso: NOW }, h.deps),
    ).rejects.toThrow(/native argon2/);
    expect(h.order).toEqual([]);
    expect(await recorded()).toBeNull();
  });

  it("returns six words from the list, and those words open the vault it put", async () => {
    const h = harness();
    const { words, recoveryPub } = await prepareRecoveryVault(
      { userId: USER, seed: SEED, nowIso: NOW },
      h.deps,
    );
    const list = new Set(wordlist);
    expect(words).toHaveLength(6);
    for (const w of words) expect(list.has(w)).toBe(true);

    const stored = h.server.stored!;
    const { vaultKey } = await deriveRecoveryKeys(
      SEED,
      normalizeRecoveryWords(words),
      stored.kdf_params,
      h.kdf,
    );
    const r = openRecoveryVault(
      { vault: fromBase64(stored.vault), nonce: fromBase64(stored.nonce) },
      vaultKey,
    );
    expect(recoveryKeyFromSeed(r).publicKey).toEqual(recoveryPub);
  });

  it("seals under the floor params, and sends the verifier's HASH, never the verifier", async () => {
    // The server holds SHA-256(verifier) and sees the verifier only at unlock.
    // Given the verifier at put time, it could unlock the vault itself.
    // MUTATION: sending `verifier` instead of `verifierHash(verifier)` fails
    // the hash comparison below.
    const h = harness();
    const { words } = await prepareRecoveryVault({ userId: USER, seed: SEED, nowIso: NOW }, h.deps);
    const put = h.server.calls.find(c => c.op === "recovery.vault-put")!.payload;

    expect(put.kdf_params).toEqual(RECOVERY_KDF_PARAMS);
    expect(Object.keys(put).sort()).toEqual(
      ["created_at", "kdf_params", "nonce", "recovery_pub", "vault", "verifier_hash"].sort(),
    );
    const { verifier } = await deriveRecoveryKeys(
      SEED,
      normalizeRecoveryWords(words),
      RECOVERY_KDF_PARAMS,
      h.kdf,
    );
    expect(put.verifier_hash).toBe(toBase64(verifierHash(verifier)));
    expect(put.verifier_hash).not.toBe(toBase64(verifier));
  });

  it("zeroes R's secret half once the vault is put, and holds only its seed for the confirm", async () => {
    // R's private half goes no further than the vault; the seed is held in memory
    // until the confirm records what it derives, then zeroed.
    // MUTATION: removing the early `secretKey.fill(0)` leaves the secret half non-zero.
    const real = vaultModule.generateRecoveryKey;
    let drawn: vaultModule.RecoveryKeyPair | null = null;
    jest.spyOn(vaultModule, "generateRecoveryKey").mockImplementation(() => {
      drawn = real();
      return drawn;
    });
    const h = harness();
    const prepared = await prepareRecoveryVault({ userId: USER, seed: SEED, nowIso: NOW }, h.deps);

    expect(drawn).not.toBeNull();
    expect(drawn!.secretKey.every(b => b === 0)).toBe(true);
    expect(prepared.recoveryKey.state()).toBe("held");
    expect(drawn!.seed.some(b => b !== 0)).toBe(true);
    await confirmRecoveryVault({ prepared }, h.deps);
    expect(prepared.recoveryKey.state()).toBe("recorded");
    expect(drawn!.seed.every(b => b === 0)).toBe(true);
  });

  it("records nothing R derives before the confirm", async () => {
    // The vault is not final until confirmed, and an unconfirmed vault may be replaced: a
    // `group-keys` record of its R would be of a key the account's roster never commits to,
    // refused by every member (GROUP_REJOIN_KEY_MISMATCH).
    // MUTATION: the two `recoveryKeyOpen` calls moved back into `prepareRecoveryVault` — both
    // lists below are non-empty before the confirm.
    const h = harness();
    const prepared = await prepareRecoveryVault({ userId: USER, seed: SEED, nowIso: NOW }, h.deps);
    expect(h.groupKeyOpens).toEqual([]);
    expect(h.escrowOpens).toEqual([]);

    await confirmRecoveryVault({ prepared }, h.deps);
    expect(h.order).toEqual([
      "admission:setRecoveryPub",
      "rpc:recovery.vault-put",
      "rpc:recovery.vault-confirm",
    ]);
    // The same R, once the vault is final: the escrow key's record first (so the
    // account's first publish carries the first escrow), then the group log's publics.
    expect(h.groupKeyOpens).toEqual([{ pub: toBase64(prepared.recoveryPub), moment: "signup" }]);
    expect(h.escrowOpens).toEqual([{ pub: toBase64(prepared.recoveryPub), moment: "signup" }]);
  });

  it("a replaced or abandoned vault leaves no record of its R", async () => {
    // The first set of words is never confirmed (the app was left, or the user asked for new
    // words): its R is discarded, and only the confirmed vault's R is ever recorded.
    // MUTATION: `discard()` not zeroing / not marking — the abandoned R is confirmed below.
    const h = harness();
    const abandoned = await prepareRecoveryVault({ userId: USER, seed: SEED, nowIso: NOW }, h.deps);
    abandoned.recoveryKey.discard();
    expect(abandoned.recoveryKey.state()).toBe("discarded");
    expect(abandoned.recoveryKey.peek()).toBeNull();

    const final = await prepareRecoveryVault({ userId: USER, seed: SEED, nowIso: NOW }, h.deps);
    await confirmRecoveryVault({ prepared: final }, h.deps);
    expect(h.groupKeyOpens).toEqual([{ pub: toBase64(final.recoveryPub), moment: "signup" }]);
    expect(h.escrowOpens).toEqual([{ pub: toBase64(final.recoveryPub), moment: "signup" }]);
    expect(final.recoveryPub).not.toEqual(abandoned.recoveryPub);
  });

  it("refuses by name to confirm words whose R was discarded, and sends nothing", async () => {
    // MUTATION: the `discarded` check dropped — the vault turns final and nothing it derives is
    // ever recorded, with no word said.
    const h = harness();
    const prepared = await prepareRecoveryVault({ userId: USER, seed: SEED, nowIso: NOW }, h.deps);
    prepared.recoveryKey.discard();
    h.order.length = 0;
    await expect(confirmRecoveryVault({ prepared }, h.deps)).rejects.toBeInstanceOf(
      RecoveryKeyDiscardedError,
    );
    expect(h.order).toEqual([]);
    expect(h.groupKeyOpens).toEqual([]);
  });

  it("a confirm the server refused records nothing and keeps R for the retry", async () => {
    // MUTATION: recording before `recovery.vault-confirm` — a vault that never turned final
    // leaves a record of its R.
    const h = harness();
    const prepared = await prepareRecoveryVault({ userId: USER, seed: SEED, nowIso: NOW }, h.deps);
    h.server.invoke.mockRejectedValueOnce(new Error("transport"));
    await expect(confirmRecoveryVault({ prepared }, h.deps)).rejects.toThrow(/transport/);
    expect(h.groupKeyOpens).toEqual([]);
    expect(h.escrowOpens).toEqual([]);
    expect(prepared.recoveryKey.state()).toBe("held");

    await confirmRecoveryVault({ prepared }, h.deps);
    expect(h.groupKeyOpens).toHaveLength(1);
  });

  it("a confirm whose record failed keeps R; one retried after it recorded records nothing again", async () => {
    const h = harness();
    const prepared = await prepareRecoveryVault({ userId: USER, seed: SEED, nowIso: NOW }, h.deps);
    const failing = {
      ...h.deps,
      groupKeys: {
        recoveryKeyOpen: async () => {
          throw new Error("record put failed");
        },
      },
    };
    await expect(confirmRecoveryVault({ prepared }, failing)).rejects.toThrow(/record put/);
    expect(prepared.recoveryKey.state()).toBe("held");
    await confirmRecoveryVault({ prepared }, h.deps);
    // The bootstrap after the confirm failed, and the screen confirms again: nothing twice.
    await confirmRecoveryVault({ prepared }, h.deps);
    expect(h.groupKeyOpens).toHaveLength(1);
  });

  it("zeroes R's seed when the put fails too", async () => {
    const real = vaultModule.generateRecoveryKey;
    let drawn: vaultModule.RecoveryKeyPair | null = null;
    jest.spyOn(vaultModule, "generateRecoveryKey").mockImplementation(() => {
      drawn = real();
      return drawn;
    });
    const h = harness();
    h.server.invoke.mockRejectedValueOnce(new Error("transport"));
    await expect(
      prepareRecoveryVault({ userId: USER, seed: SEED, nowIso: NOW }, h.deps),
    ).rejects.toThrow(/transport/);
    expect(drawn!.secretKey.every(b => b === 0)).toBe(true);
    // MUTATION: the `finally` not zeroing an R it never handed back.
    expect(drawn!.seed.every(b => b === 0)).toBe(true);
  });
});

describe("proveRecoveryVault", () => {
  /** A vault this seed put and confirmed; then this device lost its record. */
  async function confirmedAndForgotten() {
    const h = harness();
    const prepared = await prepareRecoveryVault({ userId: USER, seed: SEED, nowIso: NOW }, h.deps);
    await h.server.invoke("recovery.vault-confirm", {});
    // The confirm's records were never made: this device lost its data in between.
    prepared.recoveryKey.discard();
    await db.execute(`UPDATE own_device_admission SET recovery_pub = NULL, status = 'needs-proof'`);
    expect(await recorded()).toBeNull();
    h.order.length = 0;
    return { h, prepared };
  }

  it("records the vault's R_pub when the words open it", async () => {
    const { h, prepared } = await confirmedAndForgotten();
    h.groupKeyOpens.length = 0;
    h.escrowOpens.length = 0;
    await proveRecoveryVault(
      { userId: USER, seed: SEED, words: prepared.words, nowIso: NOW },
      h.deps,
    );
    expect(await recorded()).toBe(toBase64(prepared.recoveryPub));
    // R open again: the group log records its publics from it.
    expect(h.groupKeyOpens).toEqual([{ pub: toBase64(prepared.recoveryPub), moment: "signup" }]);
    // ... and the profile-root escrow key's record.
    expect(h.escrowOpens).toEqual([{ pub: toBase64(prepared.recoveryPub), moment: "signup" }]);
  });

  it("records nothing on the wrong words, and says they were wrong", async () => {
    // MUTATION: recording before the unlock (or on its failure) leaves a key
    // this device never proved, and genesis would commit to it.
    const { h, prepared } = await confirmedAndForgotten();
    const wrong = [...prepared.words];
    wrong[5] = wrong[5] === "abandon" ? "ability" : "abandon";
    await expect(
      proveRecoveryVault({ userId: USER, seed: SEED, words: wrong, nowIso: NOW }, h.deps),
    ).rejects.toBeInstanceOf(RecoveryWordsWrongError);
    expect(await recorded()).toBeNull();
    expect(h.order).not.toContain("admission:setRecoveryPub");
  });
});
