/**
 * When a wallet screen reads its chain data again (F18b).
 *
 * The wallet's chain data (activity, balances, NFTs) used to be read on mount, on a
 * pull, on `wallet:refresh` (this device's own confirmed transfer) and at a relay
 * pause's end — so a transfer that landed while the wallet sat open showed only at
 * the next pull. The owner's choice: read again at two FACTS, never on a timer,
 * never by polling, never by a live subscription:
 *
 *  - the screen GAINS navigation focus (not its mount: the tabs stay mounted, and
 *    the mount reads on its own — so the first focus, which is the mount's, is not
 *    an edge);
 *  - the app comes to the FRONT (from the background) while the screen is focused.
 *    A foreground while another screen is focused reads nothing here.
 *
 * One read per edge. An edge while the read of an earlier one is in flight JOINS it
 * (the same promise; nothing new is asked) — and below this, each chain read is
 * joined per chain and address across every screen (`joinWalletRead`).
 *
 * Pure: the hook (`useWalletFreshness`) feeds it focus, blur and AppState.
 */

export type FreshnessEdge = "focus" | "foreground";

/** AppState's values, as far as this cares. */
export type AppStateValue = "active" | "background" | "inactive" | "unknown" | "extension";

export interface WalletFreshnessLog {
  info: (event: string, fields: Record<string, unknown>) => void;
  warn: (event: string, fields: Record<string, unknown>) => void;
}

export class WalletFreshness {
  private focused = false;
  private focusedOnce = false;
  private wentBackground = false;
  private inFlight: Promise<void> | null = null;

  constructor(
    private readonly screen: string,
    private readonly read: (edge: FreshnessEdge) => Promise<void>,
    private readonly log: WalletFreshnessLog,
  ) {}

  /** The screen gained focus. Its first focus is its mount's: the mount reads. */
  focus(): Promise<void> | null {
    this.focused = true;
    if (!this.focusedOnce) {
      this.focusedOnce = true;
      return null;
    }
    return this.edge("focus");
  }

  blur(): void {
    this.focused = false;
  }

  /**
   * AppState changed. Coming back to `active` after the app was in the background
   * is the foreground edge; `inactive` alone (a system sheet over the app) is not
   * leaving the front.
   */
  appState(next: AppStateValue): Promise<void> | null {
    if (next === "background") {
      this.wentBackground = true;
      return null;
    }
    if (next !== "active" || !this.wentBackground) return null;
    this.wentBackground = false;
    if (!this.focused) return null;
    return this.edge("foreground");
  }

  private edge(edge: FreshnessEdge): Promise<void> {
    if (this.inFlight) {
      this.log.info("wallet.fresh_joined", { screen: this.screen, edge });
      return this.inFlight;
    }
    this.log.info("wallet.fresh_read", { screen: this.screen, edge });
    let started: Promise<void>;
    try {
      started = this.read(edge);
    } catch (err) {
      started = Promise.reject(err);
    }
    const run = started
      .catch((err: unknown) => {
        // Each read names its own failure where it is drawn (the chain's error
        // state); this says only that the edge's read threw.
        this.log.warn("wallet.fresh_read_failed", {
          screen: this.screen,
          edge,
          error: err instanceof Error ? err.name : typeof err,
        });
      })
      .finally(() => {
        if (this.inFlight === run) this.inFlight = null;
      });
    this.inFlight = run;
    return run;
  }
}
