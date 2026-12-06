/**
 * The one entry point that brings a device into protocol.
 *
 * Idempotent by design: it works out what is already true and does only what
 * is missing. Called on every boot and whenever an admission step completes.
 *
 * THE ROSTER DECIDES, NOT THE LOCAL KEYS
 *
 * Holding keys is not being a device. The account's own chain, verified here
 * exactly as a peer verifies it (`reviewOwnRoster`), says whether this device
 * is listed; everything else follows:
 *
 *   listed        a member: publish prekeys — and rotate the signed prekey
 *                 when it is due (`reconcileSignedPrekey`), on
 *                 every run, background ones included: rotation is key
 *                 hygiene, not a proof that a person is here — and keep the
 *                 label current. (Its credential and the roster's expiry are
 *                 kept current by `maintainOwnDevice`, in a present session
 *                 only — never here, which also runs on background launches.)
 *   revoked       fail closed. Publish nothing, say so.
 *   no roster     a new account: the recovery words, then genesis.
 *   not listed    a device joining with the seed: the owner chooses how —
 *                 ask the account's devices or recover with the
 *                 words — and with no device left to ask, only the
 *                 recovery. Nothing is sent here; the admission
 *                 screens drive every way in from `own_device_admission`.
 *
 * FAILURE HERE MUST NEVER BLOCK SIGN-IN, AND IS NEVER SWALLOWED
 *
 * Everything is caught and REPORTED: the result says exactly what happened and
 * why, and the caller logs it. The difference between "caught and reported"
 * and "silently ignored" is the whole of the project's no-fallback rule.
 */

import { beginAccountRestore } from "@/data/repositories/AccountRestoreRepository";
import type { Tx } from "@/infrastructure/db";
import type { DrawnDeviceKeys } from "@/data/crypto/v2/linkedDeviceKeys";
import type { DevicePrekeySecretRepository } from "@/data/repositories/DevicePrekeySecretRepository";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import type { SignedPrekeyMarkRepository } from "@/data/repositories/SignedPrekeyMarkRepository";
import type { SignedPrekeyPolicy } from "@/data/crypto/v2/signedPrekeyPolicy";
import type { AccountIdentityKeyPair } from "@/data/crypto/v2/accountIdentity";
import { isParkedRow, type RpcClient } from "@/infrastructure/sync/types";
import type { OwnRosterVerdict } from "@/data/crypto/v2/ownRoster";
import type { OwnRosterRepository } from "@/data/repositories/OwnRosterRepository";
import type { OwnDeviceCredentialRepository } from "@/data/repositories/OwnDeviceCredentialRepository";
import type { RosterRevokedIdRepository } from "@/data/repositories/RosterRevokedIdRepository";
import type {
  AdmissionStatus,
  OwnDeviceAdmissionRepository,
} from "@/data/repositories/OwnDeviceAdmissionRepository";
import type { OwnDeviceListedRepository } from "@/data/repositories/OwnDeviceListedRepository";
import type { AccountJoinRequestRepository } from "@/data/repositories/AccountJoinRequestRepository";
import { hasRecoveryKey, NO_RECOVERY_KEY } from "@/data/crypto/v2/rosterChain";
import { POOL_TARGETS, type PrekeyPool } from "@/data/crypto/v2/prekeyGeneration";
import { reviewOwnRoster, type ReviewOwnRosterDeps } from "./reviewOwnRoster";
import { newPrekeyId, publishPrekeys } from "./publishPrekeys";
import {
  replenishOneTimePrekeys,
  type ReplenishOneTimePrekeysResult,
} from "./replenishOneTimePrekeys";
import { reconcileSignedPrekey } from "./reconcileSignedPrekey";
import { ensureDeviceKeys, SessionKeyNotReadyError } from "./ensureDeviceKeys";
import {
  describeRefusal,
  type SessionKeyGate,
  type SessionKeyRefusal,
} from "@/infrastructure/auth/sessionKeyGate";
import { loadThisDeviceCosigner, type ThisDeviceCosigner } from "./ownRosterChange";
import type { DeliveryKeyPair } from "@/data/crypto/v2/deliveryKey";
import type { GroupRekeyOwedRepository } from "@/data/repositories/GroupRekeyOwedRepository";
import { MAX_DEVICES_PER_ACCOUNT, type LifetimePolicy } from "@/data/crypto/v2/rosterPolicy";
import type { ServerClock } from "@/infrastructure/time/ServerClock";
import { formatStrictTime, parseStrictTime, roundDownToStep } from "@/data/crypto/v2/strictTime";
import { publishGenesis } from "@/core/use-cases/deviceAdmission/genesis";
import { readRecoveryVaultStatus } from "@/core/use-cases/deviceAdmission/vaultStatus";
import { generateUUID } from "@/shared/uuid";
import { constantTimeEqual, fromBase64 } from "@/data/crypto/utils/encoding";
import { signDeviceCredential } from "@/data/crypto/v2/deviceIdentity";
import { decodeCredential } from "@/data/crypto/v2/credentialWire";
import { reconcileDeliveryKeys, type DeliveryKeyStore } from "@/data/crypto/v2/secretStore";
import type { OwnHandoverRepository } from "@/data/repositories/OwnHandoverRepository";

