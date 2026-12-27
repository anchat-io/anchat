/**
 * WalletAuthService
 * Handles wallet authentication operations: nonce fetching, signature verification, user lookup
 */

import type { ChainType } from "@/data/crypto/mnemonic/SeedStorage";
import { SeedStorage } from "@/data/crypto/mnemonic/SeedStorage";
import bs58 from "bs58";
import type { User } from "@/domain/user";
import { getClient } from "@/infrastructure/sdk/client";
import {
  DeviceSessionError,
  deviceIdOfSigner,
  deviceLabel,
  deviceSignerFor,
  existingDeviceSignerFor,
} from "@/infrastructure/auth/deviceSessionKey";
import { attestSignIn } from "@/infrastructure/auth/deviceAttestation";
import { signupStep, untimedStep } from "./signupSteps";
import { ENV } from "@/config/env";
import { authRpcInvoke } from "@/auth/authRpc";
import { AppState, AppStateStatus } from "react-native";
import { Buffer } from "buffer";
import { passwordPolicyProblem } from "@rootwallet-io/root";
import { randomBytes } from "@/data/crypto/core";
import { toHex } from "@/data/crypto/utils/encoding";
import * as SecureStore from "expo-secure-store";
import { secureStoreSetItem } from "@/infrastructure/keychain/secureStoreWrite";
import phoneStorage from "@/infrastructure/phoneStore/phoneStorage";
import { KeychainLockedError, isKeychainLockError } from "@/shared/keychain/keychainLock";
import { ensureHistoryKey, HistoryLockedError } from "@/data/crypto/v2/historyVault";
import { openSealed, sealBytes } from "@/data/crypto/v2/secretStore";
import { nativeHistoryKeySource } from "@/infrastructure/keychain/historyKeyNative";

const INTERNAL_PASSWORD_KEY = "anchat-wallet-key";
const INTERNAL_PASSWORD_TEMP_KEY = "anchat-wallet-key-migrating";
const INTERNAL_PASSWORD_AFU_MARKER = "anchat-wallet-key-afu-v1";

// The item's class. Since at-rest layout 2 the VALUE is sealed
// under the device's history key (`openInternalPassword` below), so the class no
// longer decides when it can be read: the history key does, and only while the
// device is unlocked. A locked phone refreshes its session with the refresh token
// and the device key (tier 1); the wallet's re-sign (tier 2) waits for the unlock.
// THIS_DEVICE_ONLY keeps the item out of iCloud Keychain sync and backups.
const KEYCHAIN_AFTER_FIRST_UNLOCK: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
};

/**
 * READ-ONLY access to the per-device internal password: returns null when it
 * does not exist, never generates. The ONLY correct way to read the password
 * outside the auth flow (WalletScreen auto-unlock, Send sheets): a direct
 * SecureStore.getItemAsync("anchat-wallet-key") bypasses BOTH the
 * interrupted-migration crash recovery below and the accessibility
 * migration, and generating-on-missing in those contexts would orphan the
 * Root Wallet's encrypted storage.
 */
export async function readInternalPassword(): Promise<string | null> {
  let pwd: string | null;
  try {
    pwd = await SecureStore.getItemAsync(INTERNAL_PASSWORD_KEY);
  } catch (err) {
    // Locked-device read of the AFTER_FIRST_UNLOCK item → typed lock error so
    // callers (the recovery controller) wait+retry instead of treating it as
    // absence and clearSession()ing. Any non-lock error is a real failure and
    // is rethrown as-is (never swallowed to null → never a regenerate-orphan).
    if (isKeychainLockError(err)) throw new KeychainLockedError(err);
    throw err;
  }
  if (pwd) return openInternalPassword(pwd);
  // Crash-recovery: an interrupted accessibility migration parks the value
  // under the temp key before deleting the main item. Restore it. (A null
  // main read means truly absent — a locked-device read of an old
  // WHEN_UNLOCKED item throws rather than returning null — so the re-add is
  // a SecItemAdd carrying the new attribute and the marker is valid.)
  const parked = await SecureStore.getItemAsync(INTERNAL_PASSWORD_TEMP_KEY);
  if (parked) {
    console.warn(
      "[WalletAuthService] Recovering internal password from interrupted accessibility migration",
    );
    await secureStoreSetItem(INTERNAL_PASSWORD_KEY, parked, KEYCHAIN_AFTER_FIRST_UNLOCK);
    await SecureStore.deleteItemAsync(INTERNAL_PASSWORD_TEMP_KEY);
    await phoneStorage.setItem(INTERNAL_PASSWORD_AFU_MARKER, "true");
    return openInternalPassword(parked);
  }
  return null;
}

