/**
 * The live wiring of the revocation judge (`gatewayRevocation.ts`): the phone's
 * own records, read for the account that met the refusal.
 *
 * Every site that used to erase on a `DEVICE_REVOKED` — a failed refresh, a
 * logout, a push delete, a refused sign-in — asks this first. It is
 * asked for ONE account, the one whose session was refused; the open
 * infrastructure belongs to the signed-in account, so a refusal met for another
 * (a sign-in of a stored account while a different one is open) has no database
 * to read its standing or its AnChat device id from, and says so (null) instead
 * of answering from the wrong account's. The account's statement needs neither:
 * its key comes from the seed, its user id from the signed-in store or the
 * device registry, and the install from the Keychain/Keystore key.
 *
 * NEVER "NOT COMPARED" WHEN THE PHONE HOLDS THE FACT. A phone signed
 * out of the refused account — or signed in to another one — still holds that
 * account's database on disk, and in it the roster it verified: it is read
 * there, on a connection that can only read and is closed again
 * (`readClosedAccountDatabase`), so the phone's own roster comes before the
 * statement whether the account is open or not. The AnChat device the statement
 * must name is the one this install recorded taking the session's key
 * (`@anchat:device-key:v1:*`, the key record) — the precise fact for
 * THIS `did` — and else the identity the account's database holds.
 */

import { ENV } from "@/config/env";
import { logger } from "@/infrastructure/logger";
import { authStore } from "@/state/stores/authStore";
import { SeedStorage } from "@/data/crypto/mnemonic/SeedStorage";
import { getSelfAccountPublicKey } from "@/data/crypto/v2/selfAccountIdentity";
import { readDeviceInstallId } from "@/data/crypto/v2/deviceInstallId";
import {
  thisDeviceStanding,
  type ThisDeviceStanding,
} from "@/infrastructure/crypto/deviceStanding";
import {
  heldDeviceKeyDid,
  readDeviceKeyEnd,
  readDeviceKeyRecord,
} from "@/infrastructure/auth/deviceSessionKey";
import { readClosedAccountDatabase, type ClosedAccountReads } from "@/infrastructure/db/LocalDb";
import { OwnRosterRepository } from "@/data/repositories/OwnRosterRepository";
import { OwnDeviceAdmissionRepository } from "@/data/repositories/OwnDeviceAdmissionRepository";
import { openRestorePath } from "@/data/repositories/AccountRestoreRepository";
import {
  judgeGatewayRevocation,
  type RevocationJudgeDeps,
  type RevocationJudgment,
} from "@/infrastructure/auth/gatewayRevocation";
import { verifyRevocationSignature } from "@/infrastructure/auth/revocationSignature";

interface RefusedAccount {
  /** The Solana address the session signs in with (the device key's name). */
  address: string;
  rootId: string | null;
  userId: string | null;
}

/**
 * The open infrastructure, when it is the refused account's. Imported here, not
 * at the top: the composition root imports the session manager that calls this,
 * and a cycle at load time reads half a module.
 */
async function infraOf(account: RefusedAccount) {
  if (!account.userId || authStore.getState().userId !== account.userId) return null;
  const { tryGetLocalFirstInfra } = await import("@/infrastructure/CompositionRoot");
  return tryGetLocalFirstInfra();
}

/** The account's user id: the refused session's, else the registry of the accounts this phone has held. */
async function userIdOf(account: RefusedAccount): Promise<string | null> {
  if (account.userId) return account.userId;
  if (!account.rootId) return null;
  // Strict: "could not read it" is a failed check, never "no account listed".
  const known = (await SeedStorage.readDeviceAccountsStrict()).find(
    a => a.rootId === account.rootId,
  );
  return known?.userId ?? null;
}

/**
 * A read-only handle for the repositories the standing reads. Every read is the
 * one connection's; nothing can write through it.
 */
export function readOnlyHandle(db: ClosedAccountReads) {
  const refuse = async (): Promise<never> => {
    throw new Error("a closed account's database is read, never written");
  };
  return { get: db.get, getFresh: db.get, getAll: refuse, execute: refuse };
}

/**
 * The standing's reads of a closed account's database. Only its kind is judged here (a refused
 * session: removed, vanished, on the roster), and the file is read as it was last opened —
 * never migrated, so a table a later migration added may not exist in it (`account_restore`,
 * 0294). A restore is the open app's cover, never a fact of a revocation: it is not read, and
 * the member's restore is `none` by construction.
 */
export function closedStandingDeps(handle: ReturnType<typeof readOnlyHandle>) {
  return {
    ownRoster: new OwnRosterRepository(handle),
    admission: new OwnDeviceAdmissionRepository(handle),
    // MUTATION: `openRestorePath(handle, …)` — a database older than 0294 answers "no such
    // table: account_restore" and the revocation is not judged.
    openRestorePath: async (): Promise<null> => null,
  };
}

const IDENTITY_SQL = `SELECT device_id FROM device_prekey_secrets WHERE kind = 'identity' LIMIT 1`;

/**
 * The account's seed root, which keys its database: the refused
 * session's, else the registry's entry for the user id. Strict, like `userIdOf`:
 * an account whose root cannot be found has a database that cannot be opened,
 * and that is a failed check, not "no database".
 */
