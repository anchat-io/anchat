/**
 * What the recovery key `R` derives for the private groups' log, and where it is kept.
 *
 * THE PUBLICS, IN AN ACCOUNT RECORD. While `R` is open — at signup (once the vault is final,
 * `confirmRecoveryVault`), a proved vault, and at every recovery, never for a group — this device
 * derives `index_kem`, `index_sign` and `rejoin_kem` (`glogRecoveryKeys`), signs the index
 * claim with `index_sign` and `rejoin_kem_pub` with `R`, and puts the publics, the two
 * signatures and `rejoin_kem`'s secret halves in the account's `group-keys` record (the account
 * records' pattern: sealed to the account's own devices), so a device approved later records the rejoin
 * key, opens its rejoin boxes and puts index entries without the words. The index keys' secret
 * halves are zeroed at once (only `R` opens the index); `R` is the caller's, and is zeroed by
 * the caller. An account made before the group log has no record until its next recovery: no index, no
 * rejoin key, and nothing asks for the words.
 *
 * THE PRIVATE KEYS, ONLY BETWEEN THE TWO MOMENTS OF A RECOVERY. During the recovery the
 * pending device keeps the three secret halves (232 bytes) in its Keychain, sealed under the
 * wrap key (`keychainGlogWayBackStore`); once active it reads its index and opens its rejoin
 * boxes with them (`GroupLogWayBack`), and they are deleted when every group is settled or 30
 * days after they were put, whichever comes first, and with the wrap key at any teardown.
 */

