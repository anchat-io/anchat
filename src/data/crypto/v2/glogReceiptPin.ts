/**
 * The group log's receipt key, as THIS build pins it.
 *
 * The config overlay's `keys/glogReceiptKeys.json`, imported as
 * `@deployment/glogReceiptKeys`, is `{ "<network>/<namespace>": { "public_keys": ["<base64>", …] } }`:
 * more than one key only during a rotation's overlap, when a client pins the old and the
 * new. The pin script (on the `tier-keys.mjs` pattern) is not written yet, so the file is
 * `{}` and every receipt is refused with a NAMED error (`GLOG_RECEIPT_KEY_NOT_PINNED`):
 * a receipt that cannot be checked is never read as one that was.
 */
// eslint-disable-next-line @typescript-eslint/triple-slash-reference -- the declaration of the Metro-resolved name must reach every type check that loads this file, the tests' included (their tsconfig takes no .d.ts from src/)
/// <reference path="../../../config/deploymentPins.d.ts" />
import receiptKeys from "@deployment/glogReceiptKeys";
import { NAMESPACE_ID } from "@/shared/oramaNetwork";
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";

export type GlogReceiptKeyRefusal =
  "GLOG_RECEIPT_KEY_NOT_PINNED" | "GLOG_RECEIPT_KEY_LIST_MALFORMED";

export class GlogReceiptKeyError extends Error {
  constructor(
    readonly code: GlogReceiptKeyRefusal,
    detail?: string,
  ) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = "GlogReceiptKeyError";
  }
}

export function readGlogReceiptPins(raw: unknown): Map<string, Uint8Array[]> {
  const bad = (reason: string) =>
    new GlogReceiptKeyError("GLOG_RECEIPT_KEY_LIST_MALFORMED", reason);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw bad("not an object");
  const pins = new Map<string, Uint8Array[]>();
  for (const [namespace, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (!NAMESPACE_ID.test(namespace)) {
      throw bad(`key ${JSON.stringify(namespace)} is not <network>/<namespace>`);
    }
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw bad(`${namespace}: not an object`);
    }
    if (Object.keys(entry).join(",") !== "public_keys") throw bad(`${namespace}: fields`);
    const list = (entry as { public_keys: unknown }).public_keys;
    if (!Array.isArray(list) || list.length === 0 || list.length > 2) {
      throw bad(`${namespace}: one key, or two during a rotation`);
    }
    pins.set(
      namespace,
      list.map(text => {
        if (typeof text !== "string") throw bad(`${namespace}: a key is not text`);
        const key = fromBase64(text);
        if (key.length !== 32 || toBase64(key) !== text)
          throw bad(`${namespace}: not a base64 Ed25519 key`);
        return key;
      }),
    );
  }
  return pins;
}

let buildPins: Map<string, Uint8Array[]> | null = null;

/** The receipt keys this build pins for `namespace` (`ENV.NAMESPACE_ID`, `<network>/<namespace>`), or `GLOG_RECEIPT_KEY_NOT_PINNED`. */
export function pinnedGlogReceiptKeys(namespace: string, raw?: unknown): Uint8Array[] {
  const pins =
    raw === undefined
      ? (buildPins ??= readGlogReceiptPins(receiptKeys as unknown))
      : readGlogReceiptPins(raw);
  const keys = pins.get(namespace);
  if (!keys) throw new GlogReceiptKeyError("GLOG_RECEIPT_KEY_NOT_PINNED", namespace);
  return keys;
}