interface EnsureDeviceIdentityInput {
  userId: string;
  deviceId: string;
  nowIso: string;
  /** The lifetimes this build mints credentials and roster links with. */
  policy: LifetimePolicy;
  /** What this device calls itself, for the owner's device list and a join request. Never signed. */
  deviceName: string;
  /** "ios" | "android" — shown to the approver beside the name. */
  platform: string;
  /** The keys a device link drew for this device id, taken when keys are drawn. */
  predrawnKeys?: () => DrawnDeviceKeys | null;
}

interface EnsureDeviceIdentityDeps {
  db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };
  prekeySecrets: DevicePrekeySecretRepository;
  /** The numbers of this device's signed prekeys (migration 0149). */
  signedPrekeyMarks: SignedPrekeyMarkRepository;
  /** How long a pair serves and how long a retired one opens bootstraps. */
  spkPolicy: SignedPrekeyPolicy;
  ownRoster: OwnRosterRepository;
  ownCredential: OwnDeviceCredentialRepository;
  admission: OwnDeviceAdmissionRepository;
  /** When this device was first listed: the fact the call history decides "rang here" by. */
  listed: Pick<OwnDeviceListedRepository, "markListed">;
  /** What a device that joined by approval is owed by its sibling (the hand-over notice). */
  handover: Pick<OwnHandoverRepository, "expect">;
  /** Only a rebuilt approval writes here; the refresher shares its deps. */
  joinRequests: Pick<AccountJoinRequestRepository, "setStatus">;
  revokedIds: Pick<RosterRevokedIdRepository, "list" | "addAll" | "recordDepartures">;
  sessions: ReviewOwnRosterDeps["sessions"];
  outbox: OutboxRepository;
  accountIdentity: AccountIdentityKeyPair;
  wrapKey: Uint8Array;
  rpc: Pick<RpcClient, "invoke">;
  /** Owed re-keys — only a revocation writes them; the refresher shares its deps. */
  rekeyOwed: Pick<GroupRekeyOwedRepository, "owe">;
  /** The groups an owed re-key covers (the own-roster review). */
  activeGroupIds: () => Promise<string[]>;
  /**
   * The server's clock, measured on the own-roster read this pass makes
   * first: what a new credential and a genesis are dated with.
   */
  clock: Pick<ServerClock, "observe" | "deviceNowMs" | "nowMs" | "issuedAtIso">;
  /**
   * The gateway device key this device's session runs on: a new
   * identity is drawn only over a fresh one, and the device takes its key
   * before it names itself to the server.
   */
  sessionKey: SessionKeyGate;
  /**
   * This device's delivery keys: drawn with its first credential, brought
   * in line with the credential it presents on every pass that finds it listed.
   */
  deliveryKeys: DeliveryKeyStore;
}

