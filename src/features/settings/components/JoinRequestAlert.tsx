/**
 * "A new device wants to join your account" — and answering it, over the whole app on every device of the account.
 *
 * Every request is an alert: whoever holds the recovery phrase can ask, and
 * the owner is the one who must decide. Approving is a short conversation with
 * the new phone:
 *
 *   warning   only approve a phone you are holding right now;
 *   begin     this device answers the request, then waits for the new phone
 *             to show its code — everything it relays is checked here first;
 *   choose    three codes, one of them the new phone's: the owner picks the
 *             one on the phone in their hand. A wrong pick denies it.
 *
 * Approving and denying ask for step-up authentication. Backing out
 * of that prompt means nothing happened, so it is not an error here.
 *
 * An in-tree overlay rather than a native modal: `NewDeviceAlert` is one, and
 * iOS refuses to present a second native modal over it, so two alerts at once
 * would silently lose one. In-tree, it waits under any open native sheet and
 * under the app lock, and shows the moment they close. The step-up prompt
 * lands above it on both platforms (`StepUpHost`).
 *
 * The request being answered is held here by value: answering it removes it
 * from the pending list, and the outcome still has to be said.
 *
 * QUEUED IS NOT DENIED. A deny is an outbox write the server can
 * refuse for good (this phone removed or lapsed, a signature that does not
 * verify, the request answered first), and then the new phone is still
 * waiting to be let in. So the card says "Denying…" while the row is on its
 * way and "Denied" only once it has landed — from the row (`useDenyProgress`),
 * never from the tap — and a refused deny says so here while the failure
 * handler puts the request back and names the server's reason.
 */

