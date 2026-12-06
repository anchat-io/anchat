/**
 * Voice Mask — shared types.
 *
 * The native VoiceFx module generates all DSP parameters internally per
 * recording from a CSPRNG. The JS layer only carries the on/off contract;
 * it does not configure pitch, ring-mod frequencies, mix levels, etc.
 */

interface AnonymousEffectConfig {
  type: "anonymous";
}

interface OffEffectConfig {
  type: "off";
}

export type VoiceEffectConfig = AnonymousEffectConfig | OffEffectConfig;

export const ANONYMOUS_EFFECT: AnonymousEffectConfig = { type: "anonymous" };
export const OFF_EFFECT: OffEffectConfig = { type: "off" };
