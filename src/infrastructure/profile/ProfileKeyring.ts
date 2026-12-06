/**
 * The own-device keyring, as a device uses it.
 * `profileKeyring.ts` is the object; this is the traffic.
 *
 * WHAT IT IS FOR. A device of an account holds one profile key per (owner, tier)
 * other accounts granted it (`profile_keys_in`). A new device gets the ROOT by mail
 * — one bounded plaintext — and then reads the rest here, so it has every contact's
 * profile without opening a chat. The server holds ONE ciphertext per account that
 * it cannot read, and lets only the account's own active devices fetch or write it.
 *
 * READ-MODIFY-WRITE, EXACTLY LIKE `ProfilePublisher`. The outbox row `keyring.publish`
 * names NOTHING (`{user_id}`): the keys are read from `profile_keys_in` when the row
 * FLUSHES, so a retry converges on the latest state and two devices adding keys at
 * once converge:
 *
 *   1. fetch the server's keyring and open it with the root of its epoch;
 *   2. merge — the union, the higher epoch winning per (owner, tier) — into
 *      `profile_keys_in` (a key is only ever replaced by a higher epoch);
 *   3. seal the merged set with version + 1 and publish it with `expected_version`;
 *   4. a lost compare-and-set (`CONFLICT keyring_version`) is not a failure: fetch,
 *      merge, try again, at most `MAX_KEYRING_CAS_ATTEMPTS` times in one flush.
 *
 * COALESCED. `queuePublish` adds a row only if none is PENDING (an INFLIGHT one has
 * already read its keys and does not cover a key stored after): one waiting row
 * reads every key stored before it flushes.
 *
 * THREE FACTS, NEVER ONE:
 *   - no root on this device, or the server's keyring is of a higher epoch than the
 *     root held: this device CANNOT read it yet. Nothing is overwritten; the account's
 *     own profile is read (so the missing root is asked for) and the row waits.
 *   - the server's keyring is of an epoch no root held opens, or its box does not
 *     open: `profile-keyring-unreadable`, logged and stated on the own row; this
 *     device's keys are published over it (every device does the same, so the set
 *     converges), never a silent skip.
 *   - the keyring is readable and current: nothing is written.
 *
 * THE LAST-READ PROFILES RIDE IT (format 2). Beside the keys, the keyring carries
 * each owner's last profile any device of the account read (`ProfileSnapshot`): a new device
 * draws a contact's name even when no door to the contact is open anywhere. The merge is per
 * owner, the higher version winning (`mergeSnapshots`); a snapshot that is newer than what this
 * device holds is written through ProfileSync's one writer (`snapshots.apply`,
 * `profile-from-sibling`), and a device that reads a contact's profile live at a new version
 * queues this same coalesced row (ProfileSync's `queueKeyring`), so its siblings get it.
 * A keyring of a NEWER format is a fact about this build (`profile.keyring_format_newer`):
 * never written over, like an unknown suite. Format 1 (keys only) is read and merged, never
 * written over as unreadable: this device republishes it as format 2 only when the
 * merge finds the server behind.
 *
 * A ROTATION SEALS IT TOO. `sealForRotation` builds the keyring under the NEW root for
 * `profile.publish` to write in the same commit as the new epoch.
 */
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import { suiteRefusalVerdict, unhandledSuiteRefusal } from "@/data/crypto/v2/cipherSuite";
import {
  KEYRING_FORMAT,
  KeyringError,
  KeyringFormatError,
  mergeKeyrings,
  mergeSnapshots,
  openKeyring,
  sealKeyring,
  type ProfileSnapshot,
} from "@/data/crypto/v2/profileKeyring";
import type { InboundProfileKey } from "@/data/crypto/v2/profileGrant";
import type { ProfileKeyRepository } from "@/data/repositories/ProfileKeyRepository";
import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";
import { logStepFailure } from "@/infrastructure/sync/failureLog";
import {
  RpcError,
  type OutboxOpInput,
  type OutboxRow,
  type RpcClient,
} from "@/infrastructure/sync/types";
import { generateUUID } from "@/shared/uuid";
import type { ProfileSync } from "./ProfileSync";

export const KEYRING_PUBLISH_OP = "keyring.publish";
export const KEYRING_FETCH_OP = "keyring.fetch";

