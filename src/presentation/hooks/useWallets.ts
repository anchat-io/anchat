/**
 * useWallets — local-first, READ-ONLY wrapper.
 * Wallets are written only during the auth flow (user.create writes the Solana
 * identity and the seed-derived EVM/BTC receive addresses in one commit), before infra is bootstrapped. At runtime wallets are read-only — there is no
 * per-wallet add/remove UI (an account's wallets are all derived from one root
 * seed and tied to one user_id; removing the whole account is the vanish flow).
 */

import { useCallback, useMemo, useState } from "react";
import type { Wallet } from "@/db/types";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";

interface UseWalletsReturn {
  wallets: Wallet[];
  loading: boolean;
  error: Error | null;
  getWallets: (userId: string) => Promise<Wallet[]>;
  refresh: (userId: string) => Promise<void>;
}

function tryGetInfra() {
  try {
    return getLocalFirstInfra();
  } catch {
    return null;
  }
}

export function useWallets(): UseWalletsReturn {
  const [wallets, setWallets] = useState<Wallet[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  const getWallets = useCallback(async (userId: string): Promise<Wallet[]> => {
    try {
      setLoading(true);
      setError(null);
      const infra = tryGetInfra();
      // tryGetInfra returns null pre-bootstrap (e.g. early auth flow); short-
      // circuit to an empty list — wallets aren't readable until the user
      // has signed in anyway.
      if (!infra) {
        setWallets([]);
        return [];
      }
      const rows = await infra.db.getAll<Wallet>(
        `SELECT * FROM wallets WHERE user_id = ? ORDER BY is_primary DESC, created_at ASC`,
        [userId],
      );
      setWallets(rows);
      return rows;
    } catch (err) {
      setError(err as Error);
      setWallets([]);
      throw err;
    } finally {
      setLoading(false);
    }
  }, []);

  const refresh = useCallback(
    async (userId: string): Promise<void> => {
      await getWallets(userId);
    },
    [getWallets],
  );

  return useMemo(
    () => ({ wallets, loading, error, getWallets, refresh }),
    [wallets, loading, error, getWallets, refresh],
  );
}
