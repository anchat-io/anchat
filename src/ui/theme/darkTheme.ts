// Dark theme implementation
import type { Theme } from "./baseTheme";
import { motion } from "./motion";

export const darkTheme: Theme = {
  colors: {
    primary: "#00ced1",
    secondary: "#00BFA5",
    accent: "#7C4DFF",
    background: "#000000",
    backgroundSecondary: "#0A0A0A",
    backgroundGradient: ["#000000", "#0A0A0A"],
    surface: "#1A1A1A",
    text: "#FFFFFF",
    textSecondary: "rgba(255, 255, 255, 0.7)",
    border: "#333333",
    borderLight: "#444444",
    error: "#FF3366",
    success: "#00FF88",
    warning: "#FFAA00",
  },
  spacing: {
    xs: 4,
    sm: 8,
    md: 16,
    lg: 24,
    xl: 32,
    xxl: 48,
  },
  borderRadius: {
    sm: 8,
    md: 12,
    lg: 16,
    xl: 24,
    pill: 9999,
  },
  typography: {
    fontSize: {
      xs: 12,
      sm: 14,
      md: 16,
      lg: 20,
      xl: 24,
      xxl: 32,
    },
    fontWeight: {
      normal: "400",
      medium: "500",
      semibold: "600",
      bold: "700",
    },
    letterSpacing: {
      tight: -0.3,
      normal: 0,
      wide: 0.3,
    },
  },
  effects: {
    glassLight: {
      blur: 40,
      opacity: 0.6,
      borderOpacity: 0.08,
    },
    glassStrong: {
      blur: 80,
      opacity: 0.9,
      borderOpacity: 0.12,
    },
    shadow: {
      small: {
        shadowColor: "#000000",
        shadowOffset: { width: 0, height: 2 },
        shadowOpacity: 0.3,
        shadowRadius: 4,
      },
      medium: {
        shadowColor: "#000000",
        shadowOffset: { width: 0, height: 4 },
        shadowOpacity: 0.4,
        shadowRadius: 8,
      },
      glow: {
        shadowColor: "#00ced1",
        shadowOffset: { width: 0, height: 4 },
        shadowOpacity: 0.2,
        shadowRadius: 12,
      },
    },
  },
  mode: "dark",
  motion,
};
