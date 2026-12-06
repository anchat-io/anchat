/**
 * The lifetimes THIS build mints device credentials and roster links with — the production policy, unless a test build sets
 * `EXPO_PUBLIC_DEV_CREDENTIAL_LIFETIME_MS` to watch a companion lapse.
 *
 * Only the minting changes. Every verifier, here and on the server, holds
 * every credential to the protocol's 90-day bound (`rosterPolicy.ts`).
 */

import { ENV } from "./env";
import {
  assertPolicyOnGrid,
  PRODUCTION_POLICY,
  type LifetimePolicy,
} from "@/data/crypto/v2/rosterPolicy";

export const LIFETIME_POLICY: LifetimePolicy = assertPolicyOnGrid(
  ENV.DEV_CREDENTIAL_LIFETIME_MS === null
    ? PRODUCTION_POLICY
    : {
        ...PRODUCTION_POLICY,
        credentialLifetimeMs: ENV.DEV_CREDENTIAL_LIFETIME_MS,
        // In proportion, as production's day is to its 90 days: a test build
        // living an hour must not date every link to the start of the day.
        // Whole: `env.ts` holds the lifetime to a multiple of 90 s.
        signedTimeQuantumMs: ENV.DEV_CREDENTIAL_LIFETIME_MS / 90,
      },
);
