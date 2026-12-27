/**
 * useAuthFlow Hook
 * Manages all authentication flow logic, state, and handlers
 *
 * E2EE v3 with embedded Root Wallet:
 * - Uses wallet-derived keys from the recovery phrase (the only way in)
 * - No external wallet connections (MetaMask, Phantom)
 * - Single mnemonic for both wallet and E2EE
 */

import type { AvatarChoice } from "@/features/auth/components/AvatarForm";
import { SeedStorage, keyStore } from "@/data/crypto";
import { getLocalFirstInfra, type LocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { logger } from "@/infrastructure/logger";
import { decideStaleTap, keyGone } from "@/features/auth/services/staleAccountTap";
import { forgetLastAccountIfGone } from "@/features/auth/services/lastAccount";
import {
  publishSignedIn,
  registerSignedInAccount,
} from "@/features/auth/services/registerSignedInAccount";
import { farewellPresence } from "@/shared/presenceSender";
import { autoUnlockTarget } from "@/features/auth/services/autoUnlockTarget";
import type { User } from "@/domain/user";
import { useEncryptionSetup } from "@/providers/EncryptionSetupContext";
import { authStore } from "@/state/stores/authStore";
import { waitForSignInHandoff } from "../services/signInHandoff";
import { setAuthOrigin } from "@/features/auth/appLock/authOrigin";
import { settleLockClearBeforeImport } from "@/features/auth/appLock/clearAppLockState";
import { settleOwedPurgeBeforeAdd } from "@/features/settings/services/walletArtifacts";
import { authRpcInvoke } from "@/auth/authRpc";
import { pickerAccountsOf, rowsAfterForget, type PickerAccount } from "../services/pickerAccounts";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { navigateAfterTeardown } from "@/providers/navigateAfterTeardown";
import {
  formatUserError,
  humanizeDeviceKeyError,
  misbehavingGatewayRemovalMessage,
  unprovenRemovalMessage,
  isWrongWalletPassword,
} from "@/shared/errorMessages";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform } from "react-native";
import { stopNtfySubscription } from "anchat-ntfy";
import phoneStorage from "@/infrastructure/phoneStore/phoneStorage";

// Root Wallet SDK
import {
  useWallet,
  useAccount,
  useMessageSigning,
  useWalletContext,
} from "@rootwallet-io/root/react";
import { computeIdentityHash } from "@rootwallet-io/root";
import { MnemonicManager } from "@/data/crypto";
import { toHex } from "@/data/crypto/utils/encoding";
import { walletStorage, PrefixedWalletStorage } from "@/infrastructure/sdk/PrefixedWalletStorage";
import { getConnectionLayer } from "@/infrastructure/sync/connection/ConnectionLayer";
import { sessionRecoveryController } from "@/infrastructure/auth/SessionRecoveryController";
import { clearCallStoreForAccountChange } from "@/calling/state/callStore";

// Services
import {
  requestSignInMessage,
  signatureForGateway,
  verifySignIn,
  getUserByWallet,
  getInternalPassword,
  siweReauth,
} from "../services/WalletAuthService";
import { seedLoads } from "../services/EncryptionSetupService";
import { reportingStep, type SignupStep } from "../services/signupSteps";
import {
  wordsArrivalEnded,
  wordsArrivalLookedUp,
  wordsArrivalStarted,
} from "@/features/deviceLink/linkArrival";
import { eraseAccountRefusedAsRemoved } from "../services/refusedSignIn";
import { outcomeOfSignupNotice, type SignupNoticeChoice } from "../services/signupNotice";
import { confirmForgetAccount, tellNoAccountFound } from "../services/restorePhraseDialogs";
import { noteBeforeTypedRestore, unwindTypedRestore } from "../services/typedRestoreUnwind";
import { DeviceLinkError } from "@/data/crypto/v2/deviceLink";
import { holdLinkedDeviceKeys, type LinkedDeviceKeys } from "@/data/crypto/v2/linkedDeviceKeys";
import { holdLiveImport } from "@/shared/liveImports";

const REGISTRATION_PENDING_KEY = "@anchat_registration_pending";

// Session-scoped flag set when handleUsernameSubmit (or the existing-user
// resume branch) flips authStore to `pending_encryption`. The auth-cleanup
// effect in this hook (`checkAuthOnMount`) reads it to distinguish:
//   - true  → we're mid-signup right now; do NOT delete the user
//   - false → app cold-started into pending_encryption, that's a stale
//             half-formed account from a prior crash; safe to clean up
//
// The flag lives at module scope so it survives useAuthFlow remounts
// (AuthProvider gates children render on `infraReady`, so useAuthFlow's
// FIRST mount happens after bootstrap completes — exactly when an in-flight
// signup is at the name step. Without this flag the cleanup nukes the user
// the moment they get past UsernameForm). Reset on logout.
let registrationFlowSeenThisSession = false;

/**
 * The infra of the account being set up, once its build finished (the bootstrap fires when
 * authStore.userId is set). Waits on the build's own outcome — ready or its named failure —
 * never on a timer (a 10 s poll failed a signup whose first build took 9.5 s).
 */
async function awaitInfraReady(): Promise<LocalFirstInfra> {
  const userId = authStore.getState().userId;
  if (!userId) throw new Error("No account is being set up on this phone.");
  const { infraWhenReady } = await import("@/infrastructure/infraLifecycle");
  return infraWhenReady(userId);
}

type LoginStep =
  | "welcome"
  | "signup-notice"
  | "mnemonic-show"
  | "mnemonic-verify"
  | "restore-mnemonic"
  /** "I already have an account": scan a code from another device, or type the phrase. */
  | "import-choice"
  /** Scanning and running a device link. */
  | "link-scan"
  | "account-picker"
  | "username"
  | "name"
  | "avatar"
  | "bio"
  | "mnemonic"
  | "verify-recovery"
  | "complete";

import { mintOwnProfileRoot, queueProfilePublish } from "@/core/use-cases/profile/publishProfile";

interface UseAuthFlowReturn {
  step: LoginStep;
  connectedAddress: string | null;
  walletType: "solana" | "ethereum" | null;
  error: string | null;
  isSigning: boolean;
  isVerifying: boolean;
  /** The signup step running now (`SIGNUP_STEP_LABEL`), or none. */
  signupStepNow: SignupStep | null;
  tempUserId: string | null;
  walletSignature: string | null;
  generatedMnemonic: string | null;
  /** The seed of `generatedMnemonic`, derived once at create. */
  generatedSeed: Uint8Array | null;

  existingAccount: PickerAccount[] | null;
  /**
   * The account a tap opened the words prompt for: the prompt offers to forget it, and says its
   * key is gone when it is (`keyGone`). Null on every other way into the prompt.
   */
  wordsFor: { rootId: string; name: string; keyGone: boolean } | null;
  /** Forget `wordsFor` from this phone, once the person confirms it. */
  handleForgetAccount: () => Promise<void>;
  /**
   * Log In was tapped before the phone's accounts were read (a slow secure element
   * takes seconds): the button shows it is loading, and the list opens once they are.
   */
  signInWaiting: boolean;
  handleCreateWallet: () => Promise<void>;
  handleBeginSignUp: () => void;
  handleSignupNotice: (choice: SignupNoticeChoice) => Promise<void>;
  handleSignIn: () => void;
  handleAccountTap: (rootId?: string) => void;
  handleImportAccount: () => void;
  handleRestoreMnemonic: (mnemonic: string) => Promise<void>;
  /** "Type your recovery phrase": the typed restore, unchanged. */
  handleChooseTypedPhrase: () => void;
  /** "Scan a code from your other device". */
  handleChooseLinkScan: () => void;
  /** A link's grant imported and signed in; throws for the link to name. */
  handleLinkedImport: (input: {
    phrase: string;
    userId: string;
    device: LinkedDeviceKeys;
  }) => Promise<void>;
  handleUsernameSubmit: (user: User) => Promise<boolean>;
  handleNameSubmit: (displayName: string) => Promise<void>;
  handleAvatarSubmit: (choice: AvatarChoice) => void;
  isUploadingAvatar: boolean;
  handleBioSubmit: (bio: string) => Promise<void>;
  registeredUsername: string | null;
  handleError: (error: string) => void;
  handleReset: () => void;
  handleMnemonicConfirmed: () => Promise<void>;
  handleRecoveryConfirmed: () => Promise<void>;
  handleBackPress: () => boolean;
  handleLogout: () => Promise<void>;
}

// ============================================================================
// Internal password management (user never sees this)
// ============================================================================

/**
 * Can this device open `rootId` entirely on its own?
 *
 * True when the local account registry knows the user_id AND the seed is
 * present and confirmed — i.e. every input needed to open the per-account
 * database and derive the E2EE keys is already here. Nothing the gateway could
 * tell us would change the answer: the data is on the device, encrypted under
 * keys derived from that seed, and possession is proved by unlocking the
 * Keychain (plus the App Lock gate on top). Asking the server first only made
 * an answer we already had depend on a network that may not be there.
 *
 * Returns the identity to resume with, or null when the account is NOT
 * self-sufficient — a registry entry with no user_id, or a seed that was never
 * confirmed. Those genuinely need the server, because the device does not know
 * who this wallet is; that is a different question, not a degraded version of
 * this one.
 */
async function resolveSelfSufficientAccount(
  rootId: string,
): Promise<{ rootId: string; userId: string } | null> {
  const accounts = await SeedStorage.listDeviceAccounts();
  const known = accounts.find(a => a.rootId === rootId);
  if (!known?.userId) return null;
  const [seedPresent, seedConfirmed] = await Promise.all([
    SeedStorage.hasSeed(rootId),
    SeedStorage.isSeedConfirmed(rootId),
  ]);
  if (!seedPresent || !seedConfirmed) return null;
  return { rootId, userId: known.userId };
}

/**
 * The name the account list shows for `rootId`: its row's display name or username, read from the
 * list itself when the rows do not hold it.
 */
async function listedNameOf(
  rootId: string,
  rows: readonly PickerAccount[] | null,
): Promise<string> {
  const row = rows?.find(a => a.rootId === rootId);
  if (row) return row.displayName || row.username;
  const account = (await SeedStorage.listDeviceAccounts()).find(a => a.rootId === rootId);
  // As the list names a row (`pickerAccountsOf`).
  if (!account) return "Account";
  return account.displayName || account.username || "Account";
}