interface EnsureDeviceIdentityResult {
  /** True when this pass drew the device's keys. */
  keysCreated: boolean;
  prekeyBatches: Array<{ pool: PrekeyPool; drawn: number; signedPrekeyId: string | null }>;
  /**
   * What this pass saw of the one-time prekey pools: the server's count, the
   * local one and the queued one, apart. Absent when the pass ended
   * before it got that far.
   */
  oneTimePrekeys?: ReplenishOneTimePrekeysResult;
  /** What the account's own roster says about this device. */
  roster: OwnRosterVerdict["kind"];
  /** Where this device stands on its way in, when it is not listed. */
  admission?: AdmissionStatus;
  /**
   * Devices that appeared on this account without this device adding them —
   * the owner is the one party not otherwise told when their roster changes.
   */
  unknownDevicesAdded: string[];
  /** Set when this pass sent the device's label, because the account's copy was absent or stale. */
  renamed?: string;
  /**
   * Set when the session's gateway key held the pass up: nothing
   * was drawn or sent. Its remedy is under way (a fresh key, a sign-in).
   */
  sessionKey?: SessionKeyRefusal;
  error?: string;
}

function isoPlus(iso: string, ms: number): string {
  return formatStrictTime(parseStrictTime(iso) + ms);
}

/** Whether a queued `device.rename` payload sets exactly this label. */
function renamesTo(payload: string, deviceName: string): boolean {
  return (JSON.parse(payload) as { device_name?: unknown }).device_name === deviceName;
}

