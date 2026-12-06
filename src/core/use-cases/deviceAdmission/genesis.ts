/**
 * The first device of a new account: the recovery words, then version 1 of the
 * roster.
 *
 * THE ORDER IS THE DESIGN
 *
 *   1. `prepareRecoveryVault` — draw R and the 6 words, seal the vault, and put
 *      it on the server UNCONFIRMED. Only when the server has answered are the
 *      words shown: words the server does not hold are words that open nothing.
 *   2. The user writes them down and types them back (the UI).
 *   3. `confirmRecoveryVault` — the vault becomes final. From here the words
 *      never change.
 *   4. `publishGenesis` — version 1, committing to the confirmed `R_pub`. The
 *      server refuses a genesis whose `recovery_pub` is not the confirmed
 *      vault's.
 *
 * An unconfirmed vault may be replaced while the account has no roster, so an
 * app killed before step 3 starts over with new words rather than leaving a
 * vault nobody holds the words for. An app killed after step 3 finds the
 * confirmed vault (`recovery.vault-status`) and goes straight to step 4.
 *
 * Steps 1 and 3 are INTERACTIVE, not queued: the words may be shown only after
 * the put has landed, and the genesis may be built only after the confirm has.
 * An outbox row would answer "later"; these need "yes" now. They are
 * idempotent on the server, and the screen that drives them retries them.
 * The genesis itself is an ordinary roster write and goes through the outbox.
 */

import type { DeliveryKeyPair } from "@/data/crypto/v2/deliveryKey";
import type { Tx } from "@/infrastructure/db";
import type { RpcClient } from "@/infrastructure/sync/types";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import type { OwnDeviceAdmissionRepository } from "@/data/repositories/OwnDeviceAdmissionRepository";
import type { AccountIdentityKeyPair } from "@/data/crypto/v2/accountIdentity";
import { GENESIS_PREV_HASH, rosterEntryFor, signRoster } from "@/data/crypto/v2/roster";
import {
  deriveRecoveryKeys,
  generateRecoveryKey,
  RECOVERY_KDF_PARAMS,
  sealRecoveryVault,
  verifierHash,
  type Argon2idFn,
} from "@/data/crypto/v2/recoveryVault";
import { generateRecoveryWords, normalizeRecoveryWords } from "@/data/crypto/v2/recoveryWords";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { signAsDevice } from "@/data/crypto/v2/joinProtocol";
import { describeRefusal, type SessionKeyGate } from "@/infrastructure/auth/sessionKeyGate";
import { NO_RECOVERY_KEY } from "@/data/crypto/v2/rosterChain";
import { unlockRecoveryKey } from "./recovery";
import {
  enqueueRosterOp,
  type ThisDeviceCosigner,
} from "@/core/use-cases/deviceIdentity/ownRosterChange";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";

/**
 * No recovery words. The owner
 * chose, behind a typed confirmation, an account a lost set of devices cannot
 * be recovered from. Recorded as the genesis's recovery key — `NO_RECOVERY_KEY`
 * — so the genesis commits to none, and the chain rule refuses every recovery
 * link under it for good: words can never be added later. Any vault this device
 * put and never confirmed is dropped by the server with the genesis.
 */
export async function skipRecoveryWords(
  input: { userId: string; nowIso: string },
  deps: {
    db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };
    admission: Pick<OwnDeviceAdmissionRepository, "setRecoveryPub">;
  },
): Promise<void> {
  await deps.db.runInTransaction(tx =>
    deps.admission.setRecoveryPub(input.userId, toBase64(NO_RECOVERY_KEY), input.nowIso, tx),
  );
}

/**
 * What a moment of an open `R` hands the group log: signup and a proved vault
 * record the publics; a recovery also keeps the way back's private keys.
 */
export interface GroupKeysAtRecoveryKey {
  recoveryKeyOpen(recoverySeed: Uint8Array, moment: "signup" | "recovery"): Promise<void>;
}

/**
 * What a moment of an open `R` hands the profile-root escrow (protocol P6): the
 * `profile-escrow-key` record (every moment) and, at a recovery, the opening key
 * (`ProfileEscrow.recoveryKeyOpen`). Same shape as the group log's listener.
 */
export type ProfileEscrowAtRecoveryKey = GroupKeysAtRecoveryKey;

/**
 * `R`, held in memory between the put and the confirm: what is derived from it is
 * recorded only once the vault is final, because an unconfirmed vault may be replaced and an
 * `R` recorded before then may be nobody's. Three facts, apart: still held, recorded (the
 * confirm handed it on and zeroed it), discarded (the flow was abandoned: nothing was written).
 */
export class HeldRecoveryKey {
  private seed: Uint8Array | null;
  private settled: "recorded" | "discarded" | null = null;

  constructor(seed: Uint8Array) {
    this.seed = seed;
  }

  state(): "held" | "recorded" | "discarded" {
    return this.settled ?? "held";
  }

  /** The seed while held; the caller zeroes nothing of it. */
  peek(): Uint8Array | null {
    return this.seed;
  }

