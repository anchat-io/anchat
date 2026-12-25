/**
 * GroupProfileScreen Styles
 */

import { StyleSheet } from "react-native";

const Spacing = {
  horizontal: 20,
  vertical: 24,
};

export const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  headerBackdrop: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    height: 110,
    zIndex: 5,
  },
  footerBackdrop: {
    position: "absolute",
    bottom: 0,
    left: 0,
    right: 0,
    height: 100,
    zIndex: 5,
  },
  scrollView: {
    flex: 1,
  },
  scrollContent: {
    // No side padding: the cover hero runs edge to edge; the sections
    // under it take theirs from `body`, the shared tabs their own.
    paddingBottom: 100, // Increased to avoid content being hidden behind tab bar
  },
  // The sections under the hero and under the tabs: the page's edge.
  body: {
    paddingHorizontal: Spacing.horizontal,
  },
  // Over the hero's avatar while a new picture is set (inside its shield).
  heroAvatarUpdating: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "rgba(0, 0, 0, 0.45)",
  },
  loadingContainer: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
  },
  errorContainer: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    paddingHorizontal: 40,
  },
  errorText: {
    fontSize: 16,
  },
  errorTitle: {
    fontSize: 22,
    fontWeight: "700",
    marginTop: 20,
    textAlign: "center",
  },
  errorSubtitle: {
    fontSize: 15,
    marginTop: 10,
    textAlign: "center",
    lineHeight: 22,
  },
  errorBackButton: {
    marginTop: 30,
    paddingVertical: 14,
    paddingHorizontal: 32,
    borderRadius: 25,
  },
  errorBackButtonText: {
    color: "#000000",
    fontSize: 16,
    fontWeight: "600",
  },
  profileImageSection: {
    alignItems: "center",
    marginTop: Spacing.vertical,
    marginBottom: Spacing.vertical,
  },
  avatarLarge: {
    position: "relative",
  },
  groupAvatarImageWrapper: {
    width: 150,
    height: 150,
    borderRadius: 75,
    overflow: "hidden",
  },
  groupAvatarImage: {
    width: "100%",
    height: "100%",
  },
  editAvatarBadge: {
    position: "absolute",
    bottom: -10,
    right: 0,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    paddingVertical: 4,
    paddingHorizontal: 10,
    borderRadius: 14,
    backgroundColor: "rgba(0, 0, 0, 0.7)",
    borderWidth: 1.2,
  },
  editAvatarText: {
    fontSize: 12,
    fontWeight: "600",
  },
  infoSection: {
    marginBottom: Spacing.vertical,
  },
  section: {
    marginBottom: Spacing.vertical,
  },
  sectionTitle: {
    fontSize: 13,
    fontWeight: "600",
    textTransform: "uppercase",
    marginBottom: 12,
    letterSpacing: 0.5,
  },
  sectionHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    marginBottom: 12,
  },
  infoCardGlass: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 16,
    paddingVertical: 14,
    borderRadius: 12,
    borderWidth: 1,
  },
  fallbackGlassBackground: {
    backgroundColor: "rgba(255, 255, 255, 0.08)",
  },
  infoValue: {
    fontSize: 16,
    fontWeight: "500",
    flex: 1,
  },
  nameInput: {
    fontSize: 16,
    fontWeight: "500",
    paddingHorizontal: 16,
    paddingVertical: 14,
    borderRadius: 12,
    borderWidth: 1,
  },
  addButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 14,
    borderWidth: 1.2,
    backgroundColor: "transparent",
  },
  addButtonText: {
    fontSize: 12,
    fontWeight: "700",
  },
  memberItem: {
    marginBottom: 12,
  },
  memberCard: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderRadius: 12,
    borderWidth: 1,
  },
  memberInfo: {
    flexDirection: "row",
    alignItems: "center",
    flex: 1,
    gap: 12,
  },
  memberDetails: {
    flex: 1,
  },
  nameContainer: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  memberName: {
    fontSize: 16,
    fontWeight: "500",
  },
  verifiedBadge: {
    marginLeft: 4,
  },
  statusRow: {
    flexDirection: "row",
    alignItems: "center",
    marginTop: 4,
    gap: 6,
  },
  memberRole: {
    fontSize: 13,
  },
  removeButton: {
    padding: 8,
  },
  leaveButton: {
    paddingVertical: 16,
    paddingHorizontal: 24,
    borderRadius: 12,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1.5,
    backgroundColor: "transparent",
  },
  leaveButtonText: {
    fontSize: 16,
    fontWeight: "700",
  },
  // Avatar Viewer Modal
  avatarViewerContainer: {
    flex: 1,
    backgroundColor: "rgba(0, 0, 0, 0.95)",
    justifyContent: "center",
    alignItems: "center",
  },
  avatarViewerCloseButton: {
    position: "absolute",
    top: 60,
    right: 20,
    zIndex: 10,
  },
  fullAvatarImage: {
    width: "100%",
    height: "100%",
  },
  // Header spacer for layout balance
  headerSpacer: {
    width: 40,
  },
  // Avatar loading state
  avatarLoadingContainer: {
    width: 150,
    height: 150,
    borderRadius: 75,
    justifyContent: "center",
    alignItems: "center",
  },
  // Avatar wrapper with border radius
  avatarWrapper: {
    borderRadius: 20,
    overflow: "hidden",
  },
  // LIVE badge on avatar
  liveBadgeContainer: {
    position: "absolute",
    top: 8,
    right: 8,
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: "rgba(255, 59, 48, 0.9)",
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 12,
    gap: 5,
  },
  liveDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: "#FFFFFF",
  },
  liveDotRed: {
    width: 10,
    height: 10,
    borderRadius: 5,
    backgroundColor: "#FF3B30",
  },
  liveBadgeText: {
    color: "#FFFFFF",
    fontSize: 11,
    fontWeight: "700",
    letterSpacing: 1,
  },
  // Button content row (icon + text)
  buttonContentRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  // Spacer for flex layouts
  flexSpacer: {
    flex: 1,
  },
  // Space host info text
  spaceHostText: {
    color: "#FF3B30",
    fontSize: 13,
    opacity: 0.7,
  },
  // Button variants
  leaveButtonDanger: {
    borderColor: "#FF3B30",
    backgroundColor: "rgba(255, 59, 48, 0.15)",
  },
  leaveButtonDangerStrong: {
    borderColor: "#FF3B30",
    backgroundColor: "rgba(255, 59, 48, 0.35)",
  },
  leaveButtonPrimary: {
    borderColor: "#007AFF",
    backgroundColor: "rgba(0, 122, 255, 0.15)",
  },
  leaveButtonMuted: {
    borderColor: "#10B981",
    backgroundColor: "rgba(16, 185, 129, 0.15)",
  },
  leaveButtonNeutral: {
    backgroundColor: "rgba(128, 128, 128, 0.15)",
  },
  // Text variants
  textDanger: {
    color: "#FF3B30",
  },
  textSuccess: {
    color: "#10B981",
  },
  textBold: {
    fontWeight: "700",
  },

  // ──────────────────────────────────────────────────────────────────────
  // Polished tokens — mirror UserProfileScreen so both screens share one
  // visual language (hero → identity → action row → grouped lists →
  // standalone danger). Anything below is the "v2" set; legacy styles
  // above remain only because referenced by code paths still being
  // migrated incrementally.
  // ──────────────────────────────────────────────────────────────────────
  heroSection: {
    alignItems: "center",
    paddingTop: 24,
    paddingBottom: 12,
    paddingHorizontal: Spacing.horizontal,
  },
  tierBackdrop: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
  },
  avatarRing: {
    width: 140,
    height: 140,
    borderRadius: 70,
    borderWidth: 3,
    padding: 3,
    justifyContent: "center",
    alignItems: "center",
    shadowOffset: { width: 0, height: 0 },
    shadowOpacity: 0.45,
    shadowRadius: 14,
    elevation: 6,
  },
  avatarEditOverlay: {
    position: "absolute",
    bottom: -2,
    right: -2,
    width: 36,
    height: 36,
    borderRadius: 18,
    justifyContent: "center",
    alignItems: "center",
    borderWidth: 2,
  },
  identityBlock: {
    alignItems: "center",
    paddingHorizontal: Spacing.horizontal,
    marginBottom: 8,
  },
  displayName: {
    fontSize: 26,
    fontWeight: "700",
    letterSpacing: -0.3,
    textAlign: "center",
  },
  displayNameInput: {
    fontSize: 26,
    fontWeight: "700",
    letterSpacing: -0.3,
    textAlign: "center",
    minWidth: 200,
    paddingVertical: 4,
    borderBottomWidth: 1,
  },
  // Inside the identity card, under the avatar and the name, left-aligned.
  identityRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexWrap: "wrap",
    marginTop: 2,
  },
  copyRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  identityHandle: {
    fontSize: 14,
    fontWeight: "500",
  },
  // The small membership line, then the pills.
  // Every badge on one centred row that wraps: the signed-membership line and
  // the Owner / Public / Screenshot pills, the same height, the same gap.
  metaRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "center",
    alignItems: "center",
    // 14 from the link, the step the badges keep to the buttons too; 8 between
    // lines of badges, 6 between badges on one line.
    columnGap: 6,
    rowGap: 8,
    marginTop: 14,
  },
  pillRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    columnGap: 6,
    rowGap: 8,
    flexWrap: "wrap",
  },
  // One neutral look for every pill, in sentence case, each with its coloured icon.
  uniformPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 999,
    borderWidth: 1,
  },
  uniformPillText: {
    fontSize: 12,
    fontWeight: "600",
  },
  rolePill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: 1,
  },
  // Close under the handle again: the handle is read, not tapped, so only the
  // link takes a tap and nothing competes for it.
  shareLinkRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    marginTop: 4,
  },
  shareLinkText: {
    fontSize: 13,
    fontWeight: "500",
    flexShrink: 1,
  },
  rolePillText: {
    fontSize: 11,
    fontWeight: "700",
    letterSpacing: 0.6,
  },
  // The description, styled as a person's bio on their card.
  bioInput: {
    fontSize: 14,
    lineHeight: 20,
    fontWeight: "400",
    textAlign: "center",
    minWidth: 240,
    marginTop: 14,
    paddingVertical: 6,
    paddingHorizontal: 10,
    borderRadius: 8,
    borderWidth: 1,
  },
  actionRow: {
    // The hero's buttons, under its identity, as the friend profile's; no side padding of
    // their own (the hero's body holds the edge). Nothing under them (20, 12 and
    // 4 all left a gap); what follows keeps the space the friend profile's tabs keep.
    marginBottom: 0,
  },

  actionCardGlass: {
    flex: 1,
    borderRadius: 14,
    overflow: "hidden",
  },
  actionCard: {
    paddingVertical: 14,
    alignItems: "center",
    gap: 6,
    position: "relative",
  },
  actionCardLabel: {
    fontSize: 12,
    fontWeight: "600",
  },
  // A locked action is shaded over its whole face, its lock in the corner.
  actionCardLockShade: {
    ...StyleSheet.absoluteFill,
    backgroundColor: "rgba(0,0,0,0.45)",
  },
  actionCardLockOverlay: {
    position: "absolute",
    top: 4,
    right: 4,
    width: 18,
    height: 18,
    borderRadius: 9,
    justifyContent: "center",
    alignItems: "center",
  },
  disabledAction: {
    opacity: 0.5,
  },
  // The blocks between the buttons and the tabs (a live Space, the admins' inbox, a membership
  // finding) bring no space under them: each card keeps its own even 12 above, and the tabs
  // their 12 (the same space above and below the invitations card).
  aboveTabsSection: {
    paddingHorizontal: 0,
  },
  tabsTop: {
    // 14, the space the buttons' row keeps above itself (ProfileCoverActions): the same
    // above and below the buttons, and above and below the invitations card.
    height: 14,
  },
  v2Section: {
    // No horizontal padding here — scrollContent already provides
    // Spacing.horizontal, and adding another layer pushed sections inward
    // misaligned with the legacy RoomManagement render. Keep this at 0 so
    // MembersSection / RoomManagement / cards all share the same edge.
    paddingHorizontal: 0,
    marginBottom: 16,
  },
  v2SectionTitle: {
    fontSize: 12,
    fontWeight: "600",
    textTransform: "uppercase",
    letterSpacing: 0.6,
    marginBottom: 8,
    paddingLeft: 4,
    opacity: 0.7,
  },
  groupedListGlass: {
    borderRadius: 14,
    overflow: "hidden",
  },
  groupedList: {
    paddingVertical: 2,
  },
  settingsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  settingsIconTile: {
    width: 30,
    height: 30,
    borderRadius: 8,
    justifyContent: "center",
    alignItems: "center",
  },
  settingsRowText: {
    flex: 1,
    fontSize: 15,
    fontWeight: "500",
  },
  settingsRowSubtext: {
    fontSize: 12,
    marginTop: 2,
  },
  rowDivider: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: "rgba(255, 255, 255, 0.12)",
    marginLeft: 56,
  },
  // Stacked editor (for inline name/description editing inside grouped list).
  inlineEditorRow: {
    paddingHorizontal: 14,
    paddingVertical: 12,
    gap: 8,
  },
  inlineEditorInput: {
    fontSize: 15,
    fontWeight: "500",
    paddingVertical: 4,
  },
  inlineEditorMeta: {
    fontSize: 12,
  },
  // Soft-lock notice card — sits above the hero on management-locked groups.
  softLockCard: {
    // The scroll content already holds Spacing.horizontal: the card takes the
    // same edges as the cards below it (it sat indented twice).
    marginTop: 8,
    marginBottom: 4,
    paddingVertical: 12,
    paddingHorizontal: 14,
    borderRadius: 14,
    borderWidth: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  softLockCta: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 10,
  },
  softLockCtaText: {
    color: "#0a0a0a",
    fontSize: 12,
    fontWeight: "700",
  },
  softLockTitle: {
    fontSize: 13,
    fontWeight: "700",
    marginBottom: 2,
  },
  softLockBody: {
    fontSize: 12,
  },
  // Standalone danger row at the bottom of the screen.
  deleteCard: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    paddingVertical: 14,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: "rgba(255, 59, 48, 0.4)",
    backgroundColor: "rgba(255, 59, 48, 0.08)",
  },
  deleteCardText: {
    color: "#FF3B30",
    fontSize: 15,
    fontWeight: "600",
    letterSpacing: 0.2,
  },
  // The one action that ends the conversation itself: the Vanish button's red.
  dangerCard: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    paddingVertical: 14,
    borderRadius: 14,
    backgroundColor: "rgba(255, 59, 48, 0.25)",
  },
  dangerCardText: {
    color: "#FF3B30",
    fontSize: 15,
    fontWeight: "600",
    letterSpacing: 0.2,
  },
});
