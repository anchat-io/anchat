/**
 * The receipt of one activity row, in place of the system alert
 * that carried it as a block of text.
 *
 * Same data, same two actions as the alert ("Copy Tx" and the explorer), laid out
 * as a receipt: the signed amount, the status, who it was with, when, the network
 * and the transaction id. The counterparty is named through `activityCounterparty`,
 * the row's own rule: a lookalike is named as a warning and never by its address.
 * Amounts and names stay inside `PrivacyShield` as they are in the row.
 */
import { beginAppExcursion } from "@/infrastructure/lifecycle/appExcursion";
import React, { useEffect, useRef, useState } from "react";
import { Linking, StyleSheet, Text, View } from "react-native";
import * as Clipboard from "expo-clipboard";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import { useTheme } from "@/ui/theme";
import { Pressable, SheetModal, fireHaptic } from "@/ui/motion";
import { PrivacyShield } from "@/features/touchReveal";
import { logger } from "@/infrastructure/logger";
import type { ActivityItem } from "../hooks/useSolanaActivity";
import type { FriendWallet } from "../hooks/useFriendWallets";
import { activityStatusView } from "../activityStatus";
import {
  activityCounterparty,
  explorerLabelOf,
  formatReceiptDate,
  networkOf,
  receiptTitle,
  signedAmountPrefix,
} from "../activityReceipt";

/** How long "Copied" stays on the button (time on screen, not an animation). */
const COPIED_VISIBLE_MS = 1500;

interface Props {
  /** The row whose receipt is shown; kept by the caller until `onClosed`. */
  tx: ActivityItem | null;
  visible: boolean;
  friends: FriendWallet[];
  onClose: () => void;
  onClosed: () => void;
}

export function ActivityReceiptSheet({ tx, visible, friends, onClose, onClosed }: Props) {
  return (
    <SheetModal
      visible={visible && tx != null}
      onClose={onClose}
      onClosed={onClosed}
      accessibilityLabel="Transaction details"
    >
      {tx && <ReceiptBody tx={tx} friends={friends} />}
    </SheetModal>
  );
}

function ReceiptBody({ tx, friends }: { tx: ActivityItem; friends: FriendWallet[] }) {
  const { theme } = useTheme();
  const [copied, setCopied] = useState(false);
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (copiedTimer.current) clearTimeout(copiedTimer.current);
    },
    [],
  );

  const isSwap = tx.direction === "swap";
  const isReceive = tx.direction === "in";
  const view = activityStatusView(tx.status);
  const counterparty = activityCounterparty(tx, friends);
  const amountColor =
    view.color ??
    (isReceive ? theme.colors.success : isSwap ? theme.colors.warning : theme.colors.text);
  const statusColor = view.color ?? theme.colors.success;

  const copyTx = () => {
    Clipboard.setStringAsync(tx.hash)
      .then(() => {
        fireHaptic("success");
        setCopied(true);
        if (copiedTimer.current) clearTimeout(copiedTimer.current);
        copiedTimer.current = setTimeout(() => setCopied(false), COPIED_VISIBLE_MS);
      })
      .catch((error: unknown) => {
        logger.warn("wallet.copy_failed", { what: "tx", error: String(error) });
      });
  };
  const openExplorer = () => {
    beginAppExcursion("browser");
    Linking.openURL(tx.explorerUrl).catch((error: unknown) => {
      logger.warn("wallet.explorer_open_failed", { error: String(error) });
    });
  };

  return (
    <View style={styles.body}>
      <View style={styles.hero}>
        <PrivacyShield kind="text">
          <Text
            style={[
              styles.amount,
              { color: amountColor },
              view.struck && { textDecorationLine: "line-through" },
            ]}
            numberOfLines={1}
            adjustsFontSizeToFit
          >
            {signedAmountPrefix(tx)}
            {tx.amount} {tx.tokenSymbol}
          </Text>
        </PrivacyShield>
        <PrivacyShield kind="text">
          <Text style={[styles.title, { color: theme.colors.textSecondary }]} numberOfLines={2}>
            {receiptTitle(tx)}
          </Text>
        </PrivacyShield>
        <View style={[styles.statusChip, { backgroundColor: `${statusColor}22` }]}>
          <Text style={[styles.statusText, { color: statusColor }]}>{view.label}</Text>
        </View>
      </View>

      <View style={[styles.card, { backgroundColor: theme.colors.surface }]}>
        {isSwap ? (
          <>
            <Row label="Sent" value={`${tx.swapFrom?.amount} ${tx.swapFrom?.symbol}`} />
            <Divider />
            <Row label="Received" value={`${tx.swapTo?.amount} ${tx.swapTo?.symbol}`} />
          </>
        ) : counterparty.suspicious ? (
          <View style={styles.warningRow}>
            <IconSymbol name="exclamationmark.triangle" size={14} color={theme.colors.warning} />
            <PrivacyShield kind="text" style={styles.flex}>
              <Text style={[styles.warningText, { color: theme.colors.warning }]}>
                {counterparty.text}
              </Text>
            </PrivacyShield>
          </View>
        ) : (
          <CounterpartyRow label={isReceive ? "From" : "To"} text={counterparty.text} />
        )}
        <Divider />
        <Row label="Date" value={formatReceiptDate(tx.timestamp)} shielded={false} />
        <Divider />
        <Row label="Network" value={networkOf(tx.explorerUrl)} shielded={false} />
        <Divider />
        <Row label="Transaction" value={`${tx.hash.substring(0, 16)}…`} mono />
      </View>

      <View style={styles.actions}>
        <Pressable
          onPress={copyTx}
          style={[styles.button, { backgroundColor: theme.colors.surface }]}
          accessibilityRole="button"
        >
          <IconSymbol
            name={copied ? "checkmark" : "doc.on.doc"}
            size={15}
            color={copied ? theme.colors.success : theme.colors.text}
          />
          <Text style={[styles.buttonText, { color: theme.colors.text }]}>
            {copied ? "Copied" : "Copy Tx"}
          </Text>
        </Pressable>
        <Pressable
          onPress={openExplorer}
          style={[styles.button, { backgroundColor: theme.colors.primary }]}
          accessibilityRole="link"
        >
          <Text style={[styles.buttonText, { color: "#001414" }]}>
            {explorerLabelOf(tx.explorerUrl)}
          </Text>
          <IconSymbol name="arrow.up.right" size={14} color="#001414" />
        </Pressable>
      </View>
    </View>
  );
}

