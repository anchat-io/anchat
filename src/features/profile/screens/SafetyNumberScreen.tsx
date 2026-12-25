/**
 * The verification screen.
 *
 * ONE NUMBER, AND THE DEVICE SET IN WORDS
 *
 * The protocol defines two objects: the account safety number and the roster
 * commitment `RC`. Only the first is comparable. `RC` commits to ONE account's
 * roster, so this screen would show `RC(them)` while their screen shows
 * `RC(you)` — two different values that can never match, presented as if they
 * should. That was shipped once and immediately read as a failure.
 *
 * It is also unnecessary. Once the safety number is verified the peer's
 * account key is known, and any roster that verifies under it is authentically
 * theirs — the gateway cannot forge one, and a rolled-back one is caught by
 * the version check. What remains is whether the peer INTENDED that device
 * set, which is a question for them, not a hash to read aloud. So `RC` stays
 * the change detector behind the key-change prompt, and the screen says "1 device".
 *
 * SCANNING IS THE PATH, DIGITS ARE THE FALLBACK
 *
 * Sixty digits read aloud is the honest floor and carries the full property,
 * but nobody does it twice. The QR carries the same value, so the security is
 * identical and the effort is a camera aim. Both are on the screen because
 * the digits still work over a phone call, where a camera does not.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ScrollView, Text, TouchableOpacity, View } from "react-native";
import { Spinner } from "@/ui/motion";
import { Stack } from "expo-router";
import { useLocalSearchParams } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { showAlert } from "@/shared/alert";
import { NoSharedConversationError } from "@/core/use-cases/peerTrust/noSharedConversation";
import { logger } from "@/infrastructure/logger";
import { tryGetLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { useTheme } from "@/ui/theme";
import { InnerGlassHeader } from "@/ui";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import { usePeerTrust } from "@/presentation/hooks/usePeerTrust";
import type { PeerTrustStatus } from "@/data/crypto/v2/peerTrust";
import {
  describeRefreshOutcome,
  NOT_SHARED_WARNING,
  RECONNECTING_WARNING,
  describeScanOutcome,
} from "@/features/profile/safetyNumberMessages";
import QRCode from "react-native-qrcode-svg";
import { SafetyNumberScanner } from "./SafetyNumberScanner";
import { createStyles } from "./SafetyNumberScreen.styles";
import { markNow, visitMayMark } from "./safetyVisitMark";

const HEADER_CLEARANCE = 72;

export default function SafetyNumberScreen() {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useGuardedRouter();
  const styles = useMemo(() => createStyles(theme), [theme]);

  const params = useLocalSearchParams<{ id?: string }>();
  const peerUserId = typeof params.id === "string" ? params.id : null;

  const {
    trust,
    loading,
    refresh,
    verify,
    unverify,
    safetyNumberDigits,
    verificationCode,
    submitScannedCode,
    markRosterChangeSeen,
    // The one caller that prints the number, so the one caller that pays for it.
  } = usePeerTrust(peerUserId, { withNumber: true });
  const [busy, setBusy] = useState(false);
  const [scanning, setScanning] = useState(false);
  // Refused by the server: the two accounts share no conversation, so their
  // keys are not served here. What this device stored from
  // before (a contact since blocked) is no basis for a comparison, and the
  // screen says so instead of showing it.
  const [notShared, setNotShared] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  // The opening refresh has ended, answered or not: what is drawn from then on is what this
  // visit shows.
  const [openRefreshSettled, setOpenRefreshSettled] = useState(false);
  // This visit's decision, taken once when the opening refresh ended (`visitMayMark`):
  // undefined until then. And whether it marked.
  const visitLatchRef = useRef<number | null | undefined>(undefined);
  const seenMarkedRef = useRef(false);

  // Refreshed on open rather than on every render of every conversation: this
  // is the one place the user is actively looking at the numbers, so it is the
  // one place worth spending a round trip to make sure they are current.
  useEffect(() => {
    if (!peerUserId) return;
    const peer = peerUserId;
    // A new contact on the same screen is a new visit.
    visitLatchRef.current = undefined;
    seenMarkedRef.current = false;
    setOpenRefreshSettled(false);
    void (async () => {
      try {
        await openRefresh();
      } finally {
        setOpenRefreshSettled(true);
      }
    })();
    async function openRefresh(): Promise<void> {
      try {
        const result = await refresh();
        setNotShared(false);
        setReconnecting(false);
        const warning = result ? describeRefreshOutcome(result) : null;
        if (warning) showAlert(warning.title, warning.body);
      } catch (err) {
        // Not served to this account at all: said, never shown
        // as stale numbers. The stored numbers, the code and the buttons all
        // go: a comparison made against them would verify nothing current.
        // A friend with no open door: reconnecting, said as such, and asked for once.
        // MUTATION: shown as "not shared" — the friend's Verify says they share nothing.
        if (err instanceof NoSharedConversationError && err.reason === "no-open-door") {
          setReconnecting(true);
          setScanning(false);
          const infra = tryGetLocalFirstInfra();
          if (infra) {
            void infra.relations.reconnect(peer).then(
              outcome => logger.info("safetyNumber.reconnect", { outcome }),
              e =>
                logger.warn("safetyNumber.reconnect_failed", {
                  error: e instanceof Error ? e.name : "unknown",
                }),
            );
          }
          return;
        }
        if (err instanceof NoSharedConversationError) {
          setNotShared(true);
          // A scan opened before the answer came would compare against them too.
          setScanning(false);
          return;
        }
        // Offline or the gateway is unreachable. The stored numbers below are
        // still the ones this device holds and are still worth comparing —
        // they simply may not reflect a change made in the last few minutes.
        logger.warn("safetyNumber.refresh_failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }, [peerUserId, refresh]);

  // The changed device list drawn on this page has been seen: the chat's "new device" notice
  // is not shown again for it. Not a confirmation (the card and its confirm stay). Once per
  // visit, for the list drawn when the opening refresh ended; a change that lands while the
  // page stays open is not marked (a page left open in a pocket saw nothing).
  // MUTATION: marked before the refresh settled — a list the user never saw is marked seen.
  const cardDrawn =
    openRefreshSettled &&
    !scanning &&
    !notShared &&
    !reconnecting &&
    !loading &&
    safetyNumberDigits !== null &&
    trust.status.kind === "roster-changed";
  const shownVersion = trust.status.kind === "roster-changed" ? trust.status.currentVersion : null;
  const alreadySeen = trust.status.kind === "roster-changed" && trust.status.seen;
  if (openRefreshSettled && !loading && visitLatchRef.current === undefined) {
    visitLatchRef.current = visitMayMark(trust.status);
  }
  useEffect(() => {
    if (
      alreadySeen ||
      shownVersion === null ||
      !markNow({
        latched: visitLatchRef.current,
        cardDrawn,
        shownVersion,
        marked: seenMarkedRef.current,
      })
    ) {
      return;
    }
    seenMarkedRef.current = true;
    markRosterChangeSeen(shownVersion).catch(err =>
      logger.warn("safetyNumber.mark_seen_failed", {
        error: err instanceof Error ? err.name : "unknown",
      }),
    );
  }, [cardDrawn, alreadySeen, shownVersion, markRosterChangeSeen]);

  const commitVerification = useCallback(async () => {
    setBusy(true);
    try {
      await verify();
    } catch (err) {
      showAlert("Couldn't save", err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [verify]);

  /**
   * The manual path asks before it records, and the QR path does not.
   *
   * A scan is checked by the machine: the code either carries the value this
   * device computed or it does not. Tapping a button is an ASSERTION, and it is
   * the only place a user's claim becomes load-bearing.
   *
   * Marking it verified without actually comparing is not merely useless. If
   * someone is already sitting between the two of you at that moment, the tap
   * takes the substituted identity as the BASELINE — everything reads green
   * from then on, and the warning that would have caught it never fires,
   * because it has been set against the attacker. Restating the claim costs one
   * tap and is the only thing standing between a habit and that outcome.
   */
  const onVerify = useCallback(() => {
    showAlert(
      "Did the numbers match?",
      "Only confirm if you compared them in person or on a channel you already trust — not in " +
        "this chat.",
      [
        { text: "Not yet", style: "cancel" },
        { text: "They matched", onPress: () => void commitVerification() },
      ],
    );
  }, [commitVerification]);

  const onScanned = useCallback(
    async (text: string) => {
      setScanning(false);
      const outcome = await submitScannedCode(text);
      const message = describeScanOutcome(outcome);
      showAlert(message.title, message.body);
    },
    [submitScannedCode],
  );

  const onUnverify = useCallback(async () => {
    setBusy(true);
    try {
      await unverify();
    } finally {
      setBusy(false);
    }
  }, [unverify]);

  const statusCard = statusCardFor(trust.status);

  if (scanning) {
    return <SafetyNumberScanner onScanned={onScanned} onCancel={() => setScanning(false)} />;
  }

  return (
    <View style={styles.container}>
      <Stack.Screen options={{ headerShown: false }} />
      <InnerGlassHeader title="Verify contact" onBackPress={() => router.back()} />

      {notShared || reconnecting ? (
        <View style={styles.centered}>
          <Text style={styles.notSharedTitle}>
            {(reconnecting ? RECONNECTING_WARNING : NOT_SHARED_WARNING).title}
          </Text>
          <Text style={styles.emptyText}>
            {(reconnecting ? RECONNECTING_WARNING : NOT_SHARED_WARNING).body}
          </Text>
        </View>
      ) : loading ? (
        <View style={styles.centered}>
          <Spinner size={20} tone="brand" />
        </View>
      ) : safetyNumberDigits === null ? (
        <View style={styles.centered}>
          <Text style={styles.emptyText}>
            This contact has not finished setting up their device yet, so there is nothing to
            compare. Try again once they have.
          </Text>
        </View>
      ) : (
        <ScrollView
          contentContainerStyle={[styles.content, { paddingTop: insets.top + HEADER_CLEARANCE }]}
        >
          {statusCard && (
            <View
              style={[
                styles.banner,
                { backgroundColor: theme.colors.surface, borderColor: statusCard.tint(theme) },
              ]}
            >
              <Text style={[styles.bannerTitle, { color: statusCard.tint(theme) }]}>
                {statusCard.title}
              </Text>
              <Text style={[styles.bannerBody, { color: theme.colors.textSecondary }]}>
                {statusCard.body}
              </Text>
            </View>
          )}

          <Text style={styles.intro}>
            Scan your contact's code, or have them scan yours. Either direction verifies both of
            you.
          </Text>

          {/* Fixed black-on-white regardless of theme. A QR drawn in theme
              colours — light marks on a dark ground — fails on a large share of
              scanners, which expect dark-on-light and do not invert. */}
          {verificationCode && (
            <View style={styles.qrCard}>
              <QRCode
                value={verificationCode}
                size={210}
                color="#000000"
                backgroundColor="#FFFFFF"
              />
            </View>
          )}

          <TouchableOpacity
            style={[styles.button, styles.buttonPrimary, styles.scanButton]}
            onPress={() => setScanning(true)}
          >
            <Text style={[styles.buttonText, { color: theme.colors.background }]}>
              Scan their code
            </Text>
          </TouchableOpacity>

          <Text style={styles.sectionLabel}>Or read this out</Text>
          <Text style={styles.digits} selectable>
            {safetyNumberDigits}
          </Text>
          <Text style={styles.sectionHint}>
            The same check without a camera — for when you are on a call rather than in the same
            room. It stays the same forever, including when either of you gets a new phone.
          </Text>

          {/* Not a general caution: sending the number through the conversation
              being verified defeats the check outright. Anyone able to sit
              between you controls that channel, and can replace the number in
              transit with the one the other phone expects. Both sides then see
              a match and stop looking — which is worse than never verifying,
              because it ends in confidence rather than doubt. */}
          <View style={styles.warnRow}>
            <IconSymbol name="exclamationmark.triangle" size={13} color={theme.colors.warning} />
            <Text style={styles.warnText}>
              Do not send it in this chat. Say it out loud, or use a channel you already trust —
              anyone able to intercept this conversation could swap the number on the way.
            </Text>
          </View>

          {trust.devices && (
            <View style={styles.deviceRow}>
              <IconSymbol name="lock.shield.fill" size={15} color={theme.colors.textSecondary} />
              <Text style={styles.deviceText}>
                {trust.devices.count === 1
                  ? "Messages go to 1 device"
                  : `Messages go to ${trust.devices.count} devices`}
              </Text>
            </View>
          )}

          <View style={styles.actions}>
            {trust.status.kind === "verified" ? (
              <TouchableOpacity
                style={[styles.button, styles.buttonSecondary]}
                onPress={onUnverify}
                disabled={busy}
              >
                <Text style={[styles.buttonText, { color: theme.colors.text }]}>
                  Clear verification
                </Text>
              </TouchableOpacity>
            ) : (
              <TouchableOpacity
                style={[styles.button, styles.buttonPrimary]}
                onPress={onVerify}
                disabled={busy}
              >
                <Text style={[styles.buttonText, { color: theme.colors.background }]}>
                  They match — mark as verified
                </Text>
              </TouchableOpacity>
            )}
          </View>
        </ScrollView>
      )}
    </View>
  );
}