import {
  ed25519PublicKey,
  ed25519Sign,
  glogRecoveryKeys,
  mlkem768PublicKeyFromSeed,
  x25519PublicKey,
  type GlogHybridKey,
  type GlogSigningKey,
} from "@/data/crypto/core";
import { constantTimeEqual, fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import type { GroupKeysBody } from "@/data/crypto/v2/accountRecord";
import { indexClaimMessage, rejoinPubMessage } from "@/data/crypto/v2/glogMember";
import type { GlogHybridPublic } from "@/data/crypto/v2/glogWire";
import type { GlogWayBackStore } from "@/data/crypto/v2/secretStore";
import type { Tx } from "@/infrastructure/db";
import type { AccountRecords } from "@/infrastructure/records/AccountRecordSync";
import type { GroupKeysRecord } from "./GroupLogIndex";
import type { RejoinKeyAnswer, RejoinKeySource } from "./ports";
import { verifyEd25519Strict } from "@/data/crypto/v2/ed25519Strict";
import { hasRecoveryKey } from "@/data/crypto/v2/rosterChain";
import { logger } from "@/infrastructure/logger";

/** What a device keeps after deriving: the publics, the signatures and the rejoin key. */
export interface DerivedGroupKeys {
  body: GroupKeysBody;
  index: GroupKeysRecord;
  rejoin: { pub: GlogHybridPublic; sig: Uint8Array };
  /** `rejoin_kem` itself: what opens a rejoin box, held on the account's devices. */
  rejoinKey: GlogHybridKey;
}

const zero = (...bs: Uint8Array[]): void => {
  for (const b of bs) b.fill(0);
};

/**
 * Derive the publics, the two signatures and the rejoin key from `R`'s seed, zeroing
 * the index keys' secret halves. The seed is the caller's to zero.
 */
export function deriveGroupKeys(recoverySeed: Uint8Array, accountId: string): DerivedGroupKeys {
  const k = glogRecoveryKeys(recoverySeed);
  try {
    const indexKemPub = { x25519: k.indexKem.x25519Public, mlkem: k.indexKem.mlkemPublic };
    const rejoinPub = { x25519: k.rejoinKem.x25519Public, mlkem: k.rejoinKem.mlkemPublic };
    const claimSig = ed25519Sign(k.indexSign.seed, indexClaimMessage(accountId));
    const rejoinSig = ed25519Sign(recoverySeed, rejoinPubMessage(rejoinPub));
    return {
      body: {
        index_kem_x25519: toBase64(indexKemPub.x25519),
        index_kem_mlkem: toBase64(indexKemPub.mlkem),
        index_sign_pub: toBase64(k.indexSign.public),
        index_claim_sig: toBase64(claimSig),
        rejoin_x25519: toBase64(rejoinPub.x25519),
        rejoin_mlkem: toBase64(rejoinPub.mlkem),
        rejoin_sig: toBase64(rejoinSig),
        rejoin_x25519_secret: toBase64(k.rejoinKem.x25519Secret),
        rejoin_mlkem_seed: toBase64(k.rejoinKem.mlkemSeed),
      },
      index: { indexKemPub, indexSignPub: k.indexSign.public, claimSig },
      rejoin: { pub: rejoinPub, sig: rejoinSig },
      rejoinKey: k.rejoinKem,
    };
  } finally {
    zero(k.indexKem.x25519Secret, k.indexKem.mlkemSeed, k.indexSign.seed);
  }
}

export function groupKeysOfBody(body: GroupKeysBody): Omit<DerivedGroupKeys, "body"> {
  return {
    index: {
      indexKemPub: {
        x25519: fromBase64(body.index_kem_x25519),
        mlkem: fromBase64(body.index_kem_mlkem),
      },
      indexSignPub: fromBase64(body.index_sign_pub),
      claimSig: fromBase64(body.index_claim_sig),
    },
    rejoin: {
      pub: { x25519: fromBase64(body.rejoin_x25519), mlkem: fromBase64(body.rejoin_mlkem) },
      sig: fromBase64(body.rejoin_sig),
    },
    rejoinKey: hybridFrom(
      fromBase64(body.rejoin_x25519_secret),
      fromBase64(body.rejoin_mlkem_seed),
    ),
  };
}

/** Why a held `group-keys` record is not this account's `R`'s. No key material. */
export type GroupKeysUnverifiedReason =
  | "malformed"
  | "account-has-no-recovery-key"
  | "rejoin-sig"
  | "index-claim-sig"
  | "rejoin-secret-mismatch";

/**
 * The record held against the `recovery_pub` this account's verified roster commits to
 * (the model of `ProfileEscrow.sealFor`): `rejoin_sig` under `recovery_pub`, the index
 * claim under its own `index_sign_pub`, and the rejoin secret halves deriving the recorded
 * publics. A record that fails any of them was not made from this account's `R`.
 */
export function verifyGroupKeysBody(
  body: GroupKeysBody,
  accountId: string,
  recoveryPub: Uint8Array,
):
  | { ok: true; keys: Omit<DerivedGroupKeys, "body"> }
  | { ok: false; reason: GroupKeysUnverifiedReason } {
  if (!hasRecoveryKey(recoveryPub)) return { ok: false, reason: "account-has-no-recovery-key" };
  let keys: Omit<DerivedGroupKeys, "body">;
  try {
    keys = groupKeysOfBody(body);
  } catch {
    // A body that does not decode is a record of no key at all: its own reason, said below.
    return { ok: false, reason: "malformed" };
  }
  const { rejoin, index, rejoinKey } = keys;
  if (!verifyEd25519Strict(rejoin.sig, rejoinPubMessage(rejoin.pub), recoveryPub)) {
    return { ok: false, reason: "rejoin-sig" };
  }
  if (!verifyEd25519Strict(index.claimSig, indexClaimMessage(accountId), index.indexSignPub)) {
    return { ok: false, reason: "index-claim-sig" };
  }
  if (
    !constantTimeEqual(rejoinKey.x25519Public, rejoin.pub.x25519) ||
    !constantTimeEqual(rejoinKey.mlkemPublic, rejoin.pub.mlkem)
  ) {
    return { ok: false, reason: "rejoin-secret-mismatch" };
  }
  return { ok: true, keys };
}

/** What this device holds of the record, each fact apart. */
export type GroupKeysState =
  /** Not read yet on this stack. */
  | { kind: "unread" }
  /** The account has no record (no words, or made before the group log and not recovered since). */
  | { kind: "absent" }
  /** A record, and no verified own roster yet to judge it by (before the genesis landed). */
  | { kind: "unchecked" }
  /** A record that is not this account's `R`'s: held, never used. */
  | { kind: "unverified"; reason: GroupKeysUnverifiedReason }
  | { kind: "verified"; keys: Omit<DerivedGroupKeys, "body"> };

export interface GroupKeysSourceDeps {
  records: Pick<AccountRecords, "read">;
  /** The account the record is this account's for (the index claim names it). */
  accountId: string;
  /**
   * The `recovery_pub` this device's VERIFIED own roster commits to; null while it holds none.
   * Read outside any transaction (the record is read again after its put's commit).
   */
  ownRecoveryPub: () => Promise<Uint8Array | null>;
}

/**
 * The account's `group-keys` record as the log reads it, synchronously: the rejoin key a keys
 * claim records (`RejoinKeySource`), the rejoin key itself (`rejoinKey`, what opens a rejoin
 * box) and the index's publics (`GroupLogIndex.keys`). Read again whenever the record is laid
 * (`GROUP_KEYS_RECORD_CHANGED`) and when the log starts (after the own roster is refreshed).
 *
 * VERIFIED BEFORE USE. The record is an account record any of the account's devices
 * may write, and a device once wrote one from an `R` that was not the account's (a vault
 * replaced before it was confirmed; an admission action writing through another account's
 * infra). A claim carrying it is refused by every reader (`GROUP_REJOIN_KEY_MISMATCH`). So the
 * record is held against the verified own roster's `recovery_pub` on every read, and only a
 * verified record is used; the others are named (`current()` → `unusable`) and logged.
 */
export class GroupKeysSource implements RejoinKeySource {
  private state: GroupKeysState = { kind: "unread" };

  constructor(private readonly deps: GroupKeysSourceDeps) {}

  async reload(): Promise<void> {
    const body = (await this.deps.records.read("group-keys", "self")) as GroupKeysBody | null;
    if (!body) {
      this.state = { kind: "absent" };
      return;
    }
    const recoveryPub = await this.deps.ownRecoveryPub();
    if (!recoveryPub) {
      this.state = { kind: "unchecked" };
      logger.info("glog.group_keys_unchecked", {});
      return;
    }
    const v = verifyGroupKeysBody(body, this.deps.accountId, recoveryPub);
    if (!v.ok) {
      this.state = { kind: "unverified", reason: v.reason };
      logger.warn("glog.group_keys_unverified", { reason: v.reason });
      return;
    }
    this.state = { kind: "verified", keys: v.keys };
  }

  held(): GroupKeysState {
    return this.state;
  }

  current(): RejoinKeyAnswer {
    switch (this.state.kind) {
      case "verified":
        return { kind: "held", rejoin: this.state.keys.rejoin };
      case "absent":
        return { kind: "none" };
      case "unverified":
        return { kind: "unusable", reason: "GROUP_KEYS_RECORD_UNVERIFIED" };
      case "unchecked":
        return { kind: "unusable", reason: "GROUP_KEYS_RECORD_UNCHECKED" };
      case "unread":
        return { kind: "unusable", reason: "GROUP_KEYS_RECORD_UNREAD" };
    }
  }

  /** The index's publics of a VERIFIED record; a record that is not puts no entry anywhere. */
  index(): GroupKeysRecord | null {
    return this.state.kind === "verified" ? this.state.keys.index : null;
  }

  /** The rejoin key of a VERIFIED record. */
  rejoinKey(): GlogHybridKey | null {
    return this.state.kind === "verified" ? this.state.keys.rejoinKey : null;
  }
}

/**
 * Derive and put the record in the caller's transaction (signup, a recovery). The record's
 * merge is last-writer-wins and `R` never changes, so two devices that put it write the same
 * bytes.
 */
export async function putGroupKeysRecord(
  tx: Tx,
  records: Pick<AccountRecords, "put">,
  accountId: string,
  recoverySeed: Uint8Array,
): Promise<DerivedGroupKeys> {
  const derived = deriveGroupKeys(recoverySeed, accountId);
  await records.put("group-keys", "self", derived.body, tx);
  return derived;
}

// ── the way back's private keys ──────────────────────────────────────

/** The way back gives up, and the three keys are deleted, 30 days after they were put. */
export const WAY_BACK_LIFE_MS = 30 * 86_400_000;

/** since_ms(u64be) ‖ index_kem x25519(32) ‖ index_kem mlkem seed(64) ‖ index_sign seed(32) ‖ rejoin x25519(32) ‖ rejoin mlkem seed(64). */
const WAY_BACK_BYTES = 8 + 32 + 64 + 32 + 32 + 64;

export interface WayBackKeys {
  sinceMs: number;
  indexKem: GlogHybridKey;
  indexSign: GlogSigningKey;
  rejoinKem: GlogHybridKey;
}

function hybridFrom(x25519Secret: Uint8Array, mlkemSeed: Uint8Array): GlogHybridKey {
  return {
    x25519Secret,
    x25519Public: x25519PublicKey(x25519Secret),
    mlkemSeed,
    mlkemPublic: mlkem768PublicKeyFromSeed(mlkemSeed),
  };
}

/** Moment 1: while `R` is open during a recovery, the three secret halves are kept. */
export async function keepWayBackKeys(
  store: GlogWayBackStore,
  recoverySeed: Uint8Array,
  nowMs: number,
): Promise<void> {
  const k = glogRecoveryKeys(recoverySeed);
  const b = new Uint8Array(WAY_BACK_BYTES);
  new DataView(b.buffer).setBigUint64(0, BigInt(nowMs), false);
  let o = 8;
  for (const part of [
    k.indexKem.x25519Secret,
    k.indexKem.mlkemSeed,
    k.indexSign.seed,
    k.rejoinKem.x25519Secret,
    k.rejoinKem.mlkemSeed,
  ]) {
    b.set(part, o);
    o += part.length;
  }
  try {
    await store.write(b);
  } finally {
    zero(b, k.indexKem.x25519Secret, k.indexKem.mlkemSeed, k.indexSign.seed);
    zero(k.rejoinKem.x25519Secret, k.rejoinKem.mlkemSeed);
  }
}

/** Moment 2: the keys, if this device holds them. */
export async function readWayBackKeys(store: GlogWayBackStore): Promise<WayBackKeys | null> {
  const b = await store.read(WAY_BACK_BYTES);
  if (!b) return null;
  const sinceMs = Number(new DataView(b.buffer, b.byteOffset).getBigUint64(0, false));
  const at = (o: number, n: number) => b.slice(o, o + n);
  const indexSignSeed = at(104, 32);
  return {
    sinceMs,
    indexKem: hybridFrom(at(8, 32), at(40, 64)),
    indexSign: { seed: indexSignSeed, public: ed25519PublicKey(indexSignSeed) },
    rejoinKem: hybridFrom(at(136, 32), at(168, 64)),
  };
}
