/**
 * The Bitcoin ledger scan, shared by every screen that reads the balance
 * (extracted from useWalletBalance).
 *
 * A second caller joins the scan in flight; a scan runs at most every
 * `intervalMs` per account; a failure is mapped (the tier gate's locked error)
 * before anything logs it as a failed scan.
 *
 * WHAT BOUNDS IT. No timer of ours: the scan always settles, by facts of the SDK
 * (Root Wallet root-core 0.3.2). Every Esplora request runs under BitcoinProvider's
 * own deadline (`DEFAULT_TIMEOUT_MS`, 30 s, armed when the request is sent, not
 * while it queues; our relay fetch passes the SDK's signal through, and the
 * gateway RPC has its own round-trip bound), and a timed-out request fails the
 * scan rather than being retried. A 5xx is retried at most twice (`MAX_RETRIES`),
 * and BitcoinRequestBudget's 429 wait is its Retry-After (30 s by default). An
 * outer timer would only guard a hypothetical, and could abandon a slow scan that
 * is still progressing and start a second one, doubling requests to an explorer
 * billed per request.
 */

export interface BtcLedgerScannerDeps {
  rescan: (accountId: string) => Promise<void>;
  /** A rescan failure as the caller should see it (the tier gate's locked error). */
  mapError: (err: unknown) => unknown;
  now: () => number;
  intervalMs: number;
  log: {
    info: (event: string, fields: Record<string, unknown>) => void;
    warn: (event: string, fields: Record<string, unknown>) => void;
  };
}

export interface BtcLedgerScanner {
  /** Scan the account's ledger, joining one in flight; at most every `intervalMs`. */
  scan(accountId: string): Promise<void>;
  /** Forget the last scan's time, so the next read scans again. */
  forget(accountId: string): void;
}

export function createBtcLedgerScanner(deps: BtcLedgerScannerDeps): BtcLedgerScanner {
  // Scans in flight, per account: a second caller joins; nothing is kept once it
  // settles, so this is not a cache.
  const inFlight = new Map<string, Promise<void>>();
  const scannedAt = new Map<string, number>();

  const scan = (accountId: string): Promise<void> => {
    const running = inFlight.get(accountId);
    if (running) return running;
    const last = scannedAt.get(accountId);
    if (last !== undefined && deps.now() - last < deps.intervalMs) return Promise.resolve();
    const startedAt = deps.now();

    const entry: Promise<void> = deps
      .rescan(accountId)
      .then(
        () => {
          scannedAt.set(accountId, deps.now());
          deps.log.info("wallet.btc_scan", { ms: deps.now() - startedAt });
        },
        (err: unknown) => {
          const mapped = deps.mapError(err);
          if (mapped === err) {
            deps.log.warn("wallet.btc_scan_failed", {
              ms: deps.now() - startedAt,
              error: err instanceof Error ? err.name : typeof err,
            });
          }
          throw mapped;
        },
      )
      .finally(() => {
        if (inFlight.get(accountId) === entry) inFlight.delete(accountId);
      });
    inFlight.set(accountId, entry);
    return entry;
  };

  return {
    scan,
    forget: accountId => {
      scannedAt.delete(accountId);
    },
  };
}
