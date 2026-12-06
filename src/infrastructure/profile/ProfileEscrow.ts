/**
 * THE PROFILE-ROOT ESCROW ON THE DEVICE.
 *
 * Three jobs, each at the one place the code already has for it:
 *
 *   1. `recoveryKeyOpen(R_seed, moment)` — while `R` is open (signup, vault-first; a proved vault;
 *      every recovery): derive `escrow_kem`, put the `profile-escrow-key` record (its publics and
 *      `R`'s certificate), and AT A RECOVERY keep the private halves in the Keychain until the
 *      device is a member. The recovery calls it BEFORE `recovery.start`: a keep that fails sends
 *      no start (`R` stays in memory for a retry), because a recovery that cannot restore the
 *      profile is the failure this change removes.
 *   2. `sealFor({ userId, epoch, root })` — every publish that creates an epoch
 *      (`ProfilePublisher.build`, the only place one is created) asks it, and gets one of four
 *      facts, never folded: `sealed`, `no-recovery-key`, `escrow-key-absent`,
 *      `escrow-key-unverified`. The record is verified, before EVERY seal, against the
 *      `recovery_pub` this device's VERIFIED own roster commits to (fail-closed).
 *   3. `open(self)` — once the recovered device is a member and holds no root
 *      (`ProfileDistribution.ownerKeyMissing`): read the kept key, `profile.escrow-fetch`, the
 *      own profile, open, compare the bound values, and prove the root opens the PUBLISHED `full`
 *      blob through the reader rule. Each way it can fail is its own named state; the
 *      store is the caller's, in one transaction with the rotation that always follows.
 */
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import type { ProfileEscrowKeyBody } from "@/data/crypto/v2/accountRecord";
import {
  requireKnownSuite,
  type SuiteRefusal,
  suiteRefusalVerdict,
  unhandledSuiteRefusal,
} from "@/data/crypto/v2/cipherSuite";
import {
  ProfileRefusal,
  openProfileBlob,
  profilePairDigestHex,
} from "@/data/crypto/v2/profileBlob";
import {
  ESCROW_SUITE,
  deriveEscrowKey,
  escrowKeyFromSecrets,
  openProfileEscrow,
  sealProfileEscrow,
  signEscrowKey,
  verifyEscrowKey,
  type EscrowKeyRefusal,
} from "@/data/crypto/v2/profileEscrow";
import { PROFILE_TIER_FULL, deriveProfileKey } from "@/data/crypto/v2/profileKeys";
import { decodeProfileBlob } from "@/data/crypto/v2/profileWire";
import { hasRecoveryKey } from "@/data/crypto/v2/rosterChain";
import type { ProfileEscrowOpenStore } from "@/data/crypto/v2/secretStore";
import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";
import type { AccountRecords } from "@/infrastructure/records/AccountRecordSync";
import { RpcError, type RpcClient } from "@/infrastructure/sync/types";
import type { SignerKeyResolver } from "./profileSigner";

/** The op that reads the escrow (`serverless/profile-escrow-fetch`). */
export const PROFILE_ESCROW_FETCH_OP = "profile.escrow-fetch";

/** The server's refusal of a new epoch without an escrow on a chain with a recovery key. */
export const ESCROW_REQUIRED_FOR_NEW_EPOCH = "escrow_required_for_new_epoch";

/** The opening key is deleted 30 days after it was put (the way back's bound). */
export const ESCROW_OPENING_KEY_LIFE_MS = 30 * 86_400_000;

/** since_ms(u64be) ‖ escrow_x_secret(32) ‖ escrow_m_seed(64). */
const OPENING_KEY_BYTES = 8 + 32 + 64;

/** What `sealFor` answers: four facts, never one. */
export type EscrowSealAnswer =
  | { kind: "sealed"; suite: number; sealed: string }
  /** The verified chain commits to NO_RECOVERY_KEY: correct, for good. */
  | { kind: "no-recovery-key" }
  /** The chain has a recovery key; this device holds no `profile-escrow-key` record (yet). */
  | { kind: "escrow-key-absent" }
  /** A record is held and fails its verification: never sealed to, never "publish without". */
  | { kind: "escrow-key-unverified"; reason: EscrowKeyRefusal };