/** The owner's own topic told this device that another device wrote the keyring (`keyring.updated`). */
export const KEYRING_UPDATED = "keyring_updated";

/** Emitted after the commit that records a keyring merged at the server's version. */
export const KEYRING_MERGED = "keyring_merged";

/** The named state of an account whose keyring on the server no root held opens. */
export const PROFILE_KEYRING_UNREADABLE = "profile-keyring-unreadable";

/** One flush tries this many times to win the compare-and-set before it backs off. */
export const MAX_KEYRING_CAS_ATTEMPTS = 5;

/** The server's reasons for a lost compare-and-set. */
export const KEYRING_VERSION_CONFLICT = "keyring_version";
export const KEYRING_EPOCH_CONFLICT = "keyring_epoch";

/**
 * This device cannot write the keyring NOW and a later look may: it holds no root, or
 * the server's keyring (or its profile) is of an epoch above the root held. The row
 * backs off like any retry and is parked after its attempts — never retried for ever —
 * and the arrival of the root asks again.
 */
export class ProfileKeyringWaitingError extends Error {
  constructor(readonly why: "no-root" | "root-behind" | "profile-behind") {
    super(`profile-keyring-waiting: ${why}`);
    this.name = "ProfileKeyringWaitingError";
  }
}

export type KeyringFetchReason =
  | "boot"
  | "root-arrived"
  | "event"
  | "admitted"
  | "foreground"
  | "published"
  | "grant-stored";

/** What a publish row settled on, for the flusher's log and the specs. */
export type KeyringPublishOutcome =
  | { kind: "published"; version: number }
  | { kind: "skipped"; why: "no-root" | "up-to-date" | "nothing-to-publish" };

export interface ProfileKeyringDeps {
  selfUserId: () => string | null;
  /** The device acts for its account right now (a roster member, session bound). */
  acts: () => boolean;
  rpc: Pick<RpcClient, "invoke">;
  db: { runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> };
  keys: Pick<
    ProfileKeyRepository,
    | "getOwn"
    | "getOwnFresh"
    | "listInbound"
    | "storeInbound"
    | "getKeyringState"
    | "saveKeyringState"
  >;
  outbox: { enqueue(tx: Tx, op: OutboxOpInput): Promise<{ outbox_id: string }> };
  profileSync: Pick<ProfileSync, "request" | "requestBare">;
  /**
   * The last-read profiles: this device's own (`listOwnSnapshots`, read in the
   * transaction that merges), and the writer of a sibling's newer one — ProfileSync's, the one
   * writer of a peer's profile columns. `apply` answers how many rows it wrote.
   */
  snapshots: {
    listLocal: (tx: Tx) => Promise<ProfileSnapshot[]>;
    apply: (tx: Tx, snapshots: readonly ProfileSnapshot[]) => Promise<number>;
  };
  /**
   * A read under the root of `epoch` found no keyring on the server: the account holds none yet.
   * Recorded as its own fact (the hand-over notice's), apart from "not read".
   */
  keyringNone: (userId: string, epoch: number) => Promise<void>;
  /** The own row says (or stops saying) `profile-keyring-unreadable`. */
  setUnreadable: (userId: string, on: boolean) => Promise<void>;
  /** A job of the stack: ended and awaited by its shutdown (`lifetime.run`). */
  run: (label: string, work: () => Promise<void>, onFailure: (err: unknown) => void) => void;
  isRunning: () => boolean;
  now?: () => number;
}

interface Remote {
  status: "none" | "up_to_date" | "ok";
  /** The server's keyring version: 0 when it holds none. */
  version: number;
  epoch: number | null;
  suite: number | null;
  /** Opened entries. Empty for none, up_to_date and any keyring this device cannot read. */
  entries: InboundProfileKey[];
  /** Opened last-read profiles, empty as `entries` is. */
  snapshots: ProfileSnapshot[];
  /** The server's keyring is of an epoch ABOVE the root held: not readable yet, not overwritten. */
  rootBehind: boolean;
  /** Of an epoch no root held opens, or its box does not open: overwritten by ours, said by name. */
  unreadable: boolean;
}

export class ProfileKeyring {
  private draining = false;
  private rerun = false;
  private asked: KeyringFetchReason[] = [];

