/**
 * NftAvatarPicker — the person's own NFTs as a grid; tap one, confirm, and its
 * image becomes the avatar. Presentational: the NFTs come from the
 * caller (the wallet's list in Settings, the signup's own read before the
 * account is finished), and so does what a confirmed choice does
 * (`onConfirm`). Cancel, or closing with nothing chosen, changes nothing.
 *
 * It says nothing about tiers: an NFT is a picture here, nothing more.
 */

import React, { useCallback, useMemo, useState } from "react";
import { FlatList, Image, Modal, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { Spinner } from "@/ui/motion";
import { useTheme } from "@/ui/theme";
import {
  applyNftAvatarChoice,
  nftAvatarCandidates,
  type NftAvatarCandidate,
  type OwnNft,
} from "@/shared/nftAvatarChoice";

export interface NftAvatarPickerProps {
  visible: boolean;
  nfts: readonly OwnNft[];
  loading: boolean;
  /** The read failed and nothing is held to show: said as that, never as "no NFTs". */
  failed: boolean;
  onRetry: () => void;
  onCancel: () => void;
  /** The chosen NFT's image. Rejects to keep the picker open, with the error shown by the caller. */
  onConfirm: (imageUri: string) => Promise<void>;
}

const COLUMNS = 3;

export function NftAvatarPicker({
  visible,
  nfts,
  loading,
  failed,
  onRetry,
  onCancel,
  onConfirm,
}: NftAvatarPickerProps) {
  const { theme } = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const candidates = useMemo(() => nftAvatarCandidates(nfts), [nfts]);
  const [selected, setSelected] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const close = useCallback(() => {
    if (saving) return;
    setSelected(null);
    onCancel();
  }, [saving, onCancel]);

  const confirm = useCallback(async () => {
    if (saving) return;
    setSaving(true);
    try {
      const wrote = await applyNftAvatarChoice(selected, candidates, onConfirm);
      if (wrote) setSelected(null);
    } finally {
      setSaving(false);
    }
  }, [saving, selected, candidates, onConfirm]);

  const renderItem = useCallback(
    ({ item }: { item: NftAvatarCandidate }) => {
      const isSelected = item.key === selected;
      return (
        <TouchableOpacity
          style={[styles.cell, isSelected && styles.cellSelected]}
          onPress={() => setSelected(item.key)}
          activeOpacity={0.8}
          accessibilityRole="button"
          accessibilityState={{ selected: isSelected }}
          accessibilityLabel={item.name}
        >
          <Image source={{ uri: item.imageUri }} style={styles.image} />
        </TouchableOpacity>
      );
    },
    [selected, styles],
  );

  let body: React.ReactNode;
  if (candidates.length > 0) {
    body = (
      <FlatList
        data={candidates}
        keyExtractor={c => c.key}
        numColumns={COLUMNS}
        renderItem={renderItem}
        extraData={selected}
        contentContainerStyle={styles.grid}
      />
    );
  } else if (loading) {
    body = (
      <View style={styles.center}>
        <Spinner size={20} tone="brand" />
      </View>
    );
  } else if (failed) {
    body = (
      <View style={styles.center}>
        <Text style={styles.message}>Couldn't load your NFTs.</Text>
        <TouchableOpacity onPress={onRetry} style={styles.retry} activeOpacity={0.7}>
          <Text style={styles.retryText}>Try again</Text>
        </TouchableOpacity>
      </View>
    );
  } else {
    body = (
      <View style={styles.center}>
        <Text style={styles.message}>No NFTs with an image in this wallet.</Text>
      </View>
    );
  }

  return (
    <Modal visible={visible} animationType="slide" transparent onRequestClose={close}>
      <View style={styles.backdrop}>
        <View style={styles.sheet}>
          <Text style={styles.title}>Choose an NFT</Text>
          <View style={styles.body}>{body}</View>
          <View style={styles.footer}>
            <TouchableOpacity
              style={styles.cancel}
              onPress={close}
              disabled={saving}
              activeOpacity={0.7}
            >
              <Text style={styles.cancelText}>Cancel</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.confirm, (!selected || saving) && styles.confirmDisabled]}
              onPress={confirm}
              disabled={!selected || saving}
              activeOpacity={0.8}
            >
              {saving ? (
                <Spinner size={20} tone="onPrimary" />
              ) : (
                <Text style={styles.confirmText}>Use as photo</Text>
              )}
            </TouchableOpacity>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const createStyles = (theme: any) =>
  StyleSheet.create({
    backdrop: {
      flex: 1,
      backgroundColor: "rgba(0,0,0,0.6)",
      justifyContent: "flex-end",
    },
    sheet: {
      maxHeight: "80%",
      minHeight: "50%",
      backgroundColor: theme.colors.surface,
      borderTopLeftRadius: theme.borderRadius.lg,
      borderTopRightRadius: theme.borderRadius.lg,
      paddingTop: theme.spacing.md,
      paddingBottom: theme.spacing.xl,
      paddingHorizontal: theme.spacing.md,
    },
    title: {
      fontSize: theme.typography.fontSize.lg,
      fontWeight: theme.typography.fontWeight.bold,
      color: theme.colors.text,
      textAlign: "center",
      marginBottom: theme.spacing.md,
    },
    body: { flex: 1 },
    grid: { paddingBottom: theme.spacing.md },
    cell: {
      flex: 1 / COLUMNS,
      aspectRatio: 1,
      padding: 4,
      borderRadius: theme.borderRadius.md,
      borderWidth: 2,
      borderColor: "transparent",
    },
    cellSelected: { borderColor: theme.colors.primary },
    image: {
      flex: 1,
      borderRadius: theme.borderRadius.sm,
      backgroundColor: "rgba(255,255,255,0.06)",
    },
    center: { flex: 1, alignItems: "center", justifyContent: "center", gap: theme.spacing.md },
    message: { color: theme.colors.textSecondary, fontSize: theme.typography.fontSize.md },
    retry: {
      paddingVertical: 8,
      paddingHorizontal: 16,
      borderRadius: 20,
      backgroundColor: "rgba(0, 206, 209, 0.15)",
    },
    retryText: { color: theme.colors.primary, fontWeight: "600" },
    footer: { flexDirection: "row", gap: theme.spacing.md, marginTop: theme.spacing.md },
    cancel: {
      flex: 1,
      paddingVertical: 14,
      borderRadius: theme.borderRadius.md,
      borderWidth: 1,
      borderColor: theme.colors.border,
      alignItems: "center",
    },
    cancelText: { color: theme.colors.text, fontWeight: "600", fontSize: 16 },
    confirm: {
      flex: 1,
      paddingVertical: 14,
      borderRadius: theme.borderRadius.md,
      backgroundColor: theme.colors.primary,
      alignItems: "center",
    },
    confirmDisabled: { opacity: 0.5 },
    confirmText: { color: "#000000", fontWeight: "600", fontSize: 16 },
  });
