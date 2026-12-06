// Reusable settings card with icon, label, description, and action
import React, { ReactNode, useCallback } from "react";
import { View, Text, TouchableOpacity, Switch, StyleSheet, Pressable } from "react-native";
import { useTheme } from "@/ui/theme";
import { useAlert } from "@/contexts/AlertContext";
import { CardWrapper } from "../CardWrapper";
import { IconSymbol } from "../IconSymbol";

interface SettingsCardProps {
  icon: string;
  iconColor?: string;
  label: string;
  description?: string;
  /**
   * The row's current value (a choice, a version, an address), drawn at its end before the
   * chevron, in every mode. A compact row draws no description, so a value passed there as
   * one was never seen ("Show in notifications" never said which).
   */
  value?: string;
  /** Long-form info shown in a popup when the (i) icon is tapped. */
  infoDescription?: string;
  onPress?: () => void;
  // For toggle switch
  toggleValue?: boolean;
  onToggle?: (value: boolean) => void;
  toggleDisabled?: boolean;
  // For chevron (navigable)
  showChevron?: boolean;
  // Custom right component
  rightComponent?: ReactNode;
  // Compact mode - smaller padding and icon
  compact?: boolean;
}

export function SettingsCard({
  icon,
  iconColor,
  label,
  description,
  value,
  infoDescription,
  onPress,
  toggleValue,
  onToggle,
  toggleDisabled,
  showChevron,
  rightComponent,
  compact,
}: SettingsCardProps) {
  const { theme } = useTheme();
  const { showAlert } = useAlert();

  const showInfo = useCallback(() => {
    if (infoDescription) {
      showAlert(label, infoDescription, [{ text: "OK" }]);
    }
  }, [infoDescription, showAlert, label]);

  const content = (
    <View style={[styles.row, compact && styles.rowCompact]}>
      <View style={styles.leftSection}>
        <View
          style={[
            styles.iconContainer,
            compact && styles.iconContainerCompact,
            { backgroundColor: theme.colors.primary + "14" },
          ]}
        >
          <IconSymbol
            name={icon as any}
            size={compact ? 16 : 20}
            color={iconColor || theme.colors.primary}
          />
        </View>
        <View style={styles.textContainer}>
          <View style={styles.labelRow}>
            <Text
              style={[styles.label, compact && styles.labelCompact, { color: theme.colors.text }]}
            >
              {label}
            </Text>
            {infoDescription && (
              <Pressable
                onPress={showInfo}
                hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                style={styles.infoButton}
              >
                <IconSymbol name="info.circle" size={14} color={theme.colors.textSecondary} />
              </Pressable>
            )}
          </View>
          {description && !compact && (
            <Text style={[styles.description, { color: theme.colors.textSecondary }]}>
              {description}
            </Text>
          )}
        </View>
      </View>

      {/* Right side actions */}
      {value !== undefined && (
        <Text
          numberOfLines={1}
          style={[
            styles.value,
            compact && styles.valueCompact,
            { color: theme.colors.textSecondary },
          ]}
        >
          {value}
        </Text>
      )}
      {rightComponent && rightComponent}
      {onToggle !== undefined && (
        <Switch
          value={toggleValue}
          onValueChange={onToggle}
          disabled={toggleDisabled}
          trackColor={{ false: "#767577", true: theme.colors.primary }}
          thumbColor="#f4f3f4"
        />
      )}
      {showChevron && (
        <IconSymbol name="chevron.right" size={20} color={theme.colors.textSecondary} />
      )}
    </View>
  );

  const wrapperStyle = compact ? styles.cardWrapperCompact : styles.cardWrapper;

  if (onPress) {
    return (
      <CardWrapper style={wrapperStyle}>
        <TouchableOpacity onPress={onPress} activeOpacity={0.7} style={styles.touchable}>
          {content}
        </TouchableOpacity>
      </CardWrapper>
    );
  }

  return <CardWrapper style={wrapperStyle}>{content}</CardWrapper>;
}

const styles = StyleSheet.create({
  cardWrapper: {
    marginBottom: 12,
  },
  cardWrapperCompact: {
    marginBottom: 6,
  },
  touchable: {
    flex: 1,
  },
  row: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingVertical: 20,
    paddingHorizontal: 24,
    minHeight: 72,
  },
  rowCompact: {
    paddingVertical: 12,
    paddingHorizontal: 16,
    minHeight: 48,
  },
  leftSection: {
    flexDirection: "row",
    alignItems: "center",
    flex: 1,
  },
  iconContainer: {
    width: 40,
    height: 40,
    borderRadius: 10,
    justifyContent: "center",
    alignItems: "center",
    marginRight: 16,
  },
  iconContainerCompact: {
    width: 32,
    height: 32,
    borderRadius: 8,
    marginRight: 12,
  },
  textContainer: {
    flex: 1,
  },
  labelRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  infoButton: {
    padding: 2,
  },
  label: {
    fontSize: 17,
    fontWeight: "600",
    marginBottom: 4,
    letterSpacing: 0.1,
  },
  labelCompact: {
    fontSize: 15,
    marginBottom: 0,
  },
  value: {
    flexShrink: 1,
    maxWidth: "45%",
    marginLeft: 12,
    marginRight: 6,
    fontSize: 15,
    fontWeight: "500",
  },
  valueCompact: {
    fontSize: 14,
  },
  description: {
    fontSize: 14,
    fontWeight: "500",
    opacity: 0.8,
  },
});
