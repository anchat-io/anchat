/**
 * ExpandedComposer — the message field, full screen.
 *
 * A one-line composer is the wrong place to write or paste a long message: you
 * cannot see what you have, and the field grows into the conversation you are
 * replying to. This is the same field on the whole screen, with the same send
 * button, and it closes itself once the message is away.
 *
 * ── IT OWNS NO STATE, AND THAT IS THE POINT ──────────────────────────────────
 *
 * The draft lives in exactly one place, `ChatInput`'s `text`. This component is
 * handed that value and the same `onChangeText` the inline field uses, so the
 * two are the same field in two sizes rather than two fields that have to be
 * reconciled. A local copy here would mean deciding, on close, which one wins —
 * and the loser is a long message someone just typed.
 *
 * Send is the same funnel too: `onSend` is `ChatInput.handleSend`, which is
 * wrapped in `useSingleFlight` and carries the reply metadata, the mention ids
 * and the over-limit refusal. Nothing is reimplemented here, so nothing here can
 * drift from what the inline button does.
 *
 * ── NO maxLength ─────────────────────────────────────────────────────────────
 *
 * Deliberate, and the reason this screen exists at all is pasting: `maxLength`
 * silently drops the tail of a paste, and the sender never learns their message
 * was cut. The limit is enforced by refusing to send and saying by how much —
 * the same rule the inline field follows.
 *
 * ── EDIT MODE ────────────────────────────────────────────────────────────────
 *
 * Editing a message opens THIS screen too: `mode="edit"`
 * titles it "Edit message", the send arrow becomes Save, and the button that
 * minimises a draft back to the composer becomes one that discards the edit.
 * It still owns no state: the edit's text is `MessageEditor`'s, handed in the
 * same way the composer hands in its draft, and Save is `MessageEditor`'s
 * guarded save. The small edit dialog this replaces sat over an open keyboard
 * and misbehaved there; one full-screen editor, whose focus and keyboard are
 * already device-verified, is the only editor now.
 *
 * ── THE MODAL ────────────────────────────────────────────────────────────────
 *
 * `AppModal`, which is `LockAwareModal`, which is the only `Modal` the lint rule
 * allows. A raw RN Modal renders in its own native window above everything
 * including the app lock, so a full-screen editor left open while the
 * app locks would keep the message on screen and never ask for the PIN.
 */

import React, { useMemo, useRef, useState } from "react";
import { Keyboard, Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { PrivateTextInput, type PrivateTextInputRef } from "@/ui/PrivateTextInput";
import { useKeyboardState } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AppModal } from "@/ui/AppModal";
import { IconSymbol } from "@/ui/IconSymbol";
import { useTheme, type Theme } from "@/ui/theme";

/** iOS shows a scroll indicator on a multiline field; Android shows none. */
const NEEDS_OWN_SCROLLBAR = Platform.OS === "android";

interface ExpandedComposerProps {
  visible: boolean;
  onClose: () => void;
  value: string;
  onChangeText: (value: string) => void;
  /** The composer's mention tracking; an edit has none. */
  onSelectionChange?: (event: any) => void;
  onSend: () => void;
  sendDisabled: boolean;
  /** Shown only near the limit, exactly as in the inline field. */
  showCounter: boolean;
  isOverLimit: boolean;
  /** Characters remaining, or how many to cut when past the limit. */
  counterValue: string;
  /** The reply bar, so you can see what you are answering while you write it. */
  replyBar?: React.ReactNode;
  /** The mention list, rendered above the footer when a mention is in progress. */
  mentions?: React.ReactNode;
  placeholder?: string;
  /** "edit": the screen edits a sent message (see EDIT MODE above). */
  mode?: "compose" | "edit";
  /** Edit mode: a save is in flight, so Save reads "Saving…". */
  busy?: boolean;
}

