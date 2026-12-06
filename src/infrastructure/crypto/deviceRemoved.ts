/**
 * This device can no longer act for its account, and knows why.
 *
 * Three facts stop a device, and they are kept apart because they mean
 * different things to the person holding it:
 *   - `vanished`  the account itself was deleted from another of its devices,
 *                 as a statement that device signed says (`account_vanished_at`);
 *   - `removed`   the account revoked this device (`self_revoked_at`);
 *   - `displaced` the account lists this device's id under a key that is not
 *                 its own (`self_displaced_at`) — the slot is someone else's,
 *                 and contacts seal to that key under this device's name;
 *   - `lapsed`    the device went unused past its credential's window and
 *                 cannot revive (`self_lapsed_at`): nobody seals to
 *                 it, and no valid device may keep listing it.
 *
 * A stopped device keeps its keys and its session, so nothing on the server
 * stops it writing. Its contacts and its own former siblings no longer accept
 * anything from it, so everything it sealed would arrive as a row nobody could
 * open. So from the moment its own review records either fact, nothing is
 * sealed here: the message is what the user sees; `humanizeError` recognises
 * both.
 */

import type { OwnRosterRepository } from "@/data/repositories/OwnRosterRepository";
import type { ReadVia } from "@/infrastructure/db/types";
import { ConnectionEndedForRemovalError } from "@/infrastructure/sync/types";

export class DeviceRemovedError extends Error {
  constructor() {
    super("this device was removed from your account");
    this.name = "DeviceRemovedError";
  }
}

export class DeviceDisplacedError extends Error {
  constructor() {
    super("your account lists this device with a key that is not this device's");
    this.name = "DeviceDisplacedError";
  }
}

export class DeviceLapsedError extends Error {
  constructor() {
    super("this device was signed out after a long time without use");
    this.name = "DeviceLapsedError";
  }
}

export class AccountVanishedError extends Error {
  constructor() {
    super("your account was deleted from another of your devices");
    this.name = "AccountVanishedError";
  }
}

export type ThisDeviceStop =
  | { kind: "vanished"; at: string }
  | { kind: "removed"; at: string }
  | { kind: "displaced"; at: string }
  | { kind: "lapsed"; at: string };

/**
 * Why this device can no longer act, as its own review recorded it — or null
 * when it can. The one answer every "may this device still act?" asks:
 * sealing, push registration, the outbox, the screen. Removal first: it is the
 * account's own decision about this device. Read on the write connection, for
 * it may have just landed: `"fresh"` outside a transaction, the caller's `tx`
 * inside one (a fresh read there waits for that very transaction: a deposit
 * seal on a phone stalled 30 s, `db.lane_stalled`).
 */
export async function thisDeviceStop(
  ownRoster: Pick<OwnRosterRepository, "find">,
  selfUserId: string,
  via: ReadVia,
): Promise<ThisDeviceStop | null> {
  const seen = await ownRoster.find(selfUserId, via);
  // The account itself is gone: the strongest of the three.
  if (seen?.account_vanished_at) return { kind: "vanished", at: seen.account_vanished_at };
  if (seen?.self_revoked_at) return { kind: "removed", at: seen.self_revoked_at };
  if (seen?.self_displaced_at) return { kind: "displaced", at: seen.self_displaced_at };
  if (seen?.self_lapsed_at) return { kind: "lapsed", at: seen.self_lapsed_at };
  return null;
}

/**
 * One table per stop kind: the error it is thrown as. `satisfies` makes a new
 * kind in `ThisDeviceStop` a compile error here, so thrown and recognised
 * cannot drift apart — an unlisted stop would be an ordinary error, reported at
 * ERROR by every background pass that meets it.
 */
const STOP_ERRORS = {
  vanished: AccountVanishedError,
  removed: DeviceRemovedError,
  displaced: DeviceDisplacedError,
  lapsed: DeviceLapsedError,
} satisfies Record<ThisDeviceStop["kind"], new () => Error>;

/** Throws when this device's own review recorded that it can no longer act. */
export async function refuseIfThisDeviceStopped(
  ownRoster: Pick<OwnRosterRepository, "find">,
  selfUserId: string,
  via: ReadVia,
): Promise<void> {
  const stop = await thisDeviceStop(ownRoster, selfUserId, via);
  if (!stop) return;
  throw new STOP_ERRORS[stop.kind]();
}

/**
 * Which stop a thrown error is — the one `refuseIfThisDeviceStopped` throws —
 * or null when it is any other error. For work that runs in the background and
 * must tell "this device can no longer act" from a failure: the
 * first is a fact the code knows and ends the work, the second is something to
 * report.
 */
export function deviceStopOfError(err: unknown): ThisDeviceStop["kind"] | null {
  // The connection ended because the roster said "removed": the same
  // fact `refuseIfThisDeviceStopped` throws as `DeviceRemovedError`, met by work
  // that was waiting on the wire instead of work that asked the roster.
  if (err instanceof ConnectionEndedForRemovalError) return "removed";
  for (const kind of Object.keys(STOP_ERRORS) as Array<ThisDeviceStop["kind"]>) {
    if (err instanceof STOP_ERRORS[kind]) return kind;
  }
  return null;
}
