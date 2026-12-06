/** The three errors a refresh tells itself apart by (moved out of JwtSessionManager). */

export function isWalletLockedError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; name?: unknown };
  return e.code === "WALLET_LOCKED" || e.name === "WalletError";
}

export function makeWalletLockedError(): Error & { code: string } {
  const err = new Error("Wallet is locked") as Error & { code: string };
  err.code = "WALLET_LOCKED";
  return err;
}

/** Tier 1 was not attempted: no refresh token is stored for the account. */
export class NoRefreshTokenStored extends Error {
  constructor() {
    super("no refresh token is stored for this account");
    this.name = "NoRefreshTokenStored";
  }
}

/** The refresh was dropped after the wallet signed, before the signature was sent. */
export class RefreshAbandoned extends Error {
  constructor(readonly reason: string) {
    super(`the refresh was abandoned after signing: ${reason}`);
    this.name = "RefreshAbandoned";
  }
}
