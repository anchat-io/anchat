/**
 * The local migrations the squash retired (db/migrations/README.md, "Retired ids").
 *
 * 0001_baseline_local holds the whole schema through the old chain's last local migration,
 * 0336. A database that recorded 0001 and EVERY retired migration has that schema; a fresh one
 * records 0001 alone and gets it from the baseline. A database that recorded some of 0123-0336
 * but not 0336 stopped part-way along the old chain (a phone that last opened the account on an
 * older build): the runner applies by set difference, would find nothing pending, and the
 * database would open with a schema short of what this build reads. It is refused by name
 * (`db.layout_behind_baseline`): nothing converts it, the account is removed and added again.
 */

/** The first and the last local migration of the retired chain (0123-0337; 0337 was server-only). */
export const RETIRED_LOCAL_FIRST = 123;
export const RETIRED_LOCAL_LAST = 336;

/** True when `applied` holds a retired local version but not the chain's last one. */
export function stoppedOnRetiredChain(applied: ReadonlySet<number>): boolean {
  if (applied.has(RETIRED_LOCAL_LAST)) return false;
  for (const v of applied) if (v >= RETIRED_LOCAL_FIRST && v < RETIRED_LOCAL_LAST) return true;
  return false;
}
