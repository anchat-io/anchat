/**
 * Date Separator Component
 * Displays a date divider between messages from different days
 */

import { cachedDateFormat } from "@/shared/formatters/time";
import { useTheme } from "@/ui/theme";
import React from "react";
import { Text, View } from "react-native";
import { styles } from "./DateSeparator.styles";

interface DateSeparatorProps {
  date: Date;
}

export function DateSeparator({ date }: DateSeparatorProps) {
  const { theme } = useTheme();

  const formatDate = (dateObj: Date): string => {
    const today = new Date();
    const yesterday = new Date(today);
    yesterday.setDate(yesterday.getDate() - 1);

    if (dateObj.toDateString() === today.toDateString()) return "Today";
    if (dateObj.toDateString() === yesterday.toDateString()) return "Yesterday";

    // "April 20" for current year, "April 20, 2025" for previous years
    const options: Intl.DateTimeFormatOptions = {
      month: "long",
      day: "numeric",
      ...(dateObj.getFullYear() !== today.getFullYear() ? { year: "numeric" } : {}),
    };
    return cachedDateFormat("en-US", options).format(dateObj);
  };

  return (
    <View style={styles.container}>
      <Text style={[styles.dateText, { color: theme.colors.textSecondary }]}>
        {formatDate(date)}
      </Text>
    </View>
  );
}
