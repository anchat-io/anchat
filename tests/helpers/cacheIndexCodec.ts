/**
 * The cache index's stored form for specs about the index's OWN rules (account
 * switches, late writes), not about its sealing.
 *
 * `persistentCache` seals an account's index under the account's media key
 * (`sealAccountBytes`). These specs replace that seal with the identity, so the
 * stored value is `sealed1:` + base64 of the JSON — the same shape, read and
 * written here — and they need neither a held key nor the crypto core. What the
 * seal itself does is `tests/specs/media-cache-index-sealed.test.ts`.
 */

/** The two `plainMedia` functions the index uses, as identities. */
export const identitySeal = {
  sealAccountBytes: (_account: string, bytes: Uint8Array) => bytes,
  openAccountBytes: (_account: string, bytes: Uint8Array) => bytes,
};

const PREFIX = "sealed1:";

/** The stored value of an index holding `data` (`{ version, entries }`). */
export function storedIndex(data: unknown): string {
  return `${PREFIX}${Buffer.from(JSON.stringify(data)).toString("base64")}`;
}

/** The index a stored value holds. */
export function readStoredIndex(stored: string): {
  version: number;
  entries: Record<string, unknown>;
} {
  if (!stored.startsWith(PREFIX)) throw new Error("not a stored index");
  return JSON.parse(Buffer.from(stored.slice(PREFIX.length), "base64").toString("utf8"));
}