  constructor(private readonly deps: ProfileKeyringDeps) {}

  // ---------------------------------------------------------------------------
  // triggers
  // ---------------------------------------------------------------------------

  /**
   * Read the server's keyring and merge what it holds: the root arrived, another
   * device wrote it (`keyring.updated`), this device was admitted or came to the
   * foreground, or this account's own publish landed. Coalesced and single-flight.
   */
  request(reason: KeyringFetchReason): void {
    this.asked.push(reason);
    if (this.draining) {
      this.rerun = true;
      return;
    }
    this.draining = true;
    this.deps.run(
      "profile.keyring",
      async () => {
        try {
          do {
            this.rerun = false;
            if (!this.deps.isRunning() || !this.deps.acts()) {
              this.asked = [];
              return;
            }
            const why = this.asked.splice(0).join(",");
            await this.pull(why);
          } while (this.rerun);
        } finally {
          this.draining = false;
        }
      },
      err => logStepFailure("profile.keyring_pull_failed", err),
    );
  }

  /**
   * Queue the keyring write in the caller's transaction — the one that stored a key.
   * A row that names nothing, coalesced with one already waiting. A device with no root
   * cannot seal: it queues nothing, and the root's arrival reads the keyring and queues
   * what is owed then.
   */
  async queuePublish(tx: Tx): Promise<{ queued: boolean }> {
    const self = this.deps.selfUserId();
    if (!self) throw new Error("ProfileKeyring.queuePublish: no account");
    if (!(await this.deps.keys.getOwn(self, tx))) return { queued: false };
    const waiting = await tx.get<{ queued: number }>(
      `SELECT EXISTS (SELECT 1 FROM outbox WHERE op = ? AND status = 'PENDING') AS queued`,
      [KEYRING_PUBLISH_OP],
    );
    if (waiting?.queued === 1) return { queued: false };
    await this.deps.outbox.enqueue(tx, {
      op: KEYRING_PUBLISH_OP,
      idempotency_key: `${self}:keyring:${generateUUID()}`,
      payload: { user_id: self },
    });
    return { queued: true };
  }

  // ---------------------------------------------------------------------------
  // reading
  // ---------------------------------------------------------------------------

  /** Fetch, merge into `profile_keys_in`, and queue the write if the server is behind this device. */
  async pull(why: string): Promise<void> {
    const self = this.deps.selfUserId();
    if (!self) return;
    const own = await this.deps.keys.getOwnFresh(self);
    if (!own) {
      logger.info("profile.keyring_pull_skipped", { why, reason: "no-root" });
      return;
    }
    const state = await this.deps.keys.getKeyringState(self);
    const haveVersion = state && state.epoch === own.epoch ? state.version : undefined;
    let remote: Remote;
    try {
      remote = await this.readRemote(self, own.epoch, own.root, haveVersion);
    } catch (err) {
      const refusal = suiteRefusalVerdict(err);
      if (refusal !== null) {
        switch (refusal.kind) {
          case "unsupported":
            // A fact about THIS build, not about the keyring: updating the app reads it.
            logger.warn("profile.keyring_unsupported_suite", { why, suite: refusal.suite });
            return;
          case "wrong-scope":
            // A session suite on the keyring: no build seals one under it.
            logger.warn("profile.keyring_wrong_scope", { why, suite: refusal.suite });
            return;
          case "missing":
          case "mismatch":
            // A keyring no build writes: refused by name, never retried on the same bytes.
            logger.warn("profile.keyring_suite_malformed", { why, reason: refusal.kind });
            return;
          default:
            return unhandledSuiteRefusal(refusal);
        }
      }
      if (err instanceof KeyringFormatError) {
        // MUTATION: handled as unreadable — this build writes over a newer build's keyring.
        logger.warn("profile.keyring_format_newer", { why, format: err.format });
        return;
      }
      throw err;
    }
    if (remote.status === "up_to_date") return;
    if (remote.status === "none") {
      // MUTATION: not recorded — a new device of an account with no keyring yet waits for ever.
      await this.deps.keyringNone(self, own.epoch);
    }
    if (remote.rootBehind) {
      // The account moved to an epoch whose root this device does not hold: read the
      // account's own profile so the missing root is asked for (ProfileSync → want).
      logger.info("profile.keyring_root_behind", {
        why,
        serverEpoch: remote.epoch,
        heldEpoch: own.epoch,
      });
      this.deps.profileSync.request([self], "sibling-updated");
      return;
    }
    const outcome = await this.mergeRemote(self, own.epoch, remote);
    await this.deps.setUnreadable(self, remote.unreadable);
    if (outcome.fromRemote.length > 0) {
      this.deps.profileSync.request(
        [...new Set(outcome.fromRemote.map(k => k.ownerUserId))],
        "grant-stored",
      );
    }
    // Every row that has no profile yet may now have its key.
    this.deps.profileSync.requestBare();
    if (outcome.remoteBehind || remote.unreadable) {
      await this.deps.db.runInTransaction(tx => this.queuePublish(tx));
    }
    logger.info("profile.keyring_pulled", {
      why,
      version: remote.version,
      stored: outcome.fromRemote.length,
      snapshotsWritten: outcome.snapshotsWritten,
      publishOwed: outcome.remoteBehind || remote.unreadable,
    });
  }

