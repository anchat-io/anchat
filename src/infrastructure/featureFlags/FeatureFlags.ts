/**
 * FeatureFlags — per-entity local-first rollout switches.
 *
 * v1: env-var driven (build-time). Future: remote config + per-user rollout.
 *
 * IMPORTANT: when a flag flips ON for everyone in production, the OLD code
 * path is DELETED in the same PR. The flag
 * mechanism IS the safety net.
 */

type FeatureFlag =
  | "LOCAL_FIRST_MESSAGES"
  | "LOCAL_FIRST_CONVERSATIONS"
  | "LOCAL_FIRST_REQUESTS"
  | "LOCAL_FIRST_GROUPS"
  | "LOCAL_FIRST_SETTINGS"
  | "LOCAL_FIRST_WALLET_EXTRA"
  | "LOCAL_FIRST_BACKGROUND";

interface FeatureFlagSnapshot {
  LOCAL_FIRST_MESSAGES: boolean;
  LOCAL_FIRST_CONVERSATIONS: boolean;
  LOCAL_FIRST_REQUESTS: boolean;
  LOCAL_FIRST_GROUPS: boolean;
  LOCAL_FIRST_SETTINGS: boolean;
  LOCAL_FIRST_WALLET_EXTRA: boolean;
  LOCAL_FIRST_BACKGROUND: boolean;
}

const DEFAULTS: FeatureFlagSnapshot = {
  LOCAL_FIRST_MESSAGES: false,
  LOCAL_FIRST_CONVERSATIONS: false,
  LOCAL_FIRST_REQUESTS: false,
  LOCAL_FIRST_GROUPS: false,
  LOCAL_FIRST_SETTINGS: false,
  LOCAL_FIRST_WALLET_EXTRA: false,
  LOCAL_FIRST_BACKGROUND: false,
};

export class FeatureFlags {
  private readonly flags: FeatureFlagSnapshot;
  private readonly listeners = new Set<(snap: FeatureFlagSnapshot) => void>();

  constructor(initial: Partial<FeatureFlagSnapshot> = {}) {
    this.flags = { ...DEFAULTS, ...initial };
  }

  /** Build a FeatureFlags from process.env (build-time injection). */
  static fromEnv(env: Record<string, string | undefined>): FeatureFlags {
    const parse = (v: string | undefined): boolean => v === "1" || v === "true" || v === "TRUE";
    return new FeatureFlags({
      LOCAL_FIRST_MESSAGES: parse(env.LOCAL_FIRST_MESSAGES),
      LOCAL_FIRST_CONVERSATIONS: parse(env.LOCAL_FIRST_CONVERSATIONS),
      LOCAL_FIRST_REQUESTS: parse(env.LOCAL_FIRST_REQUESTS),
      LOCAL_FIRST_GROUPS: parse(env.LOCAL_FIRST_GROUPS),
      LOCAL_FIRST_SETTINGS: parse(env.LOCAL_FIRST_SETTINGS),
      LOCAL_FIRST_WALLET_EXTRA: parse(env.LOCAL_FIRST_WALLET_EXTRA),
      LOCAL_FIRST_BACKGROUND: parse(env.LOCAL_FIRST_BACKGROUND),
    });
  }

  isEnabled(flag: FeatureFlag): boolean {
    return this.flags[flag];
  }

  snapshot(): FeatureFlagSnapshot {
    return { ...this.flags };
  }

  /** For dev-mode / debug menu toggling. Emits to listeners. */
  override(flag: FeatureFlag, value: boolean): void {
    this.flags[flag] = value;
    const snap = this.snapshot();
    for (const l of this.listeners) {
      try {
        l(snap);
      } catch {
        // isolate
      }
    }
  }

  onChange(listener: (snap: FeatureFlagSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

/**
 * Module-level singleton built from process.env at app boot.
 * App code reads via `featureFlags.isEnabled("LOCAL_FIRST_MESSAGES")`.
 */
export const featureFlags = FeatureFlags.fromEnv(
  // RN doesn't have process.env at runtime in a standard way, so this is
  // populated by the build tool (babel-plugin-transform-inline-environment-variables
  // or Expo's EXPO_PUBLIC_* inlining). At test time, falls back to all-off.
  typeof process !== "undefined" && process.env
    ? (process.env as Record<string, string | undefined>)
    : {},
);
