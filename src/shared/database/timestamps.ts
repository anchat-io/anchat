/**
 * Timestamp Utilities
 * UTC timestamp helpers
 */

/**
 * Get current UTC timestamp as ISO string
 */
export function now(): string {
  return new Date().toISOString();
}
