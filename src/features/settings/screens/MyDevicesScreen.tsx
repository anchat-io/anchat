/**
 * The devices on this account, as the signed roster names them.
 *
 * The roster has decided who can read this account's messages since B1, and
 * until now nobody could look at it. That is the question it exists to answer,
 * and there was no screen that answered it.
 *
 * REMOVING A DEVICE is offered for every device but the account's last one
 * (`revokeDevice` refuses that, because a revoked device will not re-provision
 * itself and the account would have no way back). What removal does after the
 * roster moves — peers dropping their sessions, every group key it held being
 * retired — is described on `revokeDevice`.
 *
 * This is also where the app-wide "a new device joined" alert sends the owner
 * (`NewDeviceAlert`), so the same warning is written out here in full.
 *
 * The revoked list IS shown, because a device that was removed is part of the
 * account's history and a user looking for "is anything on here that should
 * not be" needs to see both halves.
 */

import React, { useCallback, useMemo, useState } from "react";
import { ScrollView, Text, TouchableOpacity, View } from "react-native";
import { Spinner } from "@/ui/motion";
import { Stack } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { showAlert } from "@/shared/alert";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { useTheme } from "@/ui/theme";
import { InnerGlassHeader } from "@/ui";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import {
  PrimaryTransferMootError,
  StepUpDeclinedError,
  useOwnDevices,
} from "@/presentation/hooks/useOwnDevices";
import type { PendingDevice } from "@/data/crypto/v2/ownRosterDiff";
import {
  describeDeparture,
  describeLapse,
  describeRemoval,
  describeRemoveAllOthers,
  formatSignedDay,
} from "@/features/settings/services/ownDeviceText";
import { formatUserError, humanizeError } from "@/shared/errorMessages";
import { logger } from "@/infrastructure/logger";
import { createStyles } from "./MyDevicesScreen.styles";

const HEADER_CLEARANCE = 72;

/**
 * Device ids are stable machine identifiers — `ios-F9E044FC-…`. Show the
 * platform and a short tail: enough to tell two devices apart, without
 * pretending to a friendly name the account never recorded.
 */
/**
 * What to call a device.
 *
 * Its own model name when it published one — "iPhone 13", "Pixel 8" — which is
 * the only thing on this screen that lets someone match a row to a phone they
 * are holding. Credentials published before devices reported a name fall back
 * to the platform, which is at least true.
 */
function describeDevice(
  deviceId: string,
  name?: string,
): { label: string; icon: "phone.fill" | "circle" } {
  const [platform] = deviceId.split("-");
  const icon: "phone.fill" | "circle" =
    platform === "ios" || platform === "android" ? "phone.fill" : "circle";
  if (name) return { label: name, icon };
  if (platform === "ios") return { label: "iPhone", icon };
  if (platform === "android") return { label: "Android phone", icon };
  return { label: "Device", icon };
}

/**
 * The line under a device name.
 *
 * When it joined, and nothing else. "Is this mine?" is answered by a date; an
 * identifier answers nothing. A short slice of the device id was here for a
 * while as a way to tell two identical phones apart, and it earned its removal:
 * it proves two rows differ, which the reader can already see, while telling
 * them nothing about WHICH is which. Distinguishable is not identifiable.
 *
 * The thing that would actually identify a device is its model name, which
 * this account does not record anywhere yet.
 */
function describeAdded(joined: string | undefined): string {
  return joined ? `Added ${formatLocalDate(joined)}` : "";
}

/**
 * A time to the moment — when a device joined, which only its owner is told —
 * read on the phone's own clock: in UTC, a device added after midnight here
 * but before it there would read as added the day before.
 */
function formatLocalDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

/**
 * A roster change that did not go through. Backing out of the step-up prompt
 * is not one: nothing was signed or sent, so there is nothing to say.
 */
function reportChangeFailure(err: unknown, title: string, code: string, message: string): void {
  if (err instanceof StepUpDeclinedError) return;
  logger.warn("myDevices.change_failed", {
    code,
    error: err instanceof Error ? err.message : String(err),
  });
  showAlert(title, formatUserError(humanizeError(err, { message, code, retryable: true })));
}

