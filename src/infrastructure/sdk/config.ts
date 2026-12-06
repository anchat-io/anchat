/**
 * SDK Configuration
 * Gateway and WebSocket settings for network-ts-sdk. Deployment values come
 * from the validated runtime config (src/config/env.ts).
 */

import { ENV } from "@/config/env";

export const SDK_CONFIG = {
  // Gateway URLs - array for failover support (first URL is primary)
  gatewayURLs: [...ENV.GATEWAY_URLS],

  // Request timeout (15 seconds) - allows for legitimate slow queries
  // Note: Only true network errors (unreachable, connection refused) trigger failover,
  // not timeouts or HTTP errors
  timeout: 15000,

  // Retry configuration (per-gateway, before failover kicks in)
  maxRetries: 1,
  retryDelayMs: 1000,
} as const;
