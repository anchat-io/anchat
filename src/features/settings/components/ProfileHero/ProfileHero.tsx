/**
 * The own profile at the top of Settings: the cover shape, as the
 * friend profile (`ProfileCoverHero`), with the own data and a shorter cover: the own
 * picture (or the one chosen and not uploaded yet) as the cover, the avatar in its
 * tier ring, the name, "@username · Tier" (a tap copies the username), the bio,
 * "Joined …" and the profile's state, centred under a larger avatar that gathers
 * itself into the "Settings" title as the page scrolls. No buttons:
 * every edit is on the tab bar's + menu.
 *
 * The tab bar's + menu stays as it was: its items are events this component listens
 * to (`settings:editAvatar`, `settings:editBio`; the name and username editors listen
 * in SettingsScreen). Whoever moves this hero moves those listeners with it, or the
 * menu's items do nothing (`settings-plus-menu.test.ts`).
 */
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { View, Text, Clipboard, DeviceEventEmitter } from "react-native";
import Animated from "react-native-reanimated";
import { useTouchRevealContext } from "@/features/touchReveal/TouchRevealProvider";
import { useSafeImagePicker } from "@/shared/hooks/useSafeImagePicker";
import { downscaleAvatar } from "@/shared/avatar/downscaleAvatar";
import { showAlert } from "@/shared/alert";
import {
  humanizeError,
  formatUserError,
  profileEscrowUpdateApp,
  profileOwnBlobUnreadable,
  profileLostMessage,
} from "@/shared/errorMessages";
import { AvatarViewer } from "@/ui";
import type { ProfileScroll } from "@/ui/ProfileIdentityCard/useProfileScroll";
import { OWN_HERO_AVATAR_SIZE, ProfileCoverHero, TierTick } from "@/ui/ProfileCover";
import {
  fireHaptic,
  rowEntering,
  rowExiting,
  Spinner,
  useDelayedFlag,
  useReducedMotion,
} from "@/ui/motion";
import type { User } from "@/domain/user";
import { useTheme } from "@/ui/theme";
import { useSubscription, getTierColor } from "@/features/subscription";
import {
  chooseOwnAvatarPicture,
  chooseOwnAvatarUrl,
  removeOwnAvatar,
} from "@/features/settings/services/ownAvatarActions";
import { pendingAvatarCopyPathFor } from "@/shared/mediaPaths";
import { WalletNftAvatarPicker } from "./WalletNftAvatarPicker";
import { useCachedNFTs } from "@/features/wallet/hooks/useCachedNFTs";
import { useWalletFreshness } from "@/features/wallet/hooks/useWalletFreshness";
import { offersNftAvatar } from "@/shared/nftAvatarChoice";
import { createStyles } from "./ProfileHero.styles";
import { useSuspendedProfile } from "@/presentation/hooks/useAccountSuspension";
import { suspendedProfileText } from "@/features/reports/suspensionText";

interface ProfileHeroProps {
  user: User | null;
  onAvatarUpdated?: () => void;
  /** The screen's scroll state, for the cover's scroll effect (`useProfileScroll`). */
  scroll?: ProfileScroll;
  /** The cover's height, from the top of the screen (Settings: shorter than a friend's). */
  coverHeight: number;
  /** The scroll range over which the avatar goes into the title (`titleAvatarRange`). */
  titleCollapse?: { from: number; to: number; toSize: number };
}

