/**
 * The namespace's tier key, as THIS build pins it.
 *
 * The config overlay's `keys/tierKeys.json`, imported as `@deployment/tierKeys`, is
 * `{ "<network>/<namespace>": { "public_key": "<base64>" } }`,
 * written by `pnpm tier-keys` (the intro-keys pattern). Until the owner runs it the
 * file is `{}`, and then NOTHING about a plan can be proven: every certificate is
 * refused and every rule that needs one refuses. That is the point of the pin, so
 * the absence is a NAMED error (`TIER_KEY_NOT_PINNED`) and never a quiet `null`
 * that a caller could read as "no certificate needed" or, worse, as Free. A
 * certificate signed under any other key (a per-user key, a stranger's) is refused
 * by `verifyTierCert` against the pinned one, never by anything here.
 */
// eslint-disable-next-line @typescript-eslint/triple-slash-reference -- the declaration of the Metro-resolved name must reach every type check that loads this file, the tests' included (their tsconfig takes no .d.ts from src/)
/// <reference path="../../../config/deploymentPins.d.ts" />
import tierKeys from "@deployment/tierKeys";
import { NAMESPACE_ID } from "@/shared/oramaNetwork";
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";

type TierKeyRefusal =
  /** The build pins no tier key for this namespace: no certificate can be judged. */
  | "TIER_KEY_NOT_PINNED"
  /** `tierKeys.json` itself is not a pin list: a defect of the build. */
  | "TIER_KEY_LIST_MALFORMED";

export class TierKeyError extends Error {
  constructor(
    readonly code: TierKeyRefusal,
    detail?: string,
  ) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = "TierKeyError";
  }
}

const ED25519_PUBLIC_BYTES = 32;

/** Parse the pin list; anything that is not exactly the shape the script writes is refused. */
export function readTierKeyPins(raw: unknown): Map<string, Uint8Array> {
  const bad = (reason: string) => new TierKeyError("TIER_KEY_LIST_MALFORMED", reason);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw bad("not an object");
  const pins = new Map<string, Uint8Array>();
  for (const [namespace, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (!NAMESPACE_ID.test(namespace)) {
      throw bad(`key ${JSON.stringify(namespace)} is not <network>/<namespace>`);
    }
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw bad(`${namespace}: not an object`);
    }
    const fields = Object.keys(entry).join(",");
    if (fields !== "public_key") throw bad(`${namespace}: fields ${fields}`);
    const text = (entry as { public_key: unknown }).public_key;
    if (typeof text !== "string") throw bad(`${namespace}: public_key is not text`);
    const key = fromBase64(text);
    // One spelling: the text must be what the bytes encode to, and a key is 32 bytes.
    if (key.length !== ED25519_PUBLIC_BYTES || toBase64(key) !== text) {
      throw bad(`${namespace}: public_key is not a base64 Ed25519 key`);
    }
    pins.set(namespace, key);
  }
  return pins;
}

let buildPins: Map<string, Uint8Array> | null = null;

/**
 * The tier key this build pins for `namespace` — the network-qualified id
 * (`ENV.NAMESPACE_ID`, `<network>/<namespace>`) — or `TIER_KEY_NOT_PINNED`. `raw`
 * is for tests; the app reads the file the build carries.
 */
export function pinnedTierKey(namespace: string, raw?: unknown): Uint8Array {
  const pins =
    raw === undefined ? (buildPins ??= readTierKeyPins(tierKeys as unknown)) : readTierKeyPins(raw);
  const key = pins.get(namespace);
  if (!key) throw new TierKeyError("TIER_KEY_NOT_PINNED", namespace);
  return key;
}