/**
 * The final causes: each ends in `profile-owner-key-lost` with ITSELF recorded beside it.
 * `escrow-proof-signer-unknown` and `escrow-proof-refused` are the proof's own facts (step 5):
 * the published blob's signer is not in the verified roster, or the reader rule refused the
 * blob for another reason than the key — never folded into `escrow-root-wrong`, which is "the
 * box does not open under K_full(e)".
 */
export type EscrowFinalReason =
  | "escrow-none"
  | "escrow-stale"
  | "escrow-ahead"
  | "escrow-malformed"
  /**
   * The row or the published blob names a suite this build knows, of a scope an escrow never
   * carries (a session suite): the writer's fault, by its own name — never "update the
   * app", since no build reads an escrow under it.
   */
  | "escrow-wrong-scope"
  | "escrow-not-mine"
  | "escrow-bound-mismatch"
  | "escrow-root-wrong"
  | "escrow-proof-signer-unknown"
  /**
   * The published blob is signed by a device another device removed, with a profile version
   * above the one that removal committed to: published after the
   * removal. Never restored. (A recovery's own removals commit to nothing.)
   */
  | "escrow-signed-after-removal"
  /** At the committed version, another blob than the one the removing device verified. */
  | "escrow-not-the-committed-blob"
  /** Below the committed point: the recovered device's floor (it remembers nothing). */
  | "escrow-below-committed-floor"
  | "escrow-proof-refused";

/** What opening the escrow came to. */
export type EscrowOpenOutcome =
  /** Steps 4-5 held: the root of `epoch`, proved against the published blob of `version`. */
  | { kind: "opened"; epoch: number; version: number; root: Uint8Array }
  /** Not an escrow state: this device holds no opening key (joined by approval; or 30 days). */
  | { kind: "escrow-no-opening-key" }
  /** Transport or STORAGE_ERROR: retried, never read as "none". */
  | { kind: "escrow-fetch-failed"; error: unknown }
  /** A suite this build cannot read: the opening key is KEPT; the app must be updated. */
  | { kind: "escrow-unsupported-suite"; suite: number }
  | { kind: "final"; reason: EscrowFinalReason };

/** The reader rule's refusals of a retired signer's blob, as the restore names them. */
const RETIRED_SIGNER_REFUSALS: Partial<Record<string, EscrowFinalReason>> = {
  "profile-signed-after-removal": "escrow-signed-after-removal",
  "profile-not-the-committed-blob": "escrow-not-the-committed-blob",
  "profile-below-committed-floor": "escrow-below-committed-floor",
};

/**
 * The named state of an account whose profile root exists on no device: a root was
 * MINTED above the server's epoch. Defined here because the opening key's bound reads it.
 */
export const PROFILE_OWNER_KEY_LOST = "profile-owner-key-lost";

/** The own-row state shown while the escrow waits for an app update. */
export const PROFILE_ESCROW_UPDATE_APP = "escrow-unsupported-suite";

/**
 * The verified own roster could not be read (none recorded yet: a signup whose genesis has not
 * been recorded). A wait, retried: the escrow is never decided without the chain.
 */
export class ProfileEscrowChainUnreadError extends Error {
  constructor(userId: string) {
    super(`profile escrow: no verified own roster is recorded for ${userId} yet`);
    this.name = "ProfileEscrowChainUnreadError";
  }
}

export interface ProfileEscrowDeps {
  selfUserId: () => string | null;
  db: { runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> };
  records: Pick<AccountRecords, "put" | "read">;
  /**
   * The `recovery_pub` this device's VERIFIED own roster chain commits to (the recorded head),
   * or null when no head is recorded. Never the value a record or the server names.
   */
  ownRecoveryPub: (userId: string) => Promise<Uint8Array | null>;
  /** The Keychain item that holds the opening key between a recovery's two moments. */
  openingKeyStore: () => ProfileEscrowOpenStore;
  rpc: Pick<RpcClient, "invoke">;
  /** The reader rule's step 2 for this account's own blob (`profileSigner.ts`). */
  signerKey: SignerKeyResolver;
  /** Whether this device holds the account's profile root (the opening key's purpose ended). */
  rootHeld: (userId: string) => Promise<boolean>;
  /**
   * Whether this device's recovery ended without it: its admission row says cancelled, stale or
   * device-limit (the opening key's purpose ended).
   */
  recoveryEnded: (userId: string) => Promise<boolean>;
  nowMs: () => number;
}

