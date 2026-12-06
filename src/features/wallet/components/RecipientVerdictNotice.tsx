/**
 * What the confirm step says of a send's recipient, under its address, for both
 * send sheets (token and NFT): the verdict's text, and for a
 * lookalike the "I checked every character" the send waits for
 * (useRecipientVerdict).
 */
import React from "react";
import { Pressable, StyleSheet, Text } from "react-native";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import { darkTheme } from "@/ui/theme/darkTheme";
import { recipientVerdictText, type RecipientVerdict } from "../knownRecipients";

/**
 * A lookalike and the account's own address are drawn in the theme's error red; the "could not be compared" notes stay muted.
 */
// MUTATION: back to the warning orange (f59e0b) — the lookalike reads as a note, not a danger.
const DANGER = darkTheme.colors.error;

const local = StyleSheet.create({
  said: { color: "rgba(255,255,255,0.6)", marginTop: 8 },
  warned: { color: DANGER, marginTop: 8 },
  checkRow: { flexDirection: "row", alignItems: "center", gap: 8, marginTop: 10 },
  checkText: { color: DANGER, flex: 1 },
});

/** A recipient not judged clean is shown in full, to be compared character by character. */
export function verdictShowsWholeAddress(verdict: RecipientVerdict | null): boolean {
  return verdict?.state !== "clean";
}

export function RecipientVerdictNotice({
  verdict,
  checked,
  onChecked,
  styles,
}: {
  verdict: RecipientVerdict | null;
  checked: boolean;
  onChecked: (checked: boolean) => void;
  styles: any;
}) {
  const text = verdict ? recipientVerdictText(verdict) : null;
  const lookalike = verdict?.state === "lookalike";
  const danger = lookalike || verdict?.state === "own";
  return (
    <>
      {text && (
        <Text style={[styles.sendBalanceHint, danger ? local.warned : local.said]}>{text}</Text>
      )}
      {lookalike && (
        <Pressable
          onPress={() => onChecked(!checked)}
          style={local.checkRow}
          hitSlop={8}
          accessibilityRole="checkbox"
          accessibilityState={{ checked }}
        >
          <IconSymbol
            name={checked ? "checkmark.circle.fill" : "circle"}
            size={20}
            color={DANGER}
          />
          <Text style={[styles.sendBalanceHint, local.checkText]}>
            I checked every character of this address
          </Text>
        </Pressable>
      )}
    </>
  );
}