  /** Store what the server holds and this device lacks, and record the version merged. */
  private async mergeRemote(
    self: string,
    epoch: number,
    remote: Remote,
  ): Promise<{
    fromRemote: InboundProfileKey[];
    remoteBehind: boolean;
    snapshotsWritten: number;
  }> {
    return this.deps.db.runInTransaction(async tx => {
      const local = await this.deps.keys.listInbound(tx);
      const merge = mergeKeyrings(local, remote.entries);
      const at = new Date((this.deps.now ?? Date.now)()).toISOString();
      const stored: InboundProfileKey[] = [];
      for (const k of merge.fromRemote) {
        if (await this.deps.keys.storeInbound(k, at, tx)) stored.push(k);
      }
      // The last-read profiles, in the same transaction as the keys they ride.
      const snaps = mergeSnapshots({
        userId: self,
        epoch,
        version: remote.version + 1,
        keys: merge.merged,
        local: await this.deps.snapshots.listLocal(tx),
        remote: remote.snapshots,
      });
      // MUTATION: not applied — a new device holds the key and still draws "User".
      const snapshotsWritten =
        snaps.fromRemote.length > 0 ? await this.deps.snapshots.apply(tx, snaps.fromRemote) : 0;
      // The version is recorded only for a keyring this device READ: an unreadable one was
      // not merged, so "up to date" must never be answered for it.
      if (remote.status === "ok" && !remote.unreadable) {
        await this.deps.keys.saveKeyringState(self, epoch, remote.version, tx);
        tx.emit(KEYRING_MERGED);
      }
      return {
        fromRemote: stored,
        remoteBehind: merge.remoteBehind || snaps.remoteBehind,
        snapshotsWritten,
      };
    });
  }