const zero = (...bs: Uint8Array[]): void => {
  for (const b of bs) b.fill(0);
};

export class ProfileEscrow {
  constructor(private readonly deps: ProfileEscrowDeps) {}

  // ---------------------------------------------------------------------------
  // 1. an open R
  // ---------------------------------------------------------------------------

  /**
   * `R` is open: put the `profile-escrow-key` record and, at a recovery, keep the opening key
   * FIRST (it is what the restore needs; the record follows). Handed `R_seed`; zeroes nothing of
   * it. Throws what failed: the recovery sends no start on a throw.
   */
  async recoveryKeyOpen(recoverySeed: Uint8Array, moment: "signup" | "recovery"): Promise<void> {
    const userId = this.deps.selfUserId();
    if (!userId) throw new Error("profile escrow: R is open with no account signed in");
    const key = deriveEscrowKey(recoverySeed);
    try {
      if (moment === "recovery") {
        const b = new Uint8Array(OPENING_KEY_BYTES);
        new DataView(b.buffer).setBigUint64(0, BigInt(this.deps.nowMs()), false);
        b.set(key.x25519Secret, 8);
        b.set(key.mlkemSeed, 40);
        try {
          await this.deps.openingKeyStore().write(b);
        } finally {
          zero(b);
        }
      }
      const pub = { x25519: key.x25519, mlkem: key.mlkem };
      const body: ProfileEscrowKeyBody = {
        x25519: toBase64(pub.x25519),
        mlkem: toBase64(pub.mlkem),
        sig: toBase64(signEscrowKey(recoverySeed, userId, pub)),
      };
      // Last-writer-wins is safe: R never changes, so every writer writes the same bytes.
      await this.deps.db.runInTransaction(tx =>
        this.deps.records.put("profile-escrow-key", "self", body, tx),
      );
      logger.info("profile.escrow_key_recorded", { moment });
    } finally {
      zero(key.x25519Secret, key.mlkemSeed);
    }
  }

  /** The recovery ended without this device (cancelled, stale, device-limit): the key goes. */
  async discardOpeningKey(why: string): Promise<void> {
    await this.deps.openingKeyStore().remove();
    logger.info("profile.escrow_opening_key_deleted", { why });
  }

  // ---------------------------------------------------------------------------
  // 2. every epoch-creating publish
  // ---------------------------------------------------------------------------

  /** The escrow a publish that creates `epoch` carries, or the named fact why none. */
  async sealFor(input: {
    userId: string;
    epoch: number;
    root: Uint8Array;
  }): Promise<EscrowSealAnswer> {
    const recoveryPub = await this.deps.ownRecoveryPub(input.userId);
    if (!recoveryPub) throw new ProfileEscrowChainUnreadError(input.userId);
    if (!hasRecoveryKey(recoveryPub)) return { kind: "no-recovery-key" };
    const body = (await this.deps.records.read(
      "profile-escrow-key",
      "self",
    )) as ProfileEscrowKeyBody | null;
    if (!body) return { kind: "escrow-key-absent" };
    const pub = { x25519: fromBase64(body.x25519), mlkem: fromBase64(body.mlkem) };
    const verdict = verifyEscrowKey({
      userId: input.userId,
      recoveryPub,
      pub,
      sig: fromBase64(body.sig),
    });
    if (!verdict.ok) return { kind: "escrow-key-unverified", reason: verdict.reason };
    const sealed = sealProfileEscrow({
      userId: input.userId,
      epoch: input.epoch,
      root: input.root,
      pub,
    });
    return { kind: "sealed", suite: ESCROW_SUITE, sealed: toBase64(sealed) };
  }