export async function ensureDeviceIdentity(
  input: EnsureDeviceIdentityInput,
  deps: EnsureDeviceIdentityDeps,
): Promise<EnsureDeviceIdentityResult> {
  const result: EnsureDeviceIdentityResult = {
    keysCreated: false,
    prekeyBatches: [],
    roster: "no-roster",
    unknownDevicesAdded: [],
  };

  try {
    // Fetch the chain and record what moved since this device last looked.
    // The comparison runs before anything below, and lives in its own use case
    // because the account topic also triggers it live.
    const own = await reviewOwnRoster(
      {
        userId: input.userId,
        deviceId: input.deviceId,
        accountPublicKey: deps.accountIdentity.publicKey,
        nowIso: input.nowIso,
      },
      {
        db: deps.db,
        ownRoster: deps.ownRoster,
        rpc: deps.rpc,
        sessions: deps.sessions,
        revokedIds: deps.revokedIds,
        ownCredential: deps.ownCredential,
        clock: deps.clock,
        signRenewal: async fields => signDeviceCredential(fields, deps.accountIdentity),
        rekeyOwed: deps.rekeyOwed,
        activeGroupIds: deps.activeGroupIds,
      },
    );
    result.roster = own.verdict.kind;
    result.unknownDevicesAdded = own.added;

    switch (own.verdict.kind) {
      case "revoked":
        // FAIL CLOSED. The review recorded the removal, so the app can say it.
        result.error = `device revoked at ${own.verdict.revokedAt} (roster v${own.verdict.rosterVersion})`;
        return result;
      case "displaced":
        // FAIL CLOSED. Our id is listed under a key that is not ours: the slot
        // is someone else's, and nothing is provisioned or published from it.
        // The review recorded it, so the app can say it.
        result.error = `device displaced: roster v${own.verdict.rosterVersion} lists this id under another key`;
        return result;
      case "refused":
        // A served link the chain rule refused: not ours, or not authorized.
        // Nothing is built on it.
        result.error = `own roster link v${own.verdict.rosterVersion} refused: ${own.verdict.reason}`;
        return result;
      case "equivocation":
        result.error = `own roster equivocates at v${own.verdict.rosterVersion}`;
        return result;
      case "rolled-back":
        // A lagging read or a replay: older than recorded. Not evidence about
        // this device — the next pass asks again.
        result.error = `own roster served at v${own.verdict.rosterVersion}, older than recorded v${own.verdict.recordedVersion}`;
        return result;
      case "missing": {
        const seen = await deps.ownRoster.find(input.userId, "fresh");
        if (seen?.self_revoked_at) {
          // Listed before and dropped since: removed, its revoked entry
          // cleared later. As final as a revocation.
          result.error = `device removed: roster v${own.verdict.rosterVersion} no longer lists it`;
          return result;
        }
        break;
      }
      case "no-roster":
      case "current":
        break;
    }

    // Key material first, on every path: a join request, a genesis and a
    // recovery all carry the credential drawn here.
    // Dated in SERVER time: the link that lists this credential is signed by
    // another device, on the server's clock, and refuses a window that
    // reaches past what it could mint. The review above measured
    // the offset.
    result.keysCreated = await ensureDeviceKeys(
      {
        userId: input.userId,
        deviceId: input.deviceId,
        // Asked only when keys are drawn: a device that has them signs nothing here.
        createdAt: () => deps.clock.issuedAtIso(input.policy.signedTimeQuantumMs),
        credentialLifetimeMs: input.policy.credentialLifetimeMs,
        recordedAt: input.nowIso,
        predrawn: input.predrawnKeys,
      },
      deps,
    );

    // The device takes the session's gateway key before anything below names
    // it to the server — a genesis, a join request, a prekey, a label. A new identity's keys were drawn only over a free one; a
    // device this install already held keeps the key it has.
    const sessionKey = await deps.sessionKey.claim(input.deviceId);
    if (!sessionKey.ok) {
      result.sessionKey = sessionKey.refusal;
      result.error = `session key: ${describeRefusal(sessionKey.refusal)}`;
      return result;
    }

    if (own.verdict.kind === "no-roster") {
      result.admission = await advanceGenesis(input, deps);
      return result;
    }
    if (own.verdict.kind === "missing") {
      // "Missing" is a verdict ON a verified head, so there is one. Its device
      // count is what decides whether anyone could be asked.
      if (!own.roster)
        throw new Error("own roster is missing this device but no head was verified");
      result.admission = await beginJoinIfIdle(input, deps, own.roster.devices.length);
      return result;
    }

    // Listed. Nothing is waiting any more, and this is when the device became a
    // device of the account (once: a later pass finds it listed again).
    await deps.db.runInTransaction(async tx => {
      const joined = await deps.admission.find(input.userId, tx);
      await deps.listed.markListed(input.userId, input.deviceId, input.nowIso, tx);
      await deps.admission.clear(input.userId, tx);
      // A device that joined by approval is owed the account's hand-over (its root, its
      // contacts' keys through the keyring, its groups) by the device that APPROVED it (the
      // primary is the second source). Recorded once, here, where the join ends: the notice on
      // this device reads it and names that device. A
      // genesis or a recovery is owed none.
      // MUTATION: recorded for every path — every phone already in the account shows the notice
      // and waits for a hand-over nobody owes it.
      const auth = own.roster?.authorization;
      const approver = auth?.kind === "device" ? auth.deviceId : null;
      // A recovery, or a join that restores from siblings, is covered by "Restoring your
      // account…" until what it brings back has landed (`AccountRestoreRepository`).
      // Recorded once, here, where it ends; a genesis restores nothing.
      // MUTATION: not begun — the app shows an empty chat list while the groups, the profile and
      // the snapshot are still on their way, and nothing says a step failed.
      if (joined?.path === "recovery" || joined?.path === "join") {
        await beginAccountRestore(tx, input.userId, joined.path, deps.clock.deviceNowMs());
      }
      if (joined?.path === "join" && approver && approver !== input.deviceId) {
        await deps.handover.expect(
          input.userId,
          { deviceId: approver, deviceName: own.names[approver] ?? "" },
          deps.clock.deviceNowMs(),
          tx,
        );
      }
    });

    // The delivery keys in line with the credential this device presents:
    // a renewal the review adopted moves pending to current, and a superseded
    // key past its retention is erased. Keyed on the credential, not on the
    // adoption, so a crash after the adoption's commit is healed here. A
    // credential naming a key this device does not hold throws, by name.
    const presented = await deps.ownCredential.find(input.deviceId, "fresh");
    if (!presented) throw new Error(`device ${input.deviceId} is listed but holds no credential`);
    await reconcileDeliveryKeys(
      deps.deliveryKeys,
      decodeCredential(fromBase64(presented.credential)).deliveryKeysHash,
      deps.clock.nowMs(),
    );

    // The device's own label, kept in step with what it actually is.
    //
    // Not folded into provisioning, because provisioning happens once and the
    // label does not: a device that was named before this account tracked
    // names, or whose model string changed under it, would otherwise carry its
    // install-time label forever. The credential is untouched — a name is not
    // signed and must never be a reason to re-sign one.
    if (own.names[input.deviceId] !== input.deviceName) {
      const deviceName = input.deviceName;
      await deps.db.runInTransaction(async tx => {
        // Every launch finds the server still on the old label until the rename
        // lands, so a rename already on its way for this very label is not
        // queued again. Dedup is by what is queued, not by a key built from the
        // label: that key made A -> B -> A drop the third write as a duplicate.
        const queued = await deps.outbox.unsettledPayloads("device.rename", input.userId, tx);
        if (queued.some(r => renamesTo(r.payload, deviceName))) return;
        await deps.outbox.enqueue(tx, {
          op: "device.rename",
          idempotency_key: `${input.userId}:rename:${input.deviceId}:${generateUUID()}`,
          payload: { device_id: input.deviceId, device_name: deviceName },
        });
      });
      result.renamed = deviceName;
    }

    // ONE id source for the whole pass, not one per pool: the two pools share
    // a key space — the primary key is (device_id, kind, key_id) locally and
    // (user_id, device_id, opk_id) on the server, and NEITHER includes `pool`.
    // Ids are a kind and a UUID v4, nothing else (`newPrekeyId`).
    const nextKeyId = newPrekeyId;
    // The prekeys' `created_at` is served to anyone signed in, too: the day,
    // never the moment this pass ran.
    const prekeysCreatedAt = roundDownToStep(input.nowIso, input.policy.signedTimeQuantumMs);

    // The signed prekey first: read what the server serves for
    // this device, promote a pair it holds that we had not heard accepted,
    // drop a pending pair whose publish is dead, and draw a new pair when none
    // exists or the period has passed on the server's clock. On EVERY run,
    // background ones included — rotation is key hygiene, not a proof that a
    // person is here. A rotation publishes the signed prekey alone.
    const publishDeps = {
      db: deps.db,
      prekeySecrets: deps.prekeySecrets,
      signedPrekeyMarks: deps.signedPrekeyMarks,
      outbox: deps.outbox,
      wrapKey: deps.wrapKey,
    };
    const spk = await reconcileSignedPrekey(
      { userId: input.userId, deviceId: input.deviceId, forced: false },
      {
        db: deps.db,
        marks: deps.signedPrekeyMarks,
        outbox: deps.outbox,
        rpc: deps.rpc,
        clock: deps.clock,
        policy: deps.spkPolicy,
      },
    );
    if (spk.draw) {
      const r = await publishPrekeys(
        {
          userId: input.userId,
          deviceId: input.deviceId,
          createdAt: prekeysCreatedAt,
          pool: "msg",
          remaining: POOL_TARGETS.msg,
          rotate: { spkSeq: spk.draw.seq },
          nextKeyId,
        },
        publishDeps,
      );
      result.prekeyBatches.push({ pool: "msg", drawn: 0, signedPrekeyId: r.signedPrekeyId });
    }

    // Top up both pools, on the SERVER's count of this device's unused keys: a fetch that no handshake follows spends a key there that this
    // device never hears of, so what it holds locally says nothing about what
    // peers can still be served. A device that has just become a member has
    // nothing on the server, so its first pass draws a full batch for each;
    // later boots usually draw none. The keeper repeats this look at every
    // connect, at the foreground and when a handshake consumed a key.
    const topUp = await replenishOneTimePrekeys(
      { userId: input.userId, deviceId: input.deviceId, createdAt: prekeysCreatedAt },
      { ...publishDeps, rpc: deps.rpc },
    );
    result.oneTimePrekeys = topUp;
    for (const p of topUp.pools) {
      for (const drawn of p.batches) {
        result.prekeyBatches.push({ pool: p.pool, drawn, signedPrekeyId: null });
      }
    }
    // Not asked is not full: said, as an error of this pass, so the boot log
    // does not read "ok" over a pool nobody looked at.
    if (topUp.server === "unknown") {
      result.error = `one-time prekey count unavailable: ${topUp.detail}`;
    }
  } catch (err) {
    if (err instanceof SessionKeyNotReadyError) result.sessionKey = err.refusal;
    result.error = err instanceof Error ? err.message : String(err);
  }

  return result;
}

