/**
 * Find a stranger by an exact username or a pair code without telling the
 * server who is looking, or for whom (replaces the
 * authenticated user lookup).
 *
 * `user.lookup {query}` was an authenticated call: the server learned "account A
 * searched for B" at the moment A decided to contact B — the edge every other
 * part of the sealed delivery design hides. A lookup now runs with NO session (`withoutSession`: no
 * token is attached, looked for or renewed), the typed text NEVER reaches the
 * server (it is OPRF-blinded, `directoryLookup.ts`), it is paid with a LOOKUP
 * token (unlinkable to its issuance, `introToken.ts`), and the answer is a
 * sealed intro record only someone who knows the name can open:
 *
 *   1. the text's readings (a username, a code, or both: one query, one token);
 *   2. `directory.evaluate`: blinded → evaluated + proof, checked against the
 *      pinned directory key (`DIRECTORY_PROOF_INVALID`) → `y`, tag, record key;
 *   3. `directory.find` with the same token: one 2048-byte record per tag, the
 *      same length whether anything was found;
 *   4. the first record that opens (a username before a code, as before) names
 *      the account, its intro door and the device that signed it; the intro door
 *      is read (`door.keys` + `door.profile`, an intro token) and the
 *      roster it answers must be that account's, list the signer, and verify the
 *      signature (`INTRO_RECORD_UNSIGNED`).
 *
 * Nothing opens: "no account found", one answer for no such name, Invite Only
 * (by name), vanished and no record, as before — the device cannot tell them
 * apart and must not pretend to. A text with no username shape and no code shape
 * has no tag at all: nothing is asked and no token is spent.
 *
 * What this device learns is kept as before: a STUB row (the id) so the request
 * that follows has someone to address, and, for a name that matched, the typed
 * username as its handle — verified by construction twice over now (the record
 * opened under that name's key AND a device of the account signed it). The tier
 * is the intro door's answer, returned and written nowhere. The
 * intro door is returned for the request: it is what the first deposit
 * goes through.
 *
 * Nothing here swallows a failure: no token left (`TokensExhaustedError`), a proof that fails, a record
 * that is not signed, a call that did not complete — each throws by name, and
 * the search screen says which. An empty list that meant "the search did not
 * happen" would read as "no one has that username".
 */
import {
  DirectoryError,
  type DirectoryForm,
  type DirectorySecret,
  INTRO_RECORD_BYTES,
  finishDirectoryEvaluation,
  normalizeDirectoryValue,
  openIntroRecord,
  prepareDirectoryEvaluation,
  verifyIntroRecord,
} from "@/data/crypto/v2/directoryLookup";
import { encodeIntroToken, tokenRootPurpose, type IntroToken } from "@/data/crypto/v2/introToken";
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import { ensureUserStubs } from "@/data/repositories/userStub";
import type { Tier } from "@/features/subscription/types";
import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";
import { recordLookupHandle } from "@/infrastructure/profile/profileRows";
import type { TokenWallet } from "@/infrastructure/tokens/TokenWallet";
import { searchableUserQuery } from "@/shared/userSearchQuery";

/**
 * `matched` is the form whose record opened: "username" means the typed name IS
 * the account's username; "code" says nothing about the name.
 */
export type LookupMatch = DirectoryForm;

/** The found account's tier as its intro door states it, or null when it could not say. Null is never FREE. */
export type LookupTier = Tier | null;

/** The account's intro door, from its signed record: what the first deposit goes through. */
export interface FoundIntroDoor {
  /** The door's id: what the device holds it by once a request goes through it. */
  doorId: string;
  token: string;
  expiresMin: number;
  /** The device whose signature the record carried, verified under the roster. */
  signedBy: string;
}

export type LookupOutcome =
  | {
      found: true;
      userId: string;
      matched: LookupMatch;
      tier: LookupTier;
      introDoor: FoundIntroDoor;
    }
  | { found: false };

// --- what this use case needs and does not own ------------------------------------

/**
 * The part of the account's `TokenWallet` a lookup uses: a LOOKUP token (a
 * VERIFY token for a handle check, `verifyHandle`), taken for good (handed out once, whatever happens to the call it pays for: two
 * lookups under one token would be linkable by it), and the naming of a
 * refusal. `take` throws `TokensExhaustedError` when the day's are spent.
 */