  /** `keyring.fetch`, opened with the root of its epoch. */
  private async readRemote(
    self: string,
    rootEpoch: number,
    root: Uint8Array,
    haveVersion?: number,
  ): Promise<Remote> {
    const request: Record<string, unknown> = { user_id: self };
    if (haveVersion !== undefined) request.have_version = haveVersion;
    const answer = (await this.deps.rpc.invoke(KEYRING_FETCH_OP, request)) as
      | Record<string, unknown>
      | undefined;
    const status = answer?.status;
    if (status === "none") {
      return {
        status: "none",
        version: 0,
        epoch: null,
        suite: null,
        entries: [],
        snapshots: [],
        rootBehind: false,
        unreadable: false,
      };
    }
    if (status !== "up_to_date" && status !== "ok") {
      throw new Error(`keyring.fetch answered status ${String(status)}`);
    }
    const { epoch, version, suite } = answer as {
      epoch?: unknown;
      version?: unknown;
      suite?: unknown;
    };
    if (
      !Number.isSafeInteger(epoch) ||
      !Number.isSafeInteger(version) ||
      !Number.isSafeInteger(suite)
    ) {
      throw new Error("keyring.fetch answered without its epoch, version and suite");
    }
    const base = { version: version as number, epoch: epoch as number, suite: suite as number };
    if (status === "up_to_date") {
      return { status, ...base, entries: [], snapshots: [], rootBehind: false, unreadable: false };
    }
    const ciphertext = (answer as { ciphertext?: unknown }).ciphertext;
    if (typeof ciphertext !== "string" || ciphertext === "") {
      throw new Error("keyring.fetch answered ok without a ciphertext");
    }
    if (base.epoch > rootEpoch) {
      return { status, ...base, entries: [], snapshots: [], rootBehind: true, unreadable: false };
    }
    if (base.epoch < rootEpoch) {
      // Sealed under a root of an older epoch than the one held (the older root is gone,
      // or a lost epoch jumped): no key on this device opens it.
      logger.warn(PROFILE_KEYRING_UNREADABLE, {
        reason: "epoch-below-root",
        serverEpoch: base.epoch,
        rootEpoch,
      });
      return { status, ...base, entries: [], snapshots: [], rootBehind: false, unreadable: true };
    }
    try {
      const opened = openKeyring({
        root,
        userId: self,
        epoch: base.epoch,
        version: base.version,
        suite: base.suite,
        ciphertext: fromBase64(ciphertext),
      });
      return {
        status,
        ...base,
        entries: opened.entries,
        snapshots: opened.snapshots,
        rootBehind: false,
        unreadable: false,
      };
    } catch (err) {
      // A newer format is a fact about THIS build, as an unknown suite is: the caller says so and
      // writes nothing over it. Format 1 opens above (keys, no snapshots) and is merged; any
      // other format below this build's is not one any build sealed: unreadable.
      if (err instanceof KeyringFormatError && err.format > KEYRING_FORMAT) throw err;
      if (err instanceof KeyringError) {
        logger.error(PROFILE_KEYRING_UNREADABLE, err, { reason: err.reason, epoch: base.epoch });
        return { status, ...base, entries: [], snapshots: [], rootBehind: false, unreadable: true };
      }
      throw err;
    }
  }

  // ---------------------------------------------------------------------------
  // writing
  // ---------------------------------------------------------------------------

  /** Send one `keyring.publish` row: the read-modify-write above. Resolves with what it settled on. */
  async publish(row: OutboxRow): Promise<KeyringPublishOutcome> {
    const self = this.deps.selfUserId();
    const payload = JSON.parse(row.payload) as { user_id?: unknown };
    if (typeof payload.user_id !== "string" || payload.user_id === "" || payload.user_id !== self) {
      throw new Error("keyring.publish payload is not {user_id} of this account");
    }
    for (let attempt = 0; attempt < MAX_KEYRING_CAS_ATTEMPTS; attempt++) {
      const own = await this.deps.keys.getOwnFresh(self);
      if (!own) {
        // The root is on no device that is this one: nothing to seal under. The root's arrival
        // reads the keyring and queues what is owed (`onRootArrived`).
        logger.info("profile.keyring_publish_skipped", { reason: "no-root" });
        return { kind: "skipped", why: "no-root" };
      }
      const remote = await this.readRemote(self, own.epoch, own.root);
      if (remote.rootBehind) {
        this.deps.profileSync.request([self], "sibling-updated");
        throw new ProfileKeyringWaitingError("root-behind");
      }
      const merge = await this.mergeRemote(self, own.epoch, remote);
      await this.deps.setUnreadable(self, remote.unreadable);
      if (merge.fromRemote.length > 0) {
        this.deps.profileSync.request(
          [...new Set(merge.fromRemote.map(k => k.ownerUserId))],
          "grant-stored",
        );
      }
      if (remote.status === "ok" && !remote.unreadable && !merge.remoteBehind) {
        return { kind: "skipped", why: "up-to-date" };
      }
      // Read through the write connection: the merge just committed.
      const { local, snapshots } = await this.deps.db.runInTransaction(async tx => ({
        local: await this.deps.keys.listInbound(tx),
        snapshots: await this.deps.snapshots.listLocal(tx),
      }));
      if (local.length === 0 && remote.status === "none") {
        return { kind: "skipped", why: "nothing-to-publish" };
      }
      const version = remote.version + 1;
      const sealed = sealKeyring({
        root: own.root,
        userId: self,
        epoch: own.epoch,
        version,
        entries: local,
        snapshots,
      });
      if (sealed.snapshotsLeftOut > 0) {
        // The keyring's bound, reached: the most recently read are carried (a count, never ids).
        logger.warn("profile.keyring_snapshots_left_out", { count: sealed.snapshotsLeftOut });
      }
      const nonce = `${row.idempotency_key}:${generateUUID()}`;
      try {
        const ack = (await this.deps.rpc.invoke(
          KEYRING_PUBLISH_OP,
          {
            user_id: self,
            nonce,
            expected_version: remote.version,
            epoch: own.epoch,
            suite: sealed.suite,
            ciphertext: toBase64(sealed.ciphertext),
          },
          { idempotencyKey: nonce },
        )) as { version?: unknown } | undefined;
        if (ack?.version !== version) {
          throw new Error(
            `keyring.publish answered version ${String(ack?.version)}, sealed ${version}`,
          );
        }
        await this.deps.db.runInTransaction(tx =>
          this.deps.keys.saveKeyringState(self, own.epoch, version, tx),
        );
        await this.deps.setUnreadable(self, false);
        return { kind: "published", version };
      } catch (err) {
        const lost = lostRace(err);
        if (lost === "version") {
          logger.info("profile.keyring_version_conflict", {
            outbox_id: row.outbox_id,
            attempt: attempt + 1,
          });
          continue;
        }
        if (lost === "epoch") {
          const current = (err as RpcError).details?.current_epoch;
          // The profile is above the root held → ask for the root; below it → the profile's
          // publish that carries this epoch has not landed yet. Either way the row waits.
          if (typeof current === "number" && current > own.epoch) {
            this.deps.profileSync.request([self], "sibling-updated");
            throw new ProfileKeyringWaitingError("root-behind");
          }
          throw new ProfileKeyringWaitingError("profile-behind");
        }
        throw err;
      }
    }
    throw new RpcError({
      code: "CONFLICT",
      message: `lost the keyring compare-and-set ${MAX_KEYRING_CAS_ATTEMPTS} times in one flush`,
      retryable: true,
      details: { reason: KEYRING_VERSION_CONFLICT },
    });
  }