import React, { useCallback, useEffect, useRef, useState } from "react";
import { StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { onAppStanding } from "@/infrastructure/lifecycle/appExcursion";

import { useTheme } from "@/ui/theme";
import { logger } from "@/infrastructure/logger";
import { logStepFailure } from "@/infrastructure/sync/failureLog";
import { useAuthUser } from "@/shared/hooks/useAuthUser";
import { useDeviceServing } from "@/providers/useDeviceServing";
import { startJoinRequestReconcile } from "@/presentation/hooks/joinRequestReconcileGate";
import {
  useAnswerJoinRequest,
  useDenyProgress,
  useJoinRequestStatus,
  useJoinRequests,
} from "@/presentation/hooks/useJoinRequests";
import { joinRequestsShownWhileLinking } from "@/features/deviceLink/linkApproving";
import { useLinkApprovingDevice } from "@/features/deviceLink/linkSessions";
import { StepUpDeclinedError } from "@/presentation/hooks/useOwnDevices";
import type { AccountJoinRequestRow } from "@/data/repositories/AccountJoinRequestRepository";
import {
  formatUserError,
  humanizeAdmissionError,
  joinDeviceListedUnderOtherKey,
  joinRequestUnverified,
} from "@/shared/errorMessages";
import { JoinDeviceListedUnderOtherKeyError } from "@/core/use-cases/deviceAdmission/answerJoinRequest";
import { denyViewOf } from "@/core/use-cases/deviceAdmission/answerProgress";
import { formatAgo, formatCountdown, groupCode, useNow } from "@/features/deviceAdmission/time";

type Colors = ReturnType<typeof useTheme>["theme"]["colors"];

function platformLabel(platform: string): string {
  if (platform === "ios") return "iPhone";
  if (platform === "android") return "Android phone";
  return platform;
}

function describeFailure(err: unknown): string {
  if (err instanceof JoinDeviceListedUnderOtherKeyError) {
    return formatUserError(joinDeviceListedUnderOtherKey);
  }
  return formatUserError(
    humanizeAdmissionError(err, "ADM-020", "Couldn't answer the request. Try again."),
  );
}

export function JoinRequestAlert(): React.ReactElement | null {
  // A device that ACTS for its account: a member whose session the server has
  // bound to it. Listed and not bound yet, the router refuses every call it
  // makes (DEVICE_UNBOUND), and answering a request is one.
  const { userId } = useAuthUser();
  const serving = useDeviceServing(userId || undefined);
  const { requests: listed, reconcile } = useJoinRequests(serving);
  // The request of a device this phone is linking is answered by the
  // link itself, by the code the owner typed: not shown as a card meanwhile. A
  // request that does not match what the code covered ends the link's approval,
  // and its card shows as for any other.
  const linking = useLinkApprovingDevice();
  const requests = joinRequestsShownWhileLinking(listed, linking);
  const [held, setHeld] = useState<AccountJoinRequestRow | null>(null);

  // A missed event must not hide a request: re-read once the device acts, and
  // on every return of the user (`onAppStanding`: a photo picked is none).
  useEffect(
    () =>
      startJoinRequestReconcile({
        serving,
        reconcile,
        onForeground: listener =>
          onAppStanding(edge => {
            if (edge === "return") listener();
          }),
        onFailure: err => logStepFailure("joinRequestAlert.reconcile_failed", err),
      }),
    [serving, reconcile],
  );

  if (!serving) return null;
  const current = held ?? requests[0] ?? null;
  if (!current) return null;
  return (
    <View style={styles.backdrop} accessibilityViewIsModal>
      <JoinRequestCard
        key={current.device_id}
        request={current}
        onHold={() => setHeld(current)}
        onRelease={() => setHeld(null)}
      />
    </View>
  );
}

type Step = "alert" | "warning" | "answer";

function JoinRequestCard({
  request,
  onHold,
  onRelease,
}: {
  request: AccountJoinRequestRow;
  /** Keep this request on screen after it leaves the pending list. */
  onHold: () => void;
  /** Done with it: the pending list decides what shows next. */
  onRelease: () => void;
}) {
  const { theme } = useTheme();
  const c = theme.colors;
  const { state, begin, pick, deny, reset } = useAnswerJoinRequest(request.device_id);
  const [step, setStep] = useState<Step>("alert");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  // "Denied" after a wrong pick is a different sentence from "Denied" after Deny.
  const lastAction = useRef<"pick" | "deny" | null>(null);
  const now = useNow();
  // The card can outlive the request's place in the pending list (held for its
  // outcome); the row's own status says what happened to it meanwhile.
  const liveStatus = useJoinRequestStatus(request.device_id);
  // What THIS device's deny came to, from its outbox row. The row a
  // tap here queued is the one this card answers for: an older refused one of
  // the same request is not this card's news. Queued and not read yet is on its
  // way. A deny tapped while `begin`'s reveal loop waits ends that loop (the
  // hook moves past its attempt), so nothing overwrites it.
  const denyProgress = useDenyProgress(request.device_id);
  const queuedHere = state.kind === "deny-queued" ? state.outboxId : null;
  const denyView = denyViewOf(denyProgress, queuedHere);

  const close = useCallback(() => {
    setStep("alert");
    setProblem(null);
    reset();
    onRelease();
  }, [onRelease, reset]);

  const runDeny = useCallback(async () => {
    onHold();
    setBusy(true);
    setProblem(null);
    lastAction.current = "deny";
    try {
      await deny();
      setStep("answer");
    } catch (err) {
      if (err instanceof StepUpDeclinedError) {
        if (step === "alert") onRelease();
        return;
      }
      logger.warn("joinRequestAlert.deny_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      setProblem(describeFailure(err));
    } finally {
      setBusy(false);
    }
  }, [deny, onHold, onRelease, step]);

  const runPick = useCallback(
    async (code: string) => {
      setBusy(true);
      setProblem(null);
      lastAction.current = "pick";
      try {
        await pick(code);
      } catch (err) {
        if (err instanceof StepUpDeclinedError) return;
        logger.warn("joinRequestAlert.pick_failed", {
          error: err instanceof Error ? err.message : String(err),
        });
        setProblem(describeFailure(err));
      } finally {
        setBusy(false);
      }
    },
    [pick],
  );

  const startAnswer = useCallback(() => {
    setProblem(null);
    setStep("answer");
    void begin();
  }, [begin]);

  const who = `${request.display_name || "Unnamed device"} · ${platformLabel(request.platform)}`;
  const when = `Asked ${formatAgo(request.created_at, now)} · ${formatCountdown(request.expires_at_ms, now)} left`;

  const wrongPick = (landed: boolean) =>
    lastAction.current === "pick" && (
      <Text style={[styles.body, { color: c.text }]}>
        {landed
          ? "That wasn't the code on the new phone, so it was not approved."
          : "That wasn't the code on the new phone, so it is being refused."}
      </Text>
    );
  let body: React.ReactNode;
  if (denyView === "denied") {
    body = (
      <>
        <Text style={[styles.title, { color: c.text }]}>Denied</Text>
        {wrongPick(true)}
        <Primary label="Done" colors={c} onPress={close} />
      </>
    );
  } else if (denyView === "denying") {
    body = (
      <>
        <Text style={[styles.title, { color: c.text }]}>Denying…</Text>
        {wrongPick(false)}
        <Text style={[styles.body, { color: c.textSecondary }]}>
          The new phone is refused once this reaches the AnChat nodes.
        </Text>
        <Primary label="Done" colors={c} onPress={close} />
      </>
    );
  } else if (denyView === "refused") {
    // The failure handler has put the request back and said the server's
    // reason; this card says only that it was not denied.
    body = (
      <>
        <Text style={[styles.title, { color: c.error }]}>Not denied</Text>
        <Text style={[styles.body, { color: c.text }]}>
          The server didn&apos;t accept the deny from this phone, so the request is still waiting.
        </Text>
        <Primary label="Done" colors={c} onPress={close} />
      </>
    );
  } else if (liveStatus === "withdrawn") {
    // Not a denial and not an expiry: the new phone started a recovery with the
    // recovery words instead, which closed this request.
    body = (
      <>
        <Text style={[styles.title, { color: c.text }]}>Request withdrawn</Text>
        <Text style={[styles.body, { color: c.text }]}>
          The new phone is recovering the account with the recovery words instead. There is nothing
          to approve here; the recovery alert is how you answer it.
        </Text>
        <Primary label="Done" colors={c} onPress={close} />
      </>
    );
  } else if (step === "alert") {
    body = (
      <>
        <Text style={[styles.title, { color: c.error }]}>
          A new device wants to join your account
        </Text>
        <Text style={[styles.detail, { color: c.text }]}>{who}</Text>
        <Text style={[styles.meta, { color: c.textSecondary }]}>{when}</Text>
        <Primary
          label="Review"
          colors={c}
          onPress={() => {
            onHold();
            setStep("warning");
          }}
          disabled={busy}
        />
        <Quiet label="Deny" colors={c} danger onPress={() => void runDeny()} disabled={busy} />
      </>
    );
  } else if (step === "warning") {
    body = (
      <>
        <Text style={[styles.title, { color: c.error }]}>Is this phone in your hand?</Text>
        <Text style={[styles.body, { color: c.text }]}>
          Only approve a phone you are holding right now. If you didn&apos;t just sign in on another
          phone, deny this.
        </Text>
        <Text style={[styles.meta, { color: c.textSecondary }]}>{who}</Text>
        <Primary label="Continue" colors={c} onPress={startAnswer} disabled={busy} />
        <Quiet label="Deny" colors={c} danger onPress={() => void runDeny()} disabled={busy} />
        <Quiet label="Back" colors={c} onPress={close} disabled={busy} />
      </>
    );
  } else if (state.kind === "choose") {
    body = (
      <>
        <Text style={[styles.title, { color: c.text }]}>Which code does the new phone show?</Text>
        {state.choices.map(code => (
          <TouchableOpacity
            key={code}
            style={[styles.code, { borderColor: c.primary }]}
            onPress={() => void runPick(code)}
            disabled={busy}
            activeOpacity={0.7}
            accessibilityRole="button"
            accessibilityLabel={`Code ${code}`}
          >
            <Text style={[styles.codeText, { color: c.primary }]}>{groupCode(code)}</Text>
          </TouchableOpacity>
        ))}
        <Quiet
          label="None of these"
          colors={c}
          danger
          onPress={() => void runDeny()}
          disabled={busy}
        />
      </>
    );
  } else if (state.kind === "approved") {
    body = (
      <>
        <Text style={[styles.title, { color: c.success }]}>Approved</Text>
        <Text style={[styles.body, { color: c.text }]}>The new phone will open in a moment.</Text>
        {/* The transfer is offered after every approval and never
            made with it — two decisions, two confirmations. */}
        <Text style={[styles.body, { color: c.textSecondary }]}>
          If the new phone replaces this one, make it your primary device from My devices once
          it&apos;s open: your primary device stays on your account even when it&apos;s not used for
          a long time.
        </Text>
        <Primary label="Done" colors={c} onPress={close} />
      </>
    );
  } else if (state.kind === "taken") {
    body = (
      <>
        <Text style={[styles.body, { color: c.text }]}>
          Another of your devices is answering this request.
        </Text>
        <Primary label="Done" colors={c} onPress={close} />
      </>
    );
  } else if (state.kind === "refused") {
    body = (
      <>
        <Text style={[styles.body, { color: c.error }]}>{joinRequestUnverified.message}</Text>
        <Primary label="Deny" colors={c} onPress={() => void runDeny()} disabled={busy} />
        <Quiet label="Close" colors={c} onPress={close} disabled={busy} />
      </>
    );
  } else if (state.kind === "error") {
    body = (
      <>
        <Text style={[styles.body, { color: c.error }]}>{describeFailure(state.message)}</Text>
        <Primary label="Try again" colors={c} onPress={startAnswer} disabled={busy} />
        <Quiet label="Deny" colors={c} danger onPress={() => void runDeny()} disabled={busy} />
      </>
    );
  } else {
    // idle / challenging / waiting-reveal
    body = (
      <>
        <Text style={[styles.title, { color: c.text }]}>Waiting for the new phone…</Text>
        <Text style={[styles.meta, { color: c.textSecondary }]}>{when}</Text>
        <Quiet label="Deny" colors={c} danger onPress={() => void runDeny()} disabled={busy} />
      </>
    );
  }

  return (
    <View style={[styles.card, { backgroundColor: c.surface, borderColor: c.error }]}>
      {body}
      {problem && <Text style={[styles.problem, { color: c.error }]}>{problem}</Text>}
    </View>
  );
}

function Primary({
  label,
  colors,
  onPress,
  disabled,
}: {
  label: string;
  colors: Colors;
  onPress: () => void;
  disabled?: boolean;
}) {
  return (
    <TouchableOpacity
      style={[styles.primary, { borderColor: colors.primary }, disabled && styles.disabled]}
      onPress={onPress}
      disabled={disabled}
      activeOpacity={0.7}
      accessibilityRole="button"
      accessibilityLabel={label}
    >
      <Text style={[styles.primaryText, { color: colors.primary }]}>{label}</Text>
    </TouchableOpacity>
  );
}

function Quiet({
  label,
  colors,
  onPress,
  disabled,
  danger,
}: {
  label: string;
  colors: Colors;
  onPress: () => void;
  disabled?: boolean;
  danger?: boolean;
}) {
  return (
    <TouchableOpacity
      style={[styles.secondary, disabled && styles.disabled]}
      onPress={onPress}
      disabled={disabled}
      activeOpacity={0.7}
      accessibilityRole="button"
      accessibilityLabel={label}
    >
      <Text style={[styles.secondaryText, { color: danger ? colors.error : colors.textSecondary }]}>
        {label}
      </Text>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    ...StyleSheet.absoluteFill,
    justifyContent: "center",
    paddingHorizontal: 24,
    backgroundColor: "rgba(0,0,0,0.72)",
    zIndex: 9000,
    elevation: 9000,
  },
  card: { borderRadius: 16, borderWidth: 1, padding: 20 },
  title: { fontSize: 18, fontWeight: "700", marginBottom: 10 },
  body: { fontSize: 15, lineHeight: 21, marginBottom: 16 },
  detail: { fontSize: 16, fontWeight: "600", marginBottom: 4 },
  meta: { fontSize: 13, marginBottom: 16 },
  code: {
    borderWidth: 1.5,
    borderRadius: 12,
    paddingVertical: 14,
    alignItems: "center",
    marginBottom: 10,
  },
  codeText: { fontSize: 28, fontWeight: "700", letterSpacing: 3, fontVariant: ["tabular-nums"] },
  primary: { borderWidth: 1, borderRadius: 12, paddingVertical: 12, alignItems: "center" },
  primaryText: { fontSize: 16, fontWeight: "600" },
  secondary: { paddingVertical: 12, alignItems: "center", marginTop: 6 },
  secondaryText: { fontSize: 15 },
  disabled: { opacity: 0.5 },
  problem: { fontSize: 14, lineHeight: 20, marginTop: 12 },
});