export type LookupTokens = Pick<TokenWallet, "take" | "refused">;

/** The account an intro door answers for, its roster verified under its chain (TOFU on first contact). */
export interface IntroDoorAnswer {
  userId: string;
  /** The `I_dev` public key of a device the verified roster lists, or null. */
  identityKeyOf(deviceId: string): Uint8Array | null;
  tier: LookupTier;
}

/** `door.keys` + `door.profile` on an intro door, paid with an intro token. */
export interface IntroDoorReader {
  read(introDoorToken: string): Promise<IntroDoorAnswer>;
}

/**
 * A call with NO session. The only implementation the app uses is
 * `anonymousDirectoryInvoke` (`authRpcInvoke(…, { withoutSession: true })`); the
 * option is in the type so a call site cannot send a lookup any other way.
 */
export type AnonymousInvoke = <Req extends Record<string, unknown>, Res>(
  op: "directory.evaluate" | "directory.find",
  payload: Req,
  options: { withoutSession: true; timeoutMs: number },
) => Promise<Res>;

/** What one evaluation needs: the namespace whose key is pinned, the call, a token. */
export interface DirectoryEvaluateDeps {
  /** The network-qualified namespace (`ENV.NAMESPACE_ID`, `<network>/<namespace>`) its pins are read by. */
  namespace: string;
  invoke: AnonymousInvoke;
  tokens: LookupTokens;
}

/**
 * The typed name or code is THIS account's own. A record that opens for it names the caller;
 * reading its intro door would judge the account as a peer of itself (`OwnAccountNotAPeerError`),
 * spending an intro token on a door nobody needs, and the screen said "couldn't search" (SRCH-001). Said as a fact of its own, before any door is read.
 */
export class SearchedOwnAccountError extends Error {
  readonly code = "SEARCH_OWN_ACCOUNT";
  constructor() {
    super("SEARCH_OWN_ACCOUNT: the lookup found this account itself");
    this.name = "SearchedOwnAccountError";
  }
}

export interface PrivateLookupDeps extends DirectoryEvaluateDeps {
  introDoors: IntroDoorReader;
  /** This account's id, to tell its own record from a stranger's; null in a build with none. */
  selfUserId?: () => string | null;
  db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };
  now?: () => Date;
}

const DIRECTORY_CALL_MS = 8_000;

/** The readings a typed text has, each in its normalised form. Empty: nothing to ask. */
export function directoryReadings(
  query: string,
): Array<{ form: DirectoryForm; normalized: string }> {
  const typed = searchableUserQuery(query);
  if (typed === null) return [];
  const out: Array<{ form: DirectoryForm; normalized: string }> = [];
  for (const form of ["username", "code"] as const) {
    const normalized = normalizeDirectoryValue(form, typed);
    if (normalized !== null) out.push({ form, normalized });
  }
  return out;
}

/**
 * What pays for an evaluation: a search's or a publish's LOOKUP token, or a
 * background handle check's VERIFY token (its own day's budget, so the
 * checks never spend the searches). Both are issued under the lookup root, so
 * `directory.evaluate` takes either alike. The caller says which; there is no
 * default.
 */
export type EvaluatePurpose = "lookup" | "verify";

/**
 * Spend ONE token of `purpose` on `directory.evaluate` for these readings (one
 * or two) and return each one's secret, checked against the pinned key. The
 * token is returned with them: `directory.find` takes the same one (a search's
 * lookup token; a check never finds).
 */
export async function privateEvaluate(
  readings: ReadonlyArray<{ form: DirectoryForm; normalized: string }>,
  purpose: EvaluatePurpose,
  deps: DirectoryEvaluateDeps,
): Promise<{ token: IntroToken; secrets: DirectorySecret[] }> {
  // Prepared before the token is taken: a build that pins no directory key
  // refuses here and spends nothing.
  const { blinded, pending } = prepareDirectoryEvaluation(deps.namespace, readings);
  const token = await deps.tokens.take(purpose);
  if (token.purpose !== purpose || tokenRootPurpose(token.purpose) !== "lookup") {
    throw new Error(
      `privateEvaluate: a ${token.purpose} token is not a ${purpose} token of the lookup root`,
    );
  }
  const answer = await sendNamingTokenRefusal(deps, token, () =>
    deps.invoke<Record<string, unknown>, unknown>(
      "directory.evaluate",
      { lookup_token: encodeIntroToken(token), blinded },
      { withoutSession: true, timeoutMs: DIRECTORY_CALL_MS },
    ),
  );
  return { token, secrets: finishDirectoryEvaluation(pending, answer) };
}

