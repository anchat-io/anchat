/**
 * The wallet's Solana NFTs read live at the app's foreground and at an incoming
 * transfer seen on any screen: the rule is `NftLiveReread`
 * (nftLiveReread.ts). Mounted once, in AuthProvider, while the device serves the
 * account; nothing runs on a timer.
 */
import { useEffect, useRef } from "react";
import { DeviceEventEmitter } from "react-native";
import { useAccount } from "@rootwallet-io/root/react";
import { authStore } from "@/state/stores/authStore";
import { logger } from "@/infrastructure/logger";
import { onAppStanding } from "@/infrastructure/lifecycle/appExcursion";
import { NftLiveReread, nftListsMounted } from "../nftLiveReread";
import { readAndNoteSolanaNfts } from "../nftHoldingsWatch";
import { relayPausedUntil } from "../relayPause";
import { WALLET_CHAIN_RECEIVED_EVENT, WALLET_NFTS_EDGE_EVENT } from "../nftChains";

export function useNftLiveReread({ ready }: { ready: boolean }): void {
  const { activeAccount } = useAccount();
  // Read where the reads run: an account switch must not re-register the listeners.
  const activeSolRef = useRef<string | null>(null);
  activeSolRef.current = activeAccount?.addresses?.solana || null;

  useEffect(() => {
    if (!ready) return;
    const ctl = new NftLiveReread({
      addresses: () => {
        const out: string[] = [];
        if (activeSolRef.current) out.push(activeSolRef.current);
        // The sign-in wallet holds the tier, even while another account is active.
        const auth = authStore.getState();
        if (auth.chainType === "solana" && auth.walletAddress) out.push(auth.walletAddress);
        return out;
      },
      read: (address, mode) => readAndNoteSolanaNfts(address, mode),
      paused: () => relayPausedUntil("helius", Date.now()) !== null,
      listsMounted: nftListsMounted,
      edge: () => DeviceEventEmitter.emit(WALLET_NFTS_EDGE_EVENT),
      log: {
        info: (event, fields) => logger.info(event, fields),
        warn: (event, fields) => logger.warn(event, fields),
      },
    });
    // The user's leave and return (`onAppStanding`): a held excursion (a photo picker, the
    // camera) is neither, and reads nothing again.
    const offStanding = onAppStanding(edge => {
      void ctl.appState(edge === "return" ? "active" : "background");
    });
    const received = DeviceEventEmitter.addListener(
      WALLET_CHAIN_RECEIVED_EVENT,
      (chain: unknown) => {
        void ctl.received(chain);
      },
    );
    return () => {
      offStanding();
      received.remove();
    };
  }, [ready]);
}
