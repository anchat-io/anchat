/**
 * Where THIS device stands in its own account — the one
 * answer every "may this device act?" asks: the admission and removed screens,
 * push registration, the outbox hold, the key requests.
 *
 * Read from what this device verified and recorded, never from the server's
 * word alone:
 *   - `vanished`  this device verified a signed vanish of the account;
 *   - `removed`   our own review recorded a roster that revoked or dropped us;
 *   - `displaced` our own review found our id listed under a key that is not
 *                 ours — as final as a removal, its own fact;
 *   - `lapsed`    this device went unused past its credential's window and
 *                 cannot revive — final, its own fact again;
 *   - `member`    the recorded (chain-verified) roster lists this device —
 *                 with where its restore stands (`MemberRestore`), what
 *                 "Restoring your account…" covers the app for;
 *   - `admission` not listed, and on one of the three ways in (genesis, join,
 *                 recovery) — `own_device_admission` says which;
 *   - `unknown`   nothing recorded yet: a first boot before its review.
 *
 * Removal wins over everything: with the chain rule a removed id can never be
 * listed again, so a stale "member" row cannot outvote it. A
 * displacement is recorded only for an id the roster still lists, under
 * another key, and is never cleared — so it outvotes "member" too.
 */

import { parseRosterBlob } from "@/data/crypto/v2/rosterWire";
import { entryValidAt } from "@/data/crypto/v2/roster";
import type { OwnRosterRepository } from "@/data/repositories/OwnRosterRepository";
import type {
  OwnDeviceAdmissionRepository,
  OwnDeviceAdmissionRow,
} from "@/data/repositories/OwnDeviceAdmissionRepository";
import { makePublishedValue } from "@/infrastructure/publishedValue";
import { parseDeviceIds } from "@/data/crypto/v2/ownRosterDiff";
import type { RestorePath } from "@/data/repositories/AccountRestoreRepository";

/**
 * Where a listed device's restore stands — read with the listing, so the
 * app is never shown between "listed" and "restoring":
 *   - `beginning` the roster lists this device and the join or recovery that listed it is not
 *                 settled here yet: its admission row is still held. The identity bootstrap
 *                 clears it and begins the restore in ONE commit (`ensureDeviceIdentity`), so
 *                 this turns straight into `open`. The review that records the listing commits
 *                 first, on its own (the Chats screen showed in between);
 *   - `open`      a restore is in progress (`account_restore`: begun, not ended);
 *   - `none`      nothing to restore: a genesis, a restore ended, an ordinary launch.
 */
export type MemberRestore =
  | { phase: "none" }
  | { phase: "beginning"; path: RestorePath }
  | { phase: "open"; path: RestorePath };

export type ThisDeviceStanding =
  | { kind: "member"; restore: MemberRestore }
  | { kind: "vanished"; at: string }
  | { kind: "removed"; at: string }
  | { kind: "displaced"; at: string }
  /** Unused past its credential's window, with no way to revive. Final. */
  | { kind: "lapsed"; at: string }
  /**
   * Listed, and lapsed by server time — NOT final. The server
   * refuses its writes (`DEVICE_EXPIRED`) and nobody seals to it. A primary
   * waits for its revive (every other device lapsed) or to be pruned by the
   * companion that takes its role; a companion is recorded `lapsed` by its
   * next present pass. Writes wait in the outbox, sync waits; nothing is lost
   * and nothing covers the app — a present session is what can revive it.
   */
  | {
      kind: "inactive";
      role: "primary" | "companion";
      since: string;
      /**
       * Whether another device of the account is valid now. It decides what
       * comes next for a primary — it revives only when none is, and is
       * pruned by the one that takes its role otherwise — and so what the
       * owner is told ("your other device is still
       * active" on an account that had none).
       */
      othersValid: boolean;
    }
  | { kind: "admission"; admission: OwnDeviceAdmissionRow }
  | { kind: "unknown" };

/**
 * Emitted when this device's standing moves without a roster or admission
 * write — a lapse is a matter of time alone. Readers of the standing
 * listen to it beside those two topics.
 */
export function thisDeviceStandingTopic(userId: string): string {
  return `this_device_standing_changed:${userId}`;
}

/** Whether two readings are the same standing, in every field (a screen renders from them all). */
export function sameStanding(a: ThisDeviceStanding | null, b: ThisDeviceStanding | null): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** The outbox hold of the published standing: "none" before the first reading. */
export function outboxHoldOfPublished(published: ThisDeviceStanding | null): OutboxHold {
  return published ? outboxHoldOf(published) : "none";
}

/**
 * This device serves its account (`useDeviceServing`) and no restore is open on it: what the
 * NFT checks wait for, both the start-of-serving reconcile and the foreground re-read. The
 * reconcile is one of the calls the router runs in order on the socket, for many seconds, and
 * on a newly added phone it held the socket exactly when the arrival needed it (the roster
 * read, the prekeys, the door pool). The tier comes by sync either way, so the check waits
 * for the arrival to end: a restore ends `restored` or `continued`, so this never waits for
 * ever.
 */
