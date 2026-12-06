/**
 * Connection Layer - Single source of truth for gateway management
 */

export {
  ConnectionLayer,
  getConnectionLayer,
  resetConnectionLayer,
  type ConnectionState,
} from "./ConnectionLayer";

export { useConnectionState, type UseConnectionStateReturn } from "./useConnectionState";

export { useNetworkStatus, type UseNetworkStatusReturn } from "./useNetworkStatus";

export {
  useConnectionStatusLabel,
  type ConnectionStatusLabel,
  type ConnectionStatusMode,
} from "./useConnectionStatusLabel";
