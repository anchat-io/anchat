// App provider composition
import { WalletProvider } from "@rootwallet-io/root/react";

import { PortalProvider } from "@/ui/Portal";

// Prefixed storage — each rootId gets its own namespace in the phone store
import { walletStorage } from "@/infrastructure/sdk/PrefixedWalletStorage";
import {
  BTC_RPC_BASE,
  btcRpcRequest,
  gatewayFunctionUrl,
  surfaceRawTierGate,
} from "@/features/wallet/rpc/walletRpc";
import { relayedFetch } from "@/features/wallet/relayPause";
import { gatewayFetch } from "@/infrastructure/sdk/gatewayFetch";
import type { noStoreFetch } from "@/infrastructure/sdk/noStoreFetch";
import { PendingTxWatcher } from "@/features/wallet/components/PendingTxWatcher";
import { JwtRefreshAdapter } from "@/features/auth/components/JwtRefreshAdapter";
import { WalletAutoUnlockAgent } from "@/features/auth/components/WalletAutoUnlockAgent";
import { SessionRecoveryBanner } from "@/features/auth/components/SessionRecoveryBanner";
import { Buffer } from "buffer";
import React, { ReactNode } from "react";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { KeyboardProvider } from "react-native-keyboard-controller";
import { ActiveConversationProvider } from "../contexts/ActiveConversationContext";
import { BlockedUsersProvider } from "../contexts/BlockedUsersContext";
import { ConversationsProvider } from "../contexts/ConversationsContext";
import { LocationProvider } from "../contexts/LocationContext";
import { MessageRequestsProvider } from "../contexts/MessageRequestsContext";
import { SummariesProvider } from "../contexts/SummariesContext";
import { UsersProvider } from "../contexts/UsersContext";
import { ThemeProvider } from "@/ui/theme";
import { ReducedMotionSync } from "@/ui/motion/ReducedMotionSync";
import { AlertProvider } from "../contexts/AlertContext";
import { AuthProvider } from "./AuthProvider";
import { BiometricAuthProvider } from "./BiometricAuthContext";
import { BootstrapProvider } from "./BootstrapProvider";
import { EncryptionSetupProvider } from "./EncryptionSetupContext";
import { TouchRevealProvider } from "@/features/touchReveal";

/** The wallet SDK's Solana endpoint: our raw-HTTP Helius relay. */
const SOLANA_RPC_URL = gatewayFunctionUrl("rpc-solana-http");

interface AppProvidersProps {
  children: ReactNode;
}

