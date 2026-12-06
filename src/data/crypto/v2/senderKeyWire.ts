/**
 * Serializing a sender chain for storage.
 *
 * Writer and reader in one file, the same discipline as `ratchetSessionWire`,
 * and strict for the same reason: a field the reader drops comes back as a
 * chain that looks fine and then cannot open a message whose key it silently
 * lost. A blob that cannot be read exactly is refused rather than
 * half-restored.
 *
 * ONE FORMAT, TWO ROLES. A row is ours or a peer's, and the difference is the
 * half of the signing key it carries — a seed when we send, a public key when
 * we read. `role` names it explicitly instead of letting a reader infer it
 * from which field happens to be present: inferring would make a truncated
 * blob look like the other role rather than like damage.
 */

import { fromBase64, toBase64 } from "../utils/encoding";
import type { OwnSenderKey, PeerSenderKey, SkippedGroupKey } from "./senderKey";

/**
 * Bumped when the shape changes; an unknown version refuses to load.
 *
 * 2: a peer chain carries the keys it walked past. A version-1
 * row is read as exactly what it was — a chain that kept none — which is a
 * faithful reading of that format, not a default standing in for a field.
 *
 * 3: our own chain carries the server time it was minted at, so
 * periodic rotation can measure its age. A version-1 or -2 own row has no such
 * time and is read as exactly that — `mintedAtMs: null`, "age not known" —
 * never as time zero, which would read as a key 56 years old.
 */
const STATE_VERSION = 3;
const READABLE_VERSIONS = new Set([1, 2, 3]);

export type StoredSenderKey =
  { role: "own"; key: OwnSenderKey } | { role: "peer"; key: PeerSenderKey };

class SenderKeyWireError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SenderKeyWireError";
  }
}

export function serializeSenderKey(stored: StoredSenderKey): string {
  const k = stored.key;
  if (stored.role === "own" && stored.key.mintedAtMs === null) {
    // A key of unknown age is replaced at the next send, never stepped and
    // saved; a writer that reaches here has stepped one.
    throw new SenderKeyWireError("an own sender key without a mint time cannot be written");
  }
  const common = {
    version: STATE_VERSION,
    role: stored.role,
    group_id: k.groupId,
    sender_user_id: k.senderUserId,
    sender_device_id: k.senderDeviceId,
    epoch: k.epoch,
    chain_key: toBase64(k.chainKey),
    message_number: k.messageNumber,
  };
  return JSON.stringify(
    stored.role === "own"
      ? {
          ...common,
          signing_seed: toBase64(stored.key.signingSeed),
          group_state_hash: toBase64(stored.key.groupStateHash),
          minted_at_ms: stored.key.mintedAtMs,
        }
      : {
          ...common,
          signing_public_key: toBase64(stored.key.signingPublicKey),
          skipped: stored.key.skipped.map(k => ({
            n: k.messageNumber,
            key: toBase64(k.messageKey),
            at: k.storedAtMs,
          })),
        },
  );
}

export function parseSenderKey(blob: string): StoredSenderKey {
  let raw: unknown;
  try {
    raw = JSON.parse(blob);
  } catch {
    throw new SenderKeyWireError("sender key state is not valid JSON");
  }
  if (typeof raw !== "object" || raw === null) {
    throw new SenderKeyWireError("sender key state is not an object");
  }
  const w = raw as Record<string, unknown>;
  if (!READABLE_VERSIONS.has(w.version as number)) {
    throw new SenderKeyWireError(`unsupported sender key state version ${String(w.version)}`);
  }

  const base = {
    groupId: text(w.group_id, "group_id"),
    senderUserId: text(w.sender_user_id, "sender_user_id"),
    senderDeviceId: text(w.sender_device_id, "sender_device_id"),
    epoch: count(w.epoch, "epoch"),
    chainKey: fromBase64(text(w.chain_key, "chain_key")),
    messageNumber: count(w.message_number, "message_number"),
  };

  if (w.role === "own") {
    return {
      role: "own",
      key: {
        ...base,
        signingSeed: fromBase64(text(w.signing_seed, "signing_seed")),
        groupStateHash: fromBase64(text(w.group_state_hash, "group_state_hash")),
        // Before version 3 nothing recorded it (see STATE_VERSION).
        mintedAtMs: w.version === 3 ? count(w.minted_at_ms, "minted_at_ms") : null,
      },
    };
  }
  if (w.role === "peer") {
    return {
      role: "peer",
      key: {
        ...base,
        signingPublicKey: fromBase64(text(w.signing_public_key, "signing_public_key")),
        skipped: w.version === 1 ? [] : skippedKeys(w.skipped),
      },
    };
  }
  throw new SenderKeyWireError(`sender key state has role ${String(w.role)}`);
}

function skippedKeys(value: unknown): SkippedGroupKey[] {
  if (!Array.isArray(value)) {
    throw new SenderKeyWireError("parseSenderKey: skipped must be an array");
  }
  return value.map((entry, i) => {
    const e = (entry ?? {}) as Record<string, unknown>;
    return {
      messageNumber: count(e.n, `skipped[${i}].n`),
      messageKey: fromBase64(text(e.key, `skipped[${i}].key`)),
      storedAtMs: count(e.at, `skipped[${i}].at`),
    };
  });
}

function text(value: unknown, what: string): string {
  if (typeof value !== "string" || value === "") {
    throw new SenderKeyWireError(`parseSenderKey: ${what} must be a non-empty string`);
  }
  return value;
}

function count(value: unknown, what: string): number {
  if (!Number.isInteger(value) || (value as number) < 0) {
    throw new SenderKeyWireError(`parseSenderKey: ${what} must be a non-negative integer`);
  }
  return value as number;
}
