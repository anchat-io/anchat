/**
 * The one-time notice at the true start of a conversation.
 *
 * WHY THIS IS NOT ON THE VERIFICATION BADGE
 *
 * Encryption is universal here; verification is not. A per-contact badge
 * reading "E2EE" would appear only beside contacts the user has verified, and
 * every reader would draw the obvious inference: that the OTHER conversations
 * are not encrypted. They all are. So the encryption claim goes where it is
 * true for everyone — once, at the head of every conversation — and the badge
 * says only what actually varies.
 *
 * WHAT IT CLAIMS, AND WHY EACH WORD IS DEFENSIBLE
 *
 * "post-quantum" — every session is opened by PQXDH and run by the PQ triple
 * ratchet: X25519 combined with ML-KEM-768 (FIPS-203) at the handshake and on
 * every ratchet turn, for direct messages and for the sender keys of groups
 * alike. Not aspirational; it is the shipping path.
 *
 * "Only the people in this chat" — the server stores ciphertext and never
 * holds the key. It is a statement about message CONTENT and deliberately says
 * nothing about metadata, which is a separate and weaker story.
 *
 * IT DOES NOT EXPLAIN THE THREAT, ON PURPOSE. An earlier version spelled out
 * what post-quantum defends against — someone recording the traffic now to
 * open it years later. Accurate, and it read as an accusation: the first
 * thing a user took from it was that somebody IS recording their conversation.
 * A reassurance that plants an attacker in the reader's mind has failed at the
 * only job it has. The banner states the guarantee; anyone who wants the
 * reasoning can find it outside a chat window.
 *
 * "post-quantum" holds for a PUBLIC group too: its messages are sealed with a
 * 256-bit symmetric archive key, and that key reaches a member only inside the
 * same pairwise PQXDH / PQ-ratchet sessions (`prepareArchiveHandOver` and
 * `answerArchiveWants` seal through `sealToDevices`). So the words are one for
 * every kind of chat (`@/shared/chatProtectionCopy`).
 *
 * It does NOT mention forward secrecy. The ratchet that gives it has shipped for
 * direct messages and private groups (`ratchetChain.ts`, `ratchetSession.ts`),
 * but a public group's archive gives it up by design, and a banner true of every
 * chat cannot say it. A permanent string in the product is the worst place to
 * promise something that does not hold everywhere it is shown.
 *
 * TAPPING IT EXPLAINS WHAT THIS KIND OF CHAT PROTECTS: the notice
 * opens `ChatProtectionSheet` for every kind, and a DM's sheet holds "Verify this
 * contact", which the tap opened directly before.
 *
 * Rendered in the list FOOTER, which on an inverted list is the visual top,
 * and only when there is nothing older left to load — otherwise it would
 * announce "the start" above a half-loaded history.
 */

import React from "react";
import { StyleSheet, Text, TouchableOpacity, View } from "react-native";

import {
  ENCRYPTION_NOTICE_ACTION,
  ENCRYPTION_NOTICE_TEXT,
  ENCRYPTION_NOTICE_TITLE,
} from "@/shared/chatProtectionCopy";
import { useTheme, type Theme } from "@/ui/theme";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";

interface Props {
  /**
   * Opens the chat's `ChatProtectionSheet`. Required, for every kind of chat: a
   * group's sheet has no key check (its membership is not a pairwise fact, and
   * offering a pairwise check there would imply a guarantee the group does not
   * have), but it has the same right to say what it protects.
   */
  onPress: () => void;
}

export function EncryptionNotice({ onPress }: Props) {
  const { theme } = useTheme();
  const styles = React.useMemo(() => createStyles(theme), [theme]);

  return (
    <TouchableOpacity
      style={styles.touch}
      onPress={onPress}
      activeOpacity={0.7}
      accessibilityRole="button"
    >
      <View style={styles.container}>
        <View style={styles.titleRow}>
          <IconSymbol name="lock.fill" size={13} color={theme.colors.success} />
          <Text style={styles.title}>{ENCRYPTION_NOTICE_TITLE}</Text>
        </View>
        <Text style={styles.text}>{ENCRYPTION_NOTICE_TEXT}</Text>
        <Text style={styles.action}>{ENCRYPTION_NOTICE_ACTION} →</Text>
      </View>
    </TouchableOpacity>
  );
}

const createStyles = (theme: Theme) =>
  StyleSheet.create({
    // The touch target stretches for the reason the container below does: the
    // footer's `alignItems: "center"` would otherwise shrink-wrap it.
    touch: {
      alignSelf: "stretch",
    },
    container: {
      // `alignSelf: stretch` is load-bearing. The footer that hosts this sets
      // `alignItems: "center"`, which shrink-wraps a child to its content —
      // and a shrink-wrapped row makes the `flex: 1` text inside collapse to
      // zero width, so the notice renders as nothing at all. Stretching is
      // what gives it a width to lay out in.
      alignSelf: "stretch",
      marginHorizontal: 20,
      marginTop: 12,
      marginBottom: 4,
      paddingVertical: 12,
      paddingHorizontal: 14,
      borderRadius: 14,
      backgroundColor: theme.colors.surface,
      borderWidth: 1,
      borderColor: theme.colors.border,
    },
    titleRow: {
      flexDirection: "row",
      // Centred: this is an announcement about the conversation, not a row of
      // controls, and a centred block reads as one at a glance — the same shape
      // every other system message in a chat takes.
      justifyContent: "center",
      alignItems: "center",
      gap: 6,
      marginBottom: 5,
    },
    title: {
      fontSize: 12.5,
      fontWeight: "700",
      letterSpacing: 0.2,
      color: theme.colors.text,
    },
    text: {
      fontSize: 12,
      lineHeight: 17,
      textAlign: "center",
      color: theme.colors.textSecondary,
    },
    action: {
      marginTop: 8,
      fontSize: 12,
      fontWeight: "700",
      textAlign: "center",
      color: theme.colors.primary,
    },
  });