export function ExpandedComposer({
  visible,
  onClose,
  value,
  onChangeText,
  onSelectionChange,
  onSend,
  sendDisabled,
  showCounter,
  isOverLimit,
  counterValue,
  replyBar,
  mentions,
  placeholder = "Message...",
  mode = "compose",
  busy = false,
}: ExpandedComposerProps) {
  const editing = mode === "edit";
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const styles = useMemo(() => createStyles(theme), [theme]);

  // The keyboard's height, read from the library's GLOBAL state and applied as
  // padding by hand.
  //
  // Two ready-made components were tried first and neither works here, for the
  // same reason. A react-native `Modal` on Android is its own Dialog window, and
  // that window does not inherit `adjustResize`: the keyboard is drawn OVER the
  // modal instead of shrinking it, and anything that reasons from the host
  // window's insets — including this library's own KeyboardAvoidingView — has
  // nothing to react to. Verified on device: with the footer painted magenta it
  // sat correctly at the bottom until the field was focused, and the keyboard
  // then covered it completely.
  //
  // The keyboard's height is reported globally by the IME, so it is correct in
  // any window. Padding the column by it is the one thing that does not depend
  // on where this is mounted.
  //
  // Minus the bottom inset because AppModal's root already reserves it, and
  // while the keyboard is up the navigation bar is behind it.
  const keyboardHeight = useKeyboardState(s => s.height);
  const bottomPad = Math.max(0, keyboardHeight - insets.bottom);

  // `autoFocus` alone is not enough here. Inside a modal on Android it takes the
  // focus — the caret appears — without raising the IME, because the field is
  // focused while its window is still being presented and there is nothing yet
  // to attach the keyboard to. Asking again once the window is up is what
  // actually opens it. Verified on device: caret but no keyboard before, both
  // after.
  const fieldRef = useRef<PrivateTextInputRef>(null);

  /**
   * The field's own scroll indicator, drawn by hand.
   *
   * `TextInput` has no `showsVerticalScrollIndicator` — it is not a ScrollView,
   * and react-native exposes no way to ask the native field for its scrollbar.
   * It does report the two numbers the bar needs, though: `onContentSizeChange`
   * for how much text there is and `onScroll` for where you are in it.
   *
   * Worth having precisely because this screen exists for long messages: with a
   * full field and no bar, there is nothing to say whether you are looking at
   * the middle of the text or the end of it.
   *
   * ANDROID ONLY. iOS draws its own indicator for a multiline field, so this
   * would be a second bar beside the real one.
   */
  /**
   * Let go of the keyboard while there is still a field to let go OF.
   *
   * `Keyboard.dismiss()` after the fact was not enough on Android: by then this
   * field is unmounted, and a bare dismiss with nothing focused has no view to
   * take the IME from — the keyboard stayed up, owned by nobody, and then could
   * not be closed by tapping the conversation either, because that works by
   * blurring a focused input and there was none.
   *
   * Blurring FIRST, while the field is still mounted, is what actually releases
   * it. Every way out goes through here: the send button, Close, and the
   * hardware back button by way of the modal's onRequestClose.
   */
  const leave = (then: () => void) => {
    fieldRef.current?.blur();
    Keyboard.dismiss();
    then();
  };

  const [contentH, setContentH] = useState(0);
  const [viewH, setViewH] = useState(0);
  const [offsetY, setOffsetY] = useState(0);
  /**
   * Focus when the window says it is ready, not when a timer guesses it is.
   *
   * `autoFocus` takes the focus inside a modal on Android without raising the
   * keyboard: the field is focused while the window is still being presented,
   * and there is nothing yet to attach the IME to. A `setTimeout` after mount
   * was the first answer and it worked until the transition changed shape, at
   * which point it was too early again — the editor opened with a caret and no
   * keyboard. `onShow` is the platform telling us, rather than us guessing.
   */
  const handleShown = () => fieldRef.current?.focus();

  return (
    <AppModal visible={visible} onShow={handleShown} onClose={() => leave(onClose)}>
      {/*
        A custom header rather than AppModal's standard one, which offers a
        "Close" button. Closing is what this is NOT: the draft is not discarded,
        it goes back to the composer exactly as typed — and a control labelled
        Close beside a field full of text reads like it throws the text away.
        The same arrows that opened it, reversed, say what actually happens.
      */}
      <View style={styles.header}>
        <Text style={styles.headerTitle}>{editing ? "Edit message" : "Message"}</Text>
        {/* An edit is not a draft: leaving it discards it, so the control says so. */}
        <Pressable
          onPress={() => leave(onClose)}
          hitSlop={10}
          style={styles.minimize}
          accessibilityLabel={editing ? "Discard the edit" : "Back to the composer"}
        >
          <IconSymbol
            name={editing ? "xmark" : "arrow.down.left.and.arrow.up.right"}
            size={18}
            color={theme.colors.text}
          />
        </Pressable>
      </View>
      {/*
        A plain column, and the field is the only part that flexes. It was a
        KeyboardStickyView footer at first: that translates the footer up over
        the keyboard while the field above keeps its full height, so the rule
        floated into the middle of the screen with dead space under it and the
        mention list was pushed off the bottom entirely.

        Here the whole column shrinks instead, so the field always ends exactly
        at the rule, and whatever sits between them — the mention list — is
        inside the screen rather than under it.
      */}
      {/*
        The shell stays mounted and animates; only the CONTENTS come and go.
        LockAwareModal keeps children alive at `visible={false}` (MediaViewer
        needs that), so an always-present field here would sit invisible behind
        the chat holding the focus and the keyboard would never close. Unmounting
        the whole modal instead fixed that and broke the other end: the Dialog
        was torn out in the same commit rather than dismissed, so Android
        flashed its window background white on the way out.

        Rendering nothing while hidden is both: the shell dismisses with its
        animation, and there is no field to steal focus in between.
      */}
      <View style={[styles.body, { paddingBottom: bottomPad }]}>
        {!visible ? null : (
          <>
            {replyBar}
            <View style={styles.fieldArea}>
              <PrivateTextInput
                ref={fieldRef}
                // Stable style object. A freshly built array here would push a new
                // style to the native field on every scroll event, and on Android that
                // drops an in-progress selection — the same trap the inline composer
                // documents.
                style={styles.field}
                onLayout={e => setViewH(e.nativeEvent.layout.height)}
                onContentSizeChange={e => setContentH(e.nativeEvent.contentSize.height)}
                onScroll={e => setOffsetY(e.nativeEvent.contentOffset.y)}
                value={value}
                onChangeText={onChangeText}
                onSelectionChange={onSelectionChange}
                placeholder={placeholder}
                placeholderTextColor={theme.colors.textSecondary}
                selectionColor={theme.colors.primary}
                multiline
                textAlignVertical="top"
                // No maxLength — see the note at the top of this file.
              />
              {NEEDS_OWN_SCROLLBAR && contentH > viewH && viewH > 0 ? (
                <View pointerEvents="none" style={styles.scrollTrack}>
                  <View
                    style={[
                      styles.scrollThumb,
                      {
                        height: Math.max(24, (viewH * viewH) / contentH),
                        transform: [
                          {
                            translateY:
                              (offsetY / (contentH - viewH)) *
                              (viewH - Math.max(24, (viewH * viewH) / contentH)),
                          },
                        ],
                      },
                    ]}
                  />
                </View>
              ) : null}
            </View>
            {/* Between the field and the rule, so a mention list never lands under
            the keyboard. It caps itself at three rows and scrolls past that. */}
            {mentions ? <View style={styles.mentions}>{mentions}</View> : null}
            <View style={styles.footer}>
              <Text
                style={[
                  styles.counter,
                  { color: isOverLimit ? theme.colors.error : theme.colors.textSecondary },
                ]}
              >
                {showCounter ? counterValue : ""}
              </Text>
              {editing ? (
                <Pressable
                  onPress={() => leave(onSend)}
                  disabled={sendDisabled}
                  hitSlop={8}
                  style={[styles.save, sendDisabled && styles.sendDisabled]}
                  accessibilityRole="button"
                  accessibilityLabel="Save the edit"
                >
                  <Text
                    style={[
                      styles.saveText,
                      {
                        color: sendDisabled ? theme.colors.textSecondary : theme.colors.primary,
                      },
                    ]}
                  >
                    {busy ? "Saving…" : "Save"}
                  </Text>
                </Pressable>
              ) : (
                <Pressable
                  onPress={() => leave(onSend)}
                  disabled={sendDisabled}
                  hitSlop={8}
                  style={[styles.send, sendDisabled && styles.sendDisabled]}
                >
                  <IconSymbol
                    name="arrow.up"
                    size={20}
                    color={sendDisabled ? theme.colors.textSecondary : theme.colors.primary}
                  />
                </Pressable>
              )}
            </View>
          </>
        )}
      </View>
    </AppModal>
  );
}