export function servesWithNoRestoreOpen(
  serving: boolean,
  standing: ThisDeviceStanding | null,
): boolean {
  // MUTATION: serving alone — the reconcile holds the socket while the arrival needs it.
  return serving && standing?.kind === "member" && standing.restore.phase === "none";
}

/** The one published reading of this device's standing. */
export function makeStandingPublisher(initial: ThisDeviceStanding | null, emitChanged: () => void) {
  return makePublishedValue<ThisDeviceStanding | null>(initial, emitChanged, sameStanding);
}

export async function thisDeviceStanding(
  deps: {
    ownRoster: Pick<OwnRosterRepository, "find">;
    admission: Pick<OwnDeviceAdmissionRepository, "find">;
    /** The restore in progress (`openRestorePath`), read through the write connection. */
    openRestorePath: (userId: string) => Promise<RestorePath | null>;
  },
  userId: string,
  /** This install's device id, or null before it holds any key material. */
  deviceId: string | null,
  /** Server time (`ServerClock.nowMs`): what lapse is judged against. */
  nowMs: number,
): Promise<ThisDeviceStanding> {
  // Fresh: every caller asks right after something may have landed.
  const [seen, admission] = await Promise.all([
    deps.ownRoster.find(userId, "fresh"),
    deps.admission.find(userId, "fresh"),
  ]);
  if (seen?.account_vanished_at) return { kind: "vanished", at: seen.account_vanished_at };
  if (seen?.self_revoked_at) return { kind: "removed", at: seen.self_revoked_at };
  if (seen?.self_displaced_at) return { kind: "displaced", at: seen.self_displaced_at };
  // Listed still, until a valid device's next link prunes it — and with no
  // authority meanwhile, so it outvotes "member" like a displacement.
  if (seen?.self_lapsed_at) return { kind: "lapsed", at: seen.self_lapsed_at };
  if (deviceId && seen && parseDeviceIds(seen.device_ids).includes(deviceId)) {
    const head =
      seen.roster_blob && seen.account_sig
        ? parseRosterBlob(seen.roster_blob, seen.account_sig, seen.cosig)
        : null;
    const entry = head?.devices.find(d => d.deviceId === deviceId);
    if (head && entry && !entryValidAt(entry, nowMs)) {
      return {
        kind: "inactive",
        role: head.primaryDeviceId === deviceId ? "primary" : "companion",
        since: entry.credExpiresAt,
        othersValid: head.devices.some(d => d.deviceId !== deviceId && entryValidAt(d, nowMs)),
      };
    }
    // Read AFTER the admission row, never beside it: the row is cleared in the commit that
    // begins the restore, so a reading that missed the row sees the restore — no gap between.
    // MUTATION: the restore read first (or alongside) — a reading between the two sees neither,
    // and the app shows for that moment.
    if (admission && (admission.path === "join" || admission.path === "recovery")) {
      return { kind: "member", restore: { phase: "beginning", path: admission.path } };
    }
    const restoring = await deps.openRestorePath(userId);
    return {
      kind: "member",
      restore: restoring ? { phase: "open", path: restoring } : { phase: "none" },
    };
  }
  if (admission) return { kind: "admission", admission };
  return { kind: "unknown" };
}

/**
 * Does the server refuse this device everything but its admission calls?
 * A join or a recovery in progress: the router answers `DEVICE_PENDING` /
 * `DEVICE_DENIED`, so the outbox holds instead of turning each
 * queued write into a refusal it cannot retry. A device on the genesis path
 * is not refused — the account has no roster to be pending against.
 */
export function standingHoldsWrites(standing: ThisDeviceStanding): boolean {
  return (
    standing.kind === "admission" &&
    (standing.admission.path === "join" || standing.admission.path === "recovery")
  );
}

/**
 * What the outbox may send for this device's standing.
 *
 *   - `all` held: a join or a recovery in progress (`standingHoldsWrites`), or
 *     a new account's genesis before its version 1 is queued (`needs-words`,
 *     `needs-proof`, `refused`): the server registers this device with that
 *     version, and refuses its every write before (`DEVICE_NOT_REGISTERED`);
 *     And a device whose standing is not known yet (`unknown`: no roster lists
 *     it and no admission is recorded — a new account's device before its
 *     identity bootstrap ran): nothing it sends could stand, and the first
 *     write met `DeviceIdentityPendingError`. Its
 *     bootstrap writes the admission, which moves the standing;
 *   - `genesis-only`: version 1 is queued (`publishing`) — it goes, alone
 *     (`GENESIS_SENDS`), and the rest waits for the roster that lists this
 *     device;
 *   - `none`.
 *
 * The profile the signup wrote was sent on the 6-words
 * screen and refused "this device is not registered yet", again and again.
 */
export type OutboxHold = "none" | "all" | "genesis-only";

/** The ops a genesis sends before its device is registered: version 1 itself. */
export const GENESIS_SENDS: ReadonlySet<string> = new Set(["roster.publish"]);

export function outboxHoldOf(standing: ThisDeviceStanding): OutboxHold {
  if (standingHoldsWrites(standing) || standing.kind === "unknown") return "all";
  if (standing.kind === "admission" && standing.admission.path === "genesis") {
    return standing.admission.status === "publishing" ? "genesis-only" : "all";
  }
  return "none";
}
