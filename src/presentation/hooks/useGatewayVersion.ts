/**
 * useGatewayVersion — the version the namespace gateway runs, for the About row. Reads the in-memory store the connection-time reader fills
 * (`GatewayVersion.ts`); it never asks the network from a render.
 */

import { useSyncExternalStore } from "react";
import {
  gatewayVersionStore,
  type GatewayVersionState,
} from "@/infrastructure/gateway/GatewayVersion";

export function useGatewayVersion(): GatewayVersionState {
  return useSyncExternalStore(
    gatewayVersionStore.subscribe,
    gatewayVersionStore.get,
    gatewayVersionStore.get,
  );
}