/**
 * AT-REST LAYOUT 2. The internal password opens the Root
 * Wallet's encrypted storage, which holds the recovery phrase: with it, the twelve
 * words. So it is stored SEALED under the device's history key (`historyVault.ts`,
 * id `HISTORY_KEY_WALLET_ID`: one password per device, as the key is one per
 * device), which the OS releases only while the device is unlocked. A locked read is
 * `KeychainLockedError` (every caller already waits on it: the silent re-sign defers,
 * the wallet stays locked); a password stored in the clear is layout 1, refused by
 * name and never converted.
 */
export const HISTORY_KEY_WALLET_ID = "wallet";
export const SEALED_INTERNAL_PASSWORD_PREFIX = "pwdh1:";

/** An internal password stored before at-rest layout 2 (in the clear): refused. */
export class InternalPasswordLayoutError extends Error {
  readonly code = "atrest.layout_unsupported" as const;
  constructor() {
    super(
      "atrest.layout_unsupported: the wallet password is at at-rest layout 1, which this version does not read; reinstall the app and create a new account",
    );
    this.name = "InternalPasswordLayoutError";
  }
}

async function walletHistoryKey(mint: boolean): Promise<Uint8Array> {
  try {
    if (mint) return await ensureHistoryKey(nativeHistoryKeySource, HISTORY_KEY_WALLET_ID);
    const key = await nativeHistoryKeySource.read(HISTORY_KEY_WALLET_ID);
    if (key === null) {
      throw new Error(
        "atrest.history_key_lost: the wallet password is on the device and its history key is not",
      );
    }
    return key;
  } catch (err) {
    if (err instanceof HistoryLockedError) throw new KeychainLockedError(err);
    throw err;
  }
}

async function openInternalPassword(stored: string): Promise<string> {
  if (!stored.startsWith(SEALED_INTERNAL_PASSWORD_PREFIX)) throw new InternalPasswordLayoutError();
  const key = await walletHistoryKey(false);
  return new TextDecoder().decode(
    openSealed(stored.slice(SEALED_INTERNAL_PASSWORD_PREFIX.length), key, "wallet password"),
  );
}

async function sealInternalPassword(pwd: string): Promise<string> {
  const key = await walletHistoryKey(true);
  return SEALED_INTERNAL_PASSWORD_PREFIX + sealBytes(new TextEncoder().encode(pwd), key);
}

/**
 * Draws for the internal password until the wallet SDK accepts it as a NEW
 * password. Since SDK 0.3 `create` and `import` judge it by the apps' password
 * policy (`passwordPolicyProblem`: no run of 6 characters stepping by one, among
 * others), which 64 random hex characters fail about once in 957 draws. The
 * SDK's own predicate decides, so the two cannot drift. The bound is a fact:
 * 64 refused draws in a row has a probability near 10^-192, so reaching it means
 * the source is not random, and that is said by name.
 */
export const INTERNAL_PASSWORD_MAX_DRAWS = 64;

export function drawInternalPassword(draw: () => string): string {
  for (let attempt = 0; attempt < INTERNAL_PASSWORD_MAX_DRAWS; attempt++) {
    const pwd = draw();
    if (passwordPolicyProblem(pwd) === null) return pwd;
  }
  throw new Error(
    `[WalletAuthService] ${INTERNAL_PASSWORD_MAX_DRAWS} internal password draws in a row refused by the wallet's password policy: the random source is broken`,
  );
}

