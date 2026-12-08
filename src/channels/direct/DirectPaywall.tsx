/**
 * The APK's purchase area on the Plans screen: Premium or VIP
 * (the screen's own control) for 1 month, 6 months or 1 year, paid in USDC, SOL
 * or ANCHAT (20 % off) from AnChat's own wallet.
 *
 * "Get the price" asks the server for a quote (`subscription.crypto-quote`): the
 * exact amount, held 10 minutes. The wallet then quotes that exact send (its
 * network fee shown), and "Pay with …" signs it after the step-up, at the cost it
 * quoted (`payFlow.ts`). No address is shown and no outside wallet is offered.
 * What the payment buys arrives by sync; the payments not yet
 * answered for good are listed here, a final refusal by its name, and
 * `DirectPaymentsHost` keeps asking about the others.
 *
 * A gift code still unlocks a plan below it.
 */
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { Spinner } from "@/ui/motion";
import type { SendQuote } from "@rootwallet-io/root";
import { useTheme } from "@/ui/theme";
import { CardWrapper } from "@/ui";
import { logger } from "@/infrastructure/logger";
import { requireStepUp } from "@/features/auth/stepUp/requireStepUp";
import { exactAmount } from "@/features/wallet/sendAmount";
import { formatUserError } from "@/shared/errorMessages";
import { RedeemGiftCode } from "@/features/settings/components/PremiumSection/RedeemGiftCode";
import type { PaywallProps } from "../types";
import {
  DIRECT_COPY,
  notSentText,
  payCta,
  periodText,
  refusalReference,
  refusalText,
} from "./copy";
import {
  CRYPTO_CURRENCIES,
  CRYPTO_PERIODS,
  askQuote,
  type CryptoCurrency,
  type CryptoPeriod,
  type CryptoQuote,
} from "./cryptoServer";
import { payQuote, sendOf, type PayResult } from "./payFlow";
import { humanizePayError } from "./payErrors";
import { usePendingPayments, useRootId } from "./paymentSession";
import { usePayDeps } from "./usePayDeps";

type Stage =
  | { kind: "choose" }
  | { kind: "quoting" }
  | { kind: "quoted"; quote: CryptoQuote; cost: SendQuote | null; costError: string | null }
  | { kind: "paying"; quote: CryptoQuote }
  | { kind: "told"; text: string; good: boolean };

