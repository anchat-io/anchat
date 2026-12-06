/**
 * JwtRefreshAdapter — hands the SDK wallet to the JwtSessionManager, once.
 *
 * The wallet SDK reaches React through a provider, so a component has to be the
 * one to pick its instance up and give it to infrastructure. That is all this
 * does. It does NOT copy hook values (isUnlocked, activeAccount, signMessage)
 * into the manager on every render, as it used to: a copy made at
 * render time answers "what did the last render say", not "what is the wallet",
 * and a refresh that needs the wallet to sign must ask the wallet. The manager
 * reads the instance at the moment of use and is told of every state change by
 * the wallet itself (JwtSessionManager.attachWallet, walletHandle.ts).
 *
 * The provider's wallet instance is created once and never replaced, so the
 * effect runs once; the dependency is there so a replaced instance would be
 * handed over, not silently left behind.
 */

import { useEffect } from "react";
import { useWalletContext } from "@rootwallet-io/root/react";
import { getJwtSessionManager } from "@/infrastructure/auth";

export function JwtRefreshAdapter(): null {
  const { wallet } = useWalletContext();

  useEffect(() => getJwtSessionManager().attachWallet(wallet), [wallet]);

  return null;
}