/**
 * Does an account this device lists still hold Root Wallet storage? The SDK
 * keeps each wallet under `wallet_<rootId>:` in the phone store
 * (`PrefixedWalletStorage`). A wallet no listed account names is reached by
 * nothing in the app (every unlock goes through the registry): it is the
 * remainder of an erase that did not finish, and the password opens nothing the
 * app can use. An unreadable registry throws (never read as empty).
 */
async function listedAccountHoldsWalletData(): Promise<boolean> {
  const listed = new Set((await SeedStorage.readDeviceAccountsStrict()).map(a => a.rootId));
  const keys = await phoneStorage.getAllKeys();
  return keys.some(k => {
    const m = /^wallet_([^:]+):/.exec(k);
    return m !== null && listed.has(m[1]);
  });
}

/**
 * The password for the create path. A layout-1 password (in the clear) is
 * refused while a listed account holds wallet storage: it is what opens that
 * storage, and it is never converted. With none, it opens nothing the app reaches:
 * every account it served is erased (an erase removes the wallet data, never
 * the device-wide password) and, on iOS, the Keychain item outlives even a
 * reinstall. Refusing it then refused every new account on the phone for good. So it is deleted, unread, and a new one is minted.
 */
async function readLiveInternalPassword(): Promise<string | null> {
  try {
    return await readInternalPassword();
  } catch (err) {
    if (!(err instanceof InternalPasswordLayoutError) || (await listedAccountHoldsWalletData())) {
      throw err;
    }
    await SecureStore.deleteItemAsync(INTERNAL_PASSWORD_KEY);
    await SecureStore.deleteItemAsync(INTERNAL_PASSWORD_TEMP_KEY);
    console.warn("[WalletAuthService] layout-1 wallet password guarded no wallet: deleted");
    return null;
  }
}

/**
 * Reads (or lazily generates) the per-device internal password the embedded
 * Root Wallet uses to encrypt seed material in storage. CANONICAL home —
 * useAuthFlow re-exports this. Exposed at the service layer so the silent
 * JWT re-sign path can sign without re-mounting the auth flow.
 */
export async function getInternalPassword(): Promise<string> {
  const existing = await readLiveInternalPassword();
  if (existing) return existing;

  const pwd = drawInternalPassword(() => toHex(randomBytes(32)));
  await secureStoreSetItem(
    INTERNAL_PASSWORD_KEY,
    await sealInternalPassword(pwd),
    KEYCHAIN_AFTER_FIRST_UNLOCK,
  );
  await phoneStorage.setItem(INTERNAL_PASSWORD_AFU_MARKER, "true");
  return pwd;
}

/**
 * The namespace the app is configured for (EXPO_PUBLIC_NAMESPACE). Both
 * `auth.challenge` and `auth.verify` need to target the SAME namespace the
 * gateway routes invocations under, otherwise the issued JWT's namespace
 * binding mismatches the request path and `get_caller_jwt_subject()` returns
 * empty server-side.
 */
function getNamespace(): string {
  return ENV.NAMESPACE;
}

/**
 * Wait for app to be in active state before making network requests
 */
async function waitForAppActive(maxWaitMs: number = 5000): Promise<void> {
  const currentState = AppState.currentState;

  if (currentState === "active") {
    await new Promise(resolve => setTimeout(resolve, 300));
    return;
  }

  return new Promise(resolve => {
    let resolved = false;

    const checkAndResolve = () => {
      if (!resolved && AppState.currentState === "active") {
        resolved = true;
        subscription.remove();
        setTimeout(() => {
          resolve();
        }, 300);
      }
    };

    const subscription = AppState.addEventListener("change", (nextAppState: AppStateStatus) => {
      if (nextAppState === "active" && !resolved) {
        resolved = true;
        subscription.remove();
        setTimeout(() => {
          resolve();
        }, 300);
      }
    });

    checkAndResolve();

    setTimeout(() => {
      if (!resolved) {
        resolved = true;
        subscription.remove();
        setTimeout(() => resolve(), 300);
      }
    }, maxWaitMs);
  });
}

