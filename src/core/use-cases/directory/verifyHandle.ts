/**
 * Confirm that the `@handle` inside a profile is the account's — without sending the name anywhere (the
 * server's username check is deleted).
 *
 * A `username` inside a blob is the owner's CLAIM: the owner signs and encrypts
 * whatever it likes, so an account whose tag is `mallory` could write "support"
 * into its profile. Before the UI draws `@name` as a handle, the device compares
 * two tags: the one the contact's door states for the account (`door.profile`'s
 * `username_tag`, which the server computed from the name the account registered)
 * and the one this device computes for the CLAIMED name through a private
 * evaluation (`privateEvaluate`: blinded, one VERIFY token — the
 * checks' own day's budget, issued under the lookup root, so they never spend
 * the person's searches — the proof checked against the pinned directory key). Equal → the claim is the registered name.
 * The server learns that someone evaluated something, never the name, and the
 * door read is the contact relation it already is.
 *
 * The answer is remembered on the row: `users.handle_verified_for` = the
 * username that was confirmed. The handle is drawn only while that equals the
 * row's `username` (`verifiedHandle`), so a rename needs a new confirmation by
 * construction — nothing to invalidate.
 *
 * THREE STATES, never one: `verified`, `username-unverified` (it did not match,
 * a step failed, or no answer yet — the UI shows the display name alone), and
 * `no-claim` (the row names no username at all: a stub). A failed step (no door
 * to read, a call that did not complete) is `username-unverified` and is NOT
 * remembered: asking again is the hook's trigger, not a timer's. The one
 * exception is the day's verify tokens being spent (`VERIFY_TOKENS_EXHAUSTED`
 * with the server's time of the next issuance): that is remembered for THIS
 * account until that time (`verifyTokensSpentUntil`), and every check asks
 * nothing — not even the door — before it, so a screen's re-renders do not
 * knock on an empty wallet all day. An exhaustion with no known time is not
 * remembered. A mismatch — the tags differ, the door states no
 * username, or the claim is not a username at all — is remembered for (user,
 * username, profile_version), so a list does not spend a token on the same lie
 * on every render. A proof that fails is NOT a mismatch: it throws, by name.
 */
import { normalizeDirectoryValue } from "@/data/crypto/v2/directoryLookup";
import type { SqlArg, Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";

import { TokensExhaustedError } from "@/infrastructure/tokens/TokenWallet";

import { privateEvaluate, type DirectoryEvaluateDeps } from "./privateLookup";

export type HandleState = "verified" | "username-unverified" | "no-claim";

interface HandleRow {
  user_id: string;
  username: string | null;
  profile_version: number | null;
  handle_verified_for: string | null;
}

/**
 * The account's registered-name tag, as the door this device holds for it states
 * (`door.profile`): a 64-hex tag, or null when the account has no username. Throws
 * when there is no door to ask or the read did not complete.
 */
export interface UsernameTagReader {
  usernameTagOf(userId: string): Promise<string | null>;
}

export interface VerifyHandleDeps {
  /** This device's own account: whose verify tokens pay, and whose "spent until" gate is read. */
  account: string;
  /** Server time (ms), the clock the wallet's `nextIssueAtMs` is on. */
  now: () => number;
  directory: DirectoryEvaluateDeps;
  usernameTags: UsernameTagReader;
  db: {
    get: <T>(sql: string, args?: readonly SqlArg[]) => Promise<T | null>;
    runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;
  };
}

/** (user, username, profile_version) → the tags differ. Session-lifetime, per process. */
const knownMismatches = new Set<string>();

const mismatchKey = (row: HandleRow): string =>
  `${row.user_id}|${row.username}|${row.profile_version ?? "none"}`;

/**
 * Own account → the server time before which no verify token can be issued:
 * its day's are spent. Set only from a `TokensExhaustedError` of purpose
 * `verify` that names the time; per process. Keyed by the own account, so a
 * switch to another account never reads it.
 */
const verifyTokensSpentUntil = new Map<string, number>();

/** Forget the remembered mismatches and spent days (a test seam, and an account switch). */
export function forgetHandleMismatches(): void {
  knownMismatches.clear();
  verifyTokensSpentUntil.clear();
}

const TAG = /^[0-9a-f]{64}$/;

function mismatch(row: HandleRow, why: string): HandleState {
  knownMismatches.add(mismatchKey(row));
  logger.warn("handle.mismatch", { userId: row.user_id, why });
  return "username-unverified";
}

export async function verifyHandle(userId: string, deps: VerifyHandleDeps): Promise<HandleState> {
  const row = await deps.db.get<HandleRow>(
    `SELECT user_id, username, profile_version, handle_verified_for FROM users WHERE user_id = ?`,
    [userId],
  );
  if (!row || row.username === null || row.username === "") return "no-claim";
  if (row.handle_verified_for === row.username) return "verified";
  if (knownMismatches.has(mismatchKey(row))) return "username-unverified";

  // A claim that is not a username has no tag: no registered name can equal it.
  const normalized = normalizeDirectoryValue("username", row.username);
  if (normalized === null) return mismatch(row, "not_a_username");

  // The day's verify tokens are known to be spent: nothing is asked before the
  // next issuance, the door included.
  const spentUntil = verifyTokensSpentUntil.get(deps.account);
  if (spentUntil !== undefined) {
    if (spentUntil > deps.now()) return "username-unverified";
    verifyTokensSpentUntil.delete(deps.account);
  }

  // The door first: it costs no token, and a contact with no username (or no
  // door) needs no evaluation.
  let stated: string | null;
  try {
    stated = await deps.usernameTags.usernameTagOf(userId);
  } catch (err) {
    logger.info("handle.verify_not_answered", {
      step: "door",
      err: err instanceof Error ? err.message : String(err),
    });
    return "username-unverified";
  }
  if (stated !== null && !TAG.test(stated)) {
    throw new Error("door.profile stated a username_tag that is not 64 hex characters");
  }
  if (stated === null) return mismatch(row, "no_username");

  let computed: string;
  try {
    const { secrets } = await privateEvaluate(
      [{ form: "username", normalized }],
      "verify",
      deps.directory,
    );
    computed = secrets[0].tag;
  } catch (err) {
    // A proof that fails under the pinned key is the server misbehaving: said by
    // name, never folded into "unverified".
    if ((err as { code?: unknown }).code === "DIRECTORY_PROOF_INVALID") throw err;
    if (
      err instanceof TokensExhaustedError &&
      err.purpose === "verify" &&
      err.nextIssueAtMs !== null
    ) {
      verifyTokensSpentUntil.set(deps.account, err.nextIssueAtMs);
      logger.info("handle.verify_tokens_spent", { until: err.nextIssueAtMs });
      return "username-unverified";
    }
    logger.info("handle.verify_not_answered", {
      step: "evaluate",
      err: err instanceof Error ? err.message : String(err),
    });
    return "username-unverified";
  }
  if (computed !== stated) return mismatch(row, "tag_differs");

  await deps.db.runInTransaction(async tx => {
    // Guarded on the username that was asked about: a profile applied between the
    // question and this write must not inherit the answer.
    const { rowsAffected } = await tx.execute(
      `UPDATE users SET handle_verified_for = ? WHERE user_id = ? AND username = ?`,
      [row.username, userId, row.username],
    );
    if (rowsAffected === 1) tx.emit("users_changed", { userId });
  });
  return "verified";
}
