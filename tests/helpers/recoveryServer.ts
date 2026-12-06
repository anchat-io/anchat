/**
 * A recovery-vault server for tests: what the
 * `recovery.vault-*` and `recovery.unlock` functions keep and answer, in
 * memory.
 *
 * It holds exactly what the real server holds — { R_pub, vault, nonce,
 * kdf_params, SHA-256(verifier) } — and hands the vault back only for a
 * verifier whose hash matches. So a test that opens a vault through it opens
 * one the production `prepareRecoveryVault` sealed, under the production
 * derivation, never a hand-assembled imitation.
 */
import { argon2id } from "@noble/hashes/argon2";
import { sha256 } from "@noble/hashes/sha256";

import type { Argon2idFn, RecoveryKdfParams } from "@/data/crypto/v2/recoveryVault";
import { constantTimeEqual, fromBase64 } from "@/data/crypto/utils/encoding";
import { RpcError } from "@/infrastructure/sync/types";

/**
 * Argon2id at a tiny INTERNAL cost, whatever cost it is handed. The params a
 * caller passes must still clear `assertRecoveryKdfParams` (the real floor);
 * this function is the seam that keeps the tests fast. A jest.fn, so a test
 * can assert it was — or was never — called.
 */
export function fastKdf() {
  return jest.fn<ReturnType<Argon2idFn>, Parameters<Argon2idFn>>(async (password, salt) =>
    argon2id(password, salt, { m: 64, t: 1, p: 1, version: 0x13, dkLen: 32 }),
  );
}

export interface StoredVault {
  recovery_pub: string;
  vault: string;
  nonce: string;
  kdf_params: RecoveryKdfParams;
  verifier_hash: string;
  confirmed: boolean;
}

export function recoveryServer() {
  let stored: StoredVault | null = null;
  /** Every op invoked, in order, with its payload. */
  const calls: Array<{ op: string; payload: Record<string, unknown> }> = [];
  /** Set to make the next `recovery.unlock` fail with this error. */
  let failNextUnlock: RpcError | null = null;

  const invoke = jest.fn(async (op: string, payload: Record<string, unknown> = {}) => {
    calls.push({ op, payload });
    switch (op) {
      case "recovery.vault-put":
        if (stored?.confirmed) {
          throw new RpcError({ code: "CONFLICT", message: "vault_confirmed" });
        }
        stored = { ...(payload as unknown as StoredVault), confirmed: false };
        return {};
      case "recovery.vault-confirm":
        if (!stored) throw new RpcError({ code: "NOT_FOUND", message: "no vault" });
        stored.confirmed = true;
        return {};
      case "recovery.vault-status":
        return {
          exists: !!stored,
          confirmed: !!stored?.confirmed,
          recovery_pub: stored?.recovery_pub ?? null,
          kdf_params: stored?.kdf_params ?? null,
        };
      case "recovery.unlock": {
        if (failNextUnlock) {
          const err = failNextUnlock;
          failNextUnlock = null;
          throw err;
        }
        if (!stored?.confirmed) throw new RpcError({ code: "NOT_FOUND", message: "no vault" });
        const presented = sha256(fromBase64(payload.verifier as string));
        if (!constantTimeEqual(presented, fromBase64(stored.verifier_hash))) {
          throw new RpcError({ code: "RECOVERY_WORDS_WRONG", message: "wrong words" });
        }
        return {
          vault: stored.vault,
          nonce: stored.nonce,
          kdf_params: stored.kdf_params,
          recovery_pub: stored.recovery_pub,
        };
      }
      default:
        throw new Error(`recoveryServer: unexpected op ${op}`);
    }
  });

  return {
    invoke,
    calls,
    get stored(): StoredVault | null {
      return stored;
    },
    /** Replace what the server holds, e.g. to serve a vault some other key sealed. */
    set stored(v: StoredVault | null) {
      stored = v;
    },
    failNextUnlock(err: RpcError) {
      failNextUnlock = err;
    },
  };
}