/**
 * The sign-in message the gateway issues for this wallet (Orama 0.3): a
 * Sign-In with Ethereum (EIP-4361) message, or its Solana counterpart for
 * `SOL`. It names this host, the namespace, the wallet, a nonce and an expiry,
 * and it is signed byte for byte — the gateway verifies the signature against
 * the exact text it issued, so it is never re-rendered.
 *
 * The message names this install's device key for the account (its
 * `device_id`, deviceSessionKey): the session it signs in to is bound to that
 * key (Orama device-bound sessions).
 *
 * The SDK's error is thrown as is: its `code` and `httpStatus` are what tell a
 * refused sign-in from one to ask again (`isDefinitiveSignInFailure`). The
 * screen never shows its text (useAuthFlow `humanizeError`).
 */
export async function requestSignInMessage(
  wallet: string,
  chainType: "SOL" | "ETH",
  opts: { existingKeyOnly?: boolean } = {},
): Promise<string> {
  try {
    // A sign-in that only renews a session already bound (the re-mint after a
    // sign-up) signs with the key this install holds, never a new one: a new key
    // is a new device of the account, which the gateway holds pending.
    const signer = opts.existingKeyOnly
      ? await existingDeviceSignerFor(wallet)
      : await deviceSignerFor(wallet);
    if (!signer) throw new Error("no device key for this account on this install");
    const { message } = await getClient().auth.challenge({
      wallet,
      purpose: "authentication",
      namespace: getNamespace(),
      chain_type: chainType,
      device_id: await deviceIdOfSigner(signer),
    });
    if (!message) throw new Error("the gateway issued no sign-in message");
    return message;
  } catch (err) {
    // WARN, not ERROR: every caller handles this and decides what it means.
    // A blocked sign-in is turned into a user-facing message by useAuthFlow;
    // JwtSessionManager's tier-2 simply retries, and since offline is now a
    // supported state that retry is routine — an ERROR here painted
    // the dev red box over an outage the app recovers from on its own.
    console.warn("[WalletAuth] sign-in challenge failed for wallet:", wallet, "Error:", err);
    throw err;
  }
}

/** A signature as the gateway reads it: base64 for Solana (the wallet SDK
 *  returns base58), hex for EVM as the wallet SDK returns it. */
export function signatureForGateway(chain: "solana" | "evm", signature: string): string {
  return chain === "solana" ? Buffer.from(bs58.decode(signature)).toString("base64") : signature;
}

/**
 * Present a signed sign-in message. The wallet, the nonce and the namespace are
 * read out of the message by the gateway — they are what the signature covers.
 *
 * The device key signs the same message, so the session is bound to this
 * install (Orama device-bound sessions): no API key comes back, and every
 * refresh carries the key's proof, which the SDK makes with the signer set
 * here. `address` is the account the message names — the one whose key it is:
 * the key `requestSignInMessage` asked the message for, never a new one, and
 * only over a message that names this account and this device — the key signs
 * a sign-in, not whatever text it is handed.
 */