  /** The confirm recorded what `R` derives: zeroed, and said as recorded. */
  recorded(): void {
    this.drop();
    this.settled = "recorded";
  }

  /** The flow was abandoned before the confirm: zeroed, nothing written. Idempotent. */
  discard(): void {
    if (this.settled) return;
    this.drop();
    this.settled = "discarded";
  }

  private drop(): void {
    this.seed?.fill(0);
    this.seed = null;
  }
}

/** The confirm was asked of words whose `R` the screen already let go. */
export class RecoveryKeyDiscardedError extends Error {
  constructor() {
    super("RECOVERY_KEY_DISCARDED: these recovery words were abandoned; create them again");
    this.name = "RecoveryKeyDiscardedError";
  }
}

export interface PreparedRecoveryVault {
  /** Shown once, then gone: never stored, logged or sent. */
  words: string[];
  recoveryPub: Uint8Array;
  /** `R`, until the confirm records what it derives or the screen discards it. */
  recoveryKey: HeldRecoveryKey;
}

/**
 * Step 1: new R, new words, sealed and put — unconfirmed. Resolves only when
 * the server holds the vault, so the caller may show the words.
 *
 * `R_pub` is recorded on this device BEFORE the vault leaves it: genesis
 * commits to this record, never to the key the server reports back.
 *
 * Nothing `R` derives is recorded here: the vault is not final, and a replaced
 * vault left a `group-keys` record of an `R` the account's roster never committed to. `R` is
 * handed back held (`recoveryKey`) for the confirm, or for the screen to discard.
 */
export async function prepareRecoveryVault(
  input: { userId: string; seed: Uint8Array; nowIso: string },
  deps: {
    rpc: Pick<RpcClient, "invoke">;
    kdf: Argon2idFn;
    db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };
    admission: Pick<OwnDeviceAdmissionRepository, "setRecoveryPub">;
  },
): Promise<PreparedRecoveryVault> {
  const words = generateRecoveryWords();
  const recoveryKey = generateRecoveryKey();
  const params = RECOVERY_KDF_PARAMS;
  // R's private half goes no further than the vault (the seed is kept, held, for the confirm).
  recoveryKey.secretKey.fill(0);
  let handedBack = false;
  try {
    const { vaultKey, verifier } = await deriveRecoveryKeys(
      input.seed,
      normalizeRecoveryWords(words),
      params,
      deps.kdf,
    );
    const sealed = sealRecoveryVault(recoveryKey.seed, vaultKey);
    vaultKey.fill(0);
    const verifierHashBytes = verifierHash(verifier);
    verifier.fill(0);
    await deps.db.runInTransaction(tx =>
      deps.admission.setRecoveryPub(
        input.userId,
        toBase64(recoveryKey.publicKey),
        input.nowIso,
        tx,
      ),
    );
    await deps.rpc.invoke("recovery.vault-put", {
      recovery_pub: toBase64(recoveryKey.publicKey),
      vault: toBase64(sealed.vault),
      nonce: toBase64(sealed.nonce),
      kdf_params: params,
      verifier_hash: toBase64(verifierHashBytes),
      created_at: input.nowIso,
    });
    handedBack = true;
    return {
      words,
      recoveryPub: recoveryKey.publicKey,
      recoveryKey: new HeldRecoveryKey(recoveryKey.seed),
    };
  } finally {
    if (!handedBack) recoveryKey.seed.fill(0);
  }
}

/**
 * Step 3: the user typed the words back. The vault is final from here, and only now is what
 * `R` derives recorded: the profile-root escrow key's record (before
 * genesis, so the account's first publish carries the first escrow) and the group log's
 * publics ("at signup, vault-first"). `R` is zeroed once they are; a confirm that
 * failed keeps it for the retry (the server's confirm is idempotent), and a confirm retried
 * after it recorded records nothing again.
 */
export async function confirmRecoveryVault(
  input: { prepared: PreparedRecoveryVault },
  deps: {
    rpc: Pick<RpcClient, "invoke">;
    /** `R` is final: the group log's `R`-derived publics are recorded. Zeroes nothing. */
    groupKeys: GroupKeysAtRecoveryKey;
    /** `R` is final: the profile-root escrow key's record is put. Zeroes nothing. */
    profileEscrow: ProfileEscrowAtRecoveryKey;
  },
): Promise<void> {
  const held = input.prepared.recoveryKey;
  // MUTATION: a discarded R confirmed anyway — the vault is final and nothing it derives is
  // ever recorded, with no word said.
  if (held.state() === "discarded") throw new RecoveryKeyDiscardedError();
  await deps.rpc.invoke("recovery.vault-confirm", {
    recovery_pub: toBase64(input.prepared.recoveryPub),
  });
  const seed = held.peek();
  if (!seed) return; // recorded by an earlier confirm whose next step failed
  await deps.profileEscrow.recoveryKeyOpen(seed, "signup");
  await deps.groupKeys.recoveryKeyOpen(seed, "signup");
  held.recorded();
}