async function rootIdOf(account: RefusedAccount, userId: string): Promise<string> {
  if (account.rootId) return account.rootId;
  const known = (await SeedStorage.readDeviceAccountsStrict()).find(a => a.userId === userId);
  if (!known?.rootId) {
    throw new Error("[gatewayRevocationLive] no seed root is registered for this account");
  }
  return known.rootId;
}

/**
 * What the account's own database says of this install: its AnChat device id
 * and its standing. From the open infrastructure when it is the account's,
 * else from the file on disk read-only; null when this phone holds no database
 * for the account.
 */
async function ownRecordOf(
  account: RefusedAccount,
): Promise<{ deviceId: string | null; standing: ThisDeviceStanding } | null> {
  const userId = await userIdOf(account);
  if (!userId) return null;
  const infra = await infraOf(account);
  if (infra) {
    const deviceId = await readDeviceInstallId(infra.devicePrekeySecretRepo);
    return {
      deviceId,
      standing: await thisDeviceStanding(
        {
          ownRoster: infra.ownRosterRepo,
          admission: infra.ownDeviceAdmissionRepo,
          openRestorePath: id => openRestorePath(infra.db, id),
        },
        userId,
        deviceId,
        infra.serverClock.nowMs(),
      ),
    };
  }
  const rootId = await rootIdOf(account, userId);
  return readClosedAccountDatabase(userId, rootId, async db => {
    const handle = readOnlyHandle(db);
    const deviceId = (await db.get<{ device_id: string }>(IDENTITY_SQL))?.device_id ?? null;
    return {
      deviceId,
      // No server clock measured for an account that is not open: the phone's
      // own, which its owner keeps ("before anything is measured").
      standing: await thisDeviceStanding(closedStandingDeps(handle), userId, deviceId, Date.now()),
    };
  });
}

function depsFor(account: RefusedAccount): RevocationJudgeDeps {
  // Read once per judgment: the standing and the device id come from one read.
  let own: Promise<{ deviceId: string | null; standing: ThisDeviceStanding } | null> | null = null;
  const record = () => (own ??= ownRecordOf(account));
  return {
    namespace: ENV.NAMESPACE,
    // The key this install holds, retired or not: a refusal of a key it is
    // retiring is told apart by `retiredHere`, never by the key going unseen.
    sessionDeviceId: () => heldDeviceKeyDid(account.address),
    retiredHere: async did => (await readDeviceKeyEnd(account.address))?.did === did,
    // The seed this phone is signing in with: no database needed.
    accountPublicKey: async () => (account.rootId ? getSelfAccountPublicKey(account.rootId) : null),
    userId: () => userIdOf(account),
    deviceId: async () => {
      // The AnChat device this install recorded taking the session's key: the
      // one a statement about THIS `did` must name (its key record).
      const did = await heldDeviceKeyDid(account.address);
      const keyRecord = await readDeviceKeyRecord(account.address);
      if (did && keyRecord?.did === did && keyRecord.deviceId) return keyRecord.deviceId;
      return (await record())?.deviceId ?? null;
    },
    standing: async () => (await record())?.standing ?? null,
    verifySignature: verifyRevocationSignature,
  };
}

/**
 * Judge a `DEVICE_REVOKED` refusal met for `account`. Logs what it decided: an
 * erase by its basis, and a withheld one by its reason — a gateway that claims
 * a proof that does not hold at error level, because that is a fault to see in
 * a release build, not a state of the device.
 *
 * Total: a check that itself fails (a key store that will not answer, a database
 * that will not open) is said at error level and withholds. It is never read as
 * a verdict either way, and it never throws into the refresh, the logout or the
 * sign-in it was asked from — which go on as they would for any failure.
 */
export async function judgeRefusalForAccount(
  err: unknown,
  account: RefusedAccount,
): Promise<RevocationJudgment> {
  let judgment: RevocationJudgment;
  try {
    judgment = await judgeGatewayRevocation(err, depsFor(account));
  } catch (checkErr) {
    logger.error("removal.gateway_revocation_check_failed", checkErr);
    return {
      act: "withhold",
      kind: "cannot_check",
      reason: `the check itself failed: ${checkErr instanceof Error ? checkErr.message : String(checkErr)}`,
      gatewayMisbehaving: false,
    };
  }
  if (judgment.act === "erase") {
    logger.warn("removal.gateway_revocation_accepted", {
      basis: judgment.basis,
      // Whether the statement's account and AnChat device were compared with
      // this phone's own, or could not be (no database open).
      ...("checked" in judgment && judgment.checked ? { checked: judgment.checked } : {}),
      ...(judgment.basis === "not_a_member" ? { path: judgment.path } : {}),
    });
  } else if (judgment.gatewayMisbehaving) {
    logger.error("removal.gateway_revocation_invalid", undefined, { reason: judgment.reason });
  } else if (judgment.kind === "contradicts_roster") {
    // The account's key signed this phone's removal, and the phone's own
    // verified roster says it stands. Any device of the account, and anyone
    // who held the seed, can sign that statement: a fault to see, at error
    // level, and the roster review settles it.
    logger.error("removal.statement_contradicts_own_roster", undefined, {
      reason: judgment.reason,
    });
  } else {
    logger.warn("removal.gateway_revocation_withheld", {
      kind: judgment.kind,
      reason: judgment.reason,
    });
  }
  return judgment;
}
