/**
 * useLiquidGlass Hook
 * Cached check for liquid glass availability
 *
 * OPTIMIZATION: isLiquidGlassAvailable() was being called 78+ times
 * across 41 files on every render. This caches the result at module level
 * since platform capabilities don't change at runtime.
 */

import { isLiquidGlassAvailable } from "expo-glass-effect";

// Cache the result at module level - platform capabilities don't change at runtime
let cachedResult: boolean | null = null;

/**
 * Returns whether liquid glass effect is available on the current device.
 * Result is cached after first call.
 */
export function useLiquidGlass(): boolean {
  if (cachedResult === null) {
    cachedResult = isLiquidGlassAvailable();
  }
  return cachedResult;
}

/**
 * Non-hook version for use outside of React components.
 * Same caching behavior as the hook.
 */
export function hasLiquidGlass(): boolean {
  if (cachedResult === null) {
    cachedResult = isLiquidGlassAvailable();
  }
  return cachedResult;
}
