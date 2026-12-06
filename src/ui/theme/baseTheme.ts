// Base theme contract - defines the structure all themes must follow
import type { Motion } from "./motion";

export type ThemeMode = "dark";

export interface Theme {
  colors: {
    primary: string;
    secondary: string;
    accent: string;
    background: string;
    backgroundSecondary: string;
    backgroundGradient: [string, string];
    surface: string;
    text: string;
    textSecondary: string;
    border: string;
    borderLight: string;
    error: string;
    success: string;
    warning: string;
  };
  spacing: {
    xs: number;
    sm: number;
    md: number;
    lg: number;
    xl: number;
    xxl: number;
  };
  borderRadius: {
    sm: number;
    md: number;
    lg: number;
    xl: number;
    pill: number;
  };
  typography: {
    fontSize: {
      xs: number;
      sm: number;
      md: number;
      lg: number;
      xl: number;
      xxl: number;
    };
    fontWeight: {
      normal: "400" | "normal";
      medium: "500";
      semibold: "600";
      bold: "700" | "bold";
    };
    letterSpacing: {
      tight: number;
      normal: number;
      wide: number;
    };
  };
  effects: {
    glassLight: {
      blur: number;
      opacity: number;
      borderOpacity: number;
    };
    glassStrong: {
      blur: number;
      opacity: number;
      borderOpacity: number;
    };
    shadow: {
      small: {
        shadowColor: string;
        shadowOffset: { width: number; height: number };
        shadowOpacity: number;
        shadowRadius: number;
      };
      medium: {
        shadowColor: string;
        shadowOffset: { width: number; height: number };
        shadowOpacity: number;
        shadowRadius: number;
      };
      glow: {
        shadowColor: string;
        shadowOffset: { width: number; height: number };
        shadowOpacity: number;
        shadowRadius: number;
      };
    };
  };
  /** The theme's appearance. Dark only until the Light/System batch. */
  mode: ThemeMode;
  /** Durations, curves and springs (`./motion.ts`). */
  motion: Motion;
}