  /**
   * The keyring a ROTATION carries (`profile.publish`'s `keyring`): sealed under the NEW root,
   * version = the server's + 1, holding every key this device holds and every key the server's
   * keyring (opened with the OLD root, when it is of the old epoch) holds that this device lacks.
   * Read when the publish is BUILT; a keyring that moved by the time it is sent is the
   * publish's own `CONFLICT keyring_version`, rebuilt like a lost profile compare-and-set.
   */
  async sealForRotation(input: {
    userId: string;
    oldRoot: Uint8Array;
    oldEpoch: number;
    newRoot: Uint8Array;
    newEpoch: number;
  }): Promise<{ expected_version: number; suite: number; ciphertext: string }> {
    const remote = await this.readRemote(input.userId, input.oldEpoch, input.oldRoot);
    if (remote.unreadable) {
      logger.warn(PROFILE_KEYRING_UNREADABLE, { reason: "at-rotation", epoch: remote.epoch });
    }
    const { local, localSnapshots } = await this.deps.db.runInTransaction(async tx => ({
      local: await this.deps.keys.listInbound(tx),
      localSnapshots: await this.deps.snapshots.listLocal(tx),
    }));
    const merge = mergeKeyrings(local, remote.entries);
    const version = remote.version + 1;
    const snaps = mergeSnapshots({
      userId: input.userId,
      epoch: input.newEpoch,
      version,
      keys: merge.merged,
      local: localSnapshots,
      remote: remote.snapshots,
    });
    const sealed = sealKeyring({
      root: input.newRoot,
      userId: input.userId,
      epoch: input.newEpoch,
      version,
      entries: merge.merged,
      snapshots: snaps.merged,
    });
    return {
      expected_version: remote.version,
      suite: sealed.suite,
      ciphertext: toBase64(sealed.ciphertext),
    };
  }
}

/** Which compare-and-set a failure lost, if any. */
export function lostRace(err: unknown): "version" | "epoch" | null {
  if (!(err instanceof RpcError) || err.code !== "CONFLICT") return null;
  if (err.details?.reason === KEYRING_VERSION_CONFLICT) return "version";
  if (err.details?.reason === KEYRING_EPOCH_CONFLICT) return "epoch";
  return null;
}
