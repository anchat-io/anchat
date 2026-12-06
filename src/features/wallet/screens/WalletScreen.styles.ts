/**
 * WalletScreen Styles
 */

import { StyleSheet, Dimensions } from "react-native";
import type { Theme } from "@/ui/theme";

const { width: screenWidth } = Dimensions.get("window");

/** The Send / Receive buttons, one size wherever the pair appears. */
export const ACTION_BUTTON_HEIGHT = 48;
export const ACTION_ICON_SIZE = 18;

export const createStyles = (theme: Theme) =>
  StyleSheet.create({
    container: {
      flex: 1,
      backgroundColor: theme.colors.background,
    },
    scrollView: {
      flex: 1,
    },
    scrollContent: {
      paddingTop: 100,
    },
    fixedTop: {
      // paddingTop set dynamically: insets.top + 56 (header height)
    },
    balanceSection: {
      paddingHorizontal: theme.spacing.md,
    },
    tabContentScroll: {
      flex: 1,
    },
    tabContentContainer: {
      paddingHorizontal: theme.spacing.md,
      paddingTop: 12,
      paddingBottom: 140,
    },
    section: {
      paddingHorizontal: theme.spacing.md,
      paddingTop: 36,
    },
    sectionTitle: {
      fontSize: theme.typography.fontSize.xs,
      fontWeight: "800" as const,
      letterSpacing: 1.5,
      marginBottom: 16,
      textTransform: "uppercase" as const,
      opacity: 0.6,
      paddingLeft: 4,
      color: theme.colors.textSecondary,
    },

    // Balance Card
    balanceCard: {
      backgroundColor: "rgba(255, 255, 255, 0.06)",
      borderRadius: 24,
      borderWidth: 1,
      borderColor: "rgba(255, 255, 255, 0.08)",
      padding: 28,
      alignItems: "center" as const,
      overflow: "hidden" as const,
      position: "relative" as const,
    },
    balanceText: {
      fontSize: 40,
      fontWeight: "700" as const,
      color: theme.colors.text,
      letterSpacing: -1,
      fontVariant: ["tabular-nums"],
    },
    // The cents of the total, at 60 % of the whole part's colour weight.
    balanceCents: {
      fontSize: 24,
      fontWeight: "600" as const,
      color: theme.colors.textSecondary,
      letterSpacing: -0.5,
    },
    // The first read in flight: the figure's own height, so the card does not
    // change size when the number lands.
    balanceSkeleton: {
      height: 48,
      alignItems: "center" as const,
      justifyContent: "center" as const,
    },
    // No row carries a value: "—" and its reason, never $0.00.
    balanceUnknown: {
      alignItems: "center" as const,
    },
    balanceUnknownLabel: {
      fontSize: 13,
      color: theme.colors.textSecondary,
      marginTop: 2,
    },
    totalChangeChip: {
      marginTop: 8,
      paddingHorizontal: 10,
      paddingVertical: 4,
      borderRadius: 999,
    },
    totalChangeText: {
      fontSize: 13,
      fontWeight: "600" as const,
      fontVariant: ["tabular-nums"],
    },
    balanceSymbol: {
      fontSize: 18,
      fontWeight: "500" as const,
      color: theme.colors.textSecondary,
      marginTop: 4,
    },
    chainSelector: {
      flexDirection: "row" as const,
      justifyContent: "center" as const,
      paddingHorizontal: theme.spacing.md,
      marginBottom: 12,
      gap: 6,
    },
    chainTab: {
      flex: 1,
      paddingVertical: 10,
      borderRadius: 12,
      alignItems: "center" as const,
      backgroundColor: "rgba(255, 255, 255, 0.06)",
      borderWidth: 1,
      borderColor: "rgba(255, 255, 255, 0.08)",
    },
    chainTabActive: {
      backgroundColor: theme.colors.primary,
      borderColor: theme.colors.primary,
    },
    chainTabText: {
      fontSize: 13,
      fontWeight: "700" as const,
      color: theme.colors.textSecondary,
    },
    chainTabTextActive: {
      color: "#000",
    },
    addressRow: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 8,
      marginTop: 4,
      paddingVertical: 6,
      paddingHorizontal: 14,
      backgroundColor: "rgba(255, 255, 255, 0.06)",
      borderRadius: 20,
    },
    addressText: {
      fontSize: 13,
      fontWeight: "500" as const,
      color: theme.colors.textSecondary,
      fontFamily: "monospace",
    },
    actionButtons: {
      flexDirection: "row" as const,
      gap: 12,
      marginTop: 24,
      width: "100%" as const,
    },
    // One size for every Send / Receive pair (wallet, chain, token): a fixed height
    // and a 1px border on BOTH, so the bordered Receive was never 2px taller.
    actionButton: {
      flex: 1,
      height: ACTION_BUTTON_HEIGHT,
      borderWidth: 1,
      borderRadius: 14,
      alignItems: "center" as const,
      justifyContent: "center" as const,
      flexDirection: "row" as const,
      gap: 8,
    },
    // Two actions, one weight: the same structure, a tinted fill and a hairline,
    // Send in primary, Receive in neutral. Neither outweighs the other.
    sendButton: {
      backgroundColor: `${theme.colors.primary}2E`,
      borderColor: `${theme.colors.primary}73`,
    },
    receiveButton: {
      backgroundColor: "rgba(255,255,255,0.08)",
      borderColor: theme.colors.border,
    },
    actionButtonText: {
      fontSize: 15,
      fontWeight: "600" as const,
    },
    sendButtonText: {
      color: theme.colors.primary,
    },
    receiveButtonText: {
      color: theme.colors.text,
    },

    // Token rows
    tokenRow: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      paddingVertical: 12,
      paddingHorizontal: 4,
      gap: 12,
    },
    tokenIcon: {
      width: 36,
      height: 36,
      borderRadius: 18,
      backgroundColor: "rgba(255, 255, 255, 0.06)",
    },
    tokenIconPlaceholder: {
      alignItems: "center" as const,
      justifyContent: "center" as const,
      backgroundColor: "rgba(255, 255, 255, 0.1)",
    },
    tokenIconText: {
      fontSize: 14,
      fontWeight: "700" as const,
      color: theme.colors.textSecondary,
    },
    tokenInfo: {
      flex: 1,
    },
    tokenName: {
      fontSize: 15,
      fontWeight: "600" as const,
      color: theme.colors.text,
    },
    tokenSymbol: {
      fontSize: 12,
      fontWeight: "500" as const,
      color: theme.colors.textSecondary,
      marginTop: 1,
    },
    tokenBalanceCol: {
      alignItems: "flex-end" as const,
    },
    tokenBalance: {
      fontSize: 15,
      fontWeight: "600" as const,
      color: theme.colors.text,
      textAlign: "right" as const,
    },
    tokenUsdValue: {
      fontSize: 12,
      fontWeight: "500" as const,
      color: theme.colors.textSecondary,
      textAlign: "right" as const,
      marginTop: 1,
    },

    // ─── Flat token list (home) ───
    tokenListRow: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      paddingVertical: 14,
      paddingHorizontal: 4,
      gap: 14,
    },
    tokenListIconWrap: {
      width: 48,
      height: 48,
      position: "relative" as const,
    },
    tokenListIcon: {
      width: 48,
      height: 48,
      borderRadius: 24,
      backgroundColor: "rgba(255, 255, 255, 0.06)",
    },
    tokenListIconPlaceholder: {
      width: 48,
      height: 48,
      borderRadius: 24,
      backgroundColor: "rgba(255, 255, 255, 0.1)",
      alignItems: "center" as const,
      justifyContent: "center" as const,
    },
    tokenListIconPlaceholderText: {
      fontSize: 18,
      fontWeight: "700" as const,
      color: "rgba(255,255,255,0.85)",
    },
    chainBadge: {
      position: "absolute" as const,
      right: -2,
      bottom: -2,
      width: 20,
      height: 20,
      borderRadius: 10,
      backgroundColor: "#000",
      borderWidth: 2,
      borderColor: "#000",
    },
    chainBadgeImage: {
      width: 16,
      height: 16,
      borderRadius: 8,
    },
    tokenListName: {
      fontSize: 16,
      fontWeight: "600" as const,
      color: theme.colors.text,
    },
    tokenListSub: {
      fontSize: 13,
      color: theme.colors.textSecondary,
      marginTop: 2,
    },
    tokenListValueCol: {
      alignItems: "flex-end" as const,
    },
    tokenListValue: {
      fontSize: 16,
      fontWeight: "600" as const,
      color: theme.colors.text,
      fontVariant: ["tabular-nums"],
    },
    tokenListChangeRow: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 4,
      marginTop: 3,
      paddingHorizontal: 6,
      paddingVertical: 1,
      borderRadius: 6,
    },

    // ─── Balance card background (the two gradient glows) ───
    balanceBackdrop: {
      ...StyleSheet.absoluteFill,
      borderRadius: 24,
      overflow: "hidden" as const,
    },

    // ─── Chain Portfolio (home list) ───
    chainCard: {
      marginTop: 14,
      backgroundColor: "rgba(255, 255, 255, 0.08)",
      borderRadius: 18,
      paddingHorizontal: 4,
      paddingVertical: 2,
      overflow: "hidden" as const,
      borderWidth: 1,
      borderColor: "rgba(255, 255, 255, 0.08)",
    },
    chainCardHeader: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      paddingVertical: 16,
      paddingHorizontal: 14,
      gap: 12,
    },
    chainCardHeaderPressed: {
      backgroundColor: "rgba(255, 255, 255, 0.06)",
    },
    chainIcon: {
      width: 40,
      height: 40,
      borderRadius: 20,
      backgroundColor: "rgba(255, 255, 255, 0.08)",
    },
    chainInfo: {
      flex: 1,
    },
    chainName: {
      fontSize: 16,
      fontWeight: "700" as const,
      color: theme.colors.text,
    },
    chainMeta: {
      fontSize: 12,
      color: theme.colors.textSecondary,
      opacity: 0.7,
      marginTop: 2,
    },
    chainValue: {
      alignItems: "flex-end" as const,
      gap: 2,
    },
    chainValuePrimary: {
      fontSize: 15,
      fontWeight: "700" as const,
      color: theme.colors.text,
    },
    chainValueSecondary: {
      fontSize: 12,
      color: theme.colors.textSecondary,
      opacity: 0.7,
    },
    chainChevron: {
      marginLeft: 4,
      opacity: 0.5,
    },
    chainCardBody: {
      paddingHorizontal: 4,
      paddingBottom: 4,
    },
    subTokenRow: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      paddingVertical: 10,
      paddingLeft: 52, // indent to align with chainInfo column
      paddingRight: 12,
      gap: 10,
    },
    subTokenIcon: {
      width: 28,
      height: 28,
      borderRadius: 14,
      backgroundColor: "rgba(255, 255, 255, 0.06)",
    },
    subTokenIconText: {
      fontSize: 11,
      fontWeight: "700" as const,
      color: theme.colors.textSecondary,
    },
    subTokenName: {
      fontSize: 14,
      fontWeight: "600" as const,
      color: theme.colors.text,
    },
    subTokenMeta: {
      fontSize: 11,
      color: theme.colors.textSecondary,
      opacity: 0.7,
      marginTop: 1,
    },
    subTokenSeparator: {
      height: 1,
      backgroundColor: "rgba(255, 255, 255, 0.06)",
      marginLeft: 90,
    },

    // Wallet tabs
    walletTabsContainer: {
      flexDirection: "row" as const,
      paddingHorizontal: theme.spacing.md,
      paddingTop: 20,
      gap: 4,
    },
    walletTab: {
      flex: 1,
      paddingVertical: 10,
      alignItems: "center" as const,
      borderBottomWidth: 2,
      borderBottomColor: "transparent",
    },
    walletTabActive: {
      borderBottomColor: theme.colors.primary,
    },
    walletTabText: {
      fontSize: 13,
      fontWeight: "600" as const,
      color: theme.colors.textSecondary,
      opacity: 0.6,
    },
    walletTabTextActive: {
      color: theme.colors.text,
      opacity: 1,
    },

    // Friend search
    fixedSearchBar: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 8,
      backgroundColor: "rgba(255, 255, 255, 0.06)",
      borderRadius: 12,
      paddingHorizontal: 14,
      paddingVertical: 10,
      marginHorizontal: theme.spacing.md,
      marginTop: 8,
    },
    friendSearchContainer: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 8,
      backgroundColor: "rgba(255, 255, 255, 0.06)",
      borderRadius: 12,
      paddingHorizontal: 14,
      paddingVertical: 10,
      marginBottom: 12,
    },
    friendSearchInput: {
      flex: 1,
      fontSize: 14,
      color: "#FFFFFF",
      padding: 0,
    },

    // QR code
    qrContainer: {
      alignItems: "center" as const,
      marginTop: 24,
      marginBottom: 32,
    },
    qrBackground: {
      backgroundColor: "#FFFFFF",
      padding: 20,
      borderRadius: 16,
    },

    // Step back button
    stepBackButton: {
      width: 28,
      height: 28,
      borderRadius: 14,
      backgroundColor: "rgba(255, 255, 255, 0.1)",
      justifyContent: "center" as const,
      alignItems: "center" as const,
    },

    // Token picker row (SendSheet step 2)

    // Stacked destination cards (Send to Friend / Send to Address): icon on top,
    // label + description beneath, so each reads as a target rather than a list row.
    targetCard: {
      alignItems: "center" as const,
      paddingVertical: 34,
      paddingHorizontal: 16,
      borderRadius: 16,
      backgroundColor: "rgba(255, 255, 255, 0.06)",
      borderWidth: 1,
      borderColor: "rgba(255, 255, 255, 0.08)",
      gap: 12,
    },
    targetCardIcon: {
      width: 60,
      height: 60,
      borderRadius: 30,
      alignItems: "center" as const,
      justifyContent: "center" as const,
    },
    targetCardTitle: {
      fontSize: 18,
      fontWeight: "700" as const,
      color: theme.colors.text,
      textAlign: "center" as const,
    },
    targetCardSub: {
      fontSize: 14,
      color: theme.colors.textSecondary,
      textAlign: "center" as const,
      marginTop: -4,
    },
    // "or" divider between the two destination cards.
    targetOrRow: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 12,
      paddingVertical: 4,
    },
    targetOrLine: {
      flex: 1,
      height: StyleSheet.hairlineWidth,
      backgroundColor: "rgba(255, 255, 255, 0.15)",
    },
    targetOrText: {
      fontSize: 13,
      fontWeight: "600" as const,
      color: theme.colors.textSecondary,
      textTransform: "uppercase" as const,
      letterSpacing: 1,
    },

    // Address entry (send to a pasted address)
    addressError: {
      fontSize: 12,
      fontWeight: "500" as const,
      color: "#ef4444",
      textAlign: "center" as const,
      marginTop: 10,
    },
    addressInput: {
      // Fixed height, NOT minHeight: a long address used to grow the field and
      // shove the Paste button and error line down the screen. It now scrolls
      // inside itself instead.
      height: 88,
      lineHeight: 22,
      paddingTop: 14,
      paddingBottom: 14,
    },
    // Same treatment as the Max button in the amount field, so the two inline
    // helpers read as the same kind of control.
    pasteButton: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      alignSelf: "center" as const,
      gap: 6,
      paddingHorizontal: 14,
      paddingVertical: 10,
      borderRadius: 10,
      marginTop: 20,
      backgroundColor: "rgba(59, 130, 246, 0.2)",
    },
    pasteButtonText: {
      fontSize: 13,
      fontWeight: "600" as const,
      color: "#3B82F6",
    },

    // Max button
    // Height comes from the row stretching it to match the amount input, so the
    // label is centred rather than positioned by vertical padding.
    maxButton: {
      paddingHorizontal: 14,
      justifyContent: "center" as const,
      alignItems: "center" as const,
      borderRadius: 10,
      backgroundColor: "rgba(59, 130, 246, 0.2)",
    },
    maxButtonText: {
      fontSize: 13,
      fontWeight: "600" as const,
      color: "#3B82F6",
    },

    // Confirm summary row
    confirmSummaryRow: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 10,
      paddingVertical: 10,
      paddingHorizontal: 14,
      backgroundColor: "rgba(255, 255, 255, 0.06)",
      borderRadius: 12,
    },

    // Confirm cost: one card, a hairline between its lines; the label keeps
    // its width and a long value wraps on the right.
    costCard: {
      backgroundColor: "rgba(255, 255, 255, 0.06)",
      borderRadius: 12,
      paddingHorizontal: 14,
    },
    costRow: {
      flexDirection: "row" as const,
      alignItems: "flex-start" as const,
      gap: 16,
      paddingVertical: 12,
    },
    costRowDivided: {
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: "rgba(255, 255, 255, 0.1)",
    },
    costLabel: {
      fontSize: 13,
      fontWeight: "500" as const,
      color: "rgba(255, 255, 255, 0.5)",
      flexShrink: 0,
      paddingTop: 2,
    },
    costValues: {
      flex: 1,
      alignItems: "flex-end" as const,
      gap: 2,
    },
    costValue: {
      fontSize: 16,
      fontWeight: "600" as const,
      color: "#FFFFFF",
      textAlign: "right" as const,
    },

    // Friend rows
    friendRow: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      paddingVertical: 12,
      paddingHorizontal: 4,
      gap: 12,
    },
    friendInfo: {
      flex: 1,
    },
    friendName: {
      fontSize: 16,
      fontWeight: "600" as const,
      color: theme.colors.text,
    },
    friendAddress: {
      fontSize: 12,
      fontWeight: "500" as const,
      color: theme.colors.textSecondary,
      fontFamily: "monospace",
      marginTop: 2,
    },
    friendSendButton: {
      width: 40,
      height: 40,
      borderRadius: 20,
      backgroundColor: "rgba(59, 130, 246, 0.15)",
      alignItems: "center" as const,
      justifyContent: "center" as const,
    },
    separator: {
      height: 1,
      backgroundColor: "rgba(255, 255, 255, 0.18)",
      marginLeft: 52,
    },
    emptyContainer: {
      paddingVertical: 40,
      alignItems: "center" as const,
    },
    emptyText: {
      fontSize: 14,
      color: theme.colors.textSecondary,
      opacity: 0.6,
    },

    // Load more (Activity pagination)
    loadMoreButton: {
      alignItems: "center" as const,
      paddingVertical: 14,
      marginTop: 8,
      backgroundColor: "rgba(255,255,255,0.05)",
      borderRadius: 12,
    },
    loadMoreText: {
      fontSize: 14,
      fontWeight: "600" as const,
      color: "rgba(255,255,255,0.8)",
    },

    // NFT grid
    nftGrid: {
      flexDirection: "row" as const,
      flexWrap: "wrap" as const,
      gap: 12,
      paddingHorizontal: 4,
      paddingTop: 8,
    },
    nftCard: {
      width: "47%" as const,
      backgroundColor: "rgba(255,255,255,0.05)",
      borderRadius: 14,
      padding: 10,
      gap: 8,
    },
    nftImage: {
      width: "100%" as const,
      aspectRatio: 1,
      borderRadius: 10,
      backgroundColor: "rgba(255,255,255,0.06)",
    },
    nftImagePlaceholder: {
      alignItems: "center" as const,
      justifyContent: "center" as const,
    },
    nftName: {
      fontSize: 14,
      fontWeight: "600" as const,
      color: theme.colors.text,
    },
    nftCollection: {
      fontSize: 12,
      color: theme.colors.textSecondary,
      opacity: 0.7,
    },

    // Shadow backdrops
    headerBackdropIos: {
      position: "absolute" as const,
      top: 0,
      left: 0,
      right: 0,
      height: 110,
      zIndex: 5,
    },
    headerBackdropAndroid: {
      position: "absolute" as const,
      top: 0,
      left: 0,
      right: 0,
      height: 110,
      zIndex: 5,
    },
    footerBackdropIos: {
      position: "absolute" as const,
      bottom: 0,
      left: 0,
      right: 0,
      height: 100,
      zIndex: 5,
    },
    footerBackdropAndroid: {
      position: "absolute" as const,
      bottom: 0,
      left: 0,
      right: 0,
      height: 100,
      zIndex: 5,
    },

    // Full-screen sheet shell. Every wallet sheet presents through
    // AppModal — the app's standard full-screen modal, the same presentation
    // Create Group uses — instead of the old in-tree centered card. That buys, for
    // free, the three things the card shell never had: Android hardware-back
    // closes the sheet instead of navigating the whole route away, keyboard
    // avoidance, and an unbounded scrolling body (only SendSheet had a height cap;
    // the others could overflow with no way to scroll).
    //
    // AppModal's root already applies paddingBottom: insets.bottom, so the footer
    // below carries only its own padding — do not add the inset again.
    modalHeader: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      justifyContent: "space-between" as const,
      paddingHorizontal: 16,
      paddingVertical: 14,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: theme.colors.border,
    },
    // Header chrome copied verbatim from the Create Group modal so every
    // full-screen sheet reads the same: TEXT actions (not icons), a centered
    // title, and equal 60pt side slots that keep it centered whether or not a
    // Back action is present.
    modalHeaderCancel: {
      paddingVertical: 4,
      paddingRight: 8,
      minWidth: 60,
    },
    modalHeaderCancelText: {
      fontSize: 16,
      color: theme.colors.primary,
      fontWeight: "500" as const,
    },
    modalHeaderTitle: {
      fontSize: 17,
      fontWeight: "600" as const,
      color: theme.colors.text,
    },
    modalHeaderSpacer: {
      width: 60,
    },
    modalHeaderRightBtn: {
      paddingVertical: 4,
      paddingLeft: 8,
      minWidth: 60,
      alignItems: "flex-end" as const,
    },
    modalScroll: {
      flex: 1,
    },
    modalBody: {
      paddingHorizontal: 20,
      paddingTop: 16,
      paddingBottom: 24,
    },
    modalFooter: {
      paddingHorizontal: 20,
      paddingTop: 12,
      paddingBottom: 12,
      backgroundColor: theme.colors.background,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: theme.colors.border,
    },

    // Sheet internals. The overlay/backdrop/card/scroll-content shell that used
    // to live here is gone — every wallet sheet presents through AppModal now, so the styles below are only the in-sheet content chrome.
    sheetCloseButton: {
      width: 28,
      height: 28,
      borderRadius: 14,
      backgroundColor: "rgba(255, 255, 255, 0.1)",
      justifyContent: "center" as const,
      alignItems: "center" as const,
    },
    sheetInput: {
      backgroundColor: "rgba(255, 255, 255, 0.08)",
      borderRadius: 12,
      paddingHorizontal: 16,
      paddingVertical: 14,
      fontSize: 16,
      color: "#FFFFFF",
    },
    sheetLabel: {
      fontSize: 13,
      fontWeight: "600" as const,
      color: "rgba(255, 255, 255, 0.5)",
      marginBottom: 8,
      marginTop: 16,
    },
    // Detail-screen section headers (Chain/Token detail pages)
    detailSectionTitle: {
      fontSize: 12,
      fontWeight: "700" as const,
      color: "rgba(255,255,255,0.55)",
      marginBottom: 10,
      letterSpacing: 0.8,
      textTransform: "uppercase" as const,
    },
    detailSectionTitleRow: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      justifyContent: "space-between" as const,
      marginBottom: 12,
    },
    detailSectionCountBadge: {
      fontSize: 12,
      fontWeight: "600" as const,
      color: "rgba(255,255,255,0.55)",
      backgroundColor: "rgba(255,255,255,0.06)",
      paddingHorizontal: 8,
      paddingVertical: 3,
      borderRadius: 8,
      overflow: "hidden" as const,
    },
    // NFT collection header (within a chain's NFTs section)
    nftCollectionHeader: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 8,
      marginBottom: 10,
      marginTop: 4,
    },
    nftCollectionTitle: {
      fontSize: 15,
      fontWeight: "700" as const,
      color: "rgba(255,255,255,0.92)",
    },
    nftCollectionCount: {
      fontSize: 11,
      fontWeight: "700" as const,
      color: "rgba(255,255,255,0.55)",
      backgroundColor: "rgba(255,255,255,0.08)",
      paddingHorizontal: 7,
      paddingVertical: 2,
      borderRadius: 7,
      overflow: "hidden" as const,
    },
    // Horizontal NFT carousel
    nftCarousel: {
      marginHorizontal: -20, // bleed into page padding for edge-to-edge feel
    },
    nftCarouselContent: {
      paddingHorizontal: 20,
      gap: 12,
    },
    nftCarouselCard: {
      width: 140,
      backgroundColor: "rgba(255,255,255,0.05)",
      borderRadius: 14,
      padding: 8,
      gap: 8,
    },
    nftSendingBadge: {
      position: "absolute" as const,
      top: 14,
      left: 14,
      backgroundColor: "rgba(0,0,0,0.72)",
      borderRadius: 8,
      paddingHorizontal: 8,
      paddingVertical: 3,
    },
    nftSendingBadgeText: {
      fontSize: 11,
      fontWeight: "600" as const,
      color: theme.colors.text,
    },
    sheetActions: {
      flexDirection: "row" as const,
      justifyContent: "flex-end" as const,
      gap: 12,
      paddingHorizontal: 20,
      paddingBottom: 18,
    },
    // (The secondary Back button that used to sit beside the primary CTA is gone —
    // the header owns Back now, so the footer is a single full-width action like
    // the Create Group modal. Its styles went with it.)
    // Primary CTA, matching the Create Group footer button: full-width, centered
    // label, generous tap target. The colour is the theme accent (cyan) rather
    // than the hardcoded iOS blue it used to be, and the disabled state is a plain
    // opacity knock-down so it no longer needs a second hardcoded colour.
    sheetPrimaryBtn: {
      paddingHorizontal: 24,
      paddingVertical: 16,
      borderRadius: 12,
      alignItems: "center" as const,
      justifyContent: "center" as const,
      backgroundColor: theme.colors.primary,
    },
    sheetPrimaryBtnDisabled: {
      opacity: 0.5,
    },
    sheetPrimaryText: {
      fontSize: 16,
      fontWeight: "600" as const,
      color: "#000000",
    },
    sheetPrimaryTextDisabled: {
      color: "rgba(0, 0, 0, 0.5)",
    },

    // Multi-select checkbox in the friend picker (share-to-friend).
    friendCheckbox: {
      width: 22,
      height: 22,
      borderRadius: 11,
      borderWidth: 1.5,
      borderColor: "rgba(255, 255, 255, 0.3)",
      alignItems: "center" as const,
      justifyContent: "center" as const,
    },
    friendCheckboxOn: {
      backgroundColor: theme.colors.primary,
      borderColor: theme.colors.primary,
    },

    // Receive specific
    receiveAddress: {
      fontSize: 16,
      fontWeight: "500" as const,
      color: "#FFFFFF",
      fontFamily: "monospace",
      textAlign: "center" as const,
      lineHeight: 24,
      paddingVertical: 18,
      paddingHorizontal: 16,
      marginTop: 8,
      backgroundColor: "rgba(255, 255, 255, 0.06)",
      borderRadius: 12,
    },
    receiveNetworkNote: {
      fontSize: 13,
      fontWeight: "500" as const,
      color: "rgba(255, 255, 255, 0.6)",
      textAlign: "center" as const,
      lineHeight: 18,
      marginTop: 10,
      paddingHorizontal: 8,
    },
    receiveButtonsRow: {
      flexDirection: "row" as const,
      gap: 12,
      marginTop: 24,
    },
    receiveActionBtn: {
      flex: 1,
      paddingVertical: 12,
      borderRadius: 10,
      alignItems: "center" as const,
      justifyContent: "center" as const,
      flexDirection: "row" as const,
      gap: 6,
      backgroundColor: "rgba(255, 255, 255, 0.1)",
    },
    receiveActionText: {
      fontSize: 14,
      fontWeight: "600" as const,
      color: "rgba(255, 255, 255, 0.8)",
    },

    // Send specific
    sendToRow: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 10,
      paddingVertical: 12,
      paddingHorizontal: 14,
      backgroundColor: "rgba(255, 255, 255, 0.06)",
      borderRadius: 12,
    },
    sendToName: {
      fontSize: 16,
      fontWeight: "600" as const,
      color: "#FFFFFF",
    },
    sendToAddress: {
      fontSize: 12,
      fontWeight: "500" as const,
      color: "rgba(255, 255, 255, 0.5)",
      fontFamily: "monospace",
    },
    sendBalanceHint: {
      fontSize: 12,
      fontWeight: "500" as const,
      color: "rgba(255, 255, 255, 0.4)",
      marginTop: 6,
    },
    sendMessageInput: {
      backgroundColor: "rgba(255, 255, 255, 0.08)",
      borderRadius: 12,
      paddingHorizontal: 16,
      paddingVertical: 12,
      fontSize: 14,
      color: "#FFFFFF",
    },
  });
