/**
 * Confirm a friend QR — the route `/friend?u=…`.
 *
 * The one place a code becomes a request: a scan in the app lands here, and so
 * does a `<scheme>://friend?…` link opened from outside it (the router maps the
 * host `friend` and its query to this route). Nothing is sent by being opened — a
 * link must not befriend anyone by being tapped — so the person presses the
 * button, and only then is the request written (useFriendInviteAccept). The
 * screen shows nothing of whose code it is (strangers see nothing): it asks
 * the person to be sure they stand next to the one who showed it.
 *
 * The result is told here, as on `main`: a spinner ("Adding your friend") from
 * the press until the phone that showed the code has accepted — the scan is the
 * whole ask, nobody is told a request was sent — then "You are now friends" with
 * the verification, or the refusal in its own words. The spinner lasts only while
 * the scan has not left this phone: once it is in their phone's mailbox or parked
 * until the next start, the screen says which
 * (`pending`) and keeps following, so it never spins with nothing to wait for.
 * Leaving the screen loses nothing: the friendship completes in the background
 * and the chat appears in the list.
 */

import React, { useCallback, useMemo } from "react";
import { ScrollView, Text, TouchableOpacity, View } from "react-native";
import { Spinner } from "@/ui/motion";
import { Stack, useLocalSearchParams } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { useAuthUser } from "@/shared/hooks";
import { useTheme } from "@/ui/theme";
import { InnerGlassHeader } from "@/ui";
import { useDeviceServing } from "@/providers/useDeviceServing";
import { exitToTabs } from "@/shared/navigation/exitToTabs";
import { parseFriendQrParams, type FriendQrParam } from "@/core/use-cases/friends/friendQr";
import { formatUserError, friendCodeMalformed } from "@/shared/errorMessages";
import { useFriendInviteAccept, type FriendRequestPending } from "../hooks/useFriendInviteAccept";
import { FriendAddedResult } from "../components/FriendAddedResult";
import { createStyles } from "./FriendQrScreen.styles";

const HEADER_CLEARANCE = 72;

/** What this phone says once its part is done and the other phone's accept has not come. */
const PENDING_TEXT: Record<FriendRequestPending, string> = {
  delivered:
    "Their phone has your scan. You become friends as soon as it is online — you can close this screen, the chat appears in your list.",
  held: "Your scan hasn't left this phone yet. AnChat sends it again the next time it starts — you can close this screen.",
  suspended:
    "Your account is suspended: your scan is kept on this phone and sent when the suspension is lifted — you can close this screen.",
};

/**
 * Your account holds this friendship, and this phone holds no chat of it: said as
 * that, never as "You are now friends", with what starting over does.
 */
const NOT_HELD_TEXT =
  "This friendship is active on your account, but its chat isn't on this phone. Starting over ends it on all your devices and asks again.";

export default function FriendInviteConfirmScreen() {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useGuardedRouter();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const { userId } = useAuthUser();
  const serving = useDeviceServing(userId ?? undefined);
  const params = useLocalSearchParams<Partial<Record<FriendQrParam, string>>>();
  const parsed = parseFriendQrParams(name => {
    const v = params[name];
    return typeof v === "string" ? v : null;
  });
  const code = parsed.kind === "qr" ? parsed.qr : null;
  const { state, accept } = useFriendInviteAccept();

  const close = useCallback(() => exitToTabs(router), [router]);

  return (
    <View style={styles.container}>
      <Stack.Screen options={{ headerShown: false }} />
      <InnerGlassHeader title="Add friend" onBackPress={close} />
      <ScrollView
        contentContainerStyle={[styles.content, { paddingTop: insets.top + HEADER_CLEARANCE }]}
      >
        {code === null && (
          <>
            <Text style={styles.message}>{formatUserError(friendCodeMalformed)}</Text>
            <TouchableOpacity style={styles.button} onPress={close}>
              <Text style={styles.buttonText}>Close</Text>
            </TouchableOpacity>
          </>
        )}

        {code !== null && (state.phase === "idle" || state.phase === "not-queued") && (
          <>
            <Text style={styles.message}>
              Add the person who showed you this code as a friend? Do it only if they are standing
              next to you.
            </Text>
            {state.phase === "not-queued" && (
              <Text style={styles.hint}>{formatUserError(state.error)}</Text>
            )}
            <TouchableOpacity
              style={[styles.button, !serving && styles.buttonDisabled]}
              disabled={!serving}
              onPress={() => void accept(code)}
            >
              <Text style={styles.buttonText}>Add friend</Text>
            </TouchableOpacity>
            <TouchableOpacity style={[styles.button, styles.buttonGhost]} onPress={close}>
              <Text style={[styles.buttonText, styles.buttonGhostText]}>Cancel</Text>
            </TouchableOpacity>
          </>
        )}

        {(state.phase === "sending" || state.phase === "waiting") && (
          <View style={styles.centered}>
            <Spinner size={20} tone="brand" />
            <Text style={[styles.hint, styles.sendingNote]}>
              Adding your friend. If you are offline this finishes when you are back online.
            </Text>
          </View>
        )}

        {state.phase === "pending" && (
          <>
            <Text style={styles.message}>{PENDING_TEXT[state.why]}</Text>
            <TouchableOpacity style={styles.button} onPress={close}>
              <Text style={styles.buttonText}>Close</Text>
            </TouchableOpacity>
          </>
        )}

        {state.phase === "done" && (
          <FriendAddedResult
            friendUserId={state.friendUserId}
            conversationId={state.conversationId}
            verification={state.verification}
            alreadyFriends={state.alreadyFriends === true}
            onDone={close}
          />
        )}

        {state.phase === "not-held" && (
          <>
            <Text style={styles.message}>{NOT_HELD_TEXT}</Text>
            {state.qr !== null && (
              <TouchableOpacity
                style={[styles.button, !serving && styles.buttonDisabled]}
                disabled={!serving}
                onPress={() => state.qr && void accept(state.qr, { startOver: true })}
              >
                <Text style={styles.buttonText}>Start over</Text>
              </TouchableOpacity>
            )}
            <TouchableOpacity style={[styles.button, styles.buttonGhost]} onPress={close}>
              <Text style={[styles.buttonText, styles.buttonGhostText]}>Close</Text>
            </TouchableOpacity>
          </>
        )}

        {state.phase === "refused" && (
          <>
            <Text style={styles.message}>{formatUserError(state.error)}</Text>
            <TouchableOpacity style={styles.button} onPress={close}>
              <Text style={styles.buttonText}>Close</Text>
            </TouchableOpacity>
          </>
        )}
      </ScrollView>
    </View>
  );
}
