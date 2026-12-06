/**
 * A send's failure as the log takes it.
 *
 * The SDK wraps the error that stopped a send: an NFT send that could not be
 * built arrives as `SDKError` / `TRANSACTION_FAILED` with the `MetaplexError`
 * in `details`, and that error carries the one that actually failed (a DAS
 * answer it refused, a network failure) in its own `details` or `cause`. Logging only
 * the outer name and code left a compressed-NFT failure undecidable from the
 * device log: the SDK's fault and a module the bundle could not evaluate read
 * the same.
 *
 * So the log takes every level's name and code, and the innermost error's
 * message with addresses, signatures and hashes masked. Never the raw object.
 */

/** Deepest level followed: the SDK nests two or three, a cycle never ends. */
const MAX_DEPTH = 5;
const MAX_MESSAGE = 240;

export interface SendFailureLevel {
  name: string;
  code: string | null;
}

/** A type, not an interface: it is the logger's field record (`Record<string, unknown>`). */
export type SendFailureFields = {
  name: string;
  code: unknown;
  /** The wrapped errors under the outer one, outermost first; empty when none. */
  causes: SendFailureLevel[];
  /** The innermost error's message, masked and bounded; null when it has none. */
  innermost_message: string | null;
};

function innerOf(err: unknown): unknown {
  if (err === null || typeof err !== "object") return undefined;
  const e = err as { details?: unknown; cause?: unknown };
  if (e.details instanceof Error) return e.details;
  if (e.cause instanceof Error) return e.cause;
  return undefined;
}

/** Base58 keys and signatures, 0x addresses and hashes: never in the log. */
export function maskChainValues(text: string): string {
  return text.replace(/0x[0-9a-fA-F]{16,}/g, "0x…").replace(/[1-9A-HJ-NP-Za-km-z]{32,}/g, "<b58>");
}

export function sendFailureFields(err: unknown): SendFailureFields {
  const causes: SendFailureLevel[] = [];
  let innermost: unknown = err;
  let next = innerOf(err);
  while (next !== undefined && causes.length < MAX_DEPTH) {
    const code = (next as { code?: unknown }).code;
    causes.push({
      name: (next as Error).name,
      code: typeof code === "string" ? code : null,
    });
    innermost = next;
    next = innerOf(next);
  }
  const message = innermost instanceof Error ? innermost.message : null;
  return {
    name: err instanceof Error ? err.name : typeof err,
    code: (err as { code?: unknown } | null)?.code ?? null,
    causes,
    innermost_message: message ? maskChainValues(message).slice(0, MAX_MESSAGE) : null,
  };
}
