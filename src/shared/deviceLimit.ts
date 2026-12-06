/**
 * An account holds at most `MAX_DEVICES_PER_ACCOUNT` active devices (at
 * most 5). The server refuses the one that would be the next
 * (`DEVICE_LIMIT`, with `details.limit`); this is the same fact as the client
 * knows it — before it, or after it.
 *
 * ONE SENTENCE for every place a person meets it: the joining phone told before
 * it waits, the approving phone that is about to add the 6th, a recovery that
 * could not start. A final refusal: nothing is retried, and the way out is the
 * same everywhere — remove a device from another phone.
 */
import { MAX_DEVICES_PER_ACCOUNT } from "@/data/crypto/v2/rosterPolicy";

/** The server's code for it (`oh.DeviceLimitCode`), and the chain rule's name for the same refusal. */
export const DEVICE_LIMIT_CODE = "DEVICE_LIMIT";
export const DEVICE_LIMIT_REASON = "device-limit";

/** Raised on THIS device, before anything is signed or sent: the roster it holds is full. */
export class DeviceLimitError extends Error {
  readonly limit: number;
  constructor(limit: number = MAX_DEVICES_PER_ACCOUNT) {
    super(`this account already has ${limit} devices`);
    this.name = "DeviceLimitError";
    this.limit = limit;
  }
}

/** Is this the account being full — raised here, or refused by the server? */
export function isDeviceLimit(err: unknown): boolean {
  if (err instanceof DeviceLimitError) return true;
  if (!err || typeof err !== "object") return false;
  const { code, details } = err as { code?: unknown; details?: { reason?: unknown } };
  return code === DEVICE_LIMIT_CODE || details?.reason === DEVICE_LIMIT_REASON;
}

/** The limit the refusal names, else this build's own. */
export function deviceLimitOf(err: unknown): number {
  if (err instanceof DeviceLimitError) return err.limit;
  const limit = (err as { details?: { limit?: unknown } } | null)?.details?.limit;
  return typeof limit === "number" && Number.isInteger(limit) && limit > 0
    ? limit
    : MAX_DEVICES_PER_ACCOUNT;
}

/** What the person is told. */
export function deviceLimitText(limit: number = MAX_DEVICES_PER_ACCOUNT): string {
  return `This account already has ${limit} devices. Remove one from My devices on another phone, then try again.`;
}