/**
 * Translate technical errors into user-friendly messages.
 * Falls back to a generic message for anything we don't recognise.
 */
function humanizeError(err: unknown, fallback = "Something went wrong. Please try again."): string {
  if (isWrongWalletPassword(err)) {
    return "Wrong password. Please try again.";
  }
  const raw = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  const m = raw.toLowerCase();

  if (!m) return fallback;

  if (
    m.includes("network") ||
    m.includes("fetch") ||
    m.includes("timeout") ||
    m.includes("econn")
  ) {
    // Covers BOTH the user being offline AND our gateway being unreachable
    // (devnet flakiness). Don't solely blame the user's internet — often it's
    // our side.
    return "Couldn't reach AnChat right now. Check your connection or try again in a moment.";
  }
  if (m.includes("invalid mnemonic") || m.includes("invalid seed") || m.includes("checksum")) {
    return "That recovery phrase doesn't look right. Please double-check the words.";
  }
  if (m.includes("invalid private key") || m.includes("invalid key")) {
    return "That private key isn't valid. Please check and try again.";
  }
  if (
    m.includes("username") &&
    (m.includes("taken") || m.includes("exists") || m.includes("unique"))
  ) {
    return "That username is already taken. Try a different one.";
  }
  if (m.includes("wallet locked") || m.includes("not unlocked")) {
    return "Wallet is locked. Please try again.";
  }
  if (m.includes("wrong password") || m.includes("invalid password") || m.includes("decrypt")) {
    return "Wrong password. Please try again.";
  }
  if (m.includes("signature") || m.includes("verification failed")) {
    return "Sign-in failed. Please try again.";
  }
  if (m.includes("no such table") || m.includes("database")) {
    return "Setup problem. Please restart the app.";
  }

  // For anything else, return a clean generic — never expose raw technical text
  return fallback;
}

