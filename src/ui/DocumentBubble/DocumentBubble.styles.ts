import { StyleSheet } from "react-native";

/**
 * The card's width. Fixed, not content-driven: the filename truncates
 * (`numberOfLines={2}`, middle ellipsis), so the card is exactly this wide
 * unless the screen is narrower.
 *
 * Exported because a caption drawn below it has to match — the two are one
 * bubble, and a caption free to size itself would make a document with a note
 * wider than the same document without one. One constant so they cannot drift.
 */
export const DOCUMENT_CARD_WIDTH = 320;

/**
 * The blue a sent document card is drawn in.
 *
 * Exported for the caption joined below it, which has to be the SAME blue. The
 * image caption it was copied from lays a dark scrim over the media so the text
 * can be read on top of a photo; a document card is already a flat colour, so
 * the same scrim just makes the lower half darker and the join reads as a seam
 * between two bubbles.
 */
export const DOCUMENT_CARD_SENT_BG = "#0081FF";

export const styles = StyleSheet.create({
  container: {
    borderRadius: 18,
    overflow: "hidden",
    marginVertical: 4,
    maxWidth: "100%",
    minWidth: DOCUMENT_CARD_WIDTH,
  },
  userContainer: {
    alignSelf: "flex-end",
  },
  otherContainer: {
    alignSelf: "flex-start",
  },
  pressable: {
    flexDirection: "row",
    alignItems: "center",
    paddingTop: 10,
    paddingBottom: 4,
    paddingHorizontal: 12,
    gap: 12,
  },
  footer: {
    flexDirection: "row",
    alignItems: "center",
    alignSelf: "flex-end",
    gap: 4,
    paddingRight: 12,
    marginTop: -14,
    paddingBottom: 12,
  },
  iconContainer: {
    width: 52,
    height: 52,
    borderRadius: 14,
    justifyContent: "center",
    alignItems: "center",
  },
  thumbnailImage: {
    width: 52,
    height: 52,
    borderRadius: 14,
  },
  infoContainer: {
    flex: 1,
    // minWidth:0 lets the flex child shrink below the text's intrinsic width so
    // the filename/size ellipsize instead of overflowing + being clipped by the
    // bubble's overflow:hidden (the "...0.PD" cut-off).
    minWidth: 0,
    justifyContent: "center",
  },
  fileName: {
    fontSize: 13,
    fontWeight: "600",
    marginBottom: 2,
  },
  fileInfo: {
    fontSize: 10,
    fontWeight: "500",
  },
  downloadIcon: {
    paddingLeft: 4,
  },
  loadingContainer: {
    justifyContent: "center",
    alignItems: "center",
  },
  progressText: {
    fontSize: 10,
    fontWeight: "700",
    marginTop: 2,
  },
});
