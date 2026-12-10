/**
 * NFTDetailScreen (full-page route body)
 *
 * Renders at /wallet/nft — large image, metadata, attributes, copy links,
 * explorer, Send NFT CTA.
 */

import { beginAppExcursion } from "@/infrastructure/lifecycle/appExcursion";
import React, { useCallback } from "react";
import { View, Text, Pressable, Image, ScrollView, Linking, Platform } from "react-native";
import { LinearGradient } from "expo-linear-gradient";
import * as Haptics from "expo-haptics";
import * as Clipboard from "expo-clipboard";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import { InnerGlassHeader } from "@/ui";
import { useAlert } from "@/contexts/AlertContext";
import type { SelectedNft } from "../state/walletSelectionStore";
import { PrivacyShield } from "@/features/touchReveal";

function truncateMiddle(s: string, head = 6, tail = 4): string {
  if (!s) return "—";
  if (s.length <= head + tail + 3) return s;
  return `${s.slice(0, head)}…${s.slice(-tail)}`;
}

// ── Details card styles (matches Token detail's About card) ──
const detailsCardStyle = {
  backgroundColor: "rgba(255,255,255,0.04)",
  borderRadius: 14,
  paddingHorizontal: 14,
  overflow: "hidden" as const,
};
const detailsRowStyle = {
  flexDirection: "row" as const,
  alignItems: "center" as const,
  justifyContent: "space-between" as const,
  paddingVertical: 14,
  gap: 12,
};
const detailsLabelStyle = {
  fontSize: 14,
  color: "rgba(255,255,255,0.55)",
};
const detailsValueStyle = {
  fontSize: 14,
  color: "#fff",
  fontWeight: "600" as const,
};
const detailsDividerStyle = {
  height: 1,
  backgroundColor: "rgba(255,255,255,0.06)",
};

function chainLabel(chain: string | number): string {
  if (chain === "solana") return "Solana";
  if (chain === "bitcoin") return "Bitcoin";
  if (chain === 1) return "Ethereum";
  if (chain === 8453) return "Base";
  return `Chain ${chain}`;
}

function nftExplorer(
  chain: string | number,
  contractAddress: string,
  tokenId: string,
): string | null {
  if (chain === "solana") return `https://solscan.io/token/${tokenId || contractAddress}`;
  if (chain === 1) return `https://etherscan.io/token/${contractAddress}?a=${tokenId}`;
  if (chain === 8453) return `https://basescan.org/token/${contractAddress}?a=${tokenId}`;
  return null;
}

interface Props {
  nft: SelectedNft;
  onSend: () => void;
  onClose: () => void;
  styles: any;
}

