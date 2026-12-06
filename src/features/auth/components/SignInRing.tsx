/**
 * Signing in: the tapped account's avatar
 * with the spinner around it while the sign-in runs, and a green ring that closes around it
 * when the sign-in lands, before the chats open.
 *
 * "Landed" is the auth store turning `authenticated` for the tapped account (its `rootId`)
 * AFTER this mounted: the flow sets it, then
 * waits `SIGN_IN_HANDOFF_MS` before `router.replace` (`useAuthFlow`). The ring closes over
 * `motion.duration.normal`, inside that wait (`picker-sign-in-ring.test.ts`).
 *
 * Nobody is signed in here (the rule: "The login picker draws files"): the avatar is the
 * local file this device holds for the account (`avatarLocalUri`), or the initials, never a
 * storage id or a key.
 *
 * Reduced motion: the spinner holds still (its own rule) and the ring fades in over 100 ms.
 */

import React, { useEffect, useState } from "react";
import { StyleSheet, View } from "react-native";
import Animated, { useAnimatedProps, useSharedValue, withTiming } from "react-native-reanimated";
import Svg, { Circle } from "react-native-svg";
import { UserAvatar } from "@/ui";
import { Spinner, timingFor, useReducedMotion } from "@/ui/motion";
import { useTheme } from "@/ui/theme";
import { motion } from "@/ui/theme/motion";
import { authStore } from "@/state/stores/authStore";
import type { PickerAccount } from "../services/pickerAccounts";
import { landedFor } from "../services/signInHandoff";

/** The avatar's diameter. */
export const SIGN_IN_AVATAR_SIZE = 88;
/** The ring's square: the spinner and the green ring both, around the avatar. */
export const SIGN_IN_RING_SIZE = 116;
const RING_STROKE = 3;
const RING_RADIUS = SIGN_IN_RING_SIZE / 2 - RING_STROKE;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

const AnimatedCircle = Animated.createAnimatedComponent(Circle);

function useSignInLanded(rootId: string | undefined): boolean {
  const [landed, setLanded] = useState(false);
  useEffect(() => {
    setLanded(false);
    const off = authStore.subscribe(state => {
      if (landedFor(state, rootId)) setLanded(true);
    });
    return () => {
      off();
    };
  }, [rootId]);
  return landed;
}

export function SignInRing({ account }: { account: PickerAccount | null }) {
  const { theme } = useTheme();
  const reduced = useReducedMotion();
  const landed = useSignInLanded(account?.rootId);
  // 0 = open, 1 = the ring closed all the way round.
  const closed = useSharedValue(0);

  useEffect(() => {
    if (!landed) return;
    closed.value = withTiming(1, timingFor(reduced, motion.duration.normal));
  }, [landed, reduced, closed]);

  const ringProps = useAnimatedProps(() =>
    reduced
      ? { strokeDashoffset: 0, opacity: closed.value }
      : { strokeDashoffset: RING_CIRCUMFERENCE * (1 - closed.value), opacity: 1 },
  );

  if (!account) {
    return <Spinner size={56} accessibilityLabel="Signing in" />;
  }

  return (
    <View style={styles.box}>
      {!landed && (
        <Spinner size={SIGN_IN_RING_SIZE} style={styles.layer} accessibilityLabel="Signing in" />
      )}
      {landed && (
        <Svg
          width={SIGN_IN_RING_SIZE}
          height={SIGN_IN_RING_SIZE}
          style={[styles.layer, styles.ringStart]}
          accessibilityLabel="Signed in"
        >
          <AnimatedCircle
            cx={SIGN_IN_RING_SIZE / 2}
            cy={SIGN_IN_RING_SIZE / 2}
            r={RING_RADIUS}
            fill="none"
            stroke={theme.colors.success}
            strokeWidth={RING_STROKE}
            strokeLinecap="round"
            strokeDasharray={`${RING_CIRCUMFERENCE} ${RING_CIRCUMFERENCE}`}
            animatedProps={ringProps}
          />
        </Svg>
      )}
      {/* The local file only: no key, so UserAvatar never downloads. */}
      <UserAvatar
        displayName={account.displayName || account.username}
        avatarUrl={account.avatarLocalUri}
        userId={account.userId}
        size={SIGN_IN_AVATAR_SIZE}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  box: {
    width: SIGN_IN_RING_SIZE,
    height: SIGN_IN_RING_SIZE,
    alignItems: "center",
    justifyContent: "center",
  },
  layer: {
    position: "absolute",
    top: 0,
    left: 0,
  },
  // The ring closes clockwise from the top.
  ringStart: {
    transform: [{ rotate: "-90deg" }],
  },
});