/** m:ss left of `until`, or null once it has passed. */
function timeLeft(until: number, now: number): string | null {
  const s = Math.floor((until - now) / 1000);
  if (s < 0) return null;
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

/** A wallet failure on this screen: the paywall's own words (fixed price), `payErrors.ts`. */
function walletFailureText(err: unknown, quote: CryptoQuote): string {
  return formatUserError(humanizePayError(err, quote));
}

function resultText(r: PayResult, quote: CryptoQuote): { text: string; good: boolean } {
  switch (r.kind) {
    case "credited":
      return { text: DIRECT_COPY.credited, good: true };
    case "waiting":
      return { text: DIRECT_COPY.waiting, good: true };
    case "refused":
      return { text: refusalText(r.code), good: false };
    case "not_sent":
      return { text: notSentText(r.reason), good: false };
    case "wallet_failed":
      return { text: walletFailureText(r.error, quote), good: false };
  }
}

function Choice<T extends string>({
  options,
  value,
  label,
  onChange,
  disabled,
}: {
  options: readonly T[];
  value: T;
  label: (o: T) => string;
  onChange: (o: T) => void;
  disabled: boolean;
}) {
  const { theme } = useTheme();
  return (
    <View style={styles.row} accessibilityRole="radiogroup">
      {options.map(o => {
        const selected = o === value;
        return (
          <Pressable
            key={o}
            accessibilityRole="radio"
            accessibilityState={{ selected, disabled }}
            disabled={disabled}
            onPress={() => onChange(o)}
            style={[
              styles.chip,
              {
                borderColor: selected ? theme.colors.primary : theme.colors.border,
                borderWidth: selected ? 2 : 1,
              },
            ]}
          >
            <Text style={[styles.chipText, { color: theme.colors.text }]}>{label(o)}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

export function DirectPaywall({ selectedTier }: PaywallProps) {
  const { theme } = useTheme();
  const rootId = useRootId();
  const { deps, unlock } = usePayDeps(rootId);
  const pending = usePendingPayments(rootId);
  const [period, setPeriod] = useState<CryptoPeriod>("1mo");
  const [currency, setCurrency] = useState<CryptoCurrency>("USDC");
  const [stage, setStage] = useState<Stage>({ kind: "choose" });
  const now = useNow(stage.kind === "quoted");

  // A new choice is a new price.
  useEffect(() => {
    setStage({ kind: "choose" });
  }, [selectedTier, period, currency]);

  const onGetPrice = useCallback(async () => {
    if (!deps) return;
    setStage({ kind: "quoting" });
    try {
      const out = await askQuote(deps.rpc, { tier: selectedTier, period, currency });
      if (out.kind !== "quote") {
        const text =
          out.kind === "cannot_stack"
            ? DIRECT_COPY.cannotStack[out.reason]
            : out.kind === "already_entitled"
              ? DIRECT_COPY.alreadyEntitled
              : out.kind === "rate_limited"
                ? DIRECT_COPY.rateLimited
                : DIRECT_COPY.priceUnavailable;
        setStage({ kind: "told", text, good: false });
        return;
      }
      const quote = out.quote;
      setStage({ kind: "quoted", quote, cost: null, costError: null });
      try {
        await unlock();
        const cost = await deps.wallet.quoteSend(sendOf(quote));
        setStage(s =>
          s.kind === "quoted" && s.quote.quoteId === quote.quoteId
            ? { ...s, cost, costError: null }
            : s,
        );
      } catch (err) {
        logger.warn("crypto_pay.cost_failed", {
          error: err instanceof Error ? err.message : String(err),
        });
        const text = walletFailureText(err, quote);
        setStage(s =>
          s.kind === "quoted" && s.quote.quoteId === quote.quoteId ? { ...s, costError: text } : s,
        );
      }
    } catch (err) {
      logger.error("crypto_pay.quote_failed", err);
      setStage({ kind: "told", text: DIRECT_COPY.priceUnavailable, good: false });
    }
  }, [deps, unlock, selectedTier, period, currency]);

  const onPay = useCallback(async () => {
    if (!deps || stage.kind !== "quoted" || !stage.cost) return;
    const { quote, cost } = stage;
    const shown = `${exactAmount(quote.amountRaw, quote.decimals)} ${quote.currency}`;
    const allowed = await requireStepUp({ reason: `Pay ${shown} for ${quote.tier}` });
    if (!allowed) return;
    setStage({ kind: "paying", quote });
    try {
      const password = await unlock();
      const r = await payQuote(deps, quote, cost, password);
      logger.info("crypto_pay.paid", { outcome: r.kind, currency: quote.currency });
      setStage({ kind: "told", ...resultText(r, quote) });
    } catch (err) {
      logger.error("crypto_pay.pay_failed", err);
      setStage({ kind: "told", text: walletFailureText(err, quote), good: false });
    }
  }, [deps, stage, unlock]);

  const onDismiss = useCallback(
    (quoteId: string) => {
      if (!deps) return;
      deps.pending.remove(quoteId).catch(err => logger.error("crypto_pay.dismiss_failed", err));
    },
    [deps],
  );

  const busy = stage.kind === "quoting" || stage.kind === "paying";
  // The price is in but the network fee is still being worked out, or the wallet is
  // still opening: the button waits, and says so with the same spinner.
  const settling = !deps || (stage.kind === "quoted" && !stage.cost && !stage.costError);
  const priceLeft = stage.kind === "quoted" ? timeLeft(stage.quote.validUntil, now) : null;
  const pendingRows = useMemo(() => pending ?? [], [pending]);

  return (
    <View style={styles.container}>
      <CardWrapper style={styles.card}>
        <Text style={[styles.title, { color: theme.colors.text }]}>{DIRECT_COPY.title}</Text>
        <Text style={[styles.label, { color: theme.colors.textSecondary }]}>
          {DIRECT_COPY.periodLabel}
        </Text>
        <Choice
          options={CRYPTO_PERIODS}
          value={period}
          label={periodText}
          onChange={setPeriod}
          disabled={busy}
        />
        <Text style={[styles.label, { color: theme.colors.textSecondary }]}>
          {DIRECT_COPY.currencyLabel}
        </Text>
        <Choice
          options={CRYPTO_CURRENCIES}
          value={currency}
          label={c => (c === "ANCHAT" ? `ANCHAT · ${DIRECT_COPY.anchatDiscount}` : c)}
          onChange={setCurrency}
          disabled={busy}
        />

        {stage.kind === "quoted" && (
          <View style={styles.quote}>
            <Text style={[styles.amount, { color: theme.colors.text }]}>
              {exactAmount(stage.quote.amountRaw, stage.quote.decimals)} {stage.quote.currency}
            </Text>
            <Text style={[styles.body, { color: theme.colors.textSecondary }]}>
              {priceLeft ? DIRECT_COPY.priceHeld(priceLeft) : DIRECT_COPY.priceExpired}
            </Text>
            {stage.cost && (
              <Text style={[styles.body, { color: theme.colors.textSecondary }]}>
                {DIRECT_COPY.networkFee}: {stage.cost.fee} {stage.cost.feeSymbol}
              </Text>
            )}
            {stage.costError && (
              <Text style={[styles.body, { color: theme.colors.error }]}>{stage.costError}</Text>
            )}
            <Text style={[styles.body, { color: theme.colors.textSecondary }]}>
              {DIRECT_COPY.final}
            </Text>
          </View>
        )}

        {stage.kind === "told" && (
          <Text
            style={[styles.body, { color: stage.good ? theme.colors.success : theme.colors.error }]}
          >
            {stage.text}
          </Text>
        )}

        {stage.kind === "quoted" && priceLeft && stage.cost ? (
          <Pressable
            accessibilityRole="button"
            style={[styles.button, { backgroundColor: theme.colors.primary }]}
            onPress={() => void onPay()}
          >
            <Text style={[styles.buttonText, { color: theme.colors.background }]}>
              {payCta(stage.quote.currency)}
            </Text>
          </Pressable>
        ) : (
          <Pressable
            accessibilityRole="button"
            disabled={busy || !deps || (stage.kind === "quoted" && !!priceLeft)}
            style={[
              styles.button,
              { backgroundColor: theme.colors.primary },
              (busy || !deps || (stage.kind === "quoted" && !!priceLeft)) && styles.disabled,
            ]}
            onPress={() => void onGetPrice()}
          >
            {busy || settling ? (
              <Spinner size={20} tone="onPrimary" />
            ) : (
              <Text style={[styles.buttonText, { color: theme.colors.background }]}>
                {DIRECT_COPY.getPrice}
              </Text>
            )}
          </Pressable>
        )}

        {/* The payment's privacy note is the page's (PlansScreen), said once. */}
      </CardWrapper>

      {pendingRows.map(p => (
        <CardWrapper key={p.quote.quoteId} style={styles.card}>
          <Text style={[styles.body, { color: theme.colors.text }]}>
            {exactAmount(p.quote.amountRaw, p.quote.decimals)} {p.quote.currency} · {p.quote.tier}{" "}
            {periodText(p.quote.period)}
          </Text>
          {p.state === "refused" ? (
            <>
              <Text style={[styles.body, { color: theme.colors.error }]}>
                {refusalText(p.refusal ?? "")}
              </Text>
              <Text style={[styles.small, { color: theme.colors.textSecondary }]} selectable>
                {refusalReference(p.refusal ?? "", p.quote.quoteId)}
              </Text>
              <Pressable accessibilityRole="button" onPress={() => onDismiss(p.quote.quoteId)}>
                <Text style={[styles.link, { color: theme.colors.primary }]}>
                  {DIRECT_COPY.dismiss}
                </Text>
              </Pressable>
            </>
          ) : (
            <Text style={[styles.body, { color: theme.colors.textSecondary }]}>
              {DIRECT_COPY.waiting}
            </Text>
          )}
        </CardWrapper>
      ))}

      <RedeemGiftCode />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { gap: 12 },
  card: { padding: 16, gap: 10 },
  title: { fontSize: 15, fontWeight: "700" },
  label: { fontSize: 13, fontWeight: "600" },
  row: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  chip: { paddingHorizontal: 12, paddingVertical: 8, borderRadius: 10 },
  chipText: { fontSize: 14, fontWeight: "600" },
  quote: { gap: 4 },
  amount: { fontSize: 20, fontWeight: "700" },
  body: { fontSize: 14, lineHeight: 20 },
  small: { fontSize: 12, lineHeight: 17 },
  button: { paddingVertical: 12, borderRadius: 10, alignItems: "center" },
  buttonText: { fontSize: 15, fontWeight: "600" },
  disabled: { opacity: 0.5 },
  link: { fontSize: 14, fontWeight: "600" },
});