  // ---------------------------------------------------------------------------
  // 3. a recovered device with no root
  // ---------------------------------------------------------------------------

  /**
   * THE OPENING KEY'S BOUND, ON EVERY PATH THAT ENDS ITS PURPOSE. The
   * halves are `R`-derived and never rotate: they open the escrow of every later epoch, so no
   * device of a living account may keep them. Deleted when this device holds the account's root
   * (restored, minted, or handed over by a sibling first), 30 days after they were put, or when
   * this device's recovery ended without it (cancelled, stale, device-limit — a crash between
   * that record and the discard included). Run at every start of the account (`goLive`) and at
   * every root arrival. A failed delete is said by name and tried again at the next start.
   */
  async settleOpeningKey(why: string): Promise<void> {
    const self = this.deps.selfUserId();
    if (!self) return;
    const held = await this.deps.openingKeyStore().read(OPENING_KEY_BYTES);
    if (!held) return;
    const sinceMs = Number(new DataView(held.buffer, held.byteOffset).getBigUint64(0, false));
    zero(held);
    const reason = (await this.restoredRootHeld(self))
      ? "root-held"
      : this.deps.nowMs() - sinceMs >= ESCROW_OPENING_KEY_LIFE_MS
        ? "expired"
        : (await this.deps.recoveryEnded(self))
          ? "recovery-ended"
          : null;
    if (reason === null) return;
    try {
      await this.discardOpeningKey(`${why}:${reason}`);
    } catch (err) {
      logger.error("profile.escrow_opening_key_delete_failed", err, { why, reason });
    }
  }

  /**
   * A root held that ends the opening key's purpose: restored, or handed over by a sibling. A root
   * MINTED over a lost epoch (the own row says `profile-owner-key-lost`) does not:
   * two agreeing reads of a server that lost or withheld the escrow are still the server's word,
   * so the key is kept for its 30 days — until the person's own publish at the new epoch lands
   * (`markOwnPublished` clears the state) or its bound.
   */
  private async restoredRootHeld(self: string): Promise<boolean> {
    if (!(await this.deps.rootHeld(self))) return false;
    const row = await this.deps.db.runInTransaction(tx =>
      tx.get<{ profile_state: string | null }>(
        `SELECT profile_state FROM users WHERE user_id = ?`,
        [self],
      ),
    );
    return row?.profile_state !== PROFILE_OWNER_KEY_LOST;
  }

  /**
   * Opens the escrowed root. Never stores and never deletes anything: the root it answers is stored by the
   * caller, in one transaction with the rotation, and the opening key goes by `settleOpeningKey`
   * once a root is held. A final cause is given only when TWO leader-routed reads agree on it:
   * a single read that says "none" or disagrees with itself is
   * `escrow-fetch-failed` (retried), never a minted epoch.
   */
  async open(self: string): Promise<EscrowOpenOutcome> {
    const held = await this.deps.openingKeyStore().read(OPENING_KEY_BYTES);
    if (!held) return { kind: "escrow-no-opening-key" };
    const sinceMs = Number(new DataView(held.buffer, held.byteOffset).getBigUint64(0, false));
    if (this.deps.nowMs() - sinceMs >= ESCROW_OPENING_KEY_LIFE_MS) {
      zero(held);
      // Past its bound: never used; the settle deletes it.
      await this.settleOpeningKey("open");
      return { kind: "escrow-no-opening-key" };
    }
    const key = escrowKeyFromSecrets(held.slice(8, 40), held.slice(40, 104));
    zero(held);
    try {
      const outcome = await this.openWith(self, key);
      if (outcome.kind === "final") {
        logger.error("profile.escrow_not_restored", undefined, { reason: outcome.reason });
      }
      return outcome;
    } finally {
      zero(key.x25519Secret, key.mlkemSeed);
    }
  }