export const useAuthFlow = (): UseAuthFlowReturn => {
  const router = useGuardedRouter();
  const [tempUserId, setTempUserId] = useState<string | null>(null);
  const [registeredUsername, setRegisteredUsername] = useState<string | null>(null);

  const [step, setStep] = useState<LoginStep>("welcome");
  const [connectedAddress, setConnectedAddress] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isSigning, setIsSigning] = useState(false);
  const [isVerifying, setIsVerifying] = useState(false);
  // The signup step running now, for the screen's line; none
  // once nothing is being verified.
  const [signupStepNow, setSignupStepNow] = useState<SignupStep | null>(null);
  const timedStep = useMemo(() => reportingStep(setSignupStepNow), []);
  useEffect(() => {
    if (!isVerifying) setSignupStepNow(null);
  }, [isVerifying]);
  const [walletType, setWalletType] = useState<"solana" | "ethereum" | null>(null);
  const [generatedMnemonic, setGeneratedMnemonic] = useState<string | null>(null);
  // The seed of `generatedMnemonic`, derived once at create; the words step
  // saves it. Zeroed and dropped with the phrase.
  const [generatedSeed, setGeneratedSeed] = useState<Uint8Array | null>(null);

  const [walletSignature, setWalletSignature] = useState<string | null>(null);
  const [existingAccount, setExistingAccount] = useState<PickerAccount[] | null>(null);
  const [wordsFor, setWordsFor] = useState<{
    rootId: string;
    name: string;
    keyGone: boolean;
  } | null>(null);
  // A Forget under way: a second press does not start another.
  const forgetting = useRef(false);
  const [accountsRead, setAccountsRead] = useState(false);
  const [signInWaiting, setSignInWaiting] = useState(false);

  // Root Wallet SDK hooks
  const {
    isInitialized,
    isUnlocked,
    create,
    import: importWallet,
    unlock,
    lock: lockWallet,
    delete: deleteWallet,
  } = useWallet();
  const { activeAccount } = useAccount();
  const { signMessage } = useMessageSigning();
  const { wallet: walletInstance } = useWalletContext();

  // Refs that track latest SDK state — used inside async closures to avoid
  // stale values when SDK initializes after a callback was created.
  const isInitializedRef = useRef(isInitialized);
  const isUnlockedRef = useRef(isUnlocked);
  const activeAccountRef = useRef(activeAccount);
  useEffect(() => {
    isInitializedRef.current = isInitialized;
  }, [isInitialized]);
  useEffect(() => {
    isUnlockedRef.current = isUnlocked;
  }, [isUnlocked]);
  useEffect(() => {
    activeAccountRef.current = activeAccount;
  }, [activeAccount]);

  // Get encryption setup context to detect when recovery is needed
  const { needsRecovery, clearRecovery } = useEncryptionSetup();

  // ============================================================================
  // Effects
  // ============================================================================

  // Guard: On mount, check auth state
  useEffect(() => {
    const checkAuthOnMount = async () => {
      const authState = authStore.getState();

      // Server-side schema is provisioned out-of-band via `pnpm db:migrate:*`
      // (see db/migrations/README.md). If the namespace hasn't been migrated,
      // subsequent queries will surface the error to the user.

      // If fully authenticated → redirect to chat
      if (authState.status === "authenticated" && !needsRecovery) {
        router.replace("/(tabs)");
        return;
      }

      // If pending_encryption → incomplete registration, clean it up
      if (authState.status === "pending_encryption") {
        // BUT: don't fire the cleanup if the user is actively in the signup
        // flow right now. AuthProvider gates children render on infraReady,
        // which means useAuthFlow mounts for the FIRST time only after
        // bootstrap completes — exactly when an in-flight signup is at the
        // name/bio/avatar/mnemonic step. Without this guard, the cleanup
        // wipes the user the moment they finish UsernameForm.
        if (registrationFlowSeenThisSession) {
          console.log(
            "[Auth] checkAuthOnMount: pending_encryption + active signup — skipping cleanup",
          );
          return;
        }
        // An onboarding this run did not start (a reload mid-signup): it
        // cannot continue — the steps' state is gone — so it starts over. The
        // half-made account is not removed from here: its vanish needs a
        // device signature an unfinished account cannot give, and the server
        // removes an abandoned signup itself (prune-pending-users).
        console.log("[Auth] Discarding an onboarding this run did not start");
        // Clear auth state
        authStore.setState({
          status: "unauthenticated",
          userId: null,
          rootId: null,
          walletAddress: null,
          chainType: null,
        });
        await phoneStorage.removeItem("@anchat:auth_state");
        await phoneStorage.removeItem(REGISTRATION_PENDING_KEY);
        registrationFlowSeenThisSession = false;
        console.log("[Auth] Onboarding discarded");
      }
    };
    checkAuthOnMount();
  }, [router]);

  // Detect existing accounts on device — check device account registry first,
  // fall back to last_account for backward compatibility
  useEffect(() => {
    const detectExistingAccounts = async () => {
      // The picker's first paint waits for this read: said with its time, so a change to the
      // registry's reads is measured, never guessed.
      const t0 = Date.now();
      try {
        // Strict: a registry that cannot be read is not "no accounts" (the catch below draws
        // none and removes nothing).
        const deviceAccounts = await SeedStorage.readDeviceAccountsStrict();
        if (deviceAccounts.length > 0) {
          setExistingAccount(await pickerAccountsOf(deviceAccounts));
          logger.info("auth.picker_accounts_read", {
            ms: Date.now() - t0,
            accounts: deviceAccounts.length,
          });
          return;
        }
        logger.info("auth.picker_accounts_read", { ms: Date.now() - t0, accounts: 0 });

        // No device accounts: the last account record goes too, unless it names a root still
        // listed with its seed (an account on this phone whose entry is not written yet).
        setExistingAccount(null);
        await forgetLastAccountIfGone();
      } catch (e) {
        console.warn("[Auth] detectExistingAccounts error:", e);
      } finally {
        // MUTATION: never set — a Log In tapped early waits for ever.
        setAccountsRead(true);
      }
    };
    detectExistingAccounts();
  }, []);

  // Recovery detection
  useEffect(() => {
    if (needsRecovery) {
      const authState = authStore.getState();
      if (authState.status === "authenticated" || authState.status === "pending_encryption") {
        setStep("verify-recovery");
      }
    }
  }, [needsRecovery]);

  // Auto-unlock on mount ONLY — not on every isUnlocked change.
  // Uses a ref to run only once, preventing race conditions with handleAccountTap.
  const autoUnlockDone = useRef(false);

  // Idempotency guard for handleMnemonicConfirmed. See call site for context.
  const mnemonicConfirmInFlightRef = useRef(false);
  // Forward-reference to the signup finalize (handleMnemonicConfirmed is defined
  // later). The imported-wallet branch in handleBioSubmit calls it via this ref
  // so both paths run the SAME finalize (user.finalize → server is_active=1).
  // A ref avoids the TDZ/dep trap of referencing a later const in deps.
  const finalizeSignupRef = useRef<(() => Promise<void>) | null>(null);
  // Idempotency guard for handleUsernameSubmit. Without this,
  // a double-tap on the username submit button created TWO separate users
  // (af904039 + 0b9edfde in observed runtime), each tried to bootstrap LocalDb
  // and got "database is locked" cascade + ghost-row stomp on wallets.
  const usernameSubmitInFlightRef = useRef(false);
  useEffect(() => {
    const autoUnlock = async () => {
      if (autoUnlockDone.current || isUnlocked) return;
      // Only an account this device still lists AND that is signed in here
      // (the active-wallet pointer, cleared by every sign-out) is unlocked: a
      // logged-out or erased account is never asked of the SDK.
      autoUnlockDone.current = true;
      try {
        const lastRootId = await autoUnlockTarget();
        if (!lastRootId) return;

        const allKeys = await phoneStorage.getAllKeys();
        const hasWalletData = allKeys.some(k => k.startsWith("wallet:") || k.startsWith("wallet_"));
        if (!hasWalletData) return;

        const pwd = await getInternalPassword();
        // setPrefix + unlock as one serialized critical section so
        // this LoginScreen auto-unlock cannot interleave its prefix with the
        // SessionRecoveryController's runExclusive and cross-contaminate
        // namespaces. getInternalPassword reads the global password slot
        // (prefix-independent), so it stays outside the mutex.
        await walletStorage.runExclusive(async () => {
          walletStorage.setPrefix(lastRootId);
          await unlock(pwd);
        });
        console.log("[Auth] ✅ Auto-unlocked wallet from storage");
      } catch (err) {
        console.warn("[Auth] Auto-unlock failed:", err);
      }
    };
    autoUnlock();
  }, [isUnlocked, unlock]);

  // NOTE: No auto-authenticate effect. Returning users are handled by
  // the guard effect above (redirect if already authenticated).
  // New sign-up flow: handleCreateWallet → handleAuthenticate(rootId, account).

  // Completion redirect
  useEffect(() => {
    if (step === "complete" && !needsRecovery) {
      router.replace("/(tabs)");
    }
  }, [router, step, needsRecovery]);

  // Auto-dismiss error messages after 5 seconds
  useEffect(() => {
    if (!error) return;
    const timer = setTimeout(() => setError(null), 5000);
    return () => clearTimeout(timer);
  }, [error]);

  // ============================================================================
  // Authenticate with backend (shared for all paths)
  // ============================================================================

  const handleAuthenticate = useCallback(
    async (
      /** The account being signed in to — a refusal as a revoked device erases this one. */
      rootId: string,
      accountOverride?: {
        id?: string;
        addresses: { solana: string; evm: string; bitcoin: string };
      },
      /**
       * A phone linked by QR: the account the wallet signs in to must
       * be the one the link's grant named, and every failure is THROWN for the
       * link to name and erase, never set as this screen's error.
       */
      linked?: { expectUserId: string },
      /**
       * A phrase the person typed: when the server knows no account for it,
       * nothing is made — "no-account" is answered, and the caller undoes the
       * attempt. A typed phrase is never made into a new account. A sign-in
       * that fails before the lookup answers is "sign-in-failed" (its error
       * set here), undone the same way.
       */
      typedPhrase?: boolean,
    ): Promise<"no-account" | "sign-in-failed" | undefined> => {
      const acct = accountOverride || activeAccount;
      if (!acct) {
        console.warn("[Auth] No active account for authentication");
        if (linked) throw new Error("no account to sign in with after the linked import");
        return;
      }

      // NOTE: the SDK owns the active-account selection. Wallet.unlock() re-selects
      // listAccounts()[0] whenever nothing is active, which is the exact value every
      // sign-in path here resolves, so declaring it again from the app would be a
      // no-op. The "No active wallet" failure this used to paper over was never a
      // missing selection — WalletProvider lived inside the session gate, so signing
      // in unmounted the unlocked wallet and built a fresh locked one. Fixed by
      // hoisting the provider above AuthProvider.

      setIsSigning(true);
      // Whether the account lookup answered: a typed phrase's sign-in that fails
      // before it is undone by the caller, one that fails after it is an
      // account's and is not.
      let lookedUp = false;
      /** The account's registration failed: a typed restore is undone ("sign-in-failed"). */
      let registrationFailed = false;
      try {
        console.log("[Auth] handleAuthenticate START");
        const pwd = await getInternalPassword();
        console.log("[Auth] Got password, asking for the sign-in message...");

        // An account signs in with its Solana address: it is the account. Its EVM and Bitcoin addresses are receive addresses, and
        // the server finds no account by them.
        const address = acct.addresses.solana;
        if (!address) {
          throw new Error("This account has no Solana address to sign in with");
        }

        setConnectedAddress(address);

        // The gateway's sign-in message for this address: it names the
        // address, this host, the namespace and a nonce, and is signed verbatim.
        const message = await timedStep("sign_in_message", () =>
          requestSignInMessage(address, "SOL"),
        );

        // Sign with SDK (pass explicit accountId to avoid "no active account" after lock/unlock)
        console.log("[Auth] Calling signMessage...");
        const result = await timedStep("sign_in_signature", () =>
          signMessage({
            message,
            chain: "solana",
            password: pwd,
            accountId: acct.id,
          }),
        );

        if (!result?.signature) {
          throw new Error("Failed to sign authentication message");
        }

        // The message names `address`, so only that account's signature over
        // it signs in. Another account signing it (an account deleted and
        // recreated under the SDK) is said, not followed: the gateway would
        // refuse it, as a signature over bytes that account never approved.
        const signerAddress = result.address;
        if (signerAddress !== address) {
          throw new Error(
            "The sign-in message was signed by another account than the one it names",
          );
        }

        const signatureForBackend = signatureForGateway("solana", result.signature);
        setWalletSignature(signatureForBackend);

        await verifySignIn({ message, signature: signatureForBackend, address }, timedStep);

        // The account behind the address that signed — the only one the server
        // answers for. An account is registered with the address its
        // seed signs with (private-key import is gone), so there is no other
        // address of the seed to try.
        console.log("[Auth] 🔍 Looking up user by wallet");
        const existingUser = await timedStep("account_lookup", () =>
          getUserByWallet(signerAddress, "SOL"),
        );
        lookedUp = true;
        // A typed phrase's arrival screen learns whether it is adding a phone (an account) or a
        // new account's signup follows (none). Nothing for a create or a link.
        wordsArrivalLookedUp(existingUser !== null && existingUser !== undefined);

        // A linked phone opens exactly the account the grant named: another one,
        // or none (never onboarding), is the link's mismatch.
        if (linked && existingUser?.user_id !== linked.expectUserId) {
          throw new DeviceLinkError("link-account-mismatch", null, "user.find-by-wallet");
        }

        if (!existingUser) {
          console.log("[Auth] No account for this wallet");
        }

        if (existingUser) {
          if (!existingUser.user_id) {
            throw new Error("User data incomplete - missing id");
          }

          // Check seed for E2EE — look up rootId from authStore or device accounts
          const authRootId = authStore.getState().rootId;
          let existingRootId = authRootId;
          if (!existingRootId) {
            // Try device account registry (by matching SOL address)
            try {
              const deviceAccounts = await SeedStorage.listDeviceAccounts();
              const match = deviceAccounts.find(
                a => a.solAddress === signerAddress || a.userId === existingUser.user_id,
              );
              if (match?.rootId) existingRootId = match.rootId;
            } catch {
              /* ignore */
            }
          }

          const hasSeed = existingRootId ? await SeedStorage.hasSeed(existingRootId) : false;
          const isConfirmed = existingRootId
            ? await SeedStorage.isSeedConfirmed(existingRootId)
            : false;

          if (!hasSeed || !isConfirmed) {
            // Need recovery phrase
            registrationFlowSeenThisSession = true;
            authStore.setState({
              status: "pending_encryption",
              userId: existingUser.user_id,
              rootId: existingRootId || null,
              walletAddress: signerAddress,
              chainType: "solana",
            });
            setStep("verify-recovery");
            return;
          }

          // Seed exists and confirmed. A signup whose finalize never landed (the
          // RPC failed, the app was killed on the words screen) is finished
          // here, before the app opens: the server takes no write from an
          // account that has not. Errors propagate to the outer
          // catch, as on the mnemonic step.
          if (Number(existingUser.is_active) !== 1) {
            await authRpcInvoke<{ user_id: string }, { activated: boolean }>("user.finalize", {
              user_id: existingUser.user_id,
            });
            logger.info("account.activation.finalized_on_sign_in", {
              userId: existingUser.user_id,
            });
          }

          // Registered, then published. Thread the full User we already fetched from
          // `user.find-by-wallet` — no raw rqlite read. A registration that fails ends a typed
          // restore as "sign-in-failed": the attempt is undone and a retry starts clean.
          try {
            await publishSignedIn(
              {
                userId: existingUser.user_id,
                rootId: existingRootId!,
                walletAddress: address,
                chainType: "solana",
              },
              existingUser,
            );
          } catch (err) {
            registrationFailed = true;
            throw err;
          }

          // NOTE: the old direct `UPDATE wallets SET signature` write was
          // removed here. It hit the admin-gated `/v1/rqlite` path
          // (fails on the scoped app-runtime key) AND was redundant: the wallet
          // signature is persisted server-side by user-create at registration,
          // and the local `wallets.signature` column is never read back (auth
          // re-signs SIWE fresh each login).

          if (!(await seedLoads(existingRootId!))) {
            console.warn("[Auth] The seed does not load");
          }

          // NFT tier (nft_collection_type) is the server's (`nft-reconcile`),
          // asked on the serving boot by `useNftTierReconciliation`. The old
          // per-login persist here was a divergent, swallowing copy and has
          // been removed.

          // Device registration (the device's row in user_devices) is handled
          // once on authenticated boot by `useDeviceRegistration`. Push DELIVERY
          // registration (APNs / ntfy) is handled by `useOramaPushRegistration`.
          // The old Expo-token registration here was a dead dual-path (the expo
          // token landed in user_devices.push_token, which no push sender reads)
          // and has been removed.

          clearRecovery();
          await phoneStorage.removeItem(REGISTRATION_PENDING_KEY);
          await waitForSignInHandoff();
          router.replace("/(tabs)");
        } else {
          // A typed phrase no account uses is never made into one, on the
          // server's answer above: no signup, no user.create. The caller undoes
          // what the attempt wrote and says so.
          if (typedPhrase) {
            logger.info("auth.restore.no_account");
            return "no-account";
          }
          // New user → onboarding. Nothing is read of the wallet's NFTs here: the
          // avatar step offers a picker of them, and the tier is the
          // server's (`nft-reconcile`, on the first authenticated boot).
          setTempUserId("pending_new_user");
          setStep("username");
        }
      } catch (err) {
        console.error("[Auth] Authenticate error:", err);
        // The gateway refused this DEVICE: the account removed it. Not an error
        // to read out — the account is erased from this phone and the login
        // screen says so. Only when that erase could not run does the
        // refusal's own text (AUTH-042) follow.
        const removal = await eraseAccountRefusedAsRemoved(err, rootId, {
          address: acct.addresses.solana,
          userId: authStore.getState().userId,
        });
        if (removal === "erased") return;
        // A linked import names and erases its own failure.
        if (linked) throw err;
        // The refusal did not hold: said as that, never as a removal —
        // and told apart by whose fault it is: a proof that is false (the gateway),
        // or no proof at all (a revoke no device of the account made).
        const deviceKey =
          removal === "gateway_misbehaving"
            ? misbehavingGatewayRemovalMessage()
            : removal === "unproven"
              ? unprovenRemovalMessage()
              : humanizeDeviceKeyError(err);
        setError(
          deviceKey
            ? formatUserError(deviceKey)
            : humanizeError(err, "Sign-in failed. Please try again."),
        );
        // MUTATION: a registration that failed left as is — the typed attempt is not undone, and
        // a retry starts over what it wrote.
        if (typedPhrase && (!lookedUp || registrationFailed)) return "sign-in-failed";
      } finally {
        setIsSigning(false);
      }
      return undefined;
    },
    [activeAccount, signMessage, router, clearRecovery],
  );

  // ============================================================================
  // Sign Up: Create wallet
  // ============================================================================

  const handleCreateWallet = useCallback(async () => {
    // Zeroed here unless it was handed to the words step (`generatedSeed`).
    let seed: Uint8Array | null = null;
    try {
      setError(null);
      setIsVerifying(true);

      // Set temp prefix for new wallet creation
      walletStorage.setPrefix("temp");
      // Clear any stale temp data
      await PrefixedWalletStorage.clearForRootId("temp");

      console.log("[Auth] Creating wallet...");
      // The SDK draws the recovery phrase's entropy itself, so the gate runs
      // here, before it: a phrase from a defective source is the one failure
      // that no later check can undo. Fail closed — no account is
      // better than an account every other signup might share.
      const { runRngHealthCheck } = await import("@/data/crypto/rng/healthCheck");
      runRngHealthCheck();
      const pwd = await getInternalPassword();
      const result = await timedStep("wallet_create", () =>
        create({ password: pwd, mnemonicLength: 12 }),
      );
      const { mnemonic, account } = result;
      console.log(
        "[Auth] 🆕 Wallet created. Addresses → " +
          `SOL: ${account.addresses.solana || "(missing)"} | ` +
          `EVM: ${account.addresses.evm || "(missing)"} | ` +
          `BTC: ${account.addresses.bitcoin || "(missing)"}`,
      );

      // Compute rootId from mnemonic (normalize first to match SDK)
      const normalizedMnemonic = MnemonicManager.normalizeMnemonic(mnemonic);
      const words = normalizedMnemonic.split(" ");
      console.log(`[Auth] 📋 Create: ${words.length} words`);
      // The seed, ONCE for this signup, in the native core off the JS thread:
      // the rootId now, and the words step saves these same bytes
      // (`generatedSeed`) instead of deriving them again.
      seed = await timedStep("seed", () => MnemonicManager.mnemonicToSeed(normalizedMnemonic));
      const rootId = toHex(computeIdentityHash(seed)).substring(0, 16);
      // FIRST, before this flow writes anything for the rootId (its auth origin is
      // the first thing it writes): a lock clear still owed by an earlier erase of
      // this same account must not run over what is written now.
      await settleLockClearBeforeImport(rootId);
      // And the wipe an earlier Forget of it left owed, for the same reason and
      // in the same place: nothing of the new account is written over a debt.
      await settleOwedPurgeBeforeAdd(rootId);
      console.log(`[Auth] 🔑 Create rootId: ${rootId}`);

      // Move from temp to rootId namespace
      await PrefixedWalletStorage.renamePrefix("wallet_temp:", `wallet_${rootId}:`);
      walletStorage.setPrefix(rootId);
      // The session the sign-in below makes is this account's, so its tokens
      // and its device id go to this account's slot — as an
      // account switch does. With no account named they went to the device-wide
      // slot, where the boot migration finds the device id but not a refresh
      // token kept in the Keychain: the first refresh after a restart had no
      // refresh token and fell to a wallet sign-in.
      getConnectionLayer().setSessionAccount(rootId);

      // Store rootId in authStore immediately so downstream steps can use it
      authStore.setState({ ...authStore.getState(), rootId });

      // Record how this account was set up (drives the Forgot-PIN
      // hint). New account = created from a generated recovery phrase.
      void setAuthOrigin(rootId, "mnemonic");

      setGeneratedMnemonic(mnemonic);
      setGeneratedSeed(seed);
      seed = null; // the words step's now
      setConnectedAddress(account.addresses.solana);
      setWalletType("solana");

      // Authenticate with backend, then go to onboarding (mnemonic is last step)
      await handleAuthenticate(rootId, account);
    } catch (err) {
      console.error("[Auth] handleCreateWallet error:", err);
      setError(humanizeError(err, "Couldn't create your account. Please try again."));
      setStep("welcome");
    } finally {
      seed?.fill(0);
      setIsVerifying(false);
    }
  }, [create, unlock, deleteWallet, handleAuthenticate]);

  // ============================================================================
  // Sign In: Restore via mnemonic
  // ============================================================================

  /**
   * The import of a phrase: the typed restore's writes, then the sign-in. Shared
   * by the typed phrase (`handleRestoreMnemonic`) and a link's grant
   * (`handleLinkedImport`), so a linked phone holds the account by
   * exactly the writes a typed one does. Throws; the callers say it.
   */
  const restoreFromPhrase = useCallback(
    async (mnemonic: string, linked?: { userId: string; device: LinkedDeviceKeys }) => {
      let seed: Uint8Array | null = null;
      let releaseLive: (() => void) | null = null;
      // A typed phrase's attempt, undone unless it ends signed in to (or on its
      // way into) an account the lookup found: `undo` is set once there is
      // something to undo, and cleared once it has run or is not owed.
      let undo: (() => Promise<void>) | null = null;
      try {
        // Compute rootId from mnemonic BEFORE import
        // The seed, ONCE for this import, in the native core: the rootId
        // now, and the same bytes are what is saved below. It is validated by
        // the derivation (an invalid phrase throws before anything is written).
        const normalizedForRootId = MnemonicManager.normalizeMnemonic(mnemonic);
        seed = await timedStep("seed", () => MnemonicManager.mnemonicToSeed(normalizedForRootId));
        const rootId = toHex(computeIdentityHash(seed)).substring(0, 16);
        // Running from here until it returns: the launch sweep of orphan seeds
        // never clears the seed an import here is writing.
        releaseLive = holdLiveImport(rootId);
        // A typed phrase may find no account, and is then undone: the pointers
        // it moves are read as they are now, before anything is written.
        let address: string | null = null;
        if (!linked) {
          const before = await noteBeforeTypedRestore();
          undo = () => unwindTypedRestore({ rootId, address, before, lockWallet });
        }
        // FIRST, before anything is written for the rootId (see Create above).
        await settleLockClearBeforeImport(rootId);
        // And the wipe an earlier Forget of it left owed: paid before
        // the import writes anything, not cancelled by the seed's save.
        await settleOwedPurgeBeforeAdd(rootId);
        // A linked phone's keys, for the first bootstrap of this account to take
        // (the ones the link's code covered: `linkedDeviceKeys.ts`).
        if (linked) {
          holdLinkedDeviceKeys(rootId, linked.device);
        }
        const importWords = normalizedForRootId.split(" ");
        console.log(`[Auth] 📋 Import rootId computation: ${importWords.length} words`);
        console.log("[Auth] 🔑 Import rootId computed");

        // Set prefix for this rootId
        walletStorage.setPrefix(rootId);
        // This account's session slot, before the sign-in writes to it (as in
        // handleCreateWallet).
        getConnectionLayer().setSessionAccount(rootId);
        // Persist as the active rootId BEFORE the actual import, so any
        // observer (WalletAutoUnlockAgent cold-boot probe, AuthProvider
        // mid-flight effects) reads the correct value. Mirrors the same
        // fix at handleAccountTap — ACTIVE_WALLET_KEY must always reflect
        // the rootId we're currently working with.
        await SeedStorage.setActiveWallet(rootId);
        // Origin = recovery phrase (restore path).
        void setAuthOrigin(rootId, "mnemonic");
        // Clear any existing data for this rootId (re-import case)
        await PrefixedWalletStorage.clearForRootId(rootId);

        // Import wallet
        const pwd = await getInternalPassword();
        const account = await timedStep("wallet_import", () =>
          importWallet({ password: pwd, mnemonic }),
        );

        address = account.addresses.solana;
        const words = mnemonic.trim().split(/\s+/);
        console.log(`[Auth] 📋 Imported wallet (${words.length} words)`);

        setConnectedAddress(account.addresses.solana);
        setWalletType("solana");

        // The seed every v2 key is derived from: the bytes derived above (an
        // invalid phrase threw there, so it never becomes a stored seed).
        await SeedStorage.saveSeed(rootId, seed);

        // Mark seed as confirmed — user just typed the full BIP39 phrase (checksum-validated).
        // No need for a redundant verify step.
        await SeedStorage.markSeedConfirmed(rootId);

        // Store rootId in authStore so handleAuthenticate can use it
        authStore.setState({ ...authStore.getState(), rootId });

        // Authenticate with backend
        const outcome = await handleAuthenticate(
          rootId,
          account,
          linked ? { expectUserId: linked.userId } : undefined,
          !linked,
        );
        // No account uses the typed phrase: it is never made into one. Or the
        // sign-in failed before the lookup answered (its error is already on
        // screen). Either way what this attempt wrote is undone first; for no
        // account the person is then told, and Back leaves them at the field
        // with the words kept.
        if (outcome === "no-account" || outcome === "sign-in-failed") {
          const pending = undo;
          undo = null;
          if (pending) {
            await pending();
            setConnectedAddress(null);
            setWalletType(null);
            setWalletSignature(null);
            if (outcome === "no-account") await tellNoAccountFound();
          }
        } else {
          // An account the lookup found: nothing of it is undone.
          undo = null;
        }
      } catch (err) {
        // A write of the attempt threw: undone as well, then said by the caller.
        const pending = undo;
        undo = null;
        if (pending) await pending();
        throw err;
      } finally {
        // A linked import's keys are NOT dropped on a failure here: they are the
        // link session's (its erase, or its end without one), since an import
        // kept after an outage is tried again with them.
        releaseLive?.();
        seed?.fill(0);
      }
    },
    [importWallet, handleAuthenticate, lockWallet],
  );

  const handleRestoreMnemonic = useCallback(
    async (mnemonic: string) => {
      // The arrival screen from here: the typed phrase's step draws it, and the gate
      // keeps it over the standing not read yet once signed in.
      wordsArrivalStarted();
      let signedIn: string | null = null;
      try {
        setError(null);
        setIsVerifying(true);
        await restoreFromPhrase(mnemonic);
        signedIn =
          authStore.getState().status === "authenticated" ? authStore.getState().userId : null;
      } catch (err) {
        console.error("[Auth] handleRestoreMnemonic error:", err);
        setError(
          humanizeError(err, "Couldn't restore your wallet. Please check your recovery phrase."),
        );
      } finally {
        wordsArrivalEnded(signedIn);
        setIsVerifying(false);
      }
    },
    [restoreFromPhrase],
  );

  /**
   * A link's grant: the phrase imported by the typed
   * restore's own writes, signed in, and the account found must be the grant's.
   * Throws for the link to name (and erase); sets no error of this screen.
   */
  const handleLinkedImport = useCallback(
    async (input: { phrase: string; userId: string; device: LinkedDeviceKeys }) => {
      setIsVerifying(true);
      try {
        await restoreFromPhrase(input.phrase, { userId: input.userId, device: input.device });
      } finally {
        setIsVerifying(false);
      }
    },
    [restoreFromPhrase],
  );

  // ============================================================================
  // Onboarding handlers (preserved from original)
  // ============================================================================

  /** True once the flow moved past the username step; false when it did not (said on screen). */
  const handleUsernameSubmit = useCallback(
    async (user: User): Promise<boolean> => {
      // Idempotency guard. Without this, a double-tap on the
      // username submit button or a re-fire from a parent component creates
      // TWO distinct users (server-side user.create is NOT idempotent on
      // wallet — it generates new user_id per call). Observed runtime:
      // user 1 = af904039, user 2 = 0b9edfde from a SINGLE submit screen.
      // The second bootstrap then fights the first for the same SQLite
      // file handle → "database is locked" cascade → KeyManager 10s
      // timeout → wallet links rejected with "caller wallet is not linked".
      if (usernameSubmitInFlightRef.current) {
        console.warn("[Auth] handleUsernameSubmit already in flight — skipping duplicate");
        return false;
      }
      usernameSubmitInFlightRef.current = true;
      try {
        const userId = user.user_id || "";
        registrationFlowSeenThisSession = true;
        authStore.setState({
          status: "pending_encryption",
          userId,
          rootId: authStore.getState().rootId,
          walletAddress: connectedAddress || "",
          chainType: "solana",
        });

        // Persist registration progress
        await phoneStorage.setItem(
          REGISTRATION_PENDING_KEY,
          JSON.stringify({
            walletAddress: connectedAddress,
            userId,
            registrationStep: "name",
            registeredUsername: user.username,
          }),
        );

        // Seed the local user row so the subsequent name/bio/avatar updateProfile
        // calls find an existing row to UPDATE. AWAITED on purpose: a UPDATE
        // against a row that doesn't yet exist no-ops (rowsAffected=0) and the
        // user's name/bio/avatar silently disappear. Bootstrap is usually
        // already complete by this point so the wait is ~50ms.
        //
        // Why we need this: the `user.created` wake-up published on
        // `user/<uid>/account` by user.create raced our SyncEngine subscribe
        // (HTTP transport does no replay), so applyUserCreated never fires
        // for this user's first row.
        //
        // Single transaction. Failures
        // propagate to the outer catch which surfaces a toast and stops
        // the flow — no silent advance to the name step with a half-seeded
        // local DB.
        const infra = await awaitInfraReady();
        {
          // The account's time is the server's, as user.create
          // answered it — never this device's clock: one account, one time.
          const createdAt = user.created_at;
          const updatedAt = user.updated_at;
          if (!createdAt || !updatedAt) {
            throw new Error("user.create answered without the account's time");
          }
          await timedStep("keys", () =>
            infra.db.runInTransaction(async tx => {
              // Another local row naming this username stays: uniqueness is
              // the server's (migration 0132).
              //
              // What the server no longer holds of a person is seeded HERE, from what this device knows: the display
              // name starts as the username and there is no avatar yet (the
              // avatar step chooses one, through the own-avatar path). A resumed
              // signup on this device keeps the name its row already holds.
              await tx.execute(
                `INSERT INTO users
                (user_id, username, display_name, is_active,
                 ghost_trail_enabled, status, created_at, updated_at)
               VALUES (?, ?, ?, 0, 0, 'OFFLINE', ?, ?)
               ON CONFLICT(user_id) DO UPDATE SET
                 username = COALESCE(users.username, excluded.username),
                 updated_at = excluded.updated_at`,
                [userId, user.username, user.username, createdAt, updatedAt],
              );
              // The profile key and the first publish, in the signup's own
              // transaction: the account has a profile the moment it has
              // a row, and the publish reaches the server when the network and the
              // account's finalize do (an unfinished account's write waits).
              await mintOwnProfileRoot(userId, { keys: infra.profileKeyRepo }, tx);
              await queueProfilePublish(
                { userId, fields: ["username", "display_name", "avatar"] },
                { outbox: infra.outboxRepo },
                tx,
              );
              tx.emit(`user_changed:${userId}`);
            }),
          );
        }

        // Silent login-grade re-mint. The signup JWT was minted at
        // SIWE-verify BEFORE user.create committed the wallets row, so it carries
        // no custom.account_id → a push register would land WALLET-keyed +
        // invisible to rootId dispatch, and every refresh replays the empty claims
        // forever (only a fresh login mint heals). user.create has now committed
        // the wallets row (this fires during pending_encryption, wallet freshly
        // unlocked), so re-mint a LOGIN-GRADE token now → the next JWT carries
        // account_id and the push claim-gate passes.
        //
        // Fire-and-forget + best-effort: NEVER block or fail the signup on a
        // re-mint error (the claim-gate defers registration until a good JWT
        // lands; boot heal is the eventual backstop). NOT via
        // JwtSessionManager.requestRefresh — tier-1 replays the empty claims
        // (inert) and its tier-2 failure policy clearSession()s, which would log
        // out a brand-new user. Direct siweReauth = a real login mint.
        // Immediate claim acquisition + gateway-heal backstop. This re-mint gives a brand-new signup its custom.account_id
        // claim RIGHT AWAY, so push registration works from second one instead of
        // waiting ~14 min for the first tier-1 refresh. The platform's empty-claims
        // re-resolve on refresh is the backstop that heals the
        // session even if this re-mint fails — VERIFIED on a test network: a
        // fresh signup with this suppressed started empty-claims and the claim
        // appeared after exactly one tier-1 rotation, no re-login. We keep BOTH:
        // re-mint for the instant UX, gateway-heal as the durable safety net.
        const remintAcct = activeAccountRef.current;
        if (remintAcct) {
          const remintAddr = remintAcct.addresses.solana;
          if (remintAddr) {
            void siweReauth({
              signMessage,
              accountId: remintAcct.id,
              address: remintAddr,
              chain: "solana",
              // The key the sign-up just signed in with, never a new one: a new key
              // is a second device of the new account, held pending by the gateway.
              // MUTATION: a key made here — the sign-up's last step is refused.
              existingKeyOnly: true,
            })
              .then(async () => {
                console.log("[Auth] silent re-mint ok — JWT now carries account_id");
                // Nudge the push registration to re-drive BOTH legs immediately
                // with the now-claim-bearing JWT. A DIRECT siweReauth bypasses the
                // JwtSessionManager's own refresh_succeeded emit (that fires only
                // on tier-1/tier-2 refresh via the manager), so without this the
                // claim-gated registration would wait for the next natural refresh
                // (~14 min). The push hook's refresh_succeeded listener re-drives
                // tryRegister + tryRegisterVoip; WsRpcClient swaps the JWT in place.
                try {
                  const { getConnectionLayer } = await import("@/infrastructure/sync/connection");
                  const { getJwtSessionManager } = await import("@/infrastructure/auth");
                  const freshJwt = getConnectionLayer().getJwt();
                  if (freshJwt) {
                    getJwtSessionManager().emit("refresh_succeeded", { jwt: freshJwt, tier: 2 });
                  }
                } catch {
                  // Manager unavailable — the authenticated flip / next refresh
                  // still re-drives registration; not fatal.
                }
              })
              .catch(err =>
                console.warn(
                  "[Auth] silent re-mint failed (claim-gate + boot heal cover it):",
                  err,
                ),
              );
          }
        }

        setRegisteredUsername(user.username);
        setStep("name");
        return true;
      } catch (err) {
        console.error("[Auth] handleUsernameSubmit error:", err);
        setError(humanizeError(err, "Couldn't create your profile. Please try again."));
        return false;
      } finally {
        usernameSubmitInFlightRef.current = false;
      }
    },
    [connectedAddress, signMessage],
  );

  const handleNameSubmit = useCallback(async (displayName: string) => {
    setError(null);
    try {
      const authState = authStore.getState();
      const userId = authState.userId;
      const trimmed = displayName.trim();
      if (userId && trimmed) {
        const infra = await awaitInfraReady();
        const { updateProfile } = await import("@/core/use-cases/settings");
        await updateProfile(
          { userId, changes: { display_name: trimmed } },
          { db: infra.db, userRepo: infra.userRepo, outbox: infra.outboxRepo },
        );
      }
      // Update registration progress
      const pendingData = await phoneStorage.getItem(REGISTRATION_PENDING_KEY);
      if (pendingData) {
        const parsed = JSON.parse(pendingData);
        parsed.registrationStep = "avatar";
        await phoneStorage.setItem(REGISTRATION_PENDING_KEY, JSON.stringify(parsed));
      }
      setStep("avatar");
    } catch (err) {
      // Step-completion guarantee: don't advance past a failed step. The user
      // sees the error and can retry. Without this, the name silently
      // disappears and the user lands in chat with a half-saved profile.
      console.error("[Auth] Error saving display name:", err);
      setError(humanizeError(err, "Couldn't save your name. Please try again."));
    }
  }, []);

  const handleAvatarSubmit = useCallback(async (choice: AvatarChoice) => {
    setError(null);
    try {
      const userId = authStore.getState().userId;

      if (userId && choice.kind !== "none") {
        // Through the one own-avatar path: a picture is sealed on the
        // phone and queued — no network at this step, so a gateway that is down or a
        // phone offline costs the person nothing; an NFT the person chose in the picker is its image's url, written as it is. The step still does not
        // advance past a failure of what IS local (a full disk, no database).
        await awaitInfraReady();
        const { chooseOwnAvatarPicture, chooseOwnAvatarUrl } =
          await import("@/features/settings/services/ownAvatarActions");
        if (choice.kind === "picture") await chooseOwnAvatarPicture(userId, choice.uri);
        else await chooseOwnAvatarUrl(userId, choice.url);
      }

      // Update registration progress + advance step only after the work is done.
      const data = await phoneStorage.getItem(REGISTRATION_PENDING_KEY);
      if (data) {
        const parsed = JSON.parse(data);
        parsed.registrationStep = "bio";
        await phoneStorage.setItem(REGISTRATION_PENDING_KEY, JSON.stringify(parsed));
      }
      setStep("bio");
    } catch (err) {
      // Step-completion guarantee: don't advance with a half-saved avatar.
      console.error("[Auth] Error saving avatar:", err);
      setError(
        humanizeError(
          err,
          "Couldn't save your avatar. Please try again or pick a different image.",
        ),
      );
    }
  }, []);

  const handleBioSubmit = useCallback(
    async (bio: string) => {
      setError(null);
      try {
        const authState = authStore.getState();
        const userId = authState.userId;
        const trimmed = bio.trim();
        if (userId && trimmed) {
          const infra = await awaitInfraReady();
          const { updateProfile } = await import("@/core/use-cases/settings");
          await updateProfile(
            { userId, changes: { bio: trimmed } },
            { db: infra.db, userRepo: infra.userRepo, outbox: infra.outboxRepo },
          );
        }
        // Update registration progress to mnemonic
        const pendingData = await phoneStorage.getItem(REGISTRATION_PENDING_KEY);
        if (pendingData) {
          const parsed = JSON.parse(pendingData);
          parsed.registrationStep = "mnemonic";
          await phoneStorage.setItem(REGISTRATION_PENDING_KEY, JSON.stringify(parsed));
        }
        // If wallet was created (has generatedMnemonic) → show mnemonic quiz
        // If wallet was imported → skip mnemonic, finalize directly
        if (generatedMnemonic) {
          setStep("mnemonic");
        } else {
          // Imported wallet: no mnemonic quiz, but we MUST run the SAME finalize
          // as the mnemonic path. user.finalize flips the server users.is_active
          // 0 → 1; without it the imported account stays is_active=0 and is
          // invisible to user-search — both the discovery list AND the stealth
          // pair-code lookup require is_active=1. (This was the root cause of
          // "imported account never appears / can't be found by code".) Reuse
          // the one finalize path, not a divergent copy.
          await finalizeSignupRef.current?.();
        }
      } catch (err) {
        // Step-completion guarantee: don't advance past a failed bio save.
        console.error("[Auth] Error saving bio:", err);
        setError(humanizeError(err, "Couldn't save your bio. Please try again."));
      }
    },
    [generatedMnemonic, clearRecovery, router],
  );

  // ============================================================================
  // Recovery & Mnemonic handlers
  // ============================================================================

  const handleRecoveryConfirmed = useCallback(async () => {
    try {
      setIsVerifying(true);
      const authState = authStore.getState();
      const userId = authState.userId;
      const walletAddress = authState.walletAddress;
      const chainTypeStr = authState.chainType;

      const rootId = authState.rootId;
      if (!userId || !walletAddress || !chainTypeStr) {
        throw new Error("User ID or wallet address not found in auth state");
      }
      if (!rootId) {
        throw new Error("Root ID not found in auth state");
      }

      console.log(`[Auth] Recovery confirmed for user ${userId} with rootId:${rootId}`);

      if (!(await seedLoads(rootId))) {
        console.warn("[Auth] The seed does not load after recovery");
      }

      // Reactivate user after recovery (same rule as handleMnemonicConfirmed —
      // recovery proves the account is this device's). Uses the canonical
      // `user.finalize` RPC instead of a raw admin-gated
      // `UPDATE users` over `/v1/rqlite` (fails on the scoped app-runtime key).
      // Identical semantics to the signup-finalize path below: the server flips
      // is_active 0→1, caller-scoped and replicated to every device via RQLite.
      await authRpcInvoke<{ user_id: string }, { activated: boolean }>("user.finalize", {
        user_id: userId,
      });

      // Registered, then published, by its ids (its names fill from its own profile once it
      // applies). A root whose entry an earlier sign-in never wrote, or whose profile item is
      // gone, is an account on this phone again.
      // MUTATION: not registered — the next launch's sweeps erase the account just recovered.
      await publishSignedIn(
        { userId, rootId, walletAddress, chainType: chainTypeStr },
        { user_id: userId },
      );
      await phoneStorage.setItem("@anchat:auth_state", JSON.stringify(authStore.getState()));

      await phoneStorage.removeItem(REGISTRATION_PENDING_KEY);

      setStep("complete");
      clearRecovery();
      await waitForSignInHandoff();
      router.replace("/(tabs)");
    } catch (err) {
      console.error("[Auth] Error in handleRecoveryConfirmed:", err);
      setError(humanizeError(err, "Couldn't restore your account. Please try again."));
    } finally {
      setIsVerifying(false);
    }
  }, [router, clearRecovery]);

  const handleMnemonicConfirmed = useCallback(async () => {
    // Idempotency guard. The mnemonic confirm path is long-running
    // (~3-5s: encryption init + user.finalize RPC + awaitInfraReady poll +
    // local UPSERT + phone-store writes) and the UI button doesn't disable
    // until setIsVerifying(true) flushes a render. A double-tap during the
    // poll window would otherwise fire the whole flow twice — landing two
    // user.finalize RPC calls + two phone-store writes, racing on the same
    // local users row.
    if (mnemonicConfirmInFlightRef.current) {
      console.warn("[Auth] handleMnemonicConfirmed already in flight — skipping duplicate");
      return;
    }
    mnemonicConfirmInFlightRef.current = true;
    setError(null);
    try {
      setIsVerifying(true);

      const authState = authStore.getState();
      const userId = authState.userId;
      const walletAddress = authState.walletAddress;
      const chainTypeStr = authState.chainType;
      const rootId = authState.rootId;

      if (!userId || !walletAddress || !chainTypeStr) {
        throw new Error("User ID or wallet address not found in auth state");
      }
      if (!rootId) {
        throw new Error("Root ID not found in auth state");
      }

      if (!(await seedLoads(rootId))) {
        console.warn("[Auth] The seed does not load after the mnemonic step");
      }

      let pendingProfile: {
        username?: string;
        display_name?: string;
        bio?: string;
        profile_picture_url?: string;
        avatar_encryption_key?: string;
      } = {};
      try {
        const raw = await phoneStorage.getItem(REGISTRATION_PENDING_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          pendingProfile = {
            username: parsed.registeredUsername,
            display_name: parsed.pendingProfileUpdate?.display_name,
            bio: parsed.pendingProfileUpdate?.bio,
            profile_picture_url: parsed.pendingProfileUpdate?.profile_picture_url,
            avatar_encryption_key: parsed.pendingProfileUpdate?.avatar_encryption_key,
          };
        }
      } catch {
        /* phone-store read failures are non-fatal — fall back to empty pending */
      }
      const finalizeUsername = pendingProfile.username || "";

      // Registered BEFORE the finalize: a registration that fails leaves the account
      // unactivated on the server, and whichever opens it next (a sign-in, or the resume of
      // the listed account with useAccountActivation) finishes the finalize that never
      // landed. The reverse order left an activated account this phone may not list.
      // MUTATION: after the finalize — a kill between leaves an account the sweeps erase.
      await registerSignedInAccount(
        { rootId, walletAddress },
        {
          user_id: userId,
          username: finalizeUsername,
          display_name: pendingProfile.display_name,
          profile_picture_url: pendingProfile.profile_picture_url,
          avatar_encryption_key: pendingProfile.avatar_encryption_key,
        },
      );

      // Finalize the pending signup: flips users.is_active from 0 → 1 so the
      // username is now permanently bound to this user and the account can be
      // found. Until this call succeeds, the username remains free for
      // re-claim by another fresh signup.
      await timedStep("words", () =>
        authRpcInvoke<{ user_id: string }, { activated: boolean }>("user.finalize", {
          user_id: userId,
        }),
      );

      // Mirror the activation locally. user.finalize doesn't emit a sync
      // event yet, so this is the only path that flips the originating
      // device's row from is_active=0 → 1. Without it, ProfileHero on this
      // device renders with stale PENDING data and search filters us out.
      // UPSERT (not UPDATE) because the seed insert in handleUsernameSubmit
      // can fail silently if infra wasn't ready in time, leaving us with no
      // local row at all — which renders the Profile screen blank.
      //
      // Errors propagate to the outer catch (which calls setError and stays
      // on the mnemonic step). No silent swallow — landing the user in chat
      // without a local row is the "no name" bug we are explicitly fixing.
      const infra = await awaitInfraReady();
      const nowIso = new Date().toISOString();
      await infra.db.runInTransaction(async tx => {
        await tx.execute(
          `INSERT INTO users
            (user_id, username, display_name, bio,
             is_active, ghost_trail_enabled, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, 1, 0, 'ONLINE', ?, ?)
           ON CONFLICT(user_id) DO UPDATE SET
             is_active = 1,
             updated_at = excluded.updated_at`,
          [
            userId,
            finalizeUsername,
            pendingProfile.display_name || finalizeUsername,
            pendingProfile.bio || null,
            nowIso,
            nowIso,
          ],
        );
        tx.emit(`user_changed:${userId}`);
      });

      // Clear cached group keys. Nothing to un-latch alongside it any more: the
      // boot sweep that needed re-arming after a recovery-phrase change is gone,
      // and the share reconcile it stood in for is event-driven (KeyReconcileQueue,
      // drained from settled sync state) — so it re-runs from the events that
      // matter rather than from a flag someone has to remember to reset.
      await keyStore.clearPersisted();

      // Published through the one way a session is (registered above already: this finds the
      // entry and writes nothing more of it).
      await publishSignedIn(
        { userId, rootId, walletAddress, chainType: chainTypeStr },
        { user_id: userId },
      );
      await phoneStorage.setItem("@anchat:auth_state", JSON.stringify(authStore.getState()));

      await phoneStorage.removeItem(REGISTRATION_PENDING_KEY);

      setStep("complete");
      clearRecovery();
      await waitForSignInHandoff();
      router.replace("/(tabs)");
    } catch (err) {
      console.error("[Auth] Error in handleMnemonicConfirmed:", err);
      setError(humanizeError(err, "Couldn't finish setup. Please try again."));
    } finally {
      setIsVerifying(false);
      mnemonicConfirmInFlightRef.current = false;
    }
  }, [router, clearRecovery]);

  // Keep the forward-reference current so the imported-wallet branch in
  // handleBioSubmit runs this exact finalize (single path, no divergent copy).
  finalizeSignupRef.current = handleMnemonicConfirmed;

  // ============================================================================
  // Utility handlers
  // ============================================================================

  /**
   * Resume an account this device can already open by itself.
   *
   * Signing in and holding a gateway token are two different questions, and
   * this app had implemented the first as a side effect of the second: the
   * picker tap could not finish without a nonce round-trip, a SIWE verify and a
   * wallet lookup — three requests whose only outputs (the JWT, and the
   * user_id/profile) are respectively owned by JwtSessionManager and already
   * resident in the device account registry.
   *
   * So this does not skip authentication; it stops asking the server a question
   * that was never the server's to answer. Token acquisition stays exactly
   * where it already lives: JwtSessionManager models "authenticated, no token
   * yet" as `expired_wait` and mints one via tier-1 (refresh_token) or tier-2
   * (silent SIWE). Online that lands in a couple hundred ms; offline it lands
   * when the network returns, and every boot-time consumer already tolerates
   * the gap (useDeviceRegistration and useOramaPushRegistration both defer and
   * retry on `refresh_succeeded` — that state happens on ordinary cold boots
   * too, we are only making it last longer).
   */
  const resumeKnownAccount = useCallback(
    async (
      known: { rootId: string; userId: string },
      acct: { addresses: { solana: string; evm: string; bitcoin: string } },
    ) => {
      // The account is its Solana address.
      const address = acct.addresses.solana;
      if (!address) throw new Error("This account has no Solana address to sign in with");

      setConnectedAddress(address);
      // The SDK's session slot is this account's before anything asks for a
      // token: the refresh below reads its refresh token from there, and the
      // slot still named the account this device opened before (or none) —
      // "no refresh token in storage", a wallet sign-in on every resume, and
      // on iOS a new App Attest key each time.
      // Listed already (it is resumed from the registry, whose entry the caller just read):
      // registered by its ids as every sign-in is, with no Keystore work for the entry seen
      // (`seenUserId`). The SDK's session slot is set after the registration and before the
      // session is published.
      await publishSignedIn(
        { userId: known.userId, rootId: known.rootId, walletAddress: address, chainType: "solana" },
        { user_id: known.userId },
        {
          seenUserId: known.userId,
          beforePublish: () => getConnectionLayer().setSessionAccount(known.rootId),
        },
      );

      // Local only: the stored seed must load for this account to open anything.
      if (!(await seedLoads(known.rootId))) {
        console.warn("[Auth] The seed does not load");
      }

      // Hand the token off, without waiting for it. Failure here is not a
      // sign-in failure: the manager parks in expired_wait and the first RPC
      // after connectivity returns drives the mint (authRpc / proxyClient both
      // call requestRefresh on a missing-or-401 token).
      void (async () => {
        try {
          const { getJwtSessionManager } = await import("@/infrastructure/auth");
          await getJwtSessionManager().requestRefresh();
        } catch {
          /* offline — retried the moment the network is back */
        }
      })();

      clearRecovery();
      await phoneStorage.removeItem(REGISTRATION_PENDING_KEY);
      console.log(`[Auth] ✅ Resumed local account ${known.userId} (no network required)`);
      await waitForSignInHandoff();
      router.replace("/(tabs)");
    },
    [clearRecovery, router],
  );

  const handleAccountTap = useCallback(
    async (rootId?: string) => {
      setError(null);
      setIsVerifying(true);
      try {
        // The sign-in tap does NOT prompt biometric anymore. The App
        // Lock GATE (BiometricAuthGate → BiometricLockScreen) is the single
        // authoritative gate: on login the account-switch subscription in
        // BiometricAuthContext sets isAuthenticated=false, so the gate fires its
        // OWN biometric/PIN prompt right after this tap. Prompting here too was the
        // double-Face-ID (two prompts: "Sign in to AnChat" then "Authenticate to
        // access AnChat"). "off" accounts aren't gated; PIN accounts hit the PIN
        // screen; biometric accounts hit the gate's Face ID — exactly once.

        // Check if wallet data exists in the phone store directly.
        // This avoids a race condition: on hot reload, `isInitialized` from the
        // SDK hook may still be false while the SDK is initializing, even though
        // the wallet data is present on the device.
        const allKeys = await phoneStorage.getAllKeys();
        const hasWalletData = allKeys.some(k => k.startsWith("wallet:") || k.startsWith("wallet_"));

        // No wallet data for the tapped account (none at all in the phone store, or none for its
        // root): its seed decides (`decideStaleTap`), and nothing is erased by a tap.
        const staleTap = async (target: string): Promise<void> => {
          // The iPhone reinstall rule first, while its mark is still there (a launch that could
          // not read the list left it): the accounts it erases are never offered to a tap.
          // MUTATION: the mark not asked — a tap answers for an account the rule erases.
          const { appReinstallRuleDeps, eraseReinstallLeftovers } =
            await import("@/providers/reinstallLeftovers");
          const rule = await eraseReinstallLeftovers(appReinstallRuleDeps());
          if (rule === "unread") {
            logger.warn("auth.account_tap_unread", { reason: "reinstall_rule" });
            setError(humanizeError(undefined));
            return;
          }
          if (rule === "erased") {
            const remaining = await SeedStorage.listDeviceAccounts();
            if (remaining.length > 0) {
              setExistingAccount(await pickerAccountsOf(remaining));
            } else {
              setExistingAccount(null);
              setStep("welcome");
            }
            return;
          }
          const decision = await decideStaleTap(target, {
            seedPresent: r => SeedStorage.seedPresentStrict(r),
            openSeed: r => SeedStorage.loadSeed(r),
            rootIdOf: seed => toHex(computeIdentityHash(seed)).substring(0, 16),
          });
          if (decision.kind === "unknown") {
            // Could not tell: nothing offered, and the tap can be tried again.
            logger.warn("auth.account_tap_unread", { reason: "seed_unread" });
            setError(humanizeError(undefined));
            return;
          }
          logger.info("auth.account_tap_words", { reason: decision.reason });
          // Its 12 words open it over what the phone still holds. A person without them can forget
          // it from this phone; the prompt says its key is gone only when it is.
          // MUTATION: the Forget left out for a kept seed — an account no one can open, stuck here.
          setWordsFor({
            rootId: target,
            name: await listedNameOf(target, existingAccount),
            keyGone: keyGone(decision.reason),
          });
          setStep("restore-mnemonic");
        };

        if (!hasWalletData) {
          const listed = await SeedStorage.listDeviceAccounts();
          const target = rootId ?? listed[0]?.rootId;
          if (!target) {
            setError("No account found on this device.");
            return;
          }
          await staleTap(target);
          return;
        }

        // Determine target rootId
        let targetRootId = rootId;
        if (!targetRootId) {
          const deviceAccounts = await SeedStorage.listDeviceAccounts();
          if (deviceAccounts.length > 0) {
            targetRootId = deviceAccounts[0].rootId;
          }
        }

        if (!targetRootId) {
          setError("No account found on this device.");
          setIsVerifying(false);
          return;
        }

        // Check if wallet data exists for this specific rootId
        if (!(await PrefixedWalletStorage.hasWalletData(targetRootId))) {
          await staleTap(targetRootId);
          return;
        }

        // Stand the recovery controller down for the duration of the switch:
        // the lockWallet() below drops isUnlocked, which would otherwise make
        // the controller fire recover() with the stale (pre-flip) rootId and
        // race this path. Cleared in the finally.
        sessionRecoveryController.beginAccountSwitch();

        // MULTI-ACCOUNT CALL ISOLATION: an in-place switch keeps the
        // same JS runtime, so the incoming account would otherwise inherit the
        // outgoing account's in-memory call state (currentCall + metadata). Wipe
        // it here, while still on the outgoing account, so account B never sees
        // account A's calls. Best-effort — a failure must not block the switch.
        try {
          await clearCallStoreForAccountChange();
        } catch (err) {
          console.warn("[Auth] switch call-store clear failed (non-fatal):", err);
        }

        // MULTI-ACCOUNT PUSH ISOLATION ("active-account only"
        // model): an account switch is structurally logout-of-OUTGOING then
        // login-of-INCOMING, so it must run logout's push leave too. A switch is
        // authenticated→authenticated and hits neither the logout flow nor the
        // unauthenticated listener, so without this the outgoing account's mailbox row
        // kept naming THIS phone's topic and its wakes reached this screen while the
        // incoming account was active (seen on a phone, switching
        // between two accounts).
        // Here, while its session is valid: the row is cleared and its topic pair is
        // deleted (nothing is registered under the account any more, so
        // there is no device row to delete). On Android the outgoing account's ntfy
        // subscriber stops too (the unauthenticated listener that normally does it
        // never fires on a switch); the incoming account starts its own
        // (`useOramaPushRegistration`) and its serving run names its own topics.
        // Only when this is a TRUE in-place switch (still authenticated): the common
        // path (Settings-logout, then an account on the login screen) already left
        // while its session was valid, and nothing here could clear without one.
        if (authStore.getState().status === "authenticated") {
          // A FRESH session before the clear: the outgoing account's 15-min JWT is
          // often expired by switch time (proactive refresh timers suspend in
          // background), and a clear refused for it leaves the row naming this phone's
          // topic until its deletion lands. Mirrors useSettingsFlow.performLogout.
          try {
            const { getJwtSessionManager } = await import("@/infrastructure/auth");
            await getJwtSessionManager().requestRefresh();
          } catch (err) {
            console.warn("[Auth] pre-switch JWT refresh failed (non-fatal):", err);
          }
          // The outgoing account says OFFLINE now: its session is
          // still valid and its socket still carries it. After the next lines
          // point the session at the incoming account and blank the JWT, the
          // update would go out unauthenticated, or not at all.
          const outgoingUserId = authStore.getState().userId;
          if (outgoingUserId) await farewellPresence(outgoingUserId);
          // Its mailbox row stops naming this phone's push topic while its session
          // still works, and its topic pair is deleted.
          if (outgoingUserId) {
            const { leavePushTopics } = await import("@/infrastructure/notify/pushTopicRuntime");
            await leavePushTopics(outgoingUserId, { clear: true });
          }
          if (Platform.OS === "android") {
            try {
              await stopNtfySubscription();
            } catch (err) {
              console.warn("[Auth] switch ntfy stop failed (non-fatal):", err);
            }
          }
        }

        // Lock current wallet first (clears SDK in-memory state)
        if (isUnlockedRef.current) {
          lockWallet();
        }

        // MULTI-ACCOUNT: point the SDK session storage at the incoming
        // account BEFORE unlock/verify, so the SDK reads/writes the incoming
        // account's jwt+refreshToken slot — never the outgoing account's. Blank
        // any in-memory JWT so a stale reactive refresh during the switch window
        // cannot transmit the previous account's token. The runRefresh sub-guard
        // is the second line of defense; this makes the slot correct up front.
        getConnectionLayer().setSessionAccount(targetRootId);
        await getConnectionLayer().clearJwt();

        // Persist as the active rootId BEFORE unlock so concurrent observers
        // (WalletAutoUnlockAgent / SessionRecoveryController) read the correct
        // value. Previously this was only written inside saveLastAccount AFTER
        // auth completed, which meant the agent would race-fire with a stale
        // pointer mid-unlock and call setPrefix() on the singleton walletStorage
        // with the wrong rootId → SDK threw "No wallet found" → clearSession
        // cascade. Multi-account switching (logout A → login B → …) depended on this.
        await SeedStorage.setActiveWallet(targetRootId);
        console.log(`[Auth] 🔄 Switched to rootId: ${targetRootId}`);

        // Unlock wallet from the new prefix. setPrefix + unlock run as one
        // serialized critical section so no background read interleaves
        // across two account namespaces. getInternalPassword reads the global
        // password slot (prefix-independent), so it stays outside the mutex.
        const pwd = await getInternalPassword();
        console.log("[Auth] 🔓 Unlocking wallet...");
        try {
          await walletStorage.runExclusive(async () => {
            walletStorage.setPrefix(targetRootId);
            await unlock(pwd);
          });
          console.log("[Auth] ✅ Wallet unlocked");
        } catch (unlockErr: any) {
          console.error(
            "[Auth] ❌ Unlock after prefix switch failed:",
            unlockErr?.message || unlockErr,
          );
          setError("Couldn't load this account. Try Import.");
          setIsVerifying(false);
          return;
        }

        // Get account directly from SDK instance (don't wait for React state)
        const account =
          walletInstance.getActiveAccount() || walletInstance.listAccounts()[0] || null;
        console.log(`[Auth] activeAccount after unlock: ${account ? "ready" : "NULL"}`);
        if (account) {
          // The SDK owns the active-account selection; unlock() above has already
          // made this account active. What is left is a real dichotomy, not a
          // fallback: either this device already knows who this wallet is and can
          // open it unaided (resume locally — works with no network at all), or it
          // does not, and only the gateway can tell us.
          const known = await resolveSelfSufficientAccount(targetRootId);
          if (known) {
            await resumeKnownAccount(known, account);
          } else {
            await handleAuthenticate(targetRootId, account);
          }
        } else {
          console.error("[Auth] ❌ activeAccount is null after unlock + wait");
          setError("Sign-in failed. Please try again.");
        }
      } catch (err) {
        console.error("[Auth] Account tap login failed:", err);
        setError("Sign-in failed. Please try again.");
      } finally {
        sessionRecoveryController.endAccountSwitch();
        setIsVerifying(false);
      }
    },
    [unlock, handleAuthenticate, resumeKnownAccount, existingAccount],
  );

  // "Create account" opens the notice and does nothing else: no seed,
  // no key, no infra, no picker entry exists until Continue.
  const handleBeginSignUp = useCallback(() => {
    setError(null);
    setStep("signup-notice");
  }, []);

  const handleSignupNotice = useCallback(
    async (choice: SignupNoticeChoice) => {
      const outcome = outcomeOfSignupNotice(choice);
      // Back on the welcome step in the same batch as the loading flag
      // `handleCreateWallet` sets first, so signup shows what it always showed.
      setStep(outcome.step);
      if (outcome.startSignup) await handleCreateWallet();
    },
    [handleCreateWallet],
  );

  // "I already have an account": two ways in, the scan listed first.
  const handleImportAccount = useCallback(() => {
    setError(null);
    setStep("import-choice");
  }, []);

  const handleChooseTypedPhrase = useCallback(() => {
    setError(null);
    setWordsFor(null);
    setStep("restore-mnemonic");
  }, []);

  const handleChooseLinkScan = useCallback(() => {
    setError(null);
    setStep("link-scan");
  }, []);

  const handleSignIn = useCallback(() => {
    setError(null);
    // The list needs the phone's accounts: tapped before they are read, the button
    // waits for them instead of opening an empty list.
    if (!accountsRead) {
      setSignInWaiting(true);
      return;
    }
    setStep("account-picker");
  }, [accountsRead]);

  // A Log In that waited goes on the moment the accounts are read, unless the person
  // moved on meanwhile (Create Account, Import): then it is forgotten.
  // MUTATION: the step not checked — a sign-up begun meanwhile is pulled to the list.
  useEffect(() => {
    if (!signInWaiting) return;
    if (step !== "welcome") {
      setSignInWaiting(false);
      return;
    }
    if (!accountsRead) return;
    setSignInWaiting(false);
    setStep("account-picker");
  }, [signInWaiting, accountsRead, step]);

  const handleError = useCallback((errorMsg: string) => {
    setError(errorMsg);
  }, []);

  const handleReset = useCallback(() => {
    const authState = authStore.getState();
    if (authState.status === "pending_encryption") {
      authStore.setState({
        status: "unauthenticated",
        userId: null,
        rootId: null,
        walletAddress: null,
        chainType: null,
      });
    }

    setStep("welcome");
    setConnectedAddress(null);
    setError(null);
    setWordsFor(null);
    setWalletType(null);
    setTempUserId(null);
    setWalletSignature(null);
    setGeneratedMnemonic(null);
    setGeneratedSeed(prev => {
      prev?.fill(0);
      return null;
    });
    phoneStorage.removeItem(REGISTRATION_PENDING_KEY).catch(() => {});
  }, []);

  /** One step back; false when this step has none (Android's back then goes to the system). */
  const handleBackPress = useCallback((): boolean => {
    // The recovery phrase on screen (signup's "mnemonic" step, and "mnemonic-show"): the
    // account and its wallet are already made, so Android's back stays here instead of
    // throwing them away. The quiz's own back returns to the words.
    if (step === "mnemonic" || step === "mnemonic-show") return true;
    if (step === "username") {
      const authState = authStore.getState();
      if (authState.status === "pending_encryption") {
        authStore.setState({
          status: "unauthenticated",
          userId: null,
          rootId: null,
          walletAddress: null,
          chainType: null,
        });
      }
      setStep("welcome");
      return true;
    }
    // The words prompt a tap opened for one account: back to the account list it came from.
    if (step === "restore-mnemonic" && wordsFor) {
      // A Forget running: the system back waits for it, as the step's own Back does.
      if (forgetting.current) return true;
      setError(null);
      setWordsFor(null);
      setStep("account-picker");
      return true;
    }
    // The two ways in are reached only from "I already have an
    // account", so back goes there, where the other way is offered.
    if (step === "restore-mnemonic" || step === "link-scan") {
      setError(null);
      setStep("import-choice");
      return true;
    }
    if (
      step === "mnemonic-verify" ||
      // Same as Cancel: nothing was made yet.
      step === "signup-notice" ||
      step === "import-choice" ||
      step === "account-picker"
    ) {
      setStep("welcome");
      return true;
    }
    return false;
  }, [step, wordsFor]);

  // Forget the account the words prompt names: asked once more, then erased from this phone alone
  // (`forgetUnsignedAccount`), with no network call. Back to the list, or to the welcome when
  // none is left. A Forget that could not run says "try again" and leaves the prompt as it was.
  const handleForgetAccount = useCallback(async () => {
    const target = wordsFor;
    if (!target || forgetting.current) return;
    forgetting.current = true;
    try {
      logger.info("auth.account_forget_asked");
      if (!(await confirmForgetAccount(target.name))) {
        logger.info("auth.account_forget_cancelled");
        return;
      }
      setError(null);
      setIsVerifying(true);
      const t0 = Date.now();
      const { forgetUnsignedAccount } =
        await import("@/features/settings/services/forgetUnsignedAccount");
      const outcome = await forgetUnsignedAccount(target.rootId);
      if (outcome.kind === "failed") {
        logger.warn("auth.account_forget_failed", { step: outcome.step });
        setError(humanizeError(undefined));
        return;
      }
      logger.info("auth.account_forgotten", {
        remaining: outcome.remaining?.length ?? null,
        ms: Date.now() - t0,
      });
      setWordsFor(null);
      const rows = await rowsAfterForget(existingAccount, target.rootId, outcome.remaining);
      if (rows.length > 0) {
        setExistingAccount(rows);
        setStep("account-picker");
      } else {
        setExistingAccount(null);
        setStep("welcome");
      }
    } catch (err) {
      // The error's name alone: its message may name the account.
      logger.warn("auth.account_forget_failed", {
        step: "unexpected",
        error: err instanceof Error ? err.name : "unknown",
      });
      setError(humanizeError(undefined));
    } finally {
      forgetting.current = false;
      setIsVerifying(false);
    }
  }, [wordsFor, existingAccount]);

  const handleLogout = useCallback(async () => {
    try {
      await authStore.clearSession();
      handleReset();
      navigateAfterTeardown("/login");
    } catch (err) {
      console.error("[Auth] Logout error:", err);
      handleReset();
      navigateAfterTeardown("/login");
    }
  }, [handleReset]);

  // ============================================================================
  // Return
  // ============================================================================

  return {
    step,
    connectedAddress,
    walletType,
    error,
    isSigning,
    isVerifying,
    signupStepNow,
    tempUserId,
    walletSignature,
    generatedMnemonic,
    generatedSeed,
    existingAccount,
    wordsFor,
    handleForgetAccount,
    signInWaiting,

    handleCreateWallet,
    handleBeginSignUp,
    handleSignupNotice,
    handleSignIn,
    handleAccountTap,
    handleImportAccount,
    handleRestoreMnemonic,
    handleChooseTypedPhrase,
    handleChooseLinkScan,
    handleLinkedImport,
    handleUsernameSubmit,
    handleNameSubmit,
    handleAvatarSubmit,
    isUploadingAvatar: false,
    handleBioSubmit,
    registeredUsername,
    handleError,
    handleReset,
    handleMnemonicConfirmed,
    handleRecoveryConfirmed,
    handleBackPress,
    handleLogout,
  };
};
