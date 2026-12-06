/**
 * FloatingReactions — the "likes" of a Space, rising up the screen.
 *
 * Every reaction in the Space this device is in (CallManager "call:reaction",
 * this user's own included) floats up from the bottom right and fades. They are
 * a moment, not a record: nothing is kept once it has risen, and a burst is
 * capped so a room full of hearts cannot pile up without bound.
 */

import React, { useEffect, useRef, useState } from "react";
import { Animated, Easing, StyleSheet, View } from "react-native";
import { useCallManager } from "../hooks/useCallManager";
import type { ReactionPayload } from "../types/CallTypes";

const RISE_MS = 2600;
const MAX_ON_SCREEN = 30;

interface Floating {
  id: number;
  emoji: string;
  drift: number;
  progress: Animated.Value;
}

/**
 * `userId`: the account this screen is for. `callId`: the Space on screen. The
 * subscription is taken per call, on the manager seated now for that account
 * (`useCallManager`) — the manager can be replaced while the app runs, and a
 * listener on the old one would never hear another heart.
 */
export function FloatingReactions({
  userId,
  callId,
}: {
  userId: string;
  callId: string | undefined;
}) {
  const [items, setItems] = useState<Floating[]>([]);
  const nextId = useRef(0);
  const manager = useCallManager(userId);

  useEffect(() => {
    if (!manager || !callId) return;
    const onReaction = (payload: ReactionPayload) => {
      const progress = new Animated.Value(0);
      const item: Floating = {
        id: nextId.current++,
        emoji: payload.emoji,
        drift: Math.random() * 60 - 30,
        progress,
      };
      setItems(prev => [...prev.slice(-(MAX_ON_SCREEN - 1)), item]);
      Animated.timing(progress, {
        toValue: 1,
        duration: RISE_MS,
        easing: Easing.out(Easing.quad),
        useNativeDriver: true,
      }).start(() => setItems(prev => prev.filter(i => i.id !== item.id)));
    };
    manager.on("call:reaction", onReaction);
    return () => {
      manager.off("call:reaction", onReaction);
    };
  }, [manager, callId]);

  return (
    <View pointerEvents="none" style={styles.layer}>
      {items.map(item => (
        <Animated.Text
          key={item.id}
          style={[
            styles.reaction,
            {
              opacity: item.progress.interpolate({
                inputRange: [0, 0.7, 1],
                outputRange: [1, 0.9, 0],
              }),
              transform: [
                {
                  translateY: item.progress.interpolate({
                    inputRange: [0, 1],
                    outputRange: [0, -320],
                  }),
                },
                {
                  translateX: item.progress.interpolate({
                    inputRange: [0, 1],
                    outputRange: [0, item.drift],
                  }),
                },
                {
                  scale: item.progress.interpolate({
                    inputRange: [0, 0.15, 1],
                    outputRange: [0.6, 1.2, 1],
                  }),
                },
              ],
            },
          ]}
        >
          {item.emoji}
        </Animated.Text>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  layer: {
    position: "absolute",
    // Rises above the like button, at the right of the control bar.
    right: 40,
    bottom: 130,
    width: 80,
    height: 360,
    alignItems: "center",
    justifyContent: "flex-end",
  },
  reaction: {
    position: "absolute",
    bottom: 0,
    fontSize: 30,
  },
});
