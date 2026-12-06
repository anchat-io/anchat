/**
 * Encryption Setup Context
 * Tracks when encryption recovery is needed (seed missing)
 * useAuthFlow handles the actual recovery UI flow
 */

import React, { createContext, ReactNode, useCallback, useState } from "react";

interface EncryptionSetupContextType {
  /** True when user needs to enter/create recovery phrase */
  needsRecovery: boolean;
  /** Set recovery needed state */
  setNeedsRecovery: (needed: boolean) => void;
  /** User ID that needs recovery (for context) */
  recoveryUserId: string | null;
  /** Set the user ID needing recovery */
  setRecoveryUserId: (userId: string | null) => void;
  /** Clear recovery state after successful recovery */
  clearRecovery: () => void;
}

const EncryptionSetupContext = createContext<EncryptionSetupContextType | undefined>(undefined);

interface EncryptionSetupProviderProps {
  children: ReactNode;
}

/**
 * Provider for encryption setup state
 * When encryption init fails, this flag is set and useAuthFlow redirects to recovery
 */
export function EncryptionSetupProvider({ children }: EncryptionSetupProviderProps) {
  const [needsRecovery, setNeedsRecovery] = useState(false);
  const [recoveryUserId, setRecoveryUserId] = useState<string | null>(null);

  const clearRecovery = useCallback(() => {
    setNeedsRecovery(false);
    setRecoveryUserId(null);
  }, []);

  const value: EncryptionSetupContextType = {
    needsRecovery,
    setNeedsRecovery,
    recoveryUserId,
    setRecoveryUserId,
    clearRecovery,
  };

  return (
    <EncryptionSetupContext.Provider value={value}>{children}</EncryptionSetupContext.Provider>
  );
}

/**
 * Hook to use encryption setup context
 */
export function useEncryptionSetup(): EncryptionSetupContextType {
  const context = React.useContext(EncryptionSetupContext);
  if (!context) {
    throw new Error("useEncryptionSetup must be used within EncryptionSetupProvider");
  }
  return context;
}