  private async openWith(
    self: string,
    key: { x25519Secret: Uint8Array; mlkemSeed: Uint8Array },
  ): Promise<EscrowOpenOutcome> {
    const first = await this.readAndJudge(self, key);
    if (
      first.kind !== "final" ||
      first.reason === "escrow-root-wrong" ||
      first.reason === "escrow-not-mine" ||
      first.reason === "escrow-bound-mismatch" ||
      first.reason === "escrow-signed-after-removal" ||
      first.reason === "escrow-not-the-committed-blob" ||
      first.reason === "escrow-below-committed-floor" ||
      first.reason === "escrow-proof-refused" ||
      first.reason === "escrow-proof-signer-unknown"
    ) {
      // Opened, retried, or a cryptographic verdict on bytes the read did return: no second read
      // can change what these bytes are.
      return first;
    }
    // "None", stale, ahead, malformed: a fact about what the server served — confirmed by a
    // second read before it is final.
    const second = await this.readAndJudge(self, key);
    if (second.kind === "final" && second.reason === first.reason) return second;
    logger.warn("profile.escrow_reads_disagree", {
      first: first.reason,
      second: second.kind === "final" ? second.reason : second.kind,
    });
    if (second.kind === "opened" || second.kind === "escrow-unsupported-suite") return second;
    return {
      kind: "escrow-fetch-failed",
      error: new Error(`profile.escrow-fetch: two reads disagree (${first.reason})`),
    };
  }