/** A refusal of the TOKEN (`LOOKUP_TOKEN_*`) is named to the wallet, then thrown as it came. */
async function sendNamingTokenRefusal<T>(
  deps: DirectoryEvaluateDeps,
  token: IntroToken,
  send: () => Promise<T>,
): Promise<T> {
  try {
    return await send();
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    if (typeof code === "string" && code.startsWith("LOOKUP_TOKEN_"))
      deps.tokens.refused(token, code);
    throw err;
  }
}

/** `directory.find`'s answer: one record per tag, each exactly `INTRO_RECORD_BYTES`. */
function recordsOf(answer: unknown, count: number): Uint8Array[] {
  const malformed = (reason: string) => new DirectoryError("DIRECTORY_ANSWER_MALFORMED", reason);
  const records = (answer as { records?: unknown } | null)?.records;
  if (!Array.isArray(records) || records.length !== count) throw malformed("records count");
  return records.map((r, i) => {
    if (typeof r !== "string") throw malformed(`record ${i}`);
    const bytes = fromBase64(r);
    if (bytes.length !== INTRO_RECORD_BYTES || toBase64(bytes) !== r) {
      throw malformed(`record ${i} is not ${INTRO_RECORD_BYTES} bytes in one spelling`);
    }
    return bytes;
  });
}

export async function privateLookup(
  query: string,
  deps: PrivateLookupDeps,
): Promise<LookupOutcome> {
  const readings = directoryReadings(query);
  if (readings.length === 0) return { found: false };

  const { token, secrets } = await privateEvaluate(readings, "lookup", deps);
  const answer = await sendNamingTokenRefusal(deps, token, () =>
    deps.invoke<Record<string, unknown>, unknown>(
      "directory.find",
      { lookup_token: encodeIntroToken(token), tags: secrets.map(s => s.tag) },
      { withoutSession: true, timeoutMs: DIRECTORY_CALL_MS },
    ),
  );
  const blobs = recordsOf(answer, secrets.length);

  // A username before a code, as the authenticated lookup matched. A record that does not
  // open is "nothing for this reading"; anything else it is, it says by name.
  const order = secrets
    .map((secret, i) => ({ secret, blob: blobs[i] }))
    .sort((a, b) => (a.secret.form === b.secret.form ? 0 : a.secret.form === "username" ? -1 : 1));
  for (const { secret, blob } of order) {
    let record;
    try {
      record = openIntroRecord(blob, secret.recordKey, secret.form);
    } catch (e) {
      if (e instanceof DirectoryError && e.code === "INTRO_RECORD_ABSENT") continue;
      throw e;
    }
    if (record.userId === deps.selfUserId?.()) throw new SearchedOwnAccountError();
    const door = await deps.introDoors.read(record.introDoorToken);
    try {
      verifyIntroRecord(record, door);
    } catch (e) {
      // The account id is a fact of a record that failed: logged so a device test
      // can see a forgery or a stale roster, never drawn.
      logger.warn("directory.record_unsigned", {
        form: secret.form,
        reason: e instanceof DirectoryError ? (e.reason ?? null) : null,
      });
      throw e;
    }
    const userId = record.userId;
    const nowIso = (deps.now?.() ?? new Date()).toISOString();
    await deps.db.runInTransaction(async tx => {
      const created = await ensureUserStubs(tx, [userId], nowIso);
      if (created.length > 0) tx.emit("users_changed", { userId });
      // A name that matched is the account's (its record opened under that name's
      // key and its device signed it); a code says nothing about the name. Same
      // transaction as the stub, through the one writer of profile columns.
      if (secret.form === "username") {
        await recordLookupHandle(tx, userId, secret.normalized);
      }
    });
    return {
      found: true,
      userId,
      matched: secret.form,
      tier: door.tier,
      introDoor: {
        doorId: record.introDoorId,
        token: record.introDoorToken,
        expiresMin: record.doorExpiresMin,
        signedBy: record.deviceId,
      },
    };
  }
  return { found: false };
}
