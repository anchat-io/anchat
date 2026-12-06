type LoadingOverlayType =
  | "encryption" // spinner only, no message
  | "connection" // "Reconnecting..."
  | "no_internet" // "Connection Unavailable" with wifi icon
  | "loading" // Generic "Loading..."
  | "logging_out"; // "Signing you out…"

export const LOADING_MESSAGES: Record<LoadingOverlayType, string> = {
  encryption: "",
  connection: "Reconnecting...",
  no_internet: "Connection Unavailable",
  loading: "Loading...",
  logging_out: "Signing you out…",
};

export interface LoadingOverlayProps {
  /** Whether the overlay is visible */
  visible: boolean;
  /** The type of loading overlay to display */
  type: LoadingOverlayType;
  /** Custom message to override the default */
  message?: string;
  /** Custom subtitle (only used for no_internet type) */
  subtitle?: string;
  /** Use theme colors instead of dark background */
  useThemeColors?: boolean;
}