function createStyles(theme: Theme) {
  return StyleSheet.create({
    body: {
      flex: 1,
    },
    header: {
      flexDirection: "row",
      justifyContent: "space-between",
      alignItems: "center",
      paddingHorizontal: 20,
      paddingTop: 16,
      paddingBottom: 16,
      borderBottomWidth: 1,
      borderBottomColor: "rgba(255, 255, 255, 0.1)",
    },
    headerTitle: {
      fontSize: 18,
      fontWeight: "600",
      color: theme.colors.text,
    },
    minimize: {
      width: 36,
      height: 36,
      borderRadius: 18,
      justifyContent: "center",
      alignItems: "center",
      backgroundColor: theme.colors.surface,
    },
    mentions: {
      paddingHorizontal: 12,
    },
    fieldArea: {
      flex: 1,
    },
    scrollTrack: {
      position: "absolute",
      top: 0,
      bottom: 0,
      right: 4,
      width: 3,
    },
    scrollThumb: {
      width: 3,
      borderRadius: 2,
      backgroundColor: theme.colors.textSecondary,
      opacity: 0.5,
    },
    field: {
      flex: 1,
      // Lets the field SHRINK when the keyboard takes the space. Without it a
      // flex child in a column refuses to go below its content height, which is
      // how the mention list ended up off-screen.
      minHeight: 0,
      fontSize: 16,
      color: theme.colors.text,
      paddingHorizontal: 16,
      paddingTop: 12,
      // Air under the last line once the text is scrolled to its end. Inside the
      // field, not around it: while scrolling, the text runs through this padding to
      // the rule (as in any scrolling field); padding around the field would instead
      // leave a fixed black strip above the footer with the text sliding behind it.
      paddingBottom: 18,
      // iOS applies a larger lineHeight as a paragraph style on a multiline
      // field and lays the first line's ascender outside the content inset —
      // the same reason the inline composer keeps this Android-only.
      ...(Platform.OS === "android" ? { lineHeight: 22 } : {}),
    },
    footer: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "flex-end",
      gap: 12,
      paddingHorizontal: 16,
      paddingVertical: 10,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: theme.colors.border,
    },
    counter: {
      fontSize: 12,
    },
    send: {
      width: 44,
      height: 44,
      borderRadius: 22,
      justifyContent: "center",
      alignItems: "center",
      backgroundColor: theme.colors.surface,
    },
    save: {
      height: 44,
      paddingHorizontal: 20,
      borderRadius: 22,
      justifyContent: "center",
      alignItems: "center",
      backgroundColor: theme.colors.surface,
    },
    saveText: {
      fontSize: 16,
      fontWeight: "600",
    },
    sendDisabled: {
      opacity: 0.5,
    },
  });
}
