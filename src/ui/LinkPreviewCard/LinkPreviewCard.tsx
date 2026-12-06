/**
 * LinkPreviewCard — compact Open Graph preview shown under a chat message.
 *
 * Everything on it came inside the message and was checked on arrival
 * (`readLinkPreview`: lengths, the link, the JPEG's own size): the text, already
 * decrypted upstream, and the picture, a small JPEG the SENDER's phone made
 * (`thumb`). This card fetches NOTHING — no page, no image, no
 * proxy: a recipient's device sends no request for a preview. (It used to fetch
 * the og:image URL through the gateway's proxy, which then saw which account
 * drew which URL, a URL the sender chose.) A preview without a thumbnail —
 * including an older message that named an image URL — is a text-only card.
 *
 * Two layouts, chosen by the thumbnail's aspect ratio (its size travels with
 * it, so the layout is right on the first frame): a WIDE landscape picture
 * (article hero) renders as a full-width banner ON TOP; a SQUARE / portrait one
 * (logo, avatar) as a small square thumbnail on the RIGHT next to the text — a
 * wide banner would just crop a logo to a strip.
 */

import React from "react";
import { View, Text, Pressable, StyleSheet, Dimensions } from "react-native";
import { SealedImage } from "@/ui/SealedImage";
import { useTheme } from "@/ui/theme";
import { PrivacyShield } from "@/features/touchReveal";
import { previewSiteLabel, thumbDataUri, type LinkPreview } from "@/shared/linkPreviewShape";

interface LinkPreviewCardProps {
  preview: LinkPreview;
  onPress?: (url: string) => void;
}

// A square / portrait image (ratio ≤ this) renders as a right-side thumbnail;
// anything wider is a top banner. A logo is ~1.0; an article hero is ~1.9.
const THUMBNAIL_MAX_RATIO = 1.35;

// Comfortable fixed width for the THUMBNAIL layout, so a short URL (which would
// otherwise make a narrow bubble) still gives the title/description real room to
// the left of the square image. A definite width drives the
// bubble to grow to it (unlike a minWidth on a stretched card, which just
// overflows). Capped under the bubble's own 90% ceiling.
const THUMB_CARD_WIDTH = Math.min(Dimensions.get("window").width * 0.78, 330);

function LinkPreviewCardInner({ preview, onPress }: LinkPreviewCardProps) {
  const { theme } = useTheme();
  // The message's own bytes (SealedImage shows a data URI as it is, kept in
  // memory only); a preview without a thumbnail has none.
  const imageUri = thumbDataUri(preview);
  const ratio =
    imageUri && preview.thumbWidth && preview.thumbHeight
      ? preview.thumbWidth / preview.thumbHeight
      : null;

  // The label is the link's own host, never the sender's `siteName`: the card names the site
  // the link goes to.
  const siteLabel = previewSiteLabel(preview);

  const textBlock = (
    <View style={styles.textBlock}>
      {siteLabel ? (
        <Text numberOfLines={1} style={[styles.site, { color: theme.colors.textSecondary }]}>
          {siteLabel}
        </Text>
      ) : null}
      <Text numberOfLines={2} style={[styles.title, { color: theme.colors.text }]}>
        {preview.title}
      </Text>
      {preview.description ? (
        <Text numberOfLines={3} style={[styles.desc, { color: theme.colors.textSecondary }]}>
          {preview.description}
        </Text>
      ) : null}
    </View>
  );

  const cardStyle = [
    styles.card,
    { borderColor: theme.colors.border, backgroundColor: theme.colors.backgroundSecondary },
  ];

  // Privacy: blur the WHOLE card (image + title + description — it reveals which
  // link was shared). Two sizing modes must be matched so the blur does not
  // overhang: the banner / text-only layout stretches to the bubble width, the
  // thumbnail layout is a fixed-width card. Radius matches styles.card so the
  // cover is rounded like the card. When the master toggle is off PrivacyShield
  // returns the child untouched, so layout is unchanged.
  const shielded = (node: React.ReactNode, shrink: boolean) => (
    <PrivacyShield
      kind="image"
      coverBorderRadius={12}
      style={shrink ? styles.shieldShrink : styles.shieldStretch}
    >
      {node}
    </PrivacyShield>
  );

  // Square / portrait image → text left, small square thumbnail right.
  if (imageUri && ratio !== null && ratio <= THUMBNAIL_MAX_RATIO) {
    return shielded(
      <Pressable onPress={() => onPress?.(preview.url)} style={[...cardStyle, styles.rowCard]}>
        <View style={styles.rowBody}>{textBlock}</View>
        <SealedImage uri={imageUri} style={styles.thumb} contentFit="cover" transition={0} />
      </Pressable>,
      true,
    );
  }

  // Wide image → banner on top; or no image: text-only.
  return shielded(
    <Pressable onPress={() => onPress?.(preview.url)} style={cardStyle}>
      {imageUri ? (
        <SealedImage uri={imageUri} style={styles.image} contentFit="cover" transition={0} />
      ) : null}
      <View style={styles.body}>{textBlock}</View>
    </Pressable>,
    false,
  );
}

const styles = StyleSheet.create({
  card: {
    marginTop: 6,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
    overflow: "hidden",
    // Banner layout: stretch to the bubble's content width (driven by the text /
    // URL) so a long URL — which widens the bubble — leaves no empty gap to the
    // right, and a short one keeps a compact card. The thumbnail layout below
    // overrides this with a definite width (rowCard).
    alignSelf: "stretch",
  },
  rowCard: {
    flexDirection: "row",
    alignItems: "center",
    // Definite width (overrides the base alignSelf:stretch) so the bubble GROWS to
    // this comfortable size even for a short URL — the text left of the square
    // thumbnail gets real room instead of being squeezed / truncated.
    width: THUMB_CARD_WIDTH,
  },
  image: {
    width: "100%",
    height: 130,
  },
  body: {
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  rowBody: {
    flex: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
    minWidth: 0,
  },
  thumb: {
    width: 64,
    height: 64,
    borderRadius: 8,
    margin: 8,
  },
  // Privacy-shield wrapper sizing, mirroring the two card layouts so the blur
  // matches the card width exactly: stretch = banner / text-only (fills the
  // bubble), shrink = fixed-width thumbnail card.
  shieldStretch: {
    alignSelf: "stretch",
  },
  shieldShrink: {
    alignSelf: "flex-start",
  },
  textBlock: {
    gap: 2,
  },
  site: {
    fontSize: 11,
    fontWeight: "500",
    textTransform: "uppercase",
    letterSpacing: 0.3,
  },
  title: {
    fontSize: 14,
    fontWeight: "600",
  },
  desc: {
    fontSize: 12,
    lineHeight: 16,
  },
});

export const LinkPreviewCard = React.memo(LinkPreviewCardInner);
