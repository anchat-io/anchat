/**
 * Avatar Helper Utilities
 * Initial-based fallback avatars (the letter)
 */

/**
 * Get initial avatar text from user name
 * @param displayName - User display name or username
 * @returns Single character for avatar
 *
 * Iterates CODE POINTS, not UTF-16 code units. `charAt(0)` on a name that
 * starts outside the BMP — any emoji, and plenty of scripts — returns a lone
 * high surrogate, which renders as the replacement character (a diamond with a
 * question mark). A display name of "🎉 Party" produced exactly that.
 */
export function getInitial(displayName: string): string {
  return [...(displayName ?? "")][0]?.toUpperCase() || "?";
}