/**
 * A vault is confirmed and this device has no record of its key — its data
 * was lost between the confirm and the genesis. The words open the vault, and
 * the key inside is then this device's own record: a vault that opens under
 * this seed and these words is the one the owner created.
 */
export async function proveRecoveryVault(
  input: { userId: string; seed: Uint8Array; words: ReadonlyArray<string>; nowIso: string },
  deps: {
    rpc: Pick<RpcClient, "invoke">;
    kdf: Argon2idFn;
    db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };
    admission: Pick<OwnDeviceAdmissionRepository, "setRecoveryPub">;
    /** `R` is open again: the group log's publics are recorded. */
    groupKeys: GroupKeysAtRecoveryKey;
    /** `R` is open again: the profile-root escrow key's record is put. */
    profileEscrow: ProfileEscrowAtRecoveryKey;
  },
): Promise<void> {
  const key = await unlockRecoveryKey(
    { seed: input.seed, words: input.words, expectedRecoveryPub: null },
    deps,
  );
  const recoveryPub = toBase64(key.publicKey);
  try {
    await deps.profileEscrow.recoveryKeyOpen(key.seed, "signup");
    await deps.groupKeys.recoveryKeyOpen(key.seed, "signup");
  } finally {
    key.secretKey.fill(0);
    key.seed.fill(0);
  }
  await deps.db.runInTransaction(tx =>
    deps.admission.setRecoveryPub(input.userId, recoveryPub, input.nowIso, tx),
  );
}

interface PublishGenesisInput {
  userId: string;
  cosigner: ThisDeviceCosigner;
  /**
   * The delivery key the cosigner's credential commits to: its public
   * halves travel beside the credential, and the server checks them against it.
   */
  deliveryKeys: Pick<DeliveryKeyPair, "x25519Pub" | "mlkemPub">;
  /** The CONFIRMED vault's `R_pub` — the server refuses any other. */
  recoveryPub: Uint8Array;
  /** What this device calls itself, for the owner's device list. Not signed. */
  deviceName: string;
  nowIso: string;
  /** When the genesis is signed: server time. */
  issuedAt: string;
  rosterExpiresAt: string;
}

interface PublishGenesisDeps {
  db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };
  outbox: Pick<OutboxRepository, "enqueue">;
  admission: Pick<OwnDeviceAdmissionRepository, "setStatus">;
  accountIdentity: AccountIdentityKeyPair;
  /**
   * The session the genesis goes through is the first device's, proved by its
   * key and the session's own: the genesis's commit binds it.
   */
  sessionKey: Pick<SessionKeyGate, "proveBinding">;
}

/**
 * Step 4: version 1 — this device alone, co-signing itself, committing to R.
 * Its credential is registered with it (the server takes it from the payload).
 */
export async function publishGenesis(
  input: PublishGenesisInput,
  deps: PublishGenesisDeps,
): Promise<void> {
  const { cosigner } = input;
  const link = signRoster(
    {
      suite: CURRENT_SUITE.id,
      userId: input.userId,
      rosterVersion: 1,
      prevRosterHash: GENESIS_PREV_HASH,
      recoveryPub: input.recoveryPub,
      issuedAt: input.issuedAt,
      // The account's first device is its primary.
      primaryDeviceId: cosigner.deviceId,
      authorization: {
        kind: "genesis",
        deviceId: cosigner.deviceId,
        credential: cosigner.credential,
      },
      renewedCredential: null,
      devices: [rosterEntryFor(cosigner.credential)],
      revoked: [],
      expiresAt: input.rosterExpiresAt,
    },
    deps.accountIdentity,
    { secretKey: cosigner.secretKey },
  );
  // The account's first device is an ACTIVE one at the gateway. Removed before
  // its first device.bind (a phone that dies right after its genesis, then a
  // recovery), its session would be on file nowhere and ended by no device of
  // the account — so the genesis carries the binding, by both keys, over the
  // session the gate claims. Queued with the link: the session of an
  // identity this install holds does not move, so the proof made now
  // is the one the genesis is sent through.
  const bound = await deps.sessionKey.proveBinding(
    { userId: input.userId, deviceId: cosigner.deviceId },
    async message => signAsDevice(message, cosigner.secretKey),
  );
  if (!bound.ok) {
    throw new Error(`genesis held: session key ${describeRefusal(bound.refusal)}`);
  }
  await deps.db.runInTransaction(async tx => {
    await enqueueRosterOp(
      tx,
      deps.outbox,
      "roster.publish",
      link,
      { kind: "genesis" },
      {
        // The anchor every roster of this account verifies under, and half of
        // every safety number it appears in.
        account_public_key: toBase64(deps.accountIdentity.publicKey),
        credential: toBase64(cosigner.credentialBytes),
        delivery_x25519_pub: toBase64(input.deliveryKeys.x25519Pub),
        delivery_mlkem_pub: toBase64(input.deliveryKeys.mlkemPub),
        device_name: input.deviceName,
        ...bound.proof,
      },
    );
    await deps.admission.setStatus(input.userId, "genesis", "publishing", input.nowIso, tx);
  });
}
