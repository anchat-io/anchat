/**
 * "You are now friends with <name>" — the one result both phones show after a
 * friend QR is used: the scanner's confirm screen
 * and the showing phone's code screen, which closes into this when its code is
 * used. The friend's chat and profile are a tap away.
 *
 * Below it, whether this phone vouches for the friend, when it knows: the
 * scanner's phone checked the code's door against the fingerprint on the code.
 *
 * The name is the users row this device holds; the profile arrives with the
 * friend's grant a moment after the accept, so until it does the screen says
 * "You are now friends." — never an id.
 */

import React, { useMemo } from "react";
import { Text, TouchableOpacity, View } from "react-native";

import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { openFromFriendResult } from "../openFromFriendResult";
import { useTheme } from "@/ui/theme";
import { useProfile } from "@/presentation/hooks/useProfile";
import { knownPeerName } from "@/shared/formatters/userDisplay";
import type { FriendCodeVerification } from "../hooks/useFriendInviteAccept";
import { createStyles } from "../screens/FriendQrScreen.styles";

interface Props {
  friendUserId: string;
  conversationId: string;
  /** Absent where this phone has nothing to say (the phone that showed the code). */
  verification?: FriendCodeVerification;
  /** The scanned code was a friend's already made: said as such. */
  alreadyFriends?: boolean;
  onDone: () => void;
}

/** "Verified" or "Not verified yet", in the words `main` uses, on the result of both phones. */
export function FriendVerificationNote({ verification }: { verification: FriendCodeVerification }) {
  const { theme } = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const verified = verification === "verified";
  return (
    <View style={[styles.verifyCard, verified ? styles.verifyOk : styles.verifyWarn]}>
      <Text style={styles.verifyTitle}>{verified ? "Verified" : "Not verified yet"}</Text>
      <Text style={styles.verifyBody}>
        {verified
          ? "You met in person and the code checked out, so this contact is verified on this phone. If their identity ever changes, you will be warned."
          : "Your phone couldn't check this contact's identity just now. Compare safety numbers on their profile to verify them."}
      </Text>
    </View>
  );
}

export function FriendAddedResult({
  friendUserId,
  conversationId,
  verification,
  alreadyFriends,
  onDone,
}: Props) {
  const { theme } = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const router = useGuardedRouter();
  const { profile } = useProfile({ userId: friendUserId });
  // The name when one is known (a display name, else a VERIFIED handle), never a
  // fallback of this screen's own: unknown reads "You are now friends."
  const name = knownPeerName(profile);

  return (
    <>
      <Text style={styles.message}>
        {alreadyFriends
          ? name
            ? `You're already friends with ${name}.`
            : "You're already friends."
          : name
            ? `You are now friends with ${name}.`
            : "You are now friends."}
      </Text>

      {verification && <FriendVerificationNote verification={verification} />}

      <TouchableOpacity
        style={styles.button}
        onPress={() => openFromFriendResult(router, `/chat/${conversationId}`)}
      >
        <Text style={styles.buttonText}>Open chat</Text>
      </TouchableOpacity>
      <TouchableOpacity
        style={[styles.button, styles.buttonGhost]}
        onPress={() => openFromFriendResult(router, `/profile/${friendUserId}`)}
      >
        <Text style={[styles.buttonText, styles.buttonGhostText]}>View profile</Text>
      </TouchableOpacity>
      <TouchableOpacity style={[styles.button, styles.buttonGhost]} onPress={onDone}>
        <Text style={[styles.buttonText, styles.buttonGhostText]}>Done</Text>
      </TouchableOpacity>
    </>
  );
}
