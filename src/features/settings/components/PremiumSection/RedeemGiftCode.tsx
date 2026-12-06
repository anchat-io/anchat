/**
 * RedeemGiftCode — enter a gift code for Premium or VIP.
 *
 * The phone canonicalises what was typed and asks the server once
 * (core/use-cases/subscription/redeemGiftCode.ts); the server decides the tier
 * and the period, and every refusal is worded by its own name
 * (`humanizeGiftRedeemError`). A grant is said as the server gave it ("VIP for 6
 * months is yours."); the tier itself changes through the same events as a
 * payment's, so the card above redraws when they arrive.
 */

import React, { useCallback, useState } from "react";
import { StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { Spinner } from "@/ui/motion";
import { CardWrapper } from "@/ui";
import { useTheme } from "@/ui/theme";
import { PrivateTextInput } from "@/ui/PrivateTextInput";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { logger } from "@/infrastructure/logger";
import { redeemGiftCode } from "@/core/use-cases/subscription/redeemGiftCode";
import {
  giftCodeMalformed,
  humanizeGiftRedeemError,
  formatUserError,
} from "@/shared/errorMessages";
import { GIFT_ALREADY_YOURS_TEXT, giftGrantedText } from "@/features/subscription/giftCopy";
import { formatGiftCodeEntry } from "@/shared/giftCode";

type Result = { kind: "granted" | "known"; text: string } | { kind: "refused"; text: string };

export function RedeemGiftCode() {
  const { theme } = useTheme();
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result | null>(null);

  const onRedeem = useCallback(async () => {
    setBusy(true);
    setResult(null);
    try {
      const out = await redeemGiftCode({ typed }, { rpc: getLocalFirstInfra().rpc });
      if (out.outcome === "malformed") {
        setResult({ kind: "refused", text: formatUserError(giftCodeMalformed) });
      } else if (out.outcome === "already_yours") {
        setResult({ kind: "known", text: GIFT_ALREADY_YOURS_TEXT });
        setTyped("");
      } else {
        setResult({ kind: "granted", text: giftGrantedText(out.tier, out.period) });
        setTyped("");
      }
    } catch (err) {
      const friendly = humanizeGiftRedeemError(err);
      logger.warn("gift.redeem_refused", {
        code: friendly.code,
        error: err instanceof Error ? err.message : String(err),
      });
      setResult({ kind: "refused", text: formatUserError(friendly) });
    } finally {
      setBusy(false);
    }
  }, [typed]);

  const color =
    result === null
      ? theme.colors.textSecondary
      : result.kind === "refused"
        ? theme.colors.error
        : theme.colors.success;

  return (
    <CardWrapper style={styles.card}>
      <Text style={[styles.title, { color: theme.colors.text }]}>Redeem a gift code</Text>
      <View style={[styles.field, { borderColor: theme.colors.border }]}>
        <PrivateTextInput
          style={[styles.input, { color: theme.colors.text }]}
          value={typed}
          onChangeText={t => setTyped(prev => formatGiftCodeEntry(t, prev))}
          placeholder="XXXX-XXXX-XXXX-XXXX"
          placeholderTextColor={theme.colors.textSecondary}
          autoCapitalize="characters"
          noSuggestions
          maxLength={19}
          editable={!busy}
          selectionColor={theme.colors.primary}
          onSubmitEditing={() => void onRedeem()}
          returnKeyType="done"
        />
      </View>
      <TouchableOpacity
        style={[
          styles.button,
          { backgroundColor: theme.colors.primary },
          (busy || typed.trim() === "") && styles.disabled,
        ]}
        disabled={busy || typed.trim() === ""}
        onPress={() => void onRedeem()}
        activeOpacity={0.85}
      >
        {busy ? (
          <Spinner size={20} tone="onPrimary" />
        ) : (
          <Text style={[styles.buttonText, { color: theme.colors.background }]}>Redeem</Text>
        )}
      </TouchableOpacity>
      {result && <Text style={[styles.result, { color }]}>{result.text}</Text>}
    </CardWrapper>
  );
}

const styles = StyleSheet.create({
  card: { marginBottom: 12, padding: 16, gap: 10 },
  title: { fontSize: 15, fontWeight: "700" },
  field: { borderWidth: 1, borderRadius: 10, paddingHorizontal: 12 },
  input: { fontSize: 16, letterSpacing: 1, paddingVertical: 10 },
  button: { paddingVertical: 12, borderRadius: 10, alignItems: "center" },
  buttonText: { fontSize: 15, fontWeight: "600" },
  disabled: { opacity: 0.5 },
  result: { fontSize: 13, lineHeight: 18 },
});
