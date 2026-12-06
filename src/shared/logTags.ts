/**
 * Short opaque tags for device-test log lines: one Metro stream carries several
 * phones and accounts, and a line that names neither the device nor the record cannot be
 * attributed. Neither tag names a person: a device id is this install's random id (its
 * platform prefix dropped, the first 6 characters kept), a record id is a keyed hash of the
 * record's kind and key under the account's seed (the first 8 hex kept).
 */

/** `ios-db1242e9…` → `db1242`. */
export function deviceTag(deviceId: string): string {
  return deviceId.replace(/^[a-z]+-/, "").slice(0, 6);
}

/** The first 8 characters of an account record's id. */
export function recordTag(recordId: string): string {
  return recordId.slice(0, 8);
}