/** A genesis is signed in server time, and good for the policy's roster lifetime. */
function genesisTimes(
  input: EnsureDeviceIdentityInput,
  deps: Pick<EnsureDeviceIdentityDeps, "clock">,
): { issuedAt: string; rosterExpiresAt: string } {
  const issuedAt = deps.clock.issuedAtIso(input.policy.signedTimeQuantumMs);
  return { issuedAt, rosterExpiresAt: isoPlus(issuedAt, input.policy.rosterLifetimeMs) };
}

/**
 * No roster yet: a new account.
 *
 * Genesis commits to the `R_pub` this device RECORDED — before its vault left
 * the device, or proved since by opening the vault with the words — and the
 * confirmed vault's key must be that one. The server's report of a confirmed
 * vault is never, on its own, the key a new account is bound to.
 */
/**
 * The first device as the genesis's co-signer, with the delivery key its
 * credential commits to: the server registers both with version 1.
 */
async function genesisSigner(
  deviceId: string,
  deps: EnsureDeviceIdentityDeps,
): Promise<{ cosigner: ThisDeviceCosigner; deliveryKeys: DeliveryKeyPair }> {
  const cosigner = await loadThisDeviceCosigner(deviceId, deps);
  const ring = await reconcileDeliveryKeys(
    deps.deliveryKeys,
    cosigner.credential.deliveryKeysHash,
    deps.clock.nowMs(),
  );
  return { cosigner, deliveryKeys: ring.current };
}

