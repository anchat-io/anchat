/**
 * FloatingSearchBar
 *
 * The shared bottom-anchored search bar used by the Friends / Chats / Calls list
 * screens. It sticks just above the keyboard via react-native-keyboard-controller's
 * KeyboardStickyView — ONE robust code path on both platforms that returns to the
 * bottom on EVERY keyboard-dismiss path (outside tap, drag, blur).
 *
 * Replaces the previous per-screen `KeyboardAvoidingView behavior="padding"`
 * overlay (RN's on iOS, keyboard-controller's on Android), which — used as an
 * absolutely-positioned overlay — did NOT reliably drop back to the bottom when
 * the keyboard was dismissed by an outside tap (the search bar stayed raised).
 * KeyboardStickyView is purpose-built for a bar that follows the
 * keyboard, so the raised/lowered transition is driven by the keyboard position
 * itself rather than a padding animation that could be left stale.
 *
 * State stays owned by the screen (visible / value / inputRef): the screen focuses
 * the input when it opens search, and its onClose clears the query, hides the bar,
 * and blurs the input.
 */
import React from "react";
import { View, Pressable, Platform } from "react-native";
import { PrivateTextInput, type PrivateTextInputRef } from "@/ui/PrivateTextInput";
import { KeyboardStickyView, useKeyboardState } from "react-native-keyboard-controller";
import { GlassContainer } from "@/ui/GlassContainer";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import { useTheme } from "@/ui/theme";
import { createStyles } from "./FloatingSearchBar.styles";

interface FloatingSearchBarProps {
  visible: boolean;
  value: string;
  onChangeText: (text: string) => void;
  /** Close/cancel — the screen owns the state (clear query + hide bar + blur input). */
  onClose: () => void;
  placeholder?: string;
  inputRef?: React.RefObject<PrivateTextInputRef | null>;
}

export function FloatingSearchBar({
  visible,
  value,
  onChangeText,
  onClose,
  placeholder = "Search",
  inputRef,
}: FloatingSearchBarProps) {
  const { theme } = useTheme();
  const styles = React.useMemo(() => createStyles(theme), [theme]);

  // Keep the latest onClose in a ref so the keyboard subscription below doesn't
  // re-bind on every render (the screens pass an inline onClose).
  const onCloseRef = React.useRef(onClose);
  React.useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  // Dismissing the keyboard (outside tap, drag) must CLOSE the search — otherwise
  // the bar drops back to bottom:0 and sits behind the bottom tab bar, visible
  // and stuck. Closing mirrors the X button; the bar unmounts so it
  // never lingers behind the menu.
  //
  // Driven by react-native-keyboard-controller's RELIABLE keyboard state, NOT
  // RN's global Keyboard events: RN's keyboardDidHide flaps on Android during a
  // layout/ScrollView resize (a hide→show flap), which falsely closed the bar the
  // instant its own keyboard was coming up — the "search sticks / keyboard doesn't
  // open" report on Calls with a non-empty list. keyboard-controller exists to fix
  // exactly that flakiness, so its isVisible is stable (no debounce, no timing).
  const keyboardVisible = useKeyboardState(s => s.isVisible);
  // Latch: only treat keyboard-closed as a dismiss AFTER this session's keyboard
  // has actually come up — ignores a stale closed-state from a previous keyboard
  // while the bar is still mounting/focusing. Reset whenever the bar opens/closes.
  const sawKeyboardRef = React.useRef(false);
  React.useEffect(() => {
    sawKeyboardRef.current = false;
  }, [visible]);
  React.useEffect(() => {
    if (!visible) return;
    if (keyboardVisible) {
      sawKeyboardRef.current = true;
    } else if (sawKeyboardRef.current) {
      onCloseRef.current();
    }
  }, [visible, keyboardVisible]);

  if (!visible) return null;

  return (
    <KeyboardStickyView style={styles.overlay}>
      <GlassContainer
        style={styles.glass}
        glassStyle={Platform.OS === "ios" ? styles.glassOnly : undefined}
        isInteractive
      >
        <View style={styles.content}>
          <View style={styles.inputWrapper}>
            <IconSymbol name="magnifyingglass" size={16} color={theme.colors.textSecondary} />
            <PrivateTextInput
              ref={inputRef}
              value={value}
              onChangeText={onChangeText}
              placeholder={placeholder}
              placeholderTextColor={theme.colors.textSecondary}
              style={styles.input}
              noSuggestions
              autoCapitalize="none"
              returnKeyType="search"
            />
          </View>
          <Pressable style={styles.closeButton} onPress={onClose} hitSlop={12}>
            <IconSymbol name="xmark.circle.fill" size={22} color={theme.colors.textSecondary} />
          </Pressable>
        </View>
      </GlassContainer>
    </KeyboardStickyView>
  );
}
