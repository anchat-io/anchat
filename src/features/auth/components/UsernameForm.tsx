/**
 * Username Form Component
 * Handles username input, availability check, and registration
 */

import { type User } from "@/domain/user";
import { useUsers, type ReceiveAddress } from "@/presentation/hooks";
import { useTheme } from "@/ui/theme";
import { PrivacyNote } from "./PrivacyNote";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Text, TouchableOpacity, View } from "react-native";
import { Spinner } from "@/ui/motion";
import { PrivateTextInput } from "@/ui/PrivateTextInput";
import { createStyles } from "./UsernameForm.styles";
import { humanizeSignupError, formatUserError } from "@/shared/errorMessages";
import { logger } from "@/infrastructure/logger";
import { signupStep } from "../services/signupSteps";
import {
  USERNAME_AVAILABILITY_TEXT,
  useUsernameAvailability,
} from "@/presentation/hooks/useUsernameAvailability";

interface UsernameFormProps {
  /**
   * Continues the signup for the account just registered; true once the flow
   * moved past this step. Awaited: the button stays down until it answers.
   */
  onSuccess: (user: User) => Promise<boolean>;
  onError: (error: string) => void;
  /**
   * Restart the whole sign-in. LoginScreen passes `handleBackPress`, which for
   * this step already clears the pending auth state and returns to welcome —
   * so this reuses the existing reset rather than adding a second one. Rendered
   * only when the failure genuinely cannot be retried here.
   */
  onRestart: () => void;
  connectedAddress: string;
  evmAddress?: string | null;
  btcAddress?: string | null;
  walletSignature?: string | null;
}

