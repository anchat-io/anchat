/**
 * Accounts whose device wipe did not finish, so a later launch can finish it.
 *
 * A destructive wipe is one shot today: `purgeWalletArtifacts` names what
 * survived a failure, and nothing ever retries, so a single transient error
 * makes the residue permanent — silently, by design. The realistic failure is
 * the Keychain refusing a delete while the device is locked
 * (`errSecInteractionNotAllowed`), which is exactly the condition a later
 * foreground resolves. That is what makes retrying the right answer, and it is
 * the same shape as the outbox: a durable operation with retry, not one attempt.
 *
 * ## Two invariants, both of which a review caught the hard way
 *
 * **1. Every mutation is serialized.** Arm and disarm both read-modify-write
 * the same key. An `AppState -> active` landing mid-teardown lets a retry's
 * disarm overwrite the teardown's arm with a stale snapshot — the entry
 * vanishes and the residue is never retried, which is the precise bug this
 * exists to remove. Not exotic: a biometric prompt produces an
 * `inactive -> active` blip on its own. One promise chain over all mutations
 * fixes the class; an in-flight guard on the retry alone does not, because the
 * racing writer is the teardown.
 *
 * **2. Re-importing an account CANCELS its pending purge, before the seed is
 * written.** `rootId` is deterministic from the seed, so "Logout & Forget"
 * (documented as reversible via re-import) followed by a failed step and then a
 * re-import gives the retry a rootId whose seed is live again. It would delete
 * the just-restored seed and mnemonic — permanent loss of identity keys and
 * funds — silently, because the retry never speaks. `SeedStorage.saveSeed`
 * calls `cancelPendingPurge` FIRST, and because that call queues on the same
 * chain, it cannot interleave with a purge already running.
 *
 * The obvious guard does NOT work: "skip if a seed exists" defeats the whole
 * feature, since the surviving seed IS the residue.
 *
 * ## A second ledger: the directories an account leaves
 *
 * The wipe above is the account's keys, named by `rootId`. What the account
 * leaves in the app's own directories — its database, its decrypted files and
 * the sealed files of its queued uploads — is named by `userId`, and is a second
 * debt with a second way to go wrong. A delete the file system refuses is not
 * reported, and the launch sweep finishes it for an account that is no
 * longer on the device. An account that is ADDED AGAIN before that launch is on
 * the device: the sweep spares its directories, and the half-erased database
 * opens as the new account's, beside keys that no longer open it. So the debt is
 * a ledger of its own, kept apart from the one above because the two settle at
 * different moments and a re-import must NOT cancel this one (it cancels the
 * keys' ledger, to save the seed it is about to write): the account that is built
 * again finishes the owed erase first (`finishPendingErase`), and builds nothing
 * until it has.
 *
 * ## A third ledger: the removal a Forget owes the roster
 *
 * A Forget takes this device off the account's roster. It signs that removal
 * while it still holds the keys — the device's own and the account's — and the
 * wipe then destroys both, the database and the session with them. A removal
 * that has not reached the server by then can never be signed again. So the
 * SIGNED request is kept here, armed before it is first sent and before the
 * wipe, and sent at every launch and reconnection until the server answers
 * (`owedSelfRevoke`). Keyed by the AnChat device id it removes, which a later
 * import of the same account never reuses: an import does not cancel it, and
 * the account's own wipe does not touch it (it is the one thing that must
 * outlive that wipe). It holds the signed link and nothing secret — the link is
 * what `roster.chain` serves once it lands.
 *
 * ## Privacy
 *
 * The ledger holds only rootIds — the same identifier the surviving items are
 * named after. It is not free, though: surviving Keychain items are
 * indistinguishable from a live account, whereas this records THAT a
 * destruction was attempted and did not finish. It is kept in the phone store,
 * encrypted at rest: a copy of the app's files does not read it, but code that
 * runs as the app on a phone unlocked since boot does. Under the duress model
 * that is new information for a forensic reader. The window is short and
 * permanent residue is worse, so the tradeoff holds — but it is a tradeoff, not
 * a freebie. Entries are removed the moment a purge completes.
 */
import phoneStorage from "@/infrastructure/phoneStore/phoneStorage";

/**
 * Exported so the phone-store sweeps can spare it. A sweep that deletes this
 * key drops the retry silently, which is indistinguishable from the residue
 * never having existed.
 */
export const PENDING_PURGE_KEY = "@anchat:pending-purge:v1";

/**
 * The directories an account left that are still owed an erase, by `userId`. Exported for the same reason as `PENDING_PURGE_KEY`: the
 * phone-store sweeps spare it.
 */
export const PENDING_ERASE_KEY = "@anchat:pending-erase:v1";

type Ledger = Record<string, { armedAt: number }>;

/**
 * The one chain every mutation queues on. Reads go through it too, so a caller
 * that reads and then acts sees a snapshot no writer can move underneath.
 */
let chain: Promise<unknown> = Promise.resolve();

