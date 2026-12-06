/**
 * Touch Reveal — Premium/VIP shoulder-surfing protection.
 *
 * Public surface:
 *   - TouchRevealProvider: wrap the app once near the root.
 *   - PrivacyShield: wrap any sensitive UI element (text, avatar, image).
 *   - useTouchReveal: settings hook.
 */

export { TouchRevealProvider } from "./TouchRevealProvider";
export { PrivacyShield } from "./PrivacyShield";
export { useTouchReveal } from "./hooks/useTouchReveal";
