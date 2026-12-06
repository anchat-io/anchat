/**
 * The Bitcoin ledger scan, extracted from useWalletBalance: screens join
 * the scan in flight, a scan runs at most once per interval, a failure is mapped
 * (the tier gate's locked error) before it is logged as a failed scan, and nothing
 * is kept once a scan settles. No outer timer: the SDK's per-request deadline
 * bounds the scan (btcLedgerScan.ts header).
 */
import { createBtcLedgerScanner } from "@/features/wallet/btcLedgerScan";

interface Deferred {
  resolve: () => void;
  reject: (e: unknown) => void;
}

class LockedError extends Error {}

function setup(mapError: (e: unknown) => unknown = e => e) {
  const pending: Deferred[] = [];
  const rescan = jest.fn(
    () =>
      new Promise<void>((resolve, reject) => {
        pending.push({ resolve, reject });
      }),
  );
  const info = jest.fn();
  const warn = jest.fn();
  let t = 0;
  const scanner = createBtcLedgerScanner({
    rescan,
    mapError,
    now: () => t,
    intervalMs: 120_000,
    log: { info, warn },
  });
  return { scanner, rescan, pending, info, warn, advance: (ms: number) => (t += ms) };
}

describe("the ledger scan", () => {
  it("a second caller joins the scan in flight", async () => {
    const s = setup();
    const a = s.scanner.scan("acct");
    const b = s.scanner.scan("acct");
    expect(b).toBe(a);
    expect(s.rescan).toHaveBeenCalledTimes(1);
    s.pending[0].resolve();
    await a;
    expect(s.info).toHaveBeenCalledWith("wallet.btc_scan", expect.any(Object));
  });

  it("runs at most once per interval, and again after forget or the interval", async () => {
    const s = setup();
    const scan = s.scanner.scan("acct");
    s.pending[0].resolve();
    await scan;
    await s.scanner.scan("acct");
    expect(s.rescan).toHaveBeenCalledTimes(1);
    s.scanner.forget("acct");
    void s.scanner.scan("acct");
    expect(s.rescan).toHaveBeenCalledTimes(2);
    s.pending[1].resolve();
    await Promise.resolve();
    await Promise.resolve();
    s.advance(120_000);
    void s.scanner.scan("acct");
    expect(s.rescan).toHaveBeenCalledTimes(3);
  });

  it("a failed scan rejects with its own error, is logged, and the next caller scans afresh", async () => {
    const s = setup();
    const scan = s.scanner.scan("acct");
    const boom = new Error("esplora 500");
    s.pending[0].reject(boom);
    await expect(scan).rejects.toBe(boom);
    expect(s.warn).toHaveBeenCalledWith("wallet.btc_scan_failed", expect.any(Object));
    // Nothing kept: no join of a settled scan, no interval for a failed one.
    void s.scanner.scan("acct").catch(() => undefined);
    expect(s.rescan).toHaveBeenCalledTimes(2);
  });

  it("a tier-gate refusal is mapped before any log, and is not a failed scan", async () => {
    const locked = new LockedError("locked");
    const s = setup(e => (e instanceof Error && e.message === "TIER_GATE" ? locked : e));
    const scan = s.scanner.scan("acct");
    s.pending[0].reject(new Error("TIER_GATE"));
    await expect(scan).rejects.toBe(locked);
    expect(s.warn).not.toHaveBeenCalled();
  });
});