  /** One leader-routed read of the escrow, the profile's position and its blob, judged. */
  private async readAndJudge(
    self: string,
    key: { x25519Secret: Uint8Array; mlkemSeed: Uint8Array },
  ): Promise<EscrowOpenOutcome> {
    let escrow: EscrowRead;
    try {
      escrow = await this.fetchEscrow(self);
    } catch (error) {
      // Only what a retry can change is a retry: the transport, a retryable
      // refusal. A refusal for good surfaces; an answer of another shape is the server's.
      if (error instanceof RpcError && !error.retryable) throw error;
      // The published blob under a suite this build cannot read: "update the app", key kept.
      const refusal = suiteRefusalVerdict(error);
      if (refusal !== null) return escrowSuiteOutcome(refusal);
      if (error instanceof EscrowAnswerMalformedError) {
        logger.error("profile.escrow_answer_malformed", error, { reason: error.reason });
        return { kind: "final", reason: error.reason };
      }
      logger.warn("profile.escrow_fetch_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return { kind: "escrow-fetch-failed", error };
    }
    if (escrow.status === "none") {
      logger.info("profile.escrow_none", { profileEpoch: escrow.profileEpoch });
      return { kind: "final", reason: "escrow-none" };
    }
    const suiteVerdict = judgeEscrowSuite(escrow.suite);
    if (suiteVerdict !== null) return suiteVerdict;
    if (escrow.epoch < escrow.profileEpoch) {
      // No writer makes it: a server that kept an old row, or restored a backup.
      logger.error("profile.escrow_stale", undefined, {
        epoch: escrow.epoch,
        profileEpoch: escrow.profileEpoch,
      });
      return { kind: "final", reason: "escrow-stale" };
    }
    if (escrow.epoch > escrow.profileEpoch || !escrow.blob || escrow.blob.epoch !== escrow.epoch) {
      // One statement read all three: a row no writer makes.
      logger.error("profile.escrow_ahead", undefined, {
        epoch: escrow.epoch,
        profileEpoch: escrow.profileEpoch,
        blobEpoch: escrow.blob?.epoch ?? null,
      });
      return { kind: "final", reason: "escrow-ahead" };
    }
    return this.openAndProve(self, key, escrow, escrow.blob);
  }

  private async openAndProve(
    self: string,
    key: { x25519Secret: Uint8Array; mlkemSeed: Uint8Array },
    escrow: Extract<EscrowRead, { status: "ok" }>,
    blob: OwnBlob,
  ): Promise<EscrowOpenOutcome> {
    let opening;
    try {
      opening = openProfileEscrow({
        userId: self,
        epoch: escrow.epoch,
        suite: escrow.suite,
        sealed: escrow.sealed,
        key,
      });
    } catch (e) {
      // The row's suite was judged before (`judgeEscrowSuite`); a refusal here is the same
      // registry's, answered by the same rule.
      const refusal = suiteRefusalVerdict(e);
      if (refusal === null) throw e;
      return escrowSuiteOutcome(refusal);
    }
    if (!opening.ok) return { kind: "final", reason: opening.reason };
    const root = opening.root;
    // Step 5: only a root that opens the PUBLISHED profile is accepted — through the reader rule,
    // the signer included.
    const header = blob.header;
    let signer: Uint8Array | null;
    try {
      signer = await this.deps.signerKey(self, header.signerDeviceId, {
        rosterVersion: header.rosterVersion,
        profileVersion: header.version,
        pairDigestHex: blob.pairDigestHex,
        // A recovered device remembers nothing: the removal's committed point is its floor.
        remembered: false,
        evidence: blob.evidence,
      });
    } catch (e) {
      const named = e instanceof ProfileRefusal ? RETIRED_SIGNER_REFUSALS[e.reason] : undefined;
      if (named) {
        zero(root);
        logger.error("profile.escrow_retired_signer_refused", e, {
          signer: header.signerDeviceId,
          reason: named,
        });
        return { kind: "final", reason: named };
      }
      throw e;
    }
    try {
      const opened = openProfileBlob({
        userId: self,
        blob: blob.bytes,
        signerKeyOf: id => (id === header.signerDeviceId ? signer : null),
        applied: null,
        held: tier =>
          tier === PROFILE_TIER_FULL
            ? { epoch: escrow.epoch, key: deriveProfileKey(root, tier, self, escrow.epoch) }
            : null,
      });
      if (opened.status !== "opened") {
        logger.error("profile.escrow_proof_refused", undefined, { status: opened.status });
        zero(root);
        return { kind: "final", reason: "escrow-proof-refused" };
      }
    } catch (e) {
      if (!(e instanceof ProfileRefusal)) throw e;
      zero(root);
      if (e.reason === "profile-decrypt-failed")
        return { kind: "final", reason: "escrow-root-wrong" };
      if (e.reason === "profile-signer-unknown") {
        return { kind: "final", reason: "escrow-proof-signer-unknown" };
      }
      logger.error("profile.escrow_proof_refused", e, { reason: e.reason });
      return { kind: "final", reason: "escrow-proof-refused" };
    }
    return { kind: "opened", epoch: escrow.epoch, version: blob.version, root };
  }

  private async fetchEscrow(self: string): Promise<EscrowRead> {
    const a = (await this.deps.rpc.invoke(PROFILE_ESCROW_FETCH_OP, { user_id: self })) as
      | Record<string, unknown>
      | undefined;
    const profileEpoch = a?.profile_epoch;
    if (!Number.isSafeInteger(profileEpoch)) {
      throw new EscrowAnswerMalformedError("no profile epoch");
    }
    // The stored blob, read in the escrow's own statement, with the card beside it:
    // the removal's commitment binds the PAIR (`profilePairDigest`), so the card is
    // hashed, never opened. A full blob without its card is an answer no server writes.
    let blob: OwnBlob | null = null;
    if (a?.full_blob !== undefined) {
      if (typeof a.full_blob !== "string") throw new EscrowAnswerMalformedError("full_blob");
      if (typeof a.card_blob !== "string") throw new EscrowAnswerMalformedError("card_blob");
      let cardBytes: Uint8Array;
      try {
        cardBytes = fromBase64(a.card_blob);
      } catch {
        throw new EscrowAnswerMalformedError("card_blob is not base64");
      }
      let bytes: Uint8Array;
      let header: ReturnType<typeof decodeProfileBlob>;
      try {
        bytes = fromBase64(a.full_blob);
        header = decodeProfileBlob(bytes);
      } catch (e) {
        // A suite this build cannot read travels as itself ("update the app"); a session suite
        // on the blob is the server's fault by its own name; anything else does not decode.
        const refusal = suiteRefusalVerdict(e);
        if (refusal?.kind === "unsupported") throw refusal.error;
        if (refusal?.kind === "wrong-scope") {
          throw new EscrowAnswerMalformedError(
            `full_blob ${refusal.error.message}`,
            "escrow-wrong-scope",
          );
        }
        throw new EscrowAnswerMalformedError("full_blob does not decode");
      }
      blob = {
        bytes,
        header,
        epoch: header.epoch,
        version: header.version,
        evidence: a.signer_evidence,
        pairDigestHex: profilePairDigestHex(bytes, cardBytes),
      };
    }
    if (a?.status === "none") return { status: "none", profileEpoch: profileEpoch as number };
    if (a?.status !== "ok") throw new EscrowAnswerMalformedError(`status ${String(a?.status)}`);
    if (
      !Number.isSafeInteger(a.epoch) ||
      !Number.isSafeInteger(a.suite) ||
      typeof a.sealed !== "string"
    ) {
      throw new EscrowAnswerMalformedError("ok without its epoch, suite and sealed bytes");
    }
    let sealed: Uint8Array;
    try {
      sealed = fromBase64(a.sealed);
    } catch {
      // Bytes that are not even base64 are an escrow that is not a seal.
      sealed = new Uint8Array(0);
    }
    return {
      status: "ok",
      epoch: a.epoch as number,
      suite: a.suite as number,
      sealed,
      profileEpoch: profileEpoch as number,
      blob,
    };
  }
}

/** `profile.escrow-fetch` answered in a shape this build does not read: the server's fact. */
class EscrowAnswerMalformedError extends Error {
  readonly reason: "escrow-malformed" | "escrow-wrong-scope";
  constructor(
    detail: string,
    reason: "escrow-malformed" | "escrow-wrong-scope" = "escrow-malformed",
  ) {
    super(`profile.escrow-fetch answered malformed: ${detail}`);
    this.name = "EscrowAnswerMalformedError";
    this.reason = reason;
  }
}

/**
 * The escrow row's suite, judged by the registry: a suite this build cannot read is "update
 * the app" with the key kept; a session suite is final `escrow-wrong-scope`; an absent or
 * nonsense one `escrow-malformed`. `null`: the suite is the escrow's, go on.
 */
function judgeEscrowSuite(suite: number): EscrowOpenOutcome | null {
  try {
    requireKnownSuite(suite, "profile escrow");
  } catch (e) {
    const refusal = suiteRefusalVerdict(e);
    if (refusal === null) throw e;
    return escrowSuiteOutcome(refusal);
  }
  if (suite !== ESCROW_SUITE) {
    // Known, of every object, and not the escrow's: no build of ours seals one under it yet.
    logger.warn("profile.escrow_unsupported_suite", { suite });
    return { kind: "escrow-unsupported-suite", suite };
  }
  return null;
}

/** One registry refusal as the escrow's outcome, each by its own name. */
function escrowSuiteOutcome(refusal: SuiteRefusal): EscrowOpenOutcome {
  switch (refusal.kind) {
    case "unsupported":
      logger.warn("profile.escrow_unsupported_suite", { suite: refusal.suite });
      return { kind: "escrow-unsupported-suite", suite: refusal.suite };
    case "wrong-scope":
      logger.error("profile.escrow_wrong_scope", refusal.error, { suite: refusal.suite });
      return { kind: "final", reason: "escrow-wrong-scope" };
    case "missing":
    case "mismatch":
      logger.error("profile.escrow_suite_malformed", refusal.error);
      return { kind: "final", reason: "escrow-malformed" };
    default:
      return unhandledSuiteRefusal(refusal);
  }
}

/** The server's own `full` blob, with what judges a signer the account revoked since. */
interface OwnBlob {
  bytes: Uint8Array;
  header: ReturnType<typeof decodeProfileBlob>;
  epoch: number;
  version: number;
  evidence: unknown;
  /** The digest of the stored pair (`profilePairDigestHex`): what a removal committed to. */
  pairDigestHex: string;
}

type EscrowRead =
  | { status: "none"; profileEpoch: number }
  | {
      status: "ok";
      epoch: number;
      suite: number;
      sealed: Uint8Array;
      profileEpoch: number;
      blob: OwnBlob | null;
    };
