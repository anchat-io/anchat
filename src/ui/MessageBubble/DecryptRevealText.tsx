/**
 * The scrambled text over a bubble's real text while it reveals (I-6,
 * `decryptReveal.ts`). The real text stays laid out underneath, transparent, so
 * the bubble keeps the size it ends at and nothing moves; this layer is hidden
 * from assistive technology, which reads the real text.
 */
import React, { useEffect, useState } from "react";
import { StyleSheet, Text, type StyleProp, type TextStyle } from "react-native";
import { REVEAL_MS, scrambleFrame } from "./decryptReveal";

export function DecryptRevealText({ text, style }: { text: string; style: StyleProp<TextStyle> }) {
  const [frame, setFrame] = useState(() => scrambleFrame(text, 0));

  useEffect(() => {
    const start = Date.now();
    let raf = 0;
    const step = () => {
      const progress = Math.min(1, (Date.now() - start) / REVEAL_MS);
      setFrame(scrambleFrame(text, progress));
      if (progress < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [text]);

  return (
    <Text
      style={[style, StyleSheet.absoluteFill]}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      {frame}
    </Text>
  );
}