function serialize<T>(fn: () => Promise<T>): Promise<T> {
  const next = chain.then(fn, fn);
  // Keep the chain alive after a rejection: one failed mutation must not
  // deadlock every later one.
  chain = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

async function readLedger(key: string = PENDING_PURGE_KEY): Promise<Ledger> {
  try {
    const raw = await phoneStorage.getItem(key);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    // A corrupt blob must not make the ledger permanently unusable — treat it
    // as empty and let the next arm rewrite it.
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as Ledger;
  } catch {
    return {};
  }
}

async function writeLedger(ledger: Ledger, key: string = PENDING_PURGE_KEY): Promise<void> {
  if (Object.keys(ledger).length === 0) {
    await phoneStorage.removeItem(key);
    return;
  }
  await phoneStorage.setItem(key, JSON.stringify(ledger));
}

/** Record that this account's wipe is in progress or unfinished. */
export function armPendingPurge(rootId: string, now: number): Promise<void> {
  return serialize(async () => {
    const ledger = await readLedger();
    if (ledger[rootId]) return; // already armed; keep the original timestamp
    ledger[rootId] = { armedAt: now };
    await writeLedger(ledger);
  });
}

/** The wipe finished. */
export function disarmPendingPurge(rootId: string): Promise<void> {
  return serialize(async () => {
    const ledger = await readLedger();
    if (!ledger[rootId]) return;
    delete ledger[rootId];
    await writeLedger(ledger);
  });
}

/**
 * The account has been re-registered on this device, so any pending wipe of it
 * is now a wipe of live data. Called by `SeedStorage.saveSeed` BEFORE it writes.
 */
export const cancelPendingPurge = disarmPendingPurge;

/** rootIds still awaiting a wipe, oldest first. */
export function listPendingPurges(): Promise<string[]> {
  return serialize(async () => {
    const ledger = await readLedger();
    return Object.keys(ledger).sort((a, b) => ledger[a].armedAt - ledger[b].armedAt);
  });
}

/**
 * Run `purge` for `rootId` under the ledger lock, but only if it is still armed.
 *
 * Holding the lock across the whole purge is what closes the last window: a
 * re-import landing mid-purge would otherwise write a seed the purge then
 * deletes. Queued behind, its cancel runs after the purge and its write after
 * that, so the restored seed survives.
 *
 * THE PURGE MUST NOT TOUCH THE LEDGER. It runs while the lock is held, so a
 * ledger call from inside it queues behind the very purge it is inside — a
 * deadlock with no timeout. Nothing in `purgeWalletArtifacts` does (only
 * `saveSeed` mutates the ledger, and a wipe never saves a seed), and a test
 * that staged the cancel from inside the purge hung on exactly this. A cancel
 * from a real import comes from a different call stack and merely waits.
 *
 * The waiting is real, though: an import during a background purge blocks until
 * the wipe finishes. A wipe is a handful of Keychain deletes, and it is the
 * price of the guarantee.
 *
 * Returns false when the entry was cancelled before this ran.
 */
export function runIfStillPending(rootId: string, purge: () => Promise<void>): Promise<boolean> {
  return serialize(async () => {
    const ledger = await readLedger();
    if (!ledger[rootId]) return false;
    await purge();
    return true;
  });
}

/** Record that this account's directories are owed an erase (armed BEFORE the wipe). */
export function armPendingErase(userId: string, now: number): Promise<void> {
  return serialize(async () => {
    const ledger = await readLedger(PENDING_ERASE_KEY);
    if (ledger[userId]) return;
    ledger[userId] = { armedAt: now };
    await writeLedger(ledger, PENDING_ERASE_KEY);
  });
}

/** userIds whose directories are still owed an erase, oldest first. */
export function listPendingErases(): Promise<string[]> {
  return serialize(async () => {
    const ledger = await readLedger(PENDING_ERASE_KEY);
    return Object.keys(ledger).sort((a, b) => ledger[a].armedAt - ledger[b].armedAt);
  });
}

/**
 * Run `erase` for `userId` under the ledger lock if it is still owed, and clear
 * the entry when it returns. THROWS what `erase` throws, the entry kept: a
 * caller that cannot go on without the erase (an account being built again) must
 * know it did not happen, and the next try repeats it. Returns whether an erase
 * was owed.
 *
 * The same lock as the keys' ledger, so an erase never overlaps a purge or a
 * re-import, and unlike `runIfStillPending` the entry is cleared in here: this
 * is the one caller and the lock is already held.
 */
export function finishPendingErase(userId: string, erase: () => Promise<void>): Promise<boolean> {
  return serialize(async () => {
    const ledger = await readLedger(PENDING_ERASE_KEY);
    if (!ledger[userId]) return false;
    await erase();
    delete ledger[userId];
    await writeLedger(ledger, PENDING_ERASE_KEY);
    return true;
  });
}

/**
 * The removals a Forget signed and the server has not answered yet. Spared
 * by the phone-store sweeps like the two keys above.
 */
export const PENDING_SELF_REVOKE_KEY = "@anchat:pending-self-revoke:v1";

/** `device.revoke-self`'s request: the signed link, as every roster writer takes it. */
export type SelfRevokeRequest = {
  user_id: string;
  roster_version: number;
  roster_blob: string;
  account_sig: string;
  cosig: string;
};

/** One removal still owed: the device it removes, its signed request, when it was armed. */
export interface OwedSelfRevoke {
  deviceId: string;
  request: SelfRevokeRequest;
  armedAt: number;
}

function isSelfRevokeRequest(v: unknown): v is SelfRevokeRequest {
  const r = v as Partial<SelfRevokeRequest> | null;
  return (
    !!r &&
    typeof r.user_id === "string" &&
    r.user_id !== "" &&
    typeof r.roster_version === "number" &&
    Number.isInteger(r.roster_version) &&
    r.roster_version > 0 &&
    typeof r.roster_blob === "string" &&
    typeof r.account_sig === "string" &&
    typeof r.cosig === "string"
  );
}

type SelfRevokeLedger = Record<string, { request: SelfRevokeRequest; armedAt: number }>;

/**
 * What `unreadable` names when the stored ledger as a whole is not an object:
 * every entry in it is lost, and that is said once, under this name.
 */
export const UNREADABLE_SELF_REVOKE_LEDGER = "*";

/**
 * The stored ledger and what in it cannot be read. Unlike the two ledgers
 * above, nothing unreadable is passed over as empty without a name: an owed
 * removal that vanished silently is the defect this ledger exists to remove, so
 * every entry that cannot be read is handed to the caller to say so (and to
 * drop, since nothing can send it).
 */
async function readSelfRevokeLedger(): Promise<{ ledger: SelfRevokeLedger; unreadable: string[] }> {
  const raw = await phoneStorage.getItem(PENDING_SELF_REVOKE_KEY);
  if (!raw) return { ledger: {}, unreadable: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ledger: {}, unreadable: [UNREADABLE_SELF_REVOKE_LEDGER] };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ledger: {}, unreadable: [UNREADABLE_SELF_REVOKE_LEDGER] };
  }
  const ledger: SelfRevokeLedger = {};
  const unreadable: string[] = [];
  for (const [deviceId, entry] of Object.entries(parsed as Record<string, unknown>)) {
    const e = entry as { request?: unknown; armedAt?: unknown } | null;
    if (e && isSelfRevokeRequest(e.request) && typeof e.armedAt === "number") {
      ledger[deviceId] = { request: e.request, armedAt: e.armedAt };
    } else {
      unreadable.push(deviceId);
    }
  }
  return { ledger, unreadable };
}

