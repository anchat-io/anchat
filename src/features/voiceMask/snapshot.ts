/**
 * Voice modulation snapshot — read the current setting at action time.
 *
 * `useVoiceMask` is meant for UI components that need to render the
 * toggle. ChatInput / MediaController, however, only need the value *at the
 * moment* the user starts a recording. They call
 * `getVoiceMaskSnapshot(userId)` to get a one-shot read, which avoids
 * coupling them to a React hook lifecycle.
 *
 * The snapshot also enforces the tier gate, so callers don't have to.
 *
 * Note: there is no per-user effect config any more. The native VoiceFx
 * module generates all DSP parameters internally per recording.
 */

import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { canUseVoiceMask, subscriptionService } from "@/features/subscription";
import { isVoiceFxAvailable } from "./voiceFx";
import { ANONYMOUS_EFFECT, type VoiceEffectConfig } from "./types";

interface VoiceMaskSnapshot {
  /** True when the user has enabled the toggle, has tier ≥ Premium, and the native module is linked. */
  shouldApply: boolean;
  /** Always the bare "anonymous" marker — kept on the type for native bridge compatibility. */
  effect: VoiceEffectConfig;
}

const DISABLED: VoiceMaskSnapshot = {
  shouldApply: false,
  effect: ANONYMOUS_EFFECT,
};

/**
 * `conversationId` is what makes the per-conversation exception possible. Unlike the Ghost Trail exceptions, this one never leaves the
 * device: the mask is applied while RECORDING, so lifting it changes only what
 * this client produces. Nothing is published, and the recipient cannot tell an
 * exception exists from an account that never had Voice Mask on.
 *
 * Omit it and the mask applies as before — the exception can only ever be read
 * for a named conversation, so a caller that does not know which one is asking
 * gets the protective answer.
 *
 * A room reads its GROUP's exception. A room is its own CHANNEL
 * conversation, so lifting Voice Mask for a group used to stop at General while
 * every room of it kept masking. The group is the unit of the decision, and
 * findGoverning is where that is expressed.
 */
export async function getVoiceMaskSnapshot(
  userId: string | null | undefined,
  conversationId?: string | null,
): Promise<VoiceMaskSnapshot> {
  if (!userId) return DISABLED;
  if (!isVoiceFxAvailable()) return DISABLED;

  try {
    const infra = getLocalFirstInfra();
    const [settings, tierResult, exception] = await Promise.all([
      infra.userSettingsRepo.findByUserId(userId),
      subscriptionService.resolveTier(userId),
      conversationId
        ? infra.privacyExceptionRepo.findGoverning(conversationId, userId)
        : Promise.resolve(null),
    ]);

    if (!settings || !settings.voice_mask_enabled) return DISABLED;
    if (!canUseVoiceMask(tierResult.tier)) return DISABLED;
    if (exception?.voice_mask_exempt) return DISABLED;

    return { shouldApply: true, effect: ANONYMOUS_EFFECT };
  } catch (err) {
    console.warn("[voiceMask] snapshot read failed; falling back to bypass:", err);
    return DISABLED;
  }
}
