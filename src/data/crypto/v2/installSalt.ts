import { hkdfSha256 } from "@/data/crypto/core";
/**
 * The per-install salt a session carries.
 *
 * DERIVED FROM THE WRAP KEY, NOT STORED SEPARATELY
 *
 * The protocol asks for "a per-install random salt". A second random value would need
 * a home, and every home available to it is wrong: the local database is what
 * a restore or a clone brings back, so a salt stored there is copied along
 * with the state it is supposed to distinguish, and a second Keychain item is
 * one more thing for the Forget purge to miss.
 *
 * The wrap key already IS a per-install random value with the right lifetime:
 * minted on first use, `AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY` so it never
 * travels in a backup, and destroyed with the account (`destroyWrapKey`). A
 * reinstall draws a new one, which is exactly when a new install begins.
 * Deriving the salt from it through HKDF means the salt inherits all of that
 * and adds no storage — and the derivation is one-way, so a session blob
 * carrying the salt reveals nothing about the key that seals it.
 */

const INSTALL_SALT_LABEL = "anchat-install-salt-v2";
const INSTALL_SALT_BYTES = 16;

export function deriveInstallSalt(wrapKey: Uint8Array): Uint8Array {
  return hkdfSha256(
    wrapKey,
    undefined,
    new TextEncoder().encode(INSTALL_SALT_LABEL),
    INSTALL_SALT_BYTES,
  );
}