export function AppProviders({ children }: AppProvidersProps) {
  return (
    // statusBarTranslucent/navigationBarTranslucent declare the app's
    // edge-to-edge reality instead of relying on the lib's runtime detection
    // (DeviceInfo.isEdgeToEdge is false on Android < 15, where the missing
    // props make the lib consume the top inset natively).
    <KeyboardProvider statusBarTranslucent navigationBarTranslucent>
      <GestureHandlerRootView style={{ flex: 1 }}>
        <ThemeProvider>
          {/* reanimated's ReduceMotion.System follows the OS setting live. */}
          <ReducedMotionSync />
          {/* PortalProvider must be INSIDE ThemeProvider (and any other context the
              portal-rendered content depends on), otherwise components rendered via
              <Portal/> can't access the theme context. */}
          <PortalProvider>
            <AlertProvider>
              <BiometricAuthProvider>
                <EncryptionSetupProvider>
                  <WalletProvider
                    config={{
                      chains: ["solana", "ethereum", "base", "bitcoin"],
                      rpc: {
                        // Solana RPC routes through our own raw-HTTP proxy
                        // (rpc-solana-http) so the paid Helius key lives in a
                        // namespace secret, never the bundle. The SDK's
                        // Solana client posts plain JSON-RPC to it through the
                        // custom `fetch` below.
                        solana: SOLANA_RPC_URL,
                        // EVM RPC routes through our own raw-HTTP Alchemy proxy
                        // (rpc-evm-http) — the EVM twin of rpc-solana-http — so
                        // the paid Alchemy key lives in a namespace secret, never
                        // the bundle. ONE function serves both chains: a
                        // raw_http function can read only its body (no headers/
                        // query), so the chain is injected into the body by the
                        // custom `fetch` below; the ?chain= marker here is just
                        // how that fetch tells ethereum/base apart.
                        ethereum: gatewayFunctionUrl("rpc-evm-http") + "?chain=ethereum",
                        base: gatewayFunctionUrl("rpc-evm-http") + "?chain=base",
                        // Bitcoin (Esplora REST) through our own rpc-btc-http, so
                        // the Bitcoin explorer sees the gateway, never the phone. The SDK
                        // appends each request's path to this base; the custom
                        // `fetch` below carries it in the body.
                        bitcoin: BTC_RPC_BASE,
                      },
                      // Custom fetch. Since SDK 0.3 EVERY
                      // request the SDK makes goes through it (Solana RPC, token
                      // prices and NFT metadata included), so this is the one
                      // place the wallet's traffic is routed.
                      //
                      // The SDK's Solana JSON-RPC goes to rpc-solana-http as it
                      // is, with gatewayFetch (the JWT, a 401 renewed and sent
                      // again) and held while the Helius budget is paused.
                      //
                      // EVM SDK RPC: wraps
                      // the bare JSON-RPC ethers would POST as { chain, rpc } so
                      // the single rpc-evm-http function can route it. Sent with
                      // gatewayFetch: the session's JWT, a 401 renewed and sent
                      // again, so a mid-refresh session does not fail the wallet.
                      //
                      // The SDK's Bitcoin REST (the HD ledger's gap scans, fee
                      // quotes, broadcasts) goes to rpc-btc-http the same way: a
                      // raw_http function reads only its body, so the request's
                      // method, path and body travel in it. It went to
                      // mempool.space straight from the phone, and since 0.200 a
                      // scan asks about ~40 of the account's addresses at once.
                      // The caller's signal is passed on: it is how the SDK's own
                      // timeout ends a request. Any other URL is refused — the
                      // SDK has no other traffic that may leave unrouted.
                      fetch: (async (input: any, init?: any) => {
                        const url = typeof input === "string" ? input : String(input?.url ?? input);
                        // ethers' getUrlFunc passes the JSON-RPC body as a
                        // Uint8Array, NOT a string — decode it before re-wrapping.
                        // (The prior String(init.body) produced byte-list garbage →
                        // JSON.parse threw → "Failed to connect to RPC".)
                        const b = init?.body;
                        const bodyText =
                          typeof b === "string" ? b : b ? Buffer.from(b).toString("utf8") : "";
                        // Each relay is held while its provider's budget is paused,
                        // and a budget refusal records the pause (relayPause.ts):
                        // the SDK fails its call, and the wallet's hooks name it.
                        if (url.startsWith(BTC_RPC_BASE + "/")) {
                          return surfaceRawTierGate(
                            await relayedFetch("esplora", () =>
                              gatewayFetch(
                                ...btcRpcRequest(
                                  init?.method ?? "GET",
                                  url.slice(BTC_RPC_BASE.length),
                                  bodyText,
                                  init?.signal,
                                ),
                              ),
                            ),
                            "bitcoin",
                          );
                        }
                        if (url === SOLANA_RPC_URL) {
                          return relayedFetch("helius", () =>
                            gatewayFetch(url, {
                              method: init?.method ?? "POST",
                              headers: { "Content-Type": "application/json" },
                              body: bodyText,
                              signal: init?.signal,
                            }),
                          );
                        }
                        const m = url.match(/[?&]chain=(ethereum|base)/);
                        if (!m) {
                          throw new Error(
                            `[WalletProvider] the wallet SDK requested an unrouted URL (${new URL(url).host})`,
                          );
                        }
                        const rpc = bodyText ? JSON.parse(bodyText) : {};
                        return surfaceRawTierGate(
                          await relayedFetch("alchemy", () =>
                            gatewayFetch(gatewayFunctionUrl("rpc-evm-http"), {
                              method: "POST",
                              headers: { "Content-Type": "application/json" },
                              body: JSON.stringify({ chain: m[1], rpc }),
                            }),
                          ),
                          m[1] as "ethereum" | "base",
                        );
                      }) as typeof noStoreFetch,
                      storage: walletStorage,
                      autoLockTimeout: 0,
                    }}
                  >
                    <TouchRevealProvider>
                      <>
                        <PendingTxWatcher />
                        {/* WalletAutoUnlockAgent unlocks the wallet for a session that
                            is already authenticated on a cold start (see
                            WalletAutoUnlockAgent.tsx). */}
                        <WalletAutoUnlockAgent />
                        {/* JwtRefreshAdapter hands the wallet instance to the
                            JwtSessionManager once; the manager reads it where it
                            is used and is told of its state changes (src/infrastructure/auth/walletHandle.ts). */}
                        <JwtRefreshAdapter />
                        <AuthProvider>
                          <BootstrapProvider>
                            <ActiveConversationProvider>
                              {/* OPTIMIZATION: Single instance of summaries/message requests for entire app */}
                              {/* Prevents duplicate subscriptions and queries from multiple screens */}
                              <SummariesProvider>
                                <ConversationsProvider>
                                  <UsersProvider>
                                    <MessageRequestsProvider>
                                      <BlockedUsersProvider>
                                        <LocationProvider>{children}</LocationProvider>
                                      </BlockedUsersProvider>
                                    </MessageRequestsProvider>
                                  </UsersProvider>
                                </ConversationsProvider>
                              </SummariesProvider>
                            </ActiveConversationProvider>
                          </BootstrapProvider>
                        </AuthProvider>
                        {/* Visible recovery state (locked/recovering)
                                              so an authenticated-but-wallet-locked session is never a
                                              silent zombie. Overlays on top of children. */}
                        <SessionRecoveryBanner />
                      </>
                    </TouchRevealProvider>
                  </WalletProvider>
                </EncryptionSetupProvider>
              </BiometricAuthProvider>
            </AlertProvider>
          </PortalProvider>
        </ThemeProvider>
      </GestureHandlerRootView>
    </KeyboardProvider>
  );
}
