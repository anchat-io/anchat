/**
 * Argon2id, natively.
 *
 * The native crypto core runs it: `argon2` in Rust, on a worker
 * thread of its own, with the memory blocks zeroized afterwards. The JS thread
 * only awaits a promise, so a 64 MiB / 3-pass derivation holds nothing back.
 * There is no JS fallback, on purpose: a phone that cannot run the native KDF
 * cannot create or open a recovery vault, and says so — a JS KDF under Hermes
 * would hold the UI for many seconds, or be tuned down until it protects
 * nothing. (It used to be react-native-quick-crypto's OpenSSL Argon2; the core
 * replaced it so that every primitive has ONE implementation. The two agree
 * byte for byte: `tests/vectors/crypto-core.json` holds answers made by OpenSSL.)
 */

import { argon2id } from "@/data/crypto/core";
import { logger } from "@/infrastructure/logger";

import type { Argon2idFn } from "@/data/crypto/v2/recoveryVault";

/** The derived key's length: the vault key's input `K` is 32 bytes. */
const TAG_LENGTH = 32;

/**
 * The cost is logged on every run: the parameter floor is set from
 * what the slowest supported phones measure, and this line is
 * that measurement.
 */
export const nativeArgon2id: Argon2idFn = async (password, salt, params) => {
  const startedAt = Date.now();
  const tag = await argon2id(password, salt, {
    memoryKib: params.m,
    passes: params.t,
    lanes: params.p,
    version: params.v,
    tagLength: TAG_LENGTH,
  });
  logger.info("recovery.kdf", {
    ms: Date.now() - startedAt,
    memoryKiB: params.m,
    passes: params.t,
    lanes: params.p,
  });
  return tag;
};
