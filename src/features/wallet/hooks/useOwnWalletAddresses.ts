/**
 * useOwnWalletAddresses — records what the unlocked wallet derives from the
 * seed as this account's own rows of `wallets` (`recordOwnAddresses`, the one
 * writer), on every device, once the account is live.
 *
 * Every sign-in unlocks the wallet (it signs the session), so a device admitted
 * later, a recovered one and one past the events log's horizon all record them.
 * A record that changes emits `wallets_changed`, and the account's primary
 * announces the change to its contacts. Nothing is written while the wallet is
 * locked or its active account is not the signed-in identity.
 */
import { useEffect, useRef } from "react";
import { useAccount } from "@rootwallet-io/root/react";
import { useAuthUser } from "@/shared/hooks";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";
import { recordOwnAddresses } from "@/core/use-cases/wallets/ownAddresses";
import { logger } from "@/infrastructure/logger";
import { appInfraState } from "@/infrastructure/infraLifecycle";

export function useOwnWalletAddresses({
  userId,
  live,
}: {
  userId: string | undefined;
  live: boolean;
}): void {
  const infra = useInfra();
  const { activeAccount } = useAccount();
  const auth = useAuthUser();
  const solana = activeAccount?.addresses.solana || null;
  const evm = activeAccount?.addresses.evm || null;
  const bitcoin = activeAccount?.addresses.bitcoin || null;
  const identity = auth.userId === userId ? auth.walletAddress : null;

  /** The (account, derived address) last said to be another account's: said once, not per run. */
  const saidNotThis = useRef<string | null>(null);

  useEffect(() => {
    if (!infra || !userId || !live || !solana || !identity) return;
    // The infra written into must be THIS account's: `useInfra()` is whichever
    // stack is promoted, and in a switch the wallet and auth may already name the next account
    // while the last one's stack is still current — its database would get the next account's
    // rows. The lifecycle pairs a stack with its account; a mismatch writes nothing, and the
    // effect runs again when the stack changes.
    // MUTATION: `infra` written without the check — B's addresses land in A's database.
    const app = appInfraState();
    if (app.state !== "live" || app.userId !== userId || app.infra !== infra) return;
    // The wallet's active account is another one (an imported key, another index): nothing is
    // written, and it is said once for that address, not at every run.
    if (solana !== identity) {
      const key = `${userId}\u0000${solana}`;
      if (saidNotThis.current !== key) {
        saidNotThis.current = key;
        logger.warn("wallets.own_not_this_account", {});
      }
      return;
    }
    void recordOwnAddresses(
      { userId, identity, derived: { solana, evm, bitcoin } },
      { db: infra.db },
    )
      .then(outcome => logger.info("wallets.own_derived", { outcome }))
      .catch(err => logger.error("wallets.own_record_failed", err));
  }, [infra, userId, live, identity, solana, evm, bitcoin]);
}
