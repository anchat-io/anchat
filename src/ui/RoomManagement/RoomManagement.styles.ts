import { StyleSheet } from "react-native";
import { Theme } from "@/ui/theme";

export const createStyles = (theme: Theme) =>
  StyleSheet.create({
    seeMore: {
      alignSelf: "center",
      paddingVertical: 10,
      paddingHorizontal: 16,
    },
    seeMoreText: {
      fontSize: 14,
      fontWeight: "600",
    },
    container: {
      marginTop: 8,
    },
    header: {
      flexDirection: "row",
      justifyContent: "space-between",
      alignItems: "center",
      paddingBottom: 12,
    },
    sectionTitle: {
      fontSize: 13,
      fontWeight: "600",
      textTransform: "uppercase",
      letterSpacing: 0.5,
    },
    addButton: {
      flexDirection: "row",
      alignItems: "center",
      paddingHorizontal: 10,
      paddingVertical: 4,
      borderRadius: 14,
      gap: 6,
      borderWidth: 1.2,
      borderColor: theme.colors.primary,
      backgroundColor: "transparent",
    },
    addButtonText: {
      color: theme.colors.primary,
      fontSize: 12,
      fontWeight: "700",
    },
    roomsList: {
      marginBottom: 16,
    },
    noMatch: {
      fontSize: 14,
      textAlign: "center",
      paddingVertical: 24,
    },
    roomItem: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      paddingVertical: 10,
      borderBottomWidth: StyleSheet.hairlineWidth,
    },
    roomInfo: {
      flexDirection: "row",
      alignItems: "center",
      flex: 1,
      gap: 10,
    },
    roomEmoji: {
      fontSize: 24,
    },
    roomTextContainer: {
      flex: 1,
    },
    roomName: {
      fontSize: 16,
      fontWeight: "500",
    },
    roomDescription: {
      fontSize: 13,
      marginTop: 2,
    },
    roomActions: {
      flexDirection: "row",
      gap: 8,
    },
    actionButton: {
      padding: 8,
    },
    emptyState: {
      alignItems: "center",
      justifyContent: "center",
      paddingVertical: 40,
      gap: 8,
    },
    emptyText: {
      fontSize: 16,
      fontWeight: "500",
    },
    emptySubtext: {
      fontSize: 14,
      textAlign: "center",
      paddingHorizontal: 40,
    },
    modalOverlay: {
      flex: 1,
      justifyContent: "center",
      alignItems: "center",
    },
    modalBackdrop: {
      ...StyleSheet.absoluteFill,
      backgroundColor: "rgba(0,0,0,0.6)",
    },
    modalContent: {
      width: "90%",
      maxWidth: 400,
      flexGrow: 0,
      zIndex: 10,
    },
    modalContentInner: {
      flexGrow: 1,
      justifyContent: "center",
    },
    modalCard: {
      borderRadius: 30,
      padding: 24,
      overflow: "hidden",
      borderWidth: 1,
      borderColor: "rgba(255, 255, 255, 0.1)",
    },
    stepIndicators: {
      flexDirection: "row",
      justifyContent: "center",
      alignItems: "center",
      gap: 12,
      marginBottom: 16,
    },
    stepDot: {
      width: 8,
      height: 8,
      borderRadius: 4,
    },
    stepNumber: {
      width: 28,
      height: 28,
      borderRadius: 14,
      justifyContent: "center",
      alignItems: "center",
    },
    stepNumberText: {
      fontSize: 14,
      fontWeight: "600",
    },
    modalTitle: {
      fontSize: 20,
      fontWeight: "600",
      marginBottom: 20,
      textAlign: "center",
    },
    inputContainer: {
      marginBottom: 16,
    },
    inputLabel: {
      fontSize: 14,
      fontWeight: "500",
      marginBottom: 8,
    },
    textInput: {
      borderWidth: 1,
      borderRadius: 12,
      paddingHorizontal: 14,
      paddingVertical: 12,
      fontSize: 16,
      backgroundColor: "rgba(255, 255, 255, 0.05)",
    },
    textAreaInput: {
      minHeight: 80,
      textAlignVertical: "top",
    },
    emojiPicker: {
      marginBottom: 16,
    },
    emojiPickerLabel: {
      fontSize: 14,
      fontWeight: "500",
      marginBottom: 8,
    },
    emojiScrollContainer: {
      flexDirection: "row",
      maxHeight: 160,
    },
    emojiScrollView: {
      flex: 1,
    },
    scrollbarTrack: {
      width: 4,
      marginLeft: 8,
      backgroundColor: "rgba(255, 255, 255, 0.1)",
      borderRadius: 2,
    },
    scrollbarThumb: {
      width: 4,
      borderRadius: 2,
      position: "absolute",
      top: 0,
      left: 0,
      right: 0,
    },
    noEmojiText: {
      fontSize: 14,
      textAlign: "center",
      paddingVertical: 20,
      width: "100%",
    },
    emojiGrid: {
      flexDirection: "row",
      flexWrap: "wrap",
      gap: 8,
      paddingBottom: 8,
    },
    emojiOption: {
      width: 40,
      height: 40,
      borderRadius: 8,
      justifyContent: "center",
      alignItems: "center",
      borderWidth: 2,
      borderColor: "transparent",
    },
    emojiOptionSelected: {
      borderWidth: 2,
    },
    emojiText: {
      fontSize: 22,
    },
    modalButtons: {
      flexDirection: "row",
      justifyContent: "flex-end",
      gap: 12,
      marginTop: 8,
    },
    cancelButton: {
      paddingHorizontal: 20,
      paddingVertical: 12,
    },
    cancelButtonText: {
      fontSize: 16,
      fontWeight: "500",
    },
    submitButton: {
      paddingHorizontal: 24,
      paddingVertical: 12,
      borderRadius: 24,
      borderWidth: 1.5,
      borderColor: theme.colors.primary,
      backgroundColor: "transparent",
    },
    submitButtonDisabled: {
      opacity: 0.4,
    },
    submitButtonText: {
      color: theme.colors.primary,
      fontSize: 16,
      fontWeight: "700",
    },
    // ActionSheet styles
    sheetIndicator: {
      backgroundColor: "rgba(255, 255, 255, 0.3)",
      top: 10,
    },
    sheetContainer: {
      backgroundColor: "rgba(28, 28, 30, 0.98)",
      borderTopLeftRadius: 24,
      borderTopRightRadius: 24,
    },
    sheetContainerGlass: {
      backgroundColor: "transparent",
      borderTopLeftRadius: 24,
      borderTopRightRadius: 24,
    },
    sheetGlassView: {
      height: "100%",
      width: "100%",
      borderTopLeftRadius: 24,
      borderTopRightRadius: 24,
      overflow: "hidden",
      backgroundColor: "rgba(28, 28, 30, 0.6)",
    },
    sheetBlurView: {
      height: "100%",
      width: "100%",
      borderTopLeftRadius: 24,
      borderTopRightRadius: 24,
      overflow: "hidden",
    },
    sheetContent: {
      paddingHorizontal: 20,
      paddingTop: 24,
      paddingBottom: 20,
    },
    sheetHeader: {
      flexDirection: "row",
      justifyContent: "space-between",
      alignItems: "center",
      marginBottom: 24,
    },
    sheetHeaderButton: {
      backgroundColor: "rgba(255, 255, 255, 0.1)",
      paddingHorizontal: 16,
      paddingVertical: 10,
      borderRadius: 20,
    },
    sheetHeaderButtonText: {
      color: theme.colors.text,
      fontSize: 15,
      fontWeight: "500",
    },
    sheetHeaderButtonPrimary: {
      backgroundColor: theme.colors.primary,
    },
    sheetHeaderButtonTextPrimary: {
      color: "#000000",
      fontSize: 15,
      fontWeight: "600",
    },
    sheetTitle: {
      color: theme.colors.text,
      fontSize: 18,
      fontWeight: "600",
    },
    inputSection: {
      marginBottom: 16,
    },
    inputSectionLarge: {
      marginBottom: 20,
    },
    readOnlyRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: 12,
      marginBottom: 20,
    },
    readOnlyText: {
      flex: 1,
    },
    readOnlyLabel: {
      fontSize: 16,
      fontWeight: "500",
    },
    readOnlyInfo: {
      fontSize: 13,
      marginTop: 2,
    },
    inputLabelText: {
      color: theme.colors.textSecondary,
      fontSize: 13,
      fontWeight: "500",
      marginBottom: 8,
      textTransform: "uppercase",
    },
    sheetTextInput: {
      backgroundColor: "rgba(255, 255, 255, 0.08)",
      borderRadius: 12,
      padding: 14,
      fontSize: 16,
      color: theme.colors.text,
    },
    sheetTextArea: {
      backgroundColor: "rgba(255, 255, 255, 0.08)",
      borderRadius: 12,
      padding: 14,
      fontSize: 16,
      color: theme.colors.text,
      minHeight: 60,
      textAlignVertical: "top",
    },
    emojiSection: {
      marginBottom: 0,
    },
    emojiSearchBar: {
      flexDirection: "row",
      alignItems: "center",
      backgroundColor: "rgba(255, 255, 255, 0.08)",
      borderRadius: 12,
      paddingHorizontal: 12,
      marginBottom: 10,
    },
    emojiSearchInput: {
      flex: 1,
      paddingVertical: 10,
      paddingHorizontal: 8,
      fontSize: 15,
      color: theme.colors.text,
    },
    emojiGridContainer: {
      backgroundColor: "rgba(255, 255, 255, 0.08)",
      borderRadius: 12,
      padding: 12,
      maxHeight: 380,
    },
    emojiCategoryHeader: {
      color: theme.colors.textSecondary,
      fontSize: 12,
      fontWeight: "600",
      marginTop: 12,
      marginBottom: 6,
      paddingHorizontal: 2,
    },
    emojiGridWrap: {
      flexDirection: "row",
      flexWrap: "wrap",
      gap: 8,
    },
    emojiButton: {
      width: 42,
      height: 42,
      borderRadius: 12,
      justifyContent: "center",
      alignItems: "center",
    },
    emojiButtonSelected: {
      backgroundColor: theme.colors.primary + "30",
      borderWidth: 2,
      borderColor: theme.colors.primary,
    },
    emojiFontSize: {
      fontSize: 22,
    },
    noEmojisContainer: {
      alignItems: "center",
      paddingVertical: 20,
    },
    noEmojisText: {
      color: theme.colors.textSecondary,
      fontSize: 14,
    },
  });