function Row({
  label,
  value,
  mono = false,
  shielded = true,
}: {
  label: string;
  value: string;
  mono?: boolean;
  shielded?: boolean;
}) {
  const { theme } = useTheme();
  const text = (
    <Text
      style={[styles.rowValue, { color: theme.colors.text }, mono && styles.mono]}
      numberOfLines={1}
    >
      {value}
    </Text>
  );
  return (
    <View style={styles.row}>
      <Text style={[styles.rowLabel, { color: theme.colors.textSecondary }]}>{label}</Text>
      {shielded ? <PrivacyShield kind="text">{text}</PrivacyShield> : text}
    </View>
  );
}

/** The qualifier counterpartyView appends; it is never cut. */
const QUALIFIER = /^(.*) (\([^()]+\))$/;

/**
 * Who it was with, on up to two lines: the name or short address may be cut, a
 * qualifier ("(sender not checked yet)") has its own line and is never cut.
 */
function CounterpartyRow({ label, text }: { label: string; text: string }) {
  const { theme } = useTheme();
  const match = QUALIFIER.exec(text);
  const name = match ? match[1] : text;
  const qualifier = match ? match[2] : null;
  return (
    <View style={styles.row}>
      <Text style={[styles.rowLabel, { color: theme.colors.textSecondary }]}>{label}</Text>
      <PrivacyShield kind="text" style={styles.shrink}>
        <Text
          style={[styles.rowValue, { color: theme.colors.text }]}
          numberOfLines={qualifier ? 1 : 2}
        >
          {name}
        </Text>
        {qualifier && (
          <Text style={[styles.rowQualifier, { color: theme.colors.textSecondary }]}>
            {qualifier}
          </Text>
        )}
      </PrivacyShield>
    </View>
  );
}

function Divider() {
  return <View style={styles.divider} />;
}

const styles = StyleSheet.create({
  body: {
    paddingHorizontal: 20,
    paddingTop: 8,
    gap: 18,
  },
  hero: {
    alignItems: "center",
    gap: 8,
  },
  amount: {
    fontSize: 32,
    fontWeight: "700",
    fontVariant: ["tabular-nums"],
    letterSpacing: -0.5,
  },
  title: {
    fontSize: 14,
    textAlign: "center",
  },
  statusChip: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
  },
  statusText: {
    fontSize: 12,
    fontWeight: "600",
  },
  card: {
    borderRadius: 16,
    paddingHorizontal: 14,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingVertical: 13,
    gap: 12,
  },
  rowLabel: {
    fontSize: 14,
  },
  rowValue: {
    fontSize: 14,
    fontWeight: "600",
    flexShrink: 1,
    textAlign: "right",
  },
  shrink: {
    flexShrink: 1,
  },
  rowQualifier: {
    fontSize: 12,
    textAlign: "right",
    marginTop: 2,
  },
  mono: {
    fontFamily: "monospace",
    fontWeight: "500",
  },
  warningRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingVertical: 13,
  },
  warningText: {
    fontSize: 14,
    fontWeight: "600",
  },
  flex: {
    flex: 1,
  },
  divider: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: "rgba(255,255,255,0.1)",
  },
  actions: {
    flexDirection: "row",
    gap: 10,
  },
  button: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    paddingVertical: 14,
    borderRadius: 14,
  },
  buttonText: {
    fontSize: 15,
    fontWeight: "600",
  },
});