export async function verifySignIn(
  params: {
    message: string;
    signature: string;
    address: string;
  },
  /** Times the verify and the attestation (a signup's `signup.step`). */
  step: typeof signupStep = untimedStep,
): Promise<void> {
  await waitForAppActive();
  const auth = getClient().auth;
  const signer = await existingDeviceSignerFor(params.address);
  if (!signer) {
    throw new DeviceSessionError(
      "DEVICE_KEY_MISSING",
      "the device key the sign-in message was asked for is gone",
    );
  }
  const deviceId = await deviceIdOfSigner(signer);
  // The message's own lines, as the gateway renders them (siw.Render): the
  // address alone on the second line, each resource on a line of its own.
  const lines = params.message.split("\n");
  if (lines[1] !== params.address || !lines.includes(`- urn:orama:device:${deviceId}`)) {
    throw new DeviceSessionError(
      "DEVICE_MESSAGE_MISMATCH",
      "the sign-in message does not name this account and this device",
    );
  }
  const result = await step("sign_in_verify", async () =>
    auth.verify({
      message: params.message,
      signature: params.signature,
      device_key: signer.publicJwk,
      device_signature: await signer.sign(params.message),
      device_label: deviceLabel(),
    }),
  );
  // Only a namespace whose device policy is `approval` holds a new device
  // pending, and AnChat admits its own devices. Said, never taken for a
  // session: the SDK stored nothing.
  if ("status" in result && result.status === "pending_approval") {
    throw new DeviceSessionError(
      "DEVICE_PENDING",
      "the gateway holds this device pending approval; the namespace's device policy is `approval`",
    );
  }
  auth.setDeviceSigner(signer);
  // The session is bound to this device: prove it is the genuine app on a
  // genuine device before the session's first call. Its outcome is
  // said by name and recorded; the gateway's first refusal of the session acts
  // on it.
  await step("attest", () => attestSignIn(params.address));
}

/**
 * Silent re-sign: challenge → sign → verify, with no UI prompts. The caller
 * supplies the wallet's active account and the `signMessage` callback from the
 * Root Wallet SDK hook (`useMessageSigning`) — that's the only piece that can't
 * live in a service module.
 *
 * Used as the tier-2 fallback in JwtRefreshAgent when the refresh_token path
 * fails. On success the new JWT is wired into the SDK via `verifySignIn` →
 * `updateAuth`, so callers don't need to touch storage themselves.
 */
export async function siweReauth(params: {
  signMessage: (input: {
    message: string;
    chain: "solana" | "evm";
    password: string;
    accountId?: string;
  }) => Promise<{ signature: string; address: string } | null | undefined>;
  accountId?: string;
  address: string;
  chain: "solana" | "evm";
  /** Sign with the device key this install holds, never a new one (`requestSignInMessage`). */
  existingKeyOnly?: boolean;
}): Promise<void> {
  const { signMessage, accountId, address, chain, existingKeyOnly } = params;

  const pwd = await getInternalPassword();
  const message = await requestSignInMessage(address, chain === "solana" ? "SOL" : "ETH", {
    existingKeyOnly,
  });
  const signed = await signMessage({ message, chain, password: pwd, accountId });
  if (!signed?.signature) {
    throw new Error("siweReauth: signMessage returned no signature");
  }
  // The message names `address`: a signature by any other account is over
  // bytes that account never approved, and the gateway refuses it.
  if (signed.address !== address) {
    throw new Error("siweReauth: the message was signed by another account than the one it names");
  }
  await verifySignIn({ message, signature: signatureForGateway(chain, signed.signature), address });
}

/**
 * Get user by wallet address and chain type
 */
export async function getUserByWallet(
  walletAddress: string,
  chainType: ChainType,
): Promise<User | null> {
  try {
    // Pre-bootstrap path: we don't have a local DB yet (no user logged in).
    // Hits a dedicated server RPC that does the JOIN + lookup.
    const result = await authRpcInvoke<
      { wallet_address: string; chain_type: string },
      { user: User | null }
    >("user.find-by-wallet", { wallet_address: walletAddress, chain_type: chainType });
    return result.user ?? null;
  } catch (err) {
    // Distinguish "no such user" from real errors. The RPC returns
    // { user: null } for the not-found case (no throw). The RPC's own error is
    // kept as the cause: an outage and a refusal stay two facts
    // (`signInFailureKind`, a QR link's import).
    throw Object.assign(
      new Error(
        err instanceof Error
          ? `Error getting user by wallet: ${err.message}`
          : "Error getting user by wallet",
      ),
      { cause: err },
    );
  }
}