export function UsernameForm({
  onSuccess,
  onError,
  onRestart,
  evmAddress,
  btcAddress,
  connectedAddress,
  walletSignature,
}: UsernameFormProps) {
  const [username, setUsername] = useState("");
  const [isRegistering, setIsRegistering] = useState(false);
  // A registration's own failure; the availability's words come from the check.
  const [error, setError] = useState<string | null>(null);
  // Set when the failure cannot be retried on this screen.
  const [isTerminal, setIsTerminal] = useState(false);
  // Ref-based double-tap guard for the Continue button (#305-followup-2).
  // setIsRegistering is async — React doesn't flush the disabled state before
  // a fast 2nd tap captures the press. A useRef flips synchronously inside
  // the handler so the 2nd tap returns immediately. Without this, a double
  // tap creates TWO server-side users with the same wallet (observed:
  // d3eb6f49 + ec06920c on a single submit), which cascades into LocalDb
  // lock contention + ghost user_id row pollution.
  const handleRegisterInFlightRef = useRef(false);
  // The account this form registered, once it has: a retry continues it.
  const registeredUserRef = useRef<User | null>(null);
  const { theme } = useTheme();

  // The users hooks
  // Only the username check and the create: the automatic discovery list
  // would fetch and store every discoverable user while signup runs.
  const { isUsernameAvailable, createUser } = useUsers({ autoLoad: false });

  // Create theme-aware styles
  const styles = useMemo(() => createStyles(theme), [theme]);

  // Register the account: its Solana address and its receive addresses, in
  // the one `user.create` commit. The EVM and Bitcoin addresses used
  // to follow in separate `wallet.link` calls whose failures were swallowed
  // as "non-critical", each sent as the account's PRIMARY wallet.
  const registerUser = useCallback(
    async (username: string, solanaAddress: string): Promise<User> => {
      try {
        // Check if username already exists
        const usernameAvailable = await isUsernameAvailable(username);
        if (!usernameAvailable) {
          throw new Error("Username already taken");
        }

        const receiveAddresses: ReceiveAddress[] = [];
        if (evmAddress) receiveAddresses.push({ chainType: "ETH", walletAddress: evmAddress });
        if (btcAddress) receiveAddresses.push({ chainType: "BTC", walletAddress: btcAddress });
        if (receiveAddresses.length < 2) {
          logger.warn("signup.receive_address_missing", {
            evm: Boolean(evmAddress),
            btc: Boolean(btcAddress),
          });
        }

        // NOTE: NFT tier (nft_collection_type) is NOT persisted here. At this
        // point in onboarding the local-first infra is not yet bootstrapped, so
        // getLocalFirstInfra() threw and the save was silently lost — the root
        // cause of "imported NFT wallet stays FREE". Tier is now reconciled
        // authoritatively on the first authenticated boot by
        // `useNftTierReconciliation` (scans the Solana wallet → persists tier),
        // which also handles downgrade. The NFT's image as the starting avatar is
        // seeded into the local row by the signup (useAuthFlow), not sent here:
        // the server holds no avatar.
        return await signupStep("user_create", () =>
          createUser(
            { username },
            {
              solanaAddress,
              signature: walletSignature || undefined,
              receiveAddresses,
            },
          ),
        );
      } catch (error) {
        console.error("[UsernameForm] Error registering user:", error);
        throw new Error(error instanceof Error ? error.message : "Failed to register user");
      }
    },
    [isUsernameAvailable, createUser, evmAddress, btcAddress, walletSignature],
  );

  // Asked of the server while typing, the same question the settings editor asks.
  const availability = useUsernameAvailability(username);
  const isChecking = availability.status === "checking";
  const isAvailable =
    availability.status === "available" || availability.status === "granted"
      ? true
      : availability.status === "taken" ||
          availability.status === "reserved" ||
          availability.status === "invalid"
        ? false
        : null;
  const shownError =
    error ??
    (availability.status === "invalid" ||
    availability.status === "taken" ||
    availability.status === "reserved" ||
    availability.status === "check-failed"
      ? USERNAME_AVAILABILITY_TEXT[availability.status]
      : null);
  // A registration error is about the name it was made for.
  useEffect(() => setError(null), [username]);

  const handleRegister = useCallback(async () => {
    if (handleRegisterInFlightRef.current) {
      console.warn("[UsernameForm] handleRegister already in flight — ignoring duplicate tap");
      return;
    }
    if (!username || !isAvailable || !connectedAddress) {
      if (!connectedAddress) {
        setError("Your account isn't connected. Go back and try again.");
        onError("Wallet address not found");
      }
      return;
    }

    handleRegisterInFlightRef.current = true;
    forceRerender({}); // flush the ref-based disabled state immediately
    setIsRegistering(true);
    setError(null);
    setIsTerminal(false);

    let movedOn = false;
    try {
      // Registered once, never again: a retry after the step failed further on
      // continues for the same account. A second register would take the same
      // name for a new account id — "Username already taken".
      const user = registeredUserRef.current ?? (await registerUser(username, connectedAddress));
      registeredUserRef.current = user;
      movedOn = await onSuccess(user);
    } catch (err) {
      // The raw message used to go straight to the screen — "missing or invalid
      // auth", which names nothing the user did and nothing they can do. The
      // technical error goes to the log; the screen gets copy from the single
      // source of truth.
      logger.error("signup.register_failed", err, { username });
      const friendly = humanizeSignupError(err);
      setError(formatUserError(friendly));
      // Retrying cannot work once the sign-in token has lapsed, so the button
      // below offers the only thing that can — starting over. Any other failure
      // keeps its own message and stays retryable.
      setIsTerminal(friendly.retryable === false);
      onError(friendly.message);
    } finally {
      // Moved on: the button stays down, spinner and all, until the next step
      // replaces the form — re-opened, it took a second tap while the app was
      // still setting the account up. Anything else gives it back.
      if (!movedOn) {
        setIsRegistering(false);
        handleRegisterInFlightRef.current = false;
        forceRerender({});
      }
    }
  }, [username, isAvailable, connectedAddress, onSuccess, onError, registerUser]);

  // Force re-render when the synchronous handleRegisterInFlightRef flips, so
  // the Continue button visually disables on the FIRST tap before React has
  // time to flush setIsRegistering. Without this, a fast 2nd tap captures
  // the press while the button still renders enabled.
  const [, forceRerender] = useState({});
  const canSubmit =
    username.length >= 1 &&
    isAvailable &&
    !isChecking &&
    !isRegistering &&
    !handleRegisterInFlightRef.current;

  return (
    <View style={styles.container}>
      <Text style={styles.label}>Choose Username</Text>
      <Text style={styles.hint}>Pick a unique username.</Text>
      <PrivacyNote for="username" />

      <View style={styles.inputContainer}>
        <PrivateTextInput
          style={[
            styles.input,
            shownError
              ? styles.inputError
              : isAvailable === true
                ? styles.inputSuccess
                : styles.inputDefault,
          ]}
          value={username}
          onChangeText={setUsername}
          placeholder="Enter username"
          placeholderTextColor={theme.colors.textSecondary}
          autoCapitalize="none"
          noSuggestions
          maxLength={32}
          editable={!isRegistering}
        />
        {isChecking && <Spinner size={20} tone="brand" style={styles.checkingIndicator} />}
        {!isChecking && isAvailable === true && <Text style={styles.availableIcon}>✓</Text>}
        {!isChecking && isAvailable === false && <Text style={styles.unavailableIcon}>✗</Text>}
      </View>

      {shownError && <Text style={styles.errorText}>{shownError}</Text>}

      {/* Naming the remedy is not offering it: the user would otherwise be left
          re-tapping Continue, which cannot succeed. */}
      {isTerminal && (
        <TouchableOpacity onPress={onRestart} activeOpacity={0.8}>
          <Text style={styles.restartText}>Start again</Text>
        </TouchableOpacity>
      )}

      <TouchableOpacity
        style={[styles.button, !canSubmit && styles.buttonDisabled]}
        onPress={handleRegister}
        disabled={!canSubmit}
        activeOpacity={0.8}
      >
        {isRegistering ? (
          <Spinner size={20} tone={canSubmit ? "onPrimary" : "muted"} />
        ) : (
          <Text
            style={[
              styles.buttonText,
              { color: canSubmit ? "#000000" : theme.colors.textSecondary },
            ]}
          >
            Continue
          </Text>
        )}
      </TouchableOpacity>
    </View>
  );
}