async function writeSelfRevokeLedger(ledger: SelfRevokeLedger): Promise<void> {
  if (Object.keys(ledger).length === 0) {
    await phoneStorage.removeItem(PENDING_SELF_REVOKE_KEY);
    return;
  }
  await phoneStorage.setItem(PENDING_SELF_REVOKE_KEY, JSON.stringify(ledger));
}

/**
 * Owe the server this device's signed removal (armed BEFORE it is sent, and
 * before the wipe). Returns what of the stored ledger could not be read and is
 * dropped by this write, for the caller to name.
 */
export function armPendingSelfRevoke(
  deviceId: string,
  request: SelfRevokeRequest,
  now: number,
): Promise<string[]> {
  return serialize(async () => {
    const { ledger, unreadable } = await readSelfRevokeLedger();
    ledger[deviceId] = { request, armedAt: now };
    await writeSelfRevokeLedger(ledger);
    return unreadable;
  });
}

/** The removals still owed, oldest first, and what in the ledger cannot be read. */
export function listPendingSelfRevokes(): Promise<{
  owed: OwedSelfRevoke[];
  unreadable: string[];
}> {
  return serialize(async () => {
    const { ledger, unreadable } = await readSelfRevokeLedger();
    const owed = Object.entries(ledger)
      .map(([deviceId, e]) => ({ deviceId, request: e.request, armedAt: e.armedAt }))
      .sort((a, b) => a.armedAt - b.armedAt);
    return { owed, unreadable };
  });
}

/**
 * The server answered for this removal (it landed, or was refused for good): it
 * is owed no longer. Removed only while it is still the request that was
 * answered — never a newer one armed for the same id meanwhile.
 *
 * Every write keeps the READABLE entries only. That drops nothing unnamed:
 * whoever reaches a write has read the ledger first and said what was
 * unreadable (`armPendingSelfRevoke` returns it, `listPendingSelfRevokes`
 * reports it).
 */
export function settlePendingSelfRevoke(
  deviceId: string,
  answered: SelfRevokeRequest,
): Promise<void> {
  return serialize(async () => {
    const { ledger } = await readSelfRevokeLedger();
    const held = ledger[deviceId];
    if (!held || held.request.roster_blob !== answered.roster_blob) return;
    delete ledger[deviceId];
    await writeSelfRevokeLedger(ledger);
  });
}

/**
 * Drop what `listPendingSelfRevokes` named unreadable, once the caller has said
 * so: nothing can send it.
 */
export function dropUnreadableSelfRevokes(): Promise<void> {
  return serialize(async () => {
    const { ledger } = await readSelfRevokeLedger();
    await writeSelfRevokeLedger(ledger);
  });
}

/** Test seam: drop the in-memory chain between cases. */
export function __resetPurgeLedgerChainForTests(): void {
  chain = Promise.resolve();
}
