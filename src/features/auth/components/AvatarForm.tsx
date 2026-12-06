/**
 * AvatarForm Component
 * Optional avatar selection during registration.
 * Supports photo picker, remove photo, and choosing one of the wallet's own
 * NFTs as the picture (a picker, never the first one found).
 */

import { useTheme } from "@/ui/theme";
import { PrivacyNote } from "./PrivacyNote";
import React, { useMemo, useState, useCallback } from "react";
import { Text, TouchableOpacity, View, StyleSheet, Image } from "react-native";
import { Spinner } from "@/ui/motion";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import { useSafeImagePicker } from "@/shared/hooks/useSafeImagePicker";
import { downscaleAvatar } from "@/shared/avatar/downscaleAvatar";
import { SignupNftAvatarPicker, useOwnNftsBeforeAccount } from "./SignupNftAvatarPicker";
import { offersNftAvatar } from "@/shared/nftAvatarChoice";

/** What the person chose at the avatar step: two different things, never one url. */
export type AvatarChoice =
  | { kind: "none" }
  /** A picture from the library: a local file, sealed and uploaded. */
  | { kind: "picture"; uri: string }
  /** One of the wallet's own NFTs: its image's url, named as it is. */
  | { kind: "nft"; url: string };

interface AvatarFormProps {
  onSubmit: (choice: AvatarChoice) => void | Promise<void>;
  /** The signed-in wallet, whose own NFTs the picker offers; none → no NFT option. */
  walletAddress: string | null;
  /**
   * The wallet was generated in this signup (not imported): it cannot hold an
   * NFT yet, so its list is not read and "Choose an NFT" is never offered.
   */
  walletIsNew: boolean;
  isUploading?: boolean;
}

export function AvatarForm({ onSubmit, walletAddress, walletIsNew, isUploading }: AvatarFormProps) {
  const [avatarUri, setAvatarUri] = useState<string | null>(null);
  const [nftUri, setNftUri] = useState<string | null>(null);
  const [showNftPicker, setShowNftPicker] = useState(false);
  // "Choose an NFT" only when the wallet holds one to choose (or the read failed:
  // the picker says so); never for none. A wallet generated
  // in this signup holds none and is not read at all: a failed read must not
  // offer it either (iOS).
  const nftRead = useOwnNftsBeforeAccount(walletIsNew ? null : walletAddress);
  const offersNft = offersNftAvatar(nftRead.nfts, nftRead.loading, nftRead.failed);
  const [isSaving, setIsSaving] = useState(false);
  // Suppress the biometric auto-lock while the picker backgrounds the app.
  // No-op during onboarding (no gate mounted yet — the hook consumes the context safely).
  const { launchImageLibraryAsync } = useSafeImagePicker();
  const { theme } = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);

  const displayUri = nftUri ?? avatarUri;
  const isBusy = isUploading || isSaving;

  const pickImage = useCallback(async () => {
    // Privacy-first: no media-library permission. launchImageLibraryAsync uses the
    // system Photo Picker (Android 14+ / iOS 18+), which returns ONLY the photo the
    // user picks — the app never gets broad gallery access. This also fixes
    // GrapheneOS, where READ_MEDIA_IMAGES is denied by default.
    const result = await launchImageLibraryAsync({
      mediaTypes: ["images"],
      allowsEditing: true,
      aspect: [1, 1],
      quality: 0.8,
    });
    if (!result.canceled && result.assets[0]) {
      setAvatarUri(await downscaleAvatar(result.assets[0]));
      setNftUri(null);
    }
  }, [launchImageLibraryAsync]);

  const handleRemove = useCallback(() => {
    setAvatarUri(null);
    setNftUri(null);
  }, []);

  // The picker's confirmed choice: shown here, written on Continue.
  const handleNftChosen = useCallback(async (imageUri: string) => {
    setNftUri(imageUri);
    setAvatarUri(null);
    setShowNftPicker(false);
  }, []);

  const handleContinue = useCallback(async () => {
    if (isBusy) return;
    setIsSaving(true);
    try {
      const choice: AvatarChoice = nftUri
        ? { kind: "nft", url: nftUri }
        : avatarUri
          ? { kind: "picture", uri: avatarUri }
          : { kind: "none" };
      await onSubmit(choice);
    } finally {
      setIsSaving(false);
    }
  }, [onSubmit, nftUri, avatarUri, isBusy]);

  return (
    <View style={styles.container}>
      <Text style={styles.label}>Add a Profile Photo</Text>
      <Text style={styles.hint}>Help friends recognize you</Text>
      <PrivacyNote for="photo" />

      <TouchableOpacity style={styles.avatarCircle} onPress={pickImage} activeOpacity={0.7}>
        {displayUri ? (
          <Image source={{ uri: displayUri }} style={styles.avatarImage} />
        ) : (
          <IconSymbol name="person.crop.circle" size={64} color="rgba(255,255,255,0.3)" />
        )}
      </TouchableOpacity>

      {/* Action buttons row */}
      <View style={styles.actionRow}>
        {displayUri && (
          <TouchableOpacity style={styles.actionBtn} onPress={handleRemove} activeOpacity={0.7}>
            <Text style={styles.actionBtnText}>Remove</Text>
          </TouchableOpacity>
        )}
        {walletAddress && offersNft && !nftUri && (
          <TouchableOpacity
            style={styles.nftBtn}
            onPress={() => setShowNftPicker(true)}
            activeOpacity={0.7}
          >
            <Text style={styles.nftBtnText}>Choose an NFT</Text>
          </TouchableOpacity>
        )}
      </View>

      <TouchableOpacity
        style={[styles.button, isBusy && styles.buttonDisabled]}
        onPress={handleContinue}
        activeOpacity={0.8}
        disabled={isBusy}
      >
        {isBusy ? (
          <View style={styles.buttonContent}>
            <Spinner size={20} tone="onPrimary" />
            <Text style={[styles.buttonText, { marginLeft: 10 }]}>
              {isUploading ? "Uploading..." : "Saving..."}
            </Text>
          </View>
        ) : (
          <Text style={styles.buttonText}>{displayUri ? "Continue" : "Skip"}</Text>
        )}
      </TouchableOpacity>

      {showNftPicker && walletAddress && (
        <SignupNftAvatarPicker
          read={nftRead}
          onCancel={() => setShowNftPicker(false)}
          onConfirm={handleNftChosen}
        />
      )}
    </View>
  );
}

