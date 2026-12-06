/**
 * The account's database refused to open, said by name.
 *
 * Drawn by the session gate (`authGateSurface` → `database_refused`) in place of
 * the encryption spinner that used to stay up for ever. It names the account, says
 * what is wrong for the refusal's code (`databaseRefusal`, errorMessages.ts), and
 * offers the ONE action that is true for it:
 *
 *   - the account's file on this phone cannot be opened (`db.key_lost`,
 *     `db.key_wrong`, `db.plaintext_refused`): "Remove this account from the
 *     phone" — the same Forget teardown Settings runs (`logoutAndForget`); the
 *     recovery phrase brings the account back as a new device;
 *   - this BUILD cannot open any database (`db.cipher_missing`, `db.key_refused`):
 *     "Update the app". Nothing is offered to erase: the file is fine, and a
 *     correct build opens it. There is no in-app updater (the store, a sideloaded
 *     APK), so the instruction is the action.
 *
 * An in-tree View like DeviceRemovedGate's screen, not a native Modal.
 */

import React, { useCallback, useEffect, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { Spinner } from "@/ui/motion";
import { showAlert } from "@/shared/alert";
import { SafeAreaView } from "react-native-safe-area-context";
import { useWallet } from "@rootwallet-io/root/react";

import { useTheme } from "@/ui/theme";
import { logoutAndForget } from "@/features/settings/services/accountTeardown";
import { navigateAfterTeardown } from "./navigateAfterTeardown";
import { SeedStorage } from "@/data/crypto/mnemonic/SeedStorage";
import type { DbKeyFailure } from "@/infrastructure/db/dbKey";
import { authStore } from "@/state/stores/authStore";
import { logger } from "@/infrastructure/logger";
import { databaseRefusal, formatUserError } from "@/shared/errorMessages";

type AppTheme = ReturnType<typeof useTheme>["theme"];

/** The registry's name for the account, or null when it holds none (never a guess). */
async function accountNameOf(rootId: string | null): Promise<string | null> {
  if (!rootId) return null;
  const accounts = await SeedStorage.readDeviceAccountsStrict();
  const entry = accounts.find(a => a.rootId === rootId);
  return entry?.displayName || entry?.username || null;
}

export function DatabaseRefusedScreen({ code }: { code: DbKeyFailure }) {
  const { theme } = useTheme();
  const styles = makeStyles(theme);
  const { lock: lockWallet } = useWallet();
  const [name, setName] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const refusal = databaseRefusal(code);

  useEffect(() => {
    let live = true;
    accountNameOf(authStore.getState().rootId ?? null).then(
      found => {
        if (live) setName(found);
      },
      err => logger.warn("dbRefused.account_name_unread", { error: String(err) }),
    );
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    logger.error("dbRefused.shown", null, { code, support_code: refusal.friendly.code });
  }, [code, refusal.friendly.code]);

  const remove = useCallback(async () => {
    setRemoving(true);
    try {
      await logoutAndForget({
        forgetSeed: true,
        userId: authStore.getState().userId ?? null,
        lockWallet,
        navigate: () => navigateAfterTeardown("/login"),
      });
    } catch (err) {
      logger.error("dbRefused.remove_failed", err);
      setRemoving(false);
      showAlert("Couldn't remove the account", "Please try again.", undefined, {
        aboveCover: true,
      });
    }
  }, [lockWallet]);

  const confirmRemove = useCallback(() => {
    showAlert(
      "Remove this account from the phone?",
      "Everything AnChat holds for it on this phone is erased. Your account is not deleted: sign in again with your recovery phrase to use it here.",
      [
        { text: "Cancel", style: "cancel" },
        { text: "Remove", style: "destructive", onPress: () => void remove() },
      ],
      { aboveCover: true },
    );
  }, [remove]);

  return (
    <View style={styles.cover} accessibilityViewIsModal>
      <SafeAreaView style={styles.safeArea}>
        <View style={styles.content}>
          <Text style={styles.title}>
            {name
              ? `${name} can't be opened on this phone`
              : "This account can't be opened on this phone"}
          </Text>
          <Text style={styles.body}>{formatUserError(refusal.friendly)}</Text>
          {refusal.action === "remove_account" ? (
            removing ? (
              <Spinner size={20} tone="brand" />
            ) : (
              <Pressable
                style={styles.button}
                onPress={confirmRemove}
                accessibilityRole="button"
                accessibilityLabel="Remove this account from the phone"
              >
                <Text style={styles.buttonText}>Remove this account from the phone</Text>
              </Pressable>
            )
          ) : (
            <Text style={styles.action}>Update the app</Text>
          )}
        </View>
      </SafeAreaView>
    </View>
  );
}

const makeStyles = (theme: AppTheme) =>
  StyleSheet.create({
    cover: {
      ...StyleSheet.absoluteFill,
      backgroundColor: theme.colors.background,
      zIndex: 9998,
      elevation: 9998,
    },
    safeArea: { flex: 1 },
    content: { flex: 1, justifyContent: "center", alignItems: "center", paddingHorizontal: 24 },
    title: {
      fontSize: 22,
      fontWeight: "600",
      color: theme.colors.text,
      marginBottom: 12,
      textAlign: "center",
    },
    body: {
      fontSize: 16,
      color: theme.colors.textSecondary,
      marginBottom: 32,
      textAlign: "center",
      lineHeight: 24,
    },
    action: {
      fontSize: 16,
      fontWeight: "700",
      color: theme.colors.primary,
      textAlign: "center",
    },
    button: {
      backgroundColor: "transparent",
      borderWidth: 1.5,
      borderColor: theme.colors.primary,
      paddingVertical: 12,
      paddingHorizontal: 32,
      borderRadius: 24,
      alignItems: "center",
    },
    buttonText: { color: theme.colors.primary, fontSize: 16, fontWeight: "700" },
  });
