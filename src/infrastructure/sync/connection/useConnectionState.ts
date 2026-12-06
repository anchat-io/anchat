/**
 * useConnectionState - React hook for subscribing to connection state
 *
 * Usage:
 * ```typescript
 * function MyComponent() {
 *   const { state, gateway } = useConnectionState();
 *
 *   return <Text>{state === "reconnecting" ? "Reconnecting" : "Connected"}</Text>;
 * }
 * ```
 */

import { useState, useEffect } from "react";
import { getConnectionLayer, ConnectionState } from "./ConnectionLayer";

interface UseConnectionStateReturn {
  /** Current connection state */
  state: ConnectionState;
  /** Current gateway URL */
  gateway: string;
  /** Whether the connection is in reconnecting state */
  isReconnecting: boolean;
}

/**
 * Hook to subscribe to ConnectionLayer state changes
 */
export function useConnectionState(): UseConnectionStateReturn {
  const connectionLayer = getConnectionLayer();

  const [state, setState] = useState<ConnectionState>(
    connectionLayer.isInitialized() ? connectionLayer.getState() : "connected",
  );
  const [gateway, setGateway] = useState<string>(
    connectionLayer.isInitialized()
      ? connectionLayer.getCurrentGateway()
      : connectionLayer.getAllGateways()[0] || "",
  );

  useEffect(() => {
    const handleStateChange = (data: { state: ConnectionState; gateway: string }) => {
      setState(data.state);
      setGateway(data.gateway);
    };

    connectionLayer.on("state_changed", handleStateChange);

    // Sync initial state
    if (connectionLayer.isInitialized()) {
      setState(connectionLayer.getState());
      setGateway(connectionLayer.getCurrentGateway());
    }

    return () => {
      connectionLayer.off("state_changed", handleStateChange);
    };
  }, [connectionLayer]);

  return {
    state,
    gateway,
    isReconnecting: state === "reconnecting",
  };
}

export type { UseConnectionStateReturn };
