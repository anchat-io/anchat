/**
 * What paying from AnChat's own wallet needs, from the wallet SDK and the infra: the wallet, its send, the server, the account's pending
 * store, and the wallet unlocked with this device's internal password (as the
 * wallet's own send sheet does).
 */
import { useCallback, useMemo } from "react";
import { useTransaction, useWallet, useWalletContext } from "@rootwallet-io/root/react";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";
import type { PayDeps, PayWallet, WalletSend } from "./payFlow";
import { pendingPaymentsFor } from "./paymentSession";

/** This device holds no internal wallet password: nothing can be signed. */
export class WalletKeyMissingError extends Error {
  constructor() {
    super("the wallet's key is not on this device");
    this.name = "WalletKeyMissingError";
  }
}

export interface PayKit {
  deps: PayDeps | null;
  /** The connection's state, for the host to ask again on a reconnect. */
  onConnection: ((handler: (connected: boolean) => void) => () => void) | null;
  /** Unlocks the wallet and returns the password a send signs with. */
  unlock(): Promise<string>;
}

export function usePayDeps(rootId: string | null): PayKit {
  const { wallet } = useWalletContext();
  const { send } = useTransaction();
  const { unlock: unlockWallet, isUnlocked } = useWallet();
  const infra = useInfra();

  const unlock = useCallback(async (): Promise<string> => {
    // readInternalPassword (not a raw SecureStore read): it holds the
    // interrupted-migration recovery and never generates one.
    const { readInternalPassword } = await import("@/features/auth/services/WalletAuthService");
    const pwd = await readInternalPassword();
    if (!pwd) throw new WalletKeyMissingError();
    if (!isUnlocked) await unlockWallet(pwd);
    return pwd;
  }, [isUnlocked, unlockWallet]);

  const deps = useMemo((): PayDeps | null => {
    if (!wallet || !rootId || !infra) return null;
    return {
      wallet: wallet satisfies PayWallet,
      send: send satisfies WalletSend,
      rpc: infra.rpc,
      pending: pendingPaymentsFor(rootId),
      now: () => Date.now(),
    };
  }, [wallet, send, rootId, infra]);

  const onConnection = useMemo(
    () =>
      infra
        ? (handler: (connected: boolean) => void) =>
            infra.rpc.onStateChange(state => handler(state === "connected"))
        : null,
    [infra],
  );

  return { deps, unlock, onConnection };
}