async function advanceGenesis(
  input: EnsureDeviceIdentityInput,
  deps: EnsureDeviceIdentityDeps,
): Promise<AdmissionStatus> {
  const admission = await deps.admission.find(input.userId, "fresh");
  const setStatus = async (status: AdmissionStatus) => {
    await deps.db.runInTransaction(tx =>
      admission?.path === "genesis"
        ? deps.admission.setStatus(input.userId, "genesis", status, input.nowIso, tx)
        : deps.admission.put(
            {
              user_id: input.userId,
              device_id: input.deviceId,
              path: "genesis",
              status,
              sealed_nonce_d: null,
              commit_value: null,
              request_payload: null,
              recovery_pub: null,
              expires_at_ms: null,
              execute_after_ms: null,
              created_at: input.nowIso,
              updated_at: input.nowIso,
            },
            tx,
          ),
    );
    return status;
  };

  if (admission?.path === "genesis" && admission.status === "refused") return "refused";
  if (admission?.path === "genesis" && admission.status === "publishing") {
    const row = await deps.outbox.findLatestRosterOp("roster.publish", 1);
    if (row && row.status !== "FAILED") return "publishing";
    if (row && isParkedRow(row)) {
      // Out of retries on errors that were each transient — not a refusal.
      // Published again below, as a new attempt.
    } else if (row?.status === "FAILED") {
      // Refused by the server — the same link would be refused again. Said on
      // screen, with the way out, rather than retried in silence.
      return setStatus("refused");
    }
    // No row at all: published again below. The status and the row are written
    // in one transaction, so a status without its row is a row that was
    // removed — never one the prune took: it keeps a SYNCED genesis while this
    // status stands (`OutboxRepository.pruneSynced`), so "landed, not yet seen"
    // is always a row and is never read as "never sent".
  }

  const recorded = admission?.path === "genesis" ? admission.recovery_pub : null;
  const vault = await readRecoveryVaultStatus(deps);

  // NO RECOVERY WORDS: the owner skipped them here. The genesis commits
  // to no recovery key — unless another holder of the seed has confirmed words
  // meanwhile, which the server would refuse and so does this.
  if (recorded && !hasRecoveryKey(fromBase64(recorded))) {
    if (vault.confirmed) return setStatus("refused");
    await publishGenesis(
      {
        userId: input.userId,
        ...(await genesisSigner(input.deviceId, deps)),
        recoveryPub: NO_RECOVERY_KEY,
        deviceName: input.deviceName,
        nowIso: input.nowIso,
        ...genesisTimes(input, deps),
      },
      deps,
    );
    return "publishing";
  }

  if (!vault.confirmed || !vault.recoveryPub) return setStatus("needs-words");
  if (!recorded) return setStatus("needs-proof");
  if (!constantTimeEqual(fromBase64(recorded), vault.recoveryPub)) {
    // The confirmed vault is not the one this device created: another holder
    // of the seed confirmed theirs first. Its words are not the owner's, and a
    // confirmed vault is never replaced.
    return setStatus("refused");
  }

  // Version 1 and the status move together, in one transaction.
  await publishGenesis(
    {
      userId: input.userId,
      ...(await genesisSigner(input.deviceId, deps)),
      recoveryPub: fromBase64(recorded),
      deviceName: input.deviceName,
      nowIso: input.nowIso,
      ...genesisTimes(input, deps),
    },
    deps,
  );
  return "publishing";
}