export default function MyDevicesScreen() {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useGuardedRouter();
  const styles = useMemo(() => createStyles(theme), [theme]);

  const {
    devices,
    revoked,
    departures,
    expiresAt,
    thisDeviceId,
    joinedAt,
    names,
    verdict,
    loading,
    error,
    pendingDevices,
    removing,
    clearing,
    forget,
    acknowledge,
    selfRevokedAt,
    revoke,
    revokeAllOthers,
    hasRecoveryWords,
    primaryDeviceId,
    readAtMs,
    makePrimary,
  } = useOwnDevices();
  const [busy, setBusy] = useState(false);
  // Still on the account — removing it is the answer — versus already removed
  // by something other than this phone, which only the owner can account for.
  // A removal in progress does NOT hide the question: it
  // is answered only when the removing link lands, and until then each banner
  // says how far the removal got.
  const contested = pendingDevices.filter(d => d.listed && d.contested);
  const stillListed = pendingDevices.filter(d => d.listed && !d.contested);
  const goneSince = pendingDevices.filter(d => !d.listed);

  /** One line on the removals in progress among `devs`, or null. */
  const removalNote = (devs: readonly PendingDevice[]): string | null => {
    const sending = devs.filter(d => d.removal === "sending");
    const stalled = devs.filter(d => d.removal === "stalled");
    const names = (ds: readonly PendingDevice[]) =>
      ds.map(d => describeDevice(d.deviceId).label).join(", ");
    const parts: string[] = [];
    if (devs.some(d => d.removal === "unknown")) {
      parts.push("Couldn't check whether a removal you started is still on its way.");
    }
    if (sending.length > 0) {
      parts.push(`Removing ${names(sending)} — waiting for your account to confirm it.`);
    }
    if (stalled.length > 0) {
      parts.push(
        `The removal of ${names(stalled)} has not gone through yet. Until it does, it can still read your new messages.`,
      );
    }
    return parts.length > 0 ? parts.join(" ") : null;
  };

  const answerThatWasMe = useCallback(
    (banner: readonly PendingDevice[]) => {
      // A device the owner is removing is not one they vouch for.
      const answered = banner.filter(d => d.removal === "none");
      if (answered.length === 0) return;
      void acknowledge(answered.map(d => d.deviceId)).catch(err =>
        reportChangeFailure(
          err,
          "Couldn't save your answer",
          "DEV-007",
          "Your answer didn't save. The warning stays until it does.",
        ),
      );
    },
    [acknowledge],
  );

  /**
   * Revoking states its limits before it acts. It takes the device off the
   * list, contacts drop their sessions with it when they see the new roster,
   * and every group is re-keyed without it — so it reads nothing
   * sent from then on. What it already received stays on it; nothing can take
   * that back. A control that lets the word "remove" imply more than it
   * delivers is worse than one that explains itself.
   */
  const confirmRevoke = useCallback(
    (deviceId: string) => {
      const { label } = describeDevice(deviceId, names[deviceId]);
      showAlert(`Remove ${label}?`, describeRemoval(deviceId === primaryDeviceId), [
        { text: "Cancel", style: "cancel" },
        {
          text: "Remove",
          style: "destructive",
          onPress: () => {
            setBusy(true);
            void revoke(deviceId)
              .catch(err =>
                reportChangeFailure(
                  err,
                  "Couldn't remove it",
                  "DEV-002",
                  "Couldn't remove the device. Try again.",
                ),
              )
              .finally(() => setBusy(false));
          },
        },
      ]);
    },
    [revoke, names, primaryDeviceId],
  );

  /**
   * Clearing a row from Removed.
   *
   * The wording carries the whole distinction. "Remove" cuts a device off;
   * this only tidies the record of a device already gone, and a dialog that
   * blurred the two would be the one place a person could undo a revocation by
   * accident. So it says what it does, says what it does not, and names the one
   * thing actually given up.
   */
  const confirmForget = useCallback(
    (deviceId: string) => {
      const { label } = describeDevice(deviceId, names[deviceId]);
      showAlert(
        `Clear ${label} from this list?`,
        "The device stays off your account and cannot come back. This only clears your record " +
          "of it — if that device is still switched on somewhere, it will stop being told why it " +
          "lost access.",
        [
          { text: "Cancel", style: "cancel" },
          {
            text: "Clear",
            style: "destructive",
            onPress: () => {
              setBusy(true);
              void forget(deviceId)
                .catch(err =>
                  reportChangeFailure(
                    err,
                    "Couldn't clear it",
                    "DEV-003",
                    "Couldn't clear the device. Try again.",
                  ),
                )
                .finally(() => setBusy(false));
            },
          },
        ],
      );
    },
    [forget, names],
  );

  /**
   * Every device but this one, in one change — for an owner who
   * suspects the recovery phrase is out. Offered only from a device that is
   * itself on the list: the change is co-signed by this device.
   */
  const confirmRevokeAllOthers = useCallback(() => {
    showAlert(
      "Remove all other devices?",
      describeRemoveAllOthers(primaryDeviceId !== null && primaryDeviceId !== thisDeviceId),
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Remove all",
          style: "destructive",
          onPress: () => {
            setBusy(true);
            void revokeAllOthers()
              .catch(err =>
                reportChangeFailure(
                  err,
                  "Couldn't remove them",
                  "DEV-004",
                  "Couldn't remove your other devices. Try again.",
                ),
              )
              .finally(() => setBusy(false));
          },
        },
      ],
    );
  }, [revokeAllOthers, primaryDeviceId, thisDeviceId]);

  /**
   * Handing the primary role on. The primary is the one device the
   * account keeps when it goes unused; every other device signs out after a
   * long time without use. Offered only on the primary, only for a device that
   * is valid, and after step-up — the role is the one thing that survives
   * disuse, so it moves only on the owner's word.
   */
  const confirmMakePrimary = useCallback(
    (deviceId: string) => {
      const { label } = describeDevice(deviceId, names[deviceId]);
      showAlert(
        `Make ${label} your primary device?`,
        "Your primary device stays on your account even if you don't open it for a long time. " +
          "Every other device signs out after about three months without use. This phone " +
          "becomes an ordinary device.",
        [
          { text: "Cancel", style: "cancel" },
          {
            text: "Make primary",
            onPress: () => {
              setBusy(true);
              void makePrimary(deviceId)
                .catch(err =>
                  err instanceof PrimaryTransferMootError
                    ? showAlert(
                        "Not changed",
                        err.reason === "target-gone"
                          ? `${label} is no longer on your account, so it can't become your primary device.`
                          : "This device is not your primary device any more, so it can't hand the role on.",
                      )
                    : reportChangeFailure(
                        err,
                        "Couldn't change your primary device",
                        "DEV-009",
                        "Your primary device wasn't changed. Try again.",
                      ),
                )
                .finally(() => setBusy(false));
            },
          },
        ],
      );
    },
    [makePrimary, names],
  );

  const thisDeviceListed = devices.some(d => d.deviceId === thisDeviceId);
  const thisDeviceIsPrimary = !!thisDeviceId && primaryDeviceId === thisDeviceId;
  const othersToRemove = devices.filter(
    d => d.deviceId !== thisDeviceId && !removing.has(d.deviceId),
  );

  return (
    <View style={styles.container}>
      <Stack.Screen options={{ headerShown: false }} />
      <InnerGlassHeader title="My devices" onBackPress={() => router.back()} />

      {loading ? (
        <View style={styles.centered}>
          <Spinner size={20} tone="brand" />
        </View>
      ) : error ? (
        <View style={styles.centered}>
          <Text style={styles.errorText}>Couldn&apos;t read your device list.</Text>
          <Text style={styles.emptyText}>{error}</Text>
        </View>
      ) : devices.length === 0 ? (
        <View style={styles.centered}>
          <Text style={styles.emptyText}>
            {verdict === "no-roster"
              ? "This account has not finished setting up a device yet."
              : "No devices are listed on this account."}
          </Text>
        </View>
      ) : (
        <ScrollView
          contentContainerStyle={[styles.content, { paddingTop: insets.top + HEADER_CLEARANCE }]}
        >
          {/* The owner is otherwise the only party not told when their own
              roster changes: peers get the key-change prompt, the owner gets nothing.
              A device joins by another device's approval or by a recovery,
              either of which can be someone else's doing, so the warning stays
              until it is dismissed on purpose rather than expiring on its own. */}
          {selfRevokedAt && (
            <View style={[styles.alert, { borderColor: theme.colors.error }]}>
              <Text style={[styles.alertTitle, { color: theme.colors.error }]}>
                This device was removed from your account
              </Text>
              <Text style={styles.alertBody}>
                It stopped receiving new messages on {formatSignedDay(selfRevokedAt)}. If you did
                not remove it, someone else has your recovery phrase — treat the account as
                compromised.
              </Text>
            </View>
          )}

          {contested.length > 0 && (
            <View style={[styles.alert, { borderColor: theme.colors.error }]}>
              <Text style={[styles.alertTitle, { color: theme.colors.error }]}>
                {contested.length === 1
                  ? "A device you approved is listed with a different key"
                  : `${contested.length} devices you approved are listed with a different key`}
              </Text>
              <Text style={styles.alertBody}>
                {contested.map(d => describeDevice(d.deviceId).label).join(", ")} was approved on
                this phone by its code, but your account lists it with a key that code did not
                confirm. It may not be the phone you were holding. Remove it below and treat the
                account as compromised.
              </Text>
              {removalNote(contested) && (
                <Text style={styles.alertBody}>{removalNote(contested)}</Text>
              )}
            </View>
          )}

          {stillListed.length > 0 && (
            <View style={[styles.alert, { borderColor: theme.colors.error }]}>
              <Text style={[styles.alertTitle, { color: theme.colors.error }]}>
                {stillListed.length === 1
                  ? "A device was added to your account"
                  : `${stillListed.length} devices were added to your account`}
              </Text>
              <Text style={styles.alertBody}>
                {stillListed.map(d => describeDevice(d.deviceId).label).join(", ")} joined without
                being added from this phone — approved on another of your devices, or by a recovery.
                That is expected if you signed in somewhere else. If you did not, remove it and
                treat the account as compromised.
              </Text>
              {removalNote(stillListed) && (
                <Text style={styles.alertBody}>{removalNote(stillListed)}</Text>
              )}
              {stillListed.some(d => d.removal === "none") && (
                <TouchableOpacity onPress={() => answerThatWasMe(stillListed)} activeOpacity={0.7}>
                  <Text style={styles.alertAction}>That was me</Text>
                </TouchableOpacity>
              )}
            </View>
          )}

          {goneSince.length > 0 && (
            <View style={[styles.alert, { borderColor: theme.colors.error }]}>
              <Text style={[styles.alertTitle, { color: theme.colors.error }]}>
                {goneSince.length === 1
                  ? "A device was added and later removed"
                  : `${goneSince.length} devices were added and later removed`}
              </Text>
              <Text style={styles.alertBody}>
                {goneSince.map(d => describeDevice(d.deviceId).label).join(", ")} joined your
                account and was removed, but not from this phone. It no longer receives new
                messages, but it could read them while it was there. If you did not add it, treat
                the account as compromised.
              </Text>
              {removalNote(goneSince) && (
                <Text style={styles.alertBody}>{removalNote(goneSince)}</Text>
              )}
              {goneSince.some(d => d.removal === "none") && (
                <TouchableOpacity onPress={() => answerThatWasMe(goneSince)} activeOpacity={0.7}>
                  <Text style={styles.alertAction}>That was me</Text>
                </TouchableOpacity>
              )}
            </View>
          )}

          {/* A new phone joins by this phone's QR and a typed code:
              offered from a device that is itself on the list. The link screen
              says why it cannot start when it cannot. */}
          {thisDeviceListed && (
            <TouchableOpacity
              style={[styles.card, styles.linkCard]}
              onPress={() => router.push("/settings/link-device" as never)}
              accessibilityRole="button"
              accessibilityLabel="Link a new device"
              activeOpacity={0.7}
            >
              <View style={styles.row}>
                <IconSymbol name="qrcode" size={18} color={theme.colors.primary} />
                <View style={styles.rowText}>
                  <Text style={styles.rowTitle}>Link a new device</Text>
                  <Text style={styles.rowSub}>Show a code to scan with your new phone</Text>
                </View>
              </View>
            </TouchableOpacity>
          )}

          <Text style={styles.intro}>
            {hasRecoveryWords === false
              ? "Messages sent to you are delivered to every device below. A new device joins only through one of these: its approval or its QR code. This account has no recovery words: if you lose every device below, the account is gone for good, with your profile and your friends."
              : "Messages sent to you are delivered to every device below. A new device joins only through one of these (its approval or its QR code), or through a recovery with your 6 recovery words that waits 24 hours and can be cancelled from here."}
          </Text>

          <View style={styles.card}>
            {devices.map((d, i) => {
              const { label, icon } = describeDevice(d.deviceId, names[d.deviceId]);
              const isThis = d.deviceId === thisDeviceId;
              return (
                <View key={d.deviceId}>
                  {i > 0 && <View style={styles.rowDivider} />}
                  <View style={styles.row}>
                    <IconSymbol name={icon} size={18} color={theme.colors.textSecondary} />
                    <View style={styles.rowText}>
                      <Text style={styles.rowTitle}>
                        {label}
                        {d.deviceId === primaryDeviceId ? "  ·  Primary" : ""}
                      </Text>
                      <Text style={styles.rowSub}>{describeAdded(joinedAt[d.deviceId])}</Text>
                      {d.deviceId !== primaryDeviceId && readAtMs !== null && (
                        <Text style={styles.rowSub}>
                          {describeLapse(d.credExpiresAt, readAtMs)}
                        </Text>
                      )}
                      {thisDeviceIsPrimary &&
                        d.deviceId !== thisDeviceId &&
                        !removing.has(d.deviceId) &&
                        readAtMs !== null &&
                        Date.parse(d.credExpiresAt) > readAtMs && (
                          <TouchableOpacity
                            onPress={() => confirmMakePrimary(d.deviceId)}
                            disabled={busy}
                            accessibilityRole="button"
                            accessibilityLabel={`Make ${label} your primary device`}
                          >
                            <Text style={[styles.rowSub, { color: theme.colors.primary }]}>
                              Make primary
                            </Text>
                          </TouchableOpacity>
                        )}
                    </View>
                    {isThis ? (
                      <Text style={styles.thisChip}>THIS DEVICE</Text>
                    ) : removing.has(d.deviceId) ? (
                      // Signed and enqueued, not yet confirmed. Saying so beats
                      // a Remove button that appears to have done nothing: the
                      // roster is a server document and still lists the device
                      // until the write lands. "Not removed yet" once an
                      // attempt came back without it landing.
                      <Text style={styles.pendingAction}>
                        {removing.get(d.deviceId) === "stalled" ? "Not removed yet" : "Removing…"}
                      </Text>
                    ) : devices.length > 1 ? (
                      <TouchableOpacity
                        onPress={() => confirmRevoke(d.deviceId)}
                        disabled={busy}
                        accessibilityRole="button"
                        accessibilityLabel={`Remove ${label}`}
                      >
                        <Text style={[styles.removeAction, { color: theme.colors.error }]}>
                          Remove
                        </Text>
                      </TouchableOpacity>
                    ) : null}
                  </View>
                </View>
              );
            })}
          </View>

          {thisDeviceListed && devices.length > 1 && othersToRemove.length > 0 && (
            <TouchableOpacity
              style={styles.removeAll}
              onPress={confirmRevokeAllOthers}
              disabled={busy}
              accessibilityRole="button"
              accessibilityLabel="Remove all other devices"
            >
              <Text style={[styles.removeAction, { color: theme.colors.error }]}>
                Remove all other devices
              </Text>
            </TouchableOpacity>
          )}

          {revoked.length > 0 && (
            <>
              <Text style={styles.sectionLabel}>No longer on your account</Text>
              <View style={styles.card}>
                {revoked.map((r, i) => {
                  const { label } = describeDevice(r.deviceId, names[r.deviceId]);
                  return (
                    <View key={r.deviceId}>
                      {i > 0 && <View style={styles.rowDivider} />}
                      <View style={styles.row}>
                        <IconSymbol name="xmark" size={16} color={theme.colors.error} />
                        <View style={styles.rowText}>
                          <Text style={styles.rowTitle}>{label}</Text>
                          <Text style={styles.rowSub}>
                            {describeDeparture(departures.get(r.deviceId), r.revokedAt)}
                          </Text>
                        </View>
                        {clearing.includes(r.deviceId) ? (
                          <Text style={styles.pendingAction}>Clearing…</Text>
                        ) : (
                          <TouchableOpacity
                            onPress={() => confirmForget(r.deviceId)}
                            disabled={busy}
                            accessibilityRole="button"
                            accessibilityLabel={`Clear ${label} from this list`}
                          >
                            <Text style={[styles.removeAction, { color: theme.colors.error }]}>
                              Clear
                            </Text>
                          </TouchableOpacity>
                        )}
                      </View>
                    </View>
                  );
                })}
              </View>
            </>
          )}

          {/* The protocol makes a stalled roster a warning, not a status line: a list
              that stops being renewed is what suppressing a revocation looks
              like from outside. The version and the renewal date are protocol
              bookkeeping with nothing for a reader to do, so they are shown
              only once there IS something to do. */}
          {expiresAt && new Date().toISOString() >= expiresAt && (
            <Text style={[styles.footNote, { color: theme.colors.warning }]}>
              This list has not been renewed since {formatSignedDay(expiresAt)}. If that does not
              change, open the app on your other devices.
            </Text>
          )}
        </ScrollView>
      )}
    </View>
  );
}
