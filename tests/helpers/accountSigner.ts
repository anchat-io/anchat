/**
 * An `AccountSigner` over a key pair the test holds (`accountIdentityStore.ts`): each
 * `unseal` answers a fresh copy, which the code under test zeroes after its signature,
 * so the test's own pair is never zeroed under it. Production signers unseal from the
 * Keychain under the history key; a test has no Keychain to hold one in.
 */
import type { AccountIdentityKeyPair } from "@/data/crypto/v2/accountIdentity";
import type { AccountSigner } from "@/data/crypto/v2/accountIdentityStore";

export function heldAccountSigner(identity: AccountIdentityKeyPair): AccountSigner {
  return {
    publicKey: identity.publicKey,
    unseal: async () => ({
      publicKey: identity.publicKey.slice(),
      secretKey: identity.secretKey.slice(),
    }),
  };
}