export function NFTDetailScreen({ nft, onSend, onClose, styles }: Props) {
  const insets = useSafeAreaInsets();
  const { showAlert } = useAlert();

  const copy = useCallback(
    (val: string, label: string) => {
      Clipboard.setStringAsync(val).catch(() => {});
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      showAlert("Copied", `${label} copied to clipboard`, [{ text: "OK" }]);
    },
    [showAlert],
  );

  const explorer = nftExplorer(nft.chain, nft.contractAddress, nft.tokenId);

  return (
    <View style={{ flex: 1, backgroundColor: "#000" }}>
      <ScrollView
        contentContainerStyle={{ paddingBottom: 120, paddingTop: insets.top + 80 }}
        showsVerticalScrollIndicator={false}
      >
        <View style={{ paddingHorizontal: 20 }}>
          {/* Image */}
          <PrivacyShield kind="image" coverBorderRadius={18}>
            {nft.imageUri ? (
              <Image
                source={{ uri: nft.imageUri }}
                style={{
                  width: "100%",
                  aspectRatio: 1,
                  borderRadius: 18,
                  backgroundColor: "rgba(255,255,255,0.05)",
                }}
              />
            ) : (
              <View
                style={{
                  width: "100%",
                  aspectRatio: 1,
                  borderRadius: 18,
                  backgroundColor: "rgba(255,255,255,0.05)",
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <IconSymbol name="photo" size={56} color="rgba(255,255,255,0.2)" />
              </View>
            )}
          </PrivacyShield>

          {/* Send button */}
          <Pressable
            onPress={onSend}
            style={({ pressed }) => [
              {
                marginTop: 20,
                paddingVertical: 16,
                borderRadius: 16,
                backgroundColor: "rgba(59, 130, 246, 0.18)",
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                gap: 8,
                borderWidth: 1,
                borderColor: "rgba(59, 130, 246, 0.35)",
              },
              pressed && { opacity: 0.7 },
            ]}
          >
            <IconSymbol name="arrow.up.right" size={17} color="#3B82F6" />
            <Text style={{ fontSize: 16, fontWeight: "700", color: "#3B82F6", letterSpacing: 0.2 }}>
              Send NFT
            </Text>
          </Pressable>

          {/* Description */}
          {nft.description && (
            <>
              <Text style={[styles.sectionTitle, { marginTop: 24 }]}>Description</Text>
              <Text style={{ fontSize: 13, color: "rgba(255,255,255,0.8)", lineHeight: 19 }}>
                {nft.description}
              </Text>
            </>
          )}

          {/* Attributes */}
          {nft.attributes && nft.attributes.length > 0 && (
            <>
              <Text style={[styles.sectionTitle, { marginTop: 24 }]}>Attributes</Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                {nft.attributes.map((attr, idx) => (
                  <View
                    key={`${attr.trait_type}-${idx}`}
                    style={{
                      backgroundColor: "rgba(255,255,255,0.05)",
                      paddingVertical: 8,
                      paddingHorizontal: 12,
                      borderRadius: 10,
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 10,
                        color: "rgba(255,255,255,0.5)",
                        textTransform: "uppercase",
                      }}
                    >
                      {attr.trait_type}
                    </Text>
                    <Text style={{ fontSize: 13, fontWeight: "600", color: "#fff", marginTop: 2 }}>
                      {String(attr.value)}
                    </Text>
                  </View>
                ))}
              </View>
            </>
          )}

          {/* Details */}
          <Text style={[styles.detailSectionTitle, { marginTop: 24 }]}>Details</Text>
          <View style={detailsCardStyle}>
            <Pressable
              onPress={() => copy(nft.contractAddress, "Contract")}
              style={({ pressed }) => [detailsRowStyle, pressed && { opacity: 0.6 }]}
            >
              <Text style={detailsLabelStyle}>Contract</Text>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 1 }}>
                <PrivacyShield kind="text">
                  <Text style={detailsValueStyle} numberOfLines={1}>
                    {truncateMiddle(nft.contractAddress)}
                  </Text>
                </PrivacyShield>
                <IconSymbol name="doc.on.doc" size={13} color="rgba(255,255,255,0.5)" />
              </View>
            </Pressable>
            <View style={detailsDividerStyle} />
            <View style={detailsRowStyle}>
              <Text style={detailsLabelStyle}>Chain</Text>
              <Text style={detailsValueStyle}>{chainLabel(nft.chain)}</Text>
            </View>
            {nft.standard && (
              <>
                <View style={detailsDividerStyle} />
                <View style={detailsRowStyle}>
                  <Text style={detailsLabelStyle}>Standard</Text>
                  <Text style={detailsValueStyle}>{nft.standard}</Text>
                </View>
              </>
            )}
            {nft.tokenId && (
              <>
                <View style={detailsDividerStyle} />
                <Pressable
                  onPress={() => copy(nft.tokenId, "Token ID")}
                  style={({ pressed }) => [detailsRowStyle, pressed && { opacity: 0.6 }]}
                >
                  <Text style={detailsLabelStyle}>Token ID</Text>
                  <View
                    style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 1 }}
                  >
                    <PrivacyShield kind="text">
                      <Text style={detailsValueStyle} numberOfLines={1}>
                        {truncateMiddle(nft.tokenId, 6, 6)}
                      </Text>
                    </PrivacyShield>
                    <IconSymbol name="doc.on.doc" size={13} color="rgba(255,255,255,0.5)" />
                  </View>
                </Pressable>
              </>
            )}
            {explorer && (
              <>
                <View style={detailsDividerStyle} />
                <Pressable
                  onPress={() => {
                    beginAppExcursion("browser");
                    Linking.openURL(explorer).catch(() => {});
                  }}
                  style={({ pressed }) => [detailsRowStyle, pressed && { opacity: 0.6 }]}
                >
                  <Text style={detailsLabelStyle}>Explorer</Text>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                    <Text style={[detailsValueStyle, { color: "#3B82F6" }]}>View</Text>
                    <IconSymbol name="arrow.up.right" size={13} color="#3B82F6" />
                  </View>
                </Pressable>
              </>
            )}
          </View>
        </View>
      </ScrollView>

      {/* Shadow backdrops */}
      <LinearGradient
        colors={["rgba(0, 0, 0, 0.75)", "rgba(0, 0, 0, 0.45)", "transparent"]}
        locations={[0, 0.4, 1]}
        style={Platform.OS === "android" ? styles.headerBackdropAndroid : styles.headerBackdropIos}
        pointerEvents="none"
      />
      <LinearGradient
        colors={["transparent", "rgba(0, 0, 0, 0.45)", "rgba(0, 0, 0, 0.75)"]}
        locations={[0, 0.4, 1]}
        style={Platform.OS === "android" ? styles.footerBackdropAndroid : styles.footerBackdropIos}
        pointerEvents="none"
      />

      <InnerGlassHeader title={nft.name || "NFT"} onBackPress={onClose} />
    </View>
  );
}
