/**
 * SDK Client - Compatibility Layer
 *
 * This file provides backward compatibility for code that imports from here.
 * All actual client management is now handled by ConnectionLayer.
 *
 * New code should import directly from @/infrastructure/sync/connection instead.
 */

import { getConnectionLayer } from "@/infrastructure/sync/connection";
import type { Client } from "@orama-network/orama";

/**
 * @deprecated Use getConnectionLayer().getClient() instead
 */
export function getClient(): Client {
  return getConnectionLayer().getClient();
}

/**
 * @deprecated Use getConnectionLayer().isInitialized() instead
 */
export function isClientReady(): boolean {
  return getConnectionLayer().isInitialized();
}

/**
 * Wait for SDK client to be ready with polling
 * Use this instead of early-returning when client isn't ready
 * @param maxWaitMs Maximum time to wait in milliseconds (default 5000)
 * @param pollIntervalMs Polling interval in milliseconds (default 100)
 * @returns true if client became ready, false if timeout
 */
export async function waitForClientReady(
  maxWaitMs: number = 5000,
  pollIntervalMs: number = 100,
): Promise<boolean> {
  if (isClientReady()) return true;

  const startTime = Date.now();
  while (Date.now() - startTime < maxWaitMs) {
    await new Promise(resolve => setTimeout(resolve, pollIntervalMs));
    if (isClientReady()) {
      console.log(`[SDK] Client ready after ${Date.now() - startTime}ms`);
      return true;
    }
  }

  console.warn(`[SDK] Client not ready after ${maxWaitMs}ms timeout`);
  return false;
}