/**
 * A roster exists and does not list this device: it joins. The first
 * pass asks NOTHING: a request alerts every device of the account
 * and spends one of its three a day, and an owner who means to recover with the
 * 6 words wants neither. It records `choosing`, and the join screen offers the
 * two ways in; "Approve from another device" is what sends the request, and
 * asking again after a refusal or an expiry is likewise the user's call.
 *
 * `listedDevices` is the device count of the head this pass just fetched and
 * verified (`reviewOwnRoster`) — never fetched again, never taken from a
 * request. A head that lists no device has nobody to ask, so there is no
 * choice to make: `no-approver`, the recovery being the only way in.
 * A `choosing` row over an account that has since lost its last device moves to
 * it for the same reason.
 *
 * A recovery in progress is left to its own screen.
 */
async function beginJoinIfIdle(
  input: EnsureDeviceIdentityInput,
  deps: EnsureDeviceIdentityDeps,
  listedDevices: number,
): Promise<AdmissionStatus> {
  const admission = await deps.admission.find(input.userId, "fresh");
  if (admission && admission.path !== "genesis") {
    if (admission.path === "join" && admission.status === "choosing" && listedDevices === 0) {
      await deps.db.runInTransaction(tx =>
        deps.admission.setStatus(input.userId, "join", "no-approver", input.nowIso, tx),
      );
      return "no-approver";
    }
    if (
      admission.path === "join" &&
      admission.status === "choosing" &&
      listedDevices >= MAX_DEVICES_PER_ACCOUNT
    ) {
      // Full before anything is asked: said on the first screen, not after the
      // owner chose a way in the server then refuses.
      await deps.db.runInTransaction(tx =>
        deps.admission.setStatus(input.userId, "join", "device-limit", input.nowIso, tx),
      );
      return "device-limit";
    }
    if (
      admission.path === "join" &&
      admission.status === "device-limit" &&
      listedDevices < MAX_DEVICES_PER_ACCOUNT
    ) {
      // The account was full when this phone asked, and a device has
      // been removed since: the owner chooses again. The count is the verified
      // head's, as for `no-approver`; nothing is sent until the owner asks.
      const status: AdmissionStatus = listedDevices === 0 ? "no-approver" : "choosing";
      await deps.db.runInTransaction(tx =>
        deps.admission.setStatus(input.userId, "join", status, input.nowIso, tx),
      );
      return status;
    }
    return admission.status;
  }
  // No path yet — or a genesis that lost the race to another device's. An
  // account already holding as many devices as it may is told so at once: no
  // choice is offered that the server would refuse.
  const status: AdmissionStatus =
    listedDevices >= MAX_DEVICES_PER_ACCOUNT
      ? "device-limit"
      : listedDevices === 0
        ? "no-approver"
        : "choosing";
  await deps.db.runInTransaction(tx =>
    deps.admission.put(
      {
        user_id: input.userId,
        device_id: input.deviceId,
        path: "join",
        status,
        sealed_nonce_d: null,
        commit_value: null,
        request_payload: null,
        recovery_pub: null,
        expires_at_ms: null,
        execute_after_ms: null,
        created_at: input.nowIso,
        updated_at: input.nowIso,
      },
      tx,
    ),
  );
  return status;
}