interface StatusCard {
  title: string;
  body: string;
  tint: (theme: ReturnType<typeof useTheme>["theme"]) => string;
}

/**
 * What this state means, in words, always.
 *
 * The screen used to say something only when a check FAILED. That leaves the
 * two states a user is most likely to be looking at — "verified" and "not
 * verified yet" — as bare labels: a green tick with no account of what was
 * checked, and nothing at all for a contact nobody has ever compared. Someone
 * opening this screen for the first time has no way to know what the number is
 * for, which is precisely when they are deciding whether to bother.
 *
 * The alarm-fatigue rule still holds, and it is about ALARM, not about
 * information. The two change states keep their urgent tone; the other two are
 * explanatory and calm, and read as description rather than warning.
 */
function statusCardFor(status: PeerTrustStatus): StatusCard | null {
  switch (status.kind) {
    case "verified":
      return {
        title: `Verified${formatVerifiedOn(status.verifiedAt)}`,
        body:
          "You compared this code and it matched, so this account is really theirs. It stays " +
          "verified even if they get a new phone — you will only be asked again if their " +
          "identity itself changes.",
        tint: t => t.colors.success,
      };
    case "unverified":
      return {
        title: "Not verified yet",
        body:
          "Encryption is already on. Verifying is the separate step that proves the keys belong " +
          "to your contact and not to someone sitting between you — the one attack encryption " +
          "alone cannot catch. You only ever have to do it once.",
        tint: t => t.colors.textSecondary,
      };
    case "account-key-changed":
      return {
        title: "Safety number changed",
        body:
          "This contact's identity is not the one you verified. That happens if they reinstalled " +
          "or switched to a new phone — but it is also what an attacker in the middle looks like. " +
          "Compare the code again before you send anything sensitive.",
        tint: t => t.colors.error,
      };
    case "roster-changed":
      return {
        title: "Your contact added or removed a device",
        body:
          "Their identity is unchanged — the code below still matches, and you do not need to " +
          "read it out again. Check with them that they added or replaced a phone, then confirm.",
        tint: t => t.colors.warning,
      };
    default:
      return null;
  }
}

/** " on 2 Sept" — omitted rather than shown wrong if the stored value is not a date. */
function formatVerifiedOn(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return ` on ${d.toLocaleDateString(undefined, { day: "numeric", month: "short" })}`;
}