const createStyles = (theme: any) =>
  StyleSheet.create({
    container: {
      flex: 1,
      width: "100%",
      justifyContent: "flex-start",
      alignItems: "center",
      paddingHorizontal: theme.spacing.md,
      paddingTop: 140,
      gap: theme.spacing.md,
    },
    label: {
      fontSize: theme.typography.fontSize.lg,
      fontWeight: theme.typography.fontWeight.bold,
      color: theme.colors.text,
    },
    hint: {
      fontSize: theme.typography.fontSize.sm,
      color: theme.colors.textSecondary,
      marginBottom: theme.spacing.md,
    },
    avatarCircle: {
      width: 120,
      height: 120,
      borderRadius: 60,
      backgroundColor: "rgba(255,255,255,0.08)",
      borderWidth: 2,
      borderColor: "rgba(255,255,255,0.15)",
      borderStyle: "dashed",
      alignItems: "center",
      justifyContent: "center",
    },
    avatarImage: {
      width: 120,
      height: 120,
      borderRadius: 60,
    },
    actionRow: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      gap: 12,
      minHeight: 36,
    },
    actionBtn: {
      paddingVertical: 8,
      paddingHorizontal: 16,
      borderRadius: 20,
      backgroundColor: "rgba(255, 59, 48, 0.15)",
    },
    actionBtnText: {
      fontSize: 14,
      fontWeight: "600",
      color: "#FF3B30",
    },
    nftBtn: {
      paddingVertical: 8,
      paddingHorizontal: 16,
      borderRadius: 20,
      backgroundColor: "rgba(0, 206, 209, 0.15)",
    },
    nftBtnText: {
      fontSize: 14,
      fontWeight: "600",
      color: theme.colors.primary,
    },
    button: {
      width: "100%",
      paddingVertical: 16,
      borderRadius: theme.borderRadius.md,
      backgroundColor: theme.colors.primary,
      alignItems: "center",
    },
    buttonText: {
      fontSize: 16,
      fontWeight: "600",
      color: "#000000",
    },
    buttonDisabled: {
      opacity: 0.7,
    },
    buttonContent: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      justifyContent: "center" as const,
    },
  });
