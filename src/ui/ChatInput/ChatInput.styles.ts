import { Platform, StyleSheet } from "react-native";

export const styles = StyleSheet.create({
  // A plain column. It used to be a positioning context for three absolute
  // children, which left it zero-height with all of them hanging above its
  // origin — see the note above the render in ChatInput.tsx.
  wrapperContainer: {
    width: "100%",
  },
  // Laid out as nothing at all while another bar holds the slot.
  hidden: {
    display: "none",
  },
  // Replaces the mention overlay's `left: 8 / right: 8`.
  mentionRow: {
    marginHorizontal: 8,
  },
  // The draft's link preview: a row of the column above the input row, as the
  // reply bar is.
  draftLinkPreview: {
    marginHorizontal: 12,
    marginBottom: 4,
  },
  // The card's ×, on its top-right corner.
  draftLinkPreviewDismiss: {
    position: "absolute",
    top: 6,
    right: 6,
    width: 24,
    height: 24,
    borderRadius: 12,
    alignItems: "center",
    justifyContent: "center",
  },
  // The input row sits flush in the column now; it no longer paints its own
  // separator or background over whatever it used to float above.
  inputContainerFlush: {
    backgroundColor: "transparent",
    borderTopColor: "transparent",
  },
  // The glass branch's share of the composer row. This is the element IN the
  // row, so the row's `flex: 1` lives here — see the note on inputWrapper.
  inputFieldSlot: {
    flex: 1,
  },
  inputContainer: {
    width: "100%",
    paddingHorizontal: 12,
    paddingTop: 0,
    paddingBottom: 8,
    flexDirection: "row",
    alignItems: "flex-end",
    gap: 8,
  },
  inputBlurWrapper: {
    flex: 1,
    borderRadius: 24,
    overflow: "hidden",
  },
  // NO `flex`. This style is shared by all three field variants, and `flex: 1`
  // means different things depending on who the parent is: WIDTH when the parent
  // is the composer row, HEIGHT when it is one of the wrappers. It carried
  // `flex: 1` and was nested inside a column in BOTH iOS branches — under the
  // GlassView slot on 26, under the BlurView on 18 — where it became a zero
  // basis on the height, contributed nothing, and collapsed the field onto
  // minHeight so it stopped growing with the text. Android escaped it only
  // because there the two styles are merged onto ONE view that is a direct
  // child of the row.
  //
  // The row's `flex: 1` belongs to whatever is directly IN the row —
  // inputFieldSlot for glass, inputBlurWrapper for the other two. Everything
  // below stretches to fill and takes its height from the text.
  inputWrapper: {
    borderRadius: 24,
    paddingHorizontal: 4,
    minHeight: 48,
    // Centres the field while the text is short enough to leave slack inside
    // minHeight. This used to be done by the content slot stretching to fill —
    // which is exactly what stopped the field from growing (see the note above
    // inputContentSlot in ChatInput.tsx).
    justifyContent: "center",
  },
  // Full width, height from the TextInput. Deliberately not `flex: 1`.
  inputContentSlot: {
    width: "100%",
  },
  textInput: {
    fontSize: 16,
    // lineHeight ANDROID-ONLY. On iOS this is a multiline TextInput, and there a
    // lineHeight larger than the font's own is applied as a paragraph style: the
    // first line's ascender is laid out ABOVE the content inset and renders
    // outside the field. Visible as the text poking out over the top edge, and
    // `textAlignVertical` cannot correct it because that property is itself
    // Android-only — so nothing was compensating on the side that needed it.
    //
    // Android keeps the value it has always had, so its line spacing is
    // untouched; iOS falls back to the font's natural line height, which is what
    // its own layout expects.
    ...Platform.select({ android: { lineHeight: 20 }, default: {} }),
    maxHeight: 120,
    paddingTop: 12,
    paddingBottom: 12,
    paddingHorizontal: 12,
    textAlignVertical: "center",
  },
  textInputDisabled: {
    opacity: 0.5,
  },
  inputWrapperIos: {
    backgroundColor: "rgba(255, 255, 255, 0.08)",
  },
  inputWrapperAndroid: {
    backgroundColor: "rgba(40, 40, 40, 0.95)",
  },
  // Sits in the input's bottom-right corner, out of the text's way. Absolute so
  // appearing near the limit cannot reflow the composer under the user's cursor.
  // Reserves the top-right corner of the field for the expand button.
  textInputWithExpand: {
    paddingRight: 34,
  },
  // Absolutely positioned but INSIDE its parent's bounds, which is the part
  // that matters: the composer's absolute pieces used to sit outside their
  // parent and Android routed their touches to the chat behind.
  expandButton: {
    position: "absolute",
    right: 4,
    top: 2,
    width: 28,
    height: 28,
    borderRadius: 14,
    justifyContent: "center",
    alignItems: "center",
  },
  charCounter: {
    position: "absolute",
    right: 10,
    bottom: 2,
  },
  recordingInputContainer: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 12,
    paddingVertical: 4,
  },
  recordingInputText: {
    fontSize: 16,
    fontWeight: "500",
  },
  recordingDurationText: {
    fontSize: 13,
    fontWeight: "600",
    includeFontPadding: false,
  },
  glassSendButton: {
    width: 48,
    height: 48,
    borderRadius: 24,
    justifyContent: "center",
    alignItems: "center",
    marginBottom: 0,
    overflow: "hidden",
  },
  sendButtonContent: {
    width: "100%",
    height: "100%",
    justifyContent: "center",
    alignItems: "center",
  },
  micButtonContainer: {
    width: 48,
    height: 48,
    borderRadius: 24,
    justifyContent: "center",
    alignItems: "center",
    position: "relative",
    marginBottom: 0,
  },
  glassMicButton: {
    width: 48,
    height: 48,
    borderRadius: 24,
    justifyContent: "center",
    alignItems: "center",
    zIndex: 1,
    overflow: "hidden",
  },
  micPulse: {
    position: "absolute",
    width: 48,
    height: 48,
    borderRadius: 24,
    opacity: 0.3,
  },
  recordingIndicator: {
    position: "absolute",
    top: -24,
    left: 0,
    right: 0,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
  },
  recordingDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  recordingText: {
    fontSize: 12,
    fontWeight: "600",
  },
});
