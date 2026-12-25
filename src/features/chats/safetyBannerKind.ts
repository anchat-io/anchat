/**
 * Which notice a contact's verification status puts in their chat, if any.
 *
 * A changed identity (`account-key-changed`) shows until it is verified again: looking does
 * not clear it. A changed device list shows until the user has seen that list on the safety
 * page (`seen`), or confirmed it. Unverified, verified and unknown show nothing.
 */
import type { PeerTrustStatus } from "@/data/crypto/v2/peerTrust";

export type SafetyBannerKind = "key-changed" | "new-device";

export function safetyBannerKind(status: PeerTrustStatus): SafetyBannerKind | null {
  // MUTATION: `seen` asked here — the red notice of a replaced identity could be cleared by looking.
  if (status.kind === "account-key-changed") return "key-changed";
  // MUTATION: `seen` not asked — the notice stays after the page was seen.
  if (status.kind === "roster-changed" && !status.seen) return "new-device";
  return null;
}
