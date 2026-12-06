/**
 * Chat utility functions
 * Handles status display logic, formatting, and other chat-related utilities
 */

interface StatusDisplayColors {
  success: string;
  textSecondary: string;
}

interface StatusDisplayOptions {
  format?: "compact" | "full";
  isIncognito?: boolean;
}

interface StatusDisplayResult {
  label: string;
  color: string;
  showDot: boolean;
}

/**
 * Get display information for user status
 * Shows online/offline status, last seen time, or incognito status
 *
 * @param status - User status ("ONLINE", "OFFLINE", etc.)
 * @param lastSeen - ISO timestamp of last seen time
 * @param colors - Theme colors for success and text secondary
 * @param options - Formatting options
 * @returns Display info with label, color, and dot indicator
 */
export function getStatusDisplay(
  status: string | undefined | null,
  lastSeen: string | undefined | null,
  colors: StatusDisplayColors,
  options: StatusDisplayOptions = {},
): StatusDisplayResult {
  const { isIncognito = false } = options;

  // Handle incognito mode - appear as if offline for privacy
  if (isIncognito) {
    return {
      label: "a while ago",
      color: colors.textSecondary,
      showDot: false,
    };
  }

  // Nothing known: not "offline", which is a fact. A peer this device stopped
  // hearing (a block, the DM gone) has its presence forgotten, and says none.
  if ((status === null || status === undefined) && !lastSeen) {
    return { label: "", color: colors.textSecondary, showDot: false };
  }

  // Handle online status
  if (status === "ONLINE") {
    return {
      label: "online",
      color: colors.success,
      showDot: false,
    };
  }

  // Handle offline with last seen time
  // Uses privacy-friendly vague timestamps instead of exact dates
  if (lastSeen) {
    const lastSeenTime = new Date(lastSeen);
    const now = new Date();
    const diffMs = now.getTime() - lastSeenTime.getTime();
    const diffMins = Math.floor(diffMs / 60000);
    const diffHours = Math.floor(diffMs / 3600000);
    const diffDays = Math.floor(diffMs / 86400000);

    let label = "";

    if (diffMins < 1) {
      label = "just now";
    } else if (diffMins < 60) {
      label = "recently";
    } else if (diffHours < 24) {
      label = "today";
    } else if (diffDays === 1) {
      label = "yesterday";
    } else if (diffDays < 7) {
      label = "this week";
    } else if (diffDays < 30) {
      label = "this month";
    } else {
      label = "a while ago";
    }

    return {
      label,
      color: colors.textSecondary,
      showDot: false,
    };
  }

  // Default offline
  return {
    label: "offline",
    color: colors.textSecondary,
    showDot: false,
  };
}
