/**
 * The rows of the login account picker.
 *
 * Built from the device-account registry and from FILES — never from the
 * network. The picker renders with nobody signed in; a row carries the
 * local file URI of the account's avatar when this device holds a copy of its
 * CURRENT avatar (`shared/pickerAvatar`) it can open, and nothing when it does
 * not, so the picker draws initials and claims no picture it has not got. A row carries no
 * avatar url or key, so nothing downstream of it can start a download.
 */

import type { DeviceAccount, DeviceAccountWaiting } from "@/data/crypto/mnemonic/SeedStorage";
import { logger } from "@/infrastructure/logger";
import { nativeHistoryKeySource } from "@/infrastructure/keychain/historyKeyNative";
import { pickerAvatarUri } from "@/shared/pickerAvatar";
import type { Tier } from "@/features/subscription";
import { formatWhen } from "@/features/deviceAdmission/time";

export interface PickerAccount {
  username: string;
  displayName?: string;
  rootId?: string;
  userId?: string;
  tier?: Tier;
  /** `file://` URI of the local copy of this account's current avatar; absent when none is held. */
  avatarLocalUri?: string;
  /**
   * What the account waits for on this phone, in words: it was
   * signed out from its admission screen and is not yet a device of its
   * account. Absent for an account this phone serves.
   */
  waitingLabel?: string;
}

/**
 * The picker's words for a waiting account. A recovery names the
 * moment it completes in the reader's own time — only when that moment is
 * known: a missing one is said as no time at all, never as a 0 or 1970.
 */
export function waitingLabel(
  waiting: DeviceAccountWaiting,
  format: (ms: number) => string = formatWhen,
): string {
  if (waiting.kind === "join") return "Waiting for approval";
  const at = waiting.executeAfterMs;
  return typeof at === "number" && Number.isFinite(at) && at > 0
    ? `Recovery in progress, ready at ${format(at)}`
    : "Recovery in progress";
}

export async function pickerAccountsOf(
  accounts: readonly DeviceAccount[],
): Promise<PickerAccount[]> {
  return Promise.all(
    accounts.map(async (a): Promise<PickerAccount> => {
      const row: PickerAccount = {
        username: a.username || "Account",
        displayName: a.displayName,
        rootId: a.rootId || undefined,
        userId: a.userId || undefined,
        tier: a.tier,
      };
      if (a.waiting) row.waitingLabel = waitingLabel(a.waiting);
      if (!a.rootId || !a.avatarUrl) return row;
      try {
        const uri = await pickerAvatarUri(a.rootId, a.avatarUrl);
        if (uri) {
          // The copy is an envelope under the root's media key, and
          // that key derives from the root's HISTORY key. A root with
          // no history key has a file nothing can open: initials, said in the log as a
          // fact of its own — never a key minted for it.
          // Read only to tell whether it is there (the probe answers for the device when no key
          // is stored, so it cannot tell): the bytes are zeroed at once.
          const key = await nativeHistoryKeySource.read(a.rootId);
          if (key === null) {
            logger.warn("picker.avatar_key_absent", { rootId: a.rootId });
          } else {
            key.fill(0);
            row.avatarLocalUri = uri;
          }
        }
      } catch (err) {
        // The file system could not answer: the row shows initials, and the log
        // says it was not "no copy held" (two facts, two representations).
        logger.warn("picker.avatar_unreadable", {
          err: err instanceof Error ? err.message : String(err),
        });
      }
      return row;
    }),
  );
}

/**
 * The picker's rows after a Forget of `forgotten`, from the rows it showed: the Forget answers the
 * accounts left by their ids alone, and their names and pictures are on screen already. Rows are
 * built again from the list (`readNamed`, which opens every account's names) only when an
 * account left is not among the rows shown. When the accounts left could not be read
 * (`remaining` null), the rows shown less the forgotten one.
 */
export async function rowsAfterForget(
  shown: readonly PickerAccount[] | null,
  forgotten: string,
  remaining: readonly DeviceAccount[] | null,
  readNamed: () => Promise<DeviceAccount[]> = async () =>
    (await import("@/data/crypto/mnemonic/SeedStorage")).SeedStorage.listDeviceAccounts(),
): Promise<PickerAccount[]> {
  const rows = (shown ?? []).filter(r => r.rootId !== forgotten);
  if (remaining === null) return rows;
  const left = new Set(remaining.map(a => a.rootId));
  if (remaining.every(a => rows.some(r => r.rootId === a.rootId))) {
    return rows.filter(r => r.rootId !== undefined && left.has(r.rootId));
  }
  return pickerAccountsOf(await readNamed());
}
