/**
 * The last account record (`@anchat:last_account`: the ids of the account last signed in here),
 * which the launch sweeps count as an account on this phone (`readAccountsOnDevice`).
 */
import phoneStorage from "@/infrastructure/phoneStore/phoneStorage";
import { SeedStorage } from "@/data/crypto/mnemonic/SeedStorage";

export const LAST_ACCOUNT_KEY = "@anchat:last_account";

/**
 * With no account listed for the picker, remove a last account record that names nothing here any
 * more. KEPT while it names a root still listed with its seed: a sign-in whose entry is not
 * written yet (or was lost) is still an account on this phone, and the record is what spares its
 * files. Reads strictly: a registry or a seed that cannot be read throws, and nothing is removed
 * ("could not tell" is never "gone").
 */
export async function forgetLastAccountIfGone(): Promise<"none" | "kept" | "removed"> {
  const raw = await phoneStorage.getItem(LAST_ACCOUNT_KEY);
  if (raw === null) return "none";
  let rootId: unknown;
  try {
    rootId = (JSON.parse(raw) as { rootId?: unknown }).rootId;
  } catch {
    rootId = undefined;
  }
  if (typeof rootId === "string") {
    const roots = await SeedStorage.readDeviceRootsStrict();
    // MUTATION: removed regardless — the files of an account signed in here are swept next launch.
    if (roots.includes(rootId) && (await SeedStorage.seedPresentStrict(rootId))) return "kept";
  }
  await phoneStorage.removeItem(LAST_ACCOUNT_KEY);
  return "removed";
}