export function ProfileHero({
  user,
  onAvatarUpdated,
  scroll,
  coverHeight,
  titleCollapse,
}: ProfileHeroProps) {
  // Suppress the biometric auto-lock while the picker backgrounds the app.
  const { launchImageLibraryAsync } = useSafeImagePicker();
  const { theme } = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const { tier } = useSubscription(user?.user_id);
  const reduced = useReducedMotion();
  // A suspended account's profile edits wait for the lift: said here,
  // where an edit looks applied, never left to look published.
  const suspendedProfile = useSuspendedProfile(user?.user_id);

  // Avatar state
  const [showAvatarViewer, setShowAvatarViewer] = useState(false);
  const [isUpdatingAvatar, setIsUpdatingAvatar] = useState(false);
  const [showNftPicker, setShowNftPicker] = useState(false);
  // The wallet's own NFTs: "Choose an NFT" is offered only when there is one to
  // choose, or the read failed (the picker says so); never for none.
  const {
    nfts,
    loading: nftsLoading,
    chainErrors,
    refetch: refetchNfts,
    rereadOnEdge: rereadNftsOnEdge,
  } = useCachedNFTs();
  // Read again at Settings' focus and foreground edges (F18b) and when the photo
  // menu opens: a received NFT showed here only after a restart.
  useWalletFreshness("settings:profile", () => rereadNftsOnEdge());
  // Failed = a chain could not be read and nothing is held to show; a list with
  // NFTs from the chains that answered is shown as it is.
  const nftsFailed = nfts.length === 0 && Object.keys(chainErrors).length > 0;
  const offersNft = offersNftAvatar(nfts, nftsLoading, nftsFailed);

  // Copy state
  const [showCopied, setShowCopied] = useState(false);

  // The dedicated `users.avatar_encryption_key` column (written by the local-first
  // updateProfile use case and by the owner's signed profile) is the only place the key lives.
  const avatarEncryptionKey =
    (user as { avatar_encryption_key?: string | null } | undefined)?.avatar_encryption_key ||
    undefined;
  const hasCustomAvatar = !!avatarEncryptionKey && !!user?.profile_picture_url;
  // A picture chosen and not uploaded yet draws from the phone's own copy.
  const pendingAvatarFile =
    user?.user_id && user.avatar_pending_id
      ? pendingAvatarCopyPathFor(user.user_id, user.avatar_pending_id)
      : null;

  // Tier accent + label. Free → null (a neutral ring, no tier name). The ring names
  // the tier, so it stays neutral while Touch Reveal covers the tier's name.
  const shieldsOn = useTouchRevealContext()?.enabled === true;
  const tierAccent = shieldsOn ? null : getTierColor(tier);
  const tierLabel = tier === "VIP" ? "VIP" : tier === "PREMIUM" ? "Premium" : null;
  // The upload's spinner only once it has lasted (300 ms).
  const showUploading = useDelayedFlag(isUpdatingAvatar);

  // Joined date (date only — "Joined " prefix added inline)
  const joinedLabel = useMemo(() => {
    if (!user?.created_at) return null;
    const date = new Date(user.created_at);
    if (isNaN(date.getTime())) return null;
    return date.toLocaleDateString("en-US", { month: "long", year: "numeric" });
  }, [user?.created_at]);

  // --- Avatar handlers ---
  const pickImage = useCallback(async () => {
    if (!user?.user_id) return;
    try {
      // Privacy-first: no media-library permission — launchImageLibraryAsync uses
      // the system Photo Picker (Android 14+ / iOS 18+), returning ONLY the picked
      // photo (no broad gallery access). Also fixes GrapheneOS.
      const result = await launchImageLibraryAsync({
        mediaTypes: ["images"],
        allowsMultipleSelection: false,
        quality: 0.8,
      });
      if (!result.canceled && result.assets?.[0]) {
        setIsUpdatingAvatar(true);
        try {
          const asset = result.assets[0];
          // Sealed on the phone and queued: it draws at once and uploads when the network
          // is there, with no second pick.
          await chooseOwnAvatarPicture(user.user_id, await downscaleAvatar(asset));
          showAlert("Success", "Avatar updated successfully");
          onAvatarUpdated?.();
        } catch (error) {
          console.error("[ProfileHero] Error uploading avatar:", error);
          showAlert(
            "Error",
            formatUserError(
              humanizeError(error, {
                message: "Couldn't update your photo. Try again.",
                code: "UPL-004",
              }),
            ),
          );
        } finally {
          setIsUpdatingAvatar(false);
        }
      }
    } catch (error) {
      console.error("[ProfileHero] Error picking image:", error);
      showAlert("Error", "Failed to pick image");
      setIsUpdatingAvatar(false);
    }
  }, [user?.user_id, onAvatarUpdated]);

  // One of the person's own NFTs, chosen in the picker: its image
  // through the one own-avatar path. Throws to keep the picker open.
  const handleNftChosen = useCallback(
    async (imageUri: string) => {
      if (!user?.user_id) return;
      try {
        await chooseOwnAvatarUrl(user.user_id, imageUri);
      } catch (error) {
        console.error("[ProfileHero] Error setting the chosen avatar:", error);
        showAlert("Error", "Couldn't update your photo. Try again.");
        throw error;
      }
      setShowNftPicker(false);
      showAlert("Success", "Avatar updated successfully");
      onAvatarUpdated?.();
    },
    [user?.user_id, onAvatarUpdated],
  );

  const handleRemoveAvatar = useCallback(async () => {
    if (!user?.user_id) return;
    try {
      setIsUpdatingAvatar(true);
      await removeOwnAvatar(user.user_id);
      showAlert("Success", "Avatar removed");
      onAvatarUpdated?.();
    } catch (error) {
      console.error("[ProfileHero] Error removing avatar:", error);
      showAlert("Error", "Failed to remove avatar");
    } finally {
      setIsUpdatingAvatar(false);
    }
  }, [user?.user_id, onAvatarUpdated]);

  const handleChangeAvatar = useCallback(() => {
    rereadNftsOnEdge();
    const options: Array<{ text: string; onPress?: () => void; style?: "destructive" | "cancel" }> =
      [
        { text: "Change", onPress: pickImage },
        ...(offersNft ? [{ text: "Choose an NFT", onPress: () => setShowNftPicker(true) }] : []),
        { text: "Remove", style: "destructive", onPress: handleRemoveAvatar },
        { text: "Cancel", style: "cancel" },
      ];
    showAlert("Profile Photo", "Choose an option", options);
  }, [pickImage, handleRemoveAvatar, offersNft, rereadNftsOnEdge]);

  // FAB event listener
  useEffect(() => {
    const sub = DeviceEventEmitter.addListener("settings:editAvatar", handleChangeAvatar);
    return () => sub.remove();
  }, [handleChangeAvatar]);

  // --- Copy handlers ---
  const handleCopyUsername = useCallback(() => {
    // The text on screen at the username row: "@" + username.
    if (user?.username) {
      Clipboard.setString(`@${user.username}`);
      fireHaptic("success");
      setShowCopied(true);
      setTimeout(() => setShowCopied(false), 2000);
    }
  }, [user?.username]);

  // --- Bio edit (triggered by FAB) ---
  const handleEditBio = useCallback(() => {
    DeviceEventEmitter.emit("settings:showBioEditor");
  }, []);

  useEffect(() => {
    const sub = DeviceEventEmitter.addListener("settings:editBio", handleEditBio);
    return () => sub.remove();
  }, [handleEditBio]);

  if (!user) return null;

  const profileState = (user as { profile_state?: string | null }).profile_state;
  const openViewer =
    user.profile_picture_url && !pendingAvatarFile && !isUpdatingAvatar
      ? () => setShowAvatarViewer(true)
      : undefined;

  return (
    <>
      <View>
        <ProfileCoverHero
          testID="own-profile-card"
          scroll={scroll}
          coverHeight={coverHeight}
          avatarSize={OWN_HERO_AVATAR_SIZE}
          align="center"
          avatarCollapse={titleCollapse}
          // The cover keeps the tier's colour under Touch Reveal too.
          coverColor={getTierColor(tier)}
          coverPicture={false}
          source={{
            avatarUrl: user.profile_picture_url,
            displayName: user.display_name,
            userId: user.user_id,
            encryptionKey: avatarEncryptionKey,
            isUserAvatar: !!hasCustomAvatar,
            pendingFileUri: pendingAvatarFile,
          }}
          onAvatarPress={openViewer}
          avatarOverlay={
            showUploading ? (
              <View style={styles.uploadingOverlay}>
                <Spinner size={28} tone="onPrimary" accessibilityLabel="Updating your photo" />
              </View>
            ) : null
          }
          name={user.display_name}
          nameAdornment={<TierTick color={getTierColor(tier)} />}
          // The own username, as the row always showed it; a tap copies it.
          handle={user.username ? `@${user.username}` : null}
          onHandlePress={handleCopyUsername}
          tierLabel={tierLabel}
          accentColor={tierAccent}
          bio={user.bio || null}
          meta={joinedLabel ? `Joined ${joinedLabel}` : null}
        >
          {/* The profile root exists on no device: said, not
              drawn as an empty profile. Cleared by the next publish. */}
          {profileState === "profile-owner-key-lost" ? (
            <Text style={styles.stateLine} testID="profile-owner-key-lost">
              {formatUserError(
                profileLostMessage(
                  (user as { profile_lost_reason?: string | null }).profile_lost_reason,
                ),
              )}
            </Text>
          ) : profileState === "escrow-unsupported-suite" ? (
            /* The profile escrow waits for an app update: nothing is lost. */
            <Text style={styles.stateLine} testID="profile-escrow-update-app">
              {formatUserError(profileEscrowUpdateApp)}
            </Text>
          ) : profileState === "own-blob-unreadable" ? (
            /* The server's copy of the own profile cannot be read: said by name, never "no profile". */
            <Text style={styles.stateLine} testID="profile-own-blob-unreadable">
              {formatUserError(profileOwnBlobUnreadable)}
            </Text>
          ) : null}
          {suspendedProfile && (
            <Text style={styles.stateLine} testID="profile-suspended-changes-wait">
              {suspendedProfileText(suspendedProfile.heldChanges)}
            </Text>
          )}
        </ProfileCoverHero>

        {/* Copied overlay */}
        {showCopied && (
          <Animated.View
            entering={rowEntering(reduced)}
            exiting={rowExiting(reduced)}
            style={styles.copiedOverlay}
          >
            <Text style={styles.copiedText}>Copied</Text>
          </Animated.View>
        )}
      </View>

      {/* Avatar Viewer Modal */}
      <AvatarViewer
        visible={showAvatarViewer}
        onClose={() => setShowAvatarViewer(false)}
        uri={user.profile_picture_url || undefined}
        encryptionKey={avatarEncryptionKey}
        userId={user.user_id}
        isUserAvatar={!!hasCustomAvatar}
      />

      {showNftPicker && (
        <WalletNftAvatarPicker
          nfts={nfts}
          loading={nftsLoading}
          failed={nftsFailed}
          onRetry={refetchNfts}
          onCancel={() => setShowNftPicker(false)}
          onConfirm={handleNftChosen}
        />
      )}
    </>
  );
}
