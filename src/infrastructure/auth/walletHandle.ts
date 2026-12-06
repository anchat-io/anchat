/**
 * The wallet as the session manager reads it.
 *
 * The manager used to be handed a COPY of three React hook values by
 * JwtRefreshAdapter, kept in a field, and read that copy when a refresh needed
 * the wallet to sign. A copy made at render time answers "what did the last
 * render say", not "what is the wallet", and it had three flaws:
 *
 *  - it could not be told from "nobody has handed me anything yet": the empty
 *    value and a wallet that is genuinely locked were the same bytes;
 *  - it was wrong whenever the hook lagged the wallet (the stale-true / stale-
 *    false class that was patched twice, with `markWalletUnlocked` and a cached
 *    `isUnlocked` rewrite);
 *  - nothing told the manager the wallet had become usable, so a refresh that
 *    had failed for want of the wallet waited for an unrelated trigger.
 *
 * The manager now holds the wallet itself, through this narrow structural
 * handle (the SDK's `Wallet` satisfies it), and reads it at the moment of use.
 */

interface SDKAccountLite {
  id: string;
  addresses: {
    solana?: string;
    evm?: string;
  };
}

type SignMessageFn = (input: {
  message: string;
  chain: "solana" | "evm";
  password: string;
  accountId?: string;
}) => Promise<{ signature: string; address: string } | null | undefined>;

/** What the manager needs from the SDK wallet, and nothing else. */
export interface WalletHandle {
  getState(): { isUnlocked: boolean };
  /** The active account; `undefined` while locked or when none is selected. */
  getActiveAccount(): SDKAccountLite | undefined;
  signMessage: SignMessageFn;
  /** Called after every wallet state change; returns the unsubscribe. */
  onStateChange(listener: () => void): () => unknown;
}

/**
 * Why the wallet can or cannot sign right now. Four facts, four values: they
 * call for four different answers, and a log line that cannot tell them apart
 * cannot be diagnosed.
 *
 *  - `not_attached`  the session manager was never handed a wallet
 *  - `locked`        the wallet is attached and not unlocked
 *  - `no_account`    unlocked, with no account selected to sign for
 *  - `ready`         unlocked, with an active account
 */
export type WalletFact = "not_attached" | "locked" | "no_account" | "ready";

/**
 * What a refresh can be OWED to: a wallet that cannot sign, or one whose active
 * account is not the account the session is signed in as (an account switch
 * under way). The second is a fact about the wallet AND the session, so it is
 * not a `WalletFact`.
 */
export type OwedFact = Exclude<WalletFact, "ready"> | "wrong_account";

/** One read of the wallet: the fact, and with `ready` what it was read from. */
type WalletReading =
  | { fact: "ready"; wallet: WalletHandle; account: SDKAccountLite }
  | { fact: Exclude<WalletFact, "ready"> };

export function readWallet(wallet: WalletHandle | null): WalletReading {
  if (!wallet) return { fact: "not_attached" };
  if (!wallet.getState().isUnlocked) return { fact: "locked" };
  const account = wallet.getActiveAccount();
  return account ? { fact: "ready", wallet, account } : { fact: "no_account" };
}

export function walletFactOf(wallet: WalletHandle | null): WalletFact {
  return readWallet(wallet).fact;
}

/** One line a person reading the log can act on. */
export function describeWalletFact(fact: WalletFact | OwedFact): string {
  switch (fact) {
    case "wrong_account":
      return "the wallet's active account is not the account this session is signed in as (a switch is under way)";
    case "not_attached":
      return "the session manager has not been handed the wallet (JwtRefreshAdapter has not attached it)";
    case "locked":
      return "the wallet is attached but locked";
    case "no_account":
      return "the wallet is unlocked but has no active account";
    case "ready":
      return "the wallet is unlocked with an active account";
  }
}
