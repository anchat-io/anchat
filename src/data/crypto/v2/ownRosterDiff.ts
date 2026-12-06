/**
 * Did a device appear on this account that the owner did not put there?
 *
 * Pure. Storage and the decision to alarm live above it.
 *
 * THE FIRST SIGHTING IS A BASELINE, NOT AN EVENT. A device that has just been
 * set up sees itself on the roster for the first time; treating that as an
 * addition would make the alarm fire for every new install, and an alarm that
 * fires on the ordinary case is one people learn to dismiss.
 *
 * THIS DEVICE IS NEVER AN ADDITION. It knows what it published. Including
 * itself would turn its own provisioning into a security warning about itself.
 *
 * REMOVALS ARE NOT ALARMING and are reported separately. A device leaving the
 * roster is a revocation, which is someone taking a device AWAY — the opposite
 * of the concern here. It is worth showing, not worth warning about.
 */

/**
 * The change topic for what this device knows about its OWN account roster.
 *
 * Separate from the peer topics: this one is read by the settings row and the
 * device list, which show state about this account rather than about a
 * contact. Without it, acknowledging an addition cleared the record and the
 * marker outside stayed red — the screen that owns the state and the screen
 * that displays it had no way to talk.
 */
export function ownRosterTopic(userId: string): string {
  return `own_roster_changed:${userId}`;
}

/**
 * Emitted once the review recorded a new verified head of this account's
 * roster — and only then. `ownRosterTopic` also says a removal was queued
 * (for the screens); what must read the recorded head waits for this one.
 */
export const OWN_ROSTER_RECORDED = "own_roster_recorded";

/**
 * Emitted once the review recorded a verified head of this account's roster that lists FEWER
 * of its devices than the head recorded before it — whoever removed the device, and however
 * (a removal here or on a sibling, a Forget, a prune for disuse). A device that left held the
 * account's profile root, so its epoch is taken back. No payload: the listener
 * acts on the fact, and a sync batch drops payloads (changeEmitter.ts).
 */
export const OWN_ROSTER_LOST_DEVICE = "own_roster_lost_device";

interface OwnRosterDiff {
  /** Devices on the roster now that were not there before, excluding this one. */
  added: string[];
  /** Devices that were there before and are not now. */
  removed: string[];
}

interface OwnRosterSnapshot {
  /** Sorted device ids. */
  deviceIds: readonly string[];
}

export function diffOwnRoster(
  previous: OwnRosterSnapshot | null,
  currentDeviceIds: readonly string[],
  thisDeviceId: string,
): OwnRosterDiff {
  // Nothing to compare against. Record the baseline; say nothing.
  if (!previous) return { added: [], removed: [] };

  const before = new Set(previous.deviceIds);
  const now = new Set(currentDeviceIds);

  return {
    added: currentDeviceIds.filter(id => !before.has(id) && id !== thisDeviceId),
    removed: previous.deviceIds.filter(id => !now.has(id)),
  };
}

/** The stored form: sorted so ordering can never read as a change. */
export function serializeDeviceIds(deviceIds: readonly string[]): string {
  return [...deviceIds].sort().join(",");
}

export function parseDeviceIds(stored: string): string[] {
  return stored ? stored.split(",").filter(Boolean) : [];
}

/** A device "was this you?" is asking about. */
export interface PendingDevice {
  deviceId: string;
  /**
   * Still on the roster: it can read new messages, and removing it is the
   * answer. False for one that has since been removed by something other than
   * this device — it can no longer read, but it could while it was there, and
   * only the owner can say whether that was them.
   */
  listed: boolean;
  /**
   * The owner approved this id by code on THIS device, and the account lists
   * it under a different key. Not a question: "That was me"
   * would vouch for a key no one confirmed. Removal is the only answer.
   */
  contested: boolean;
  /**
   * A removal signed here that has not landed yet — "none" when there is no
   * such removal. Not an answer: the question stands, and is shown, until the
   * removing link lands. It only says how far the removal
   * got: "sending", or "stalled" once an attempt came back refused or
   * deferred — a server that never lets it through must not look like one
   * that is about to.
   */
  removal: DeviceRemovalProgress;
}

/**
 * How far a removal signed here got, for a device it has not taken off yet.
 * "unknown": the outbox could not be read — not "none", which would offer
 * "That was me" for a device the owner may be removing.
 */
type DeviceRemovalProgress = "none" | "sending" | "stalled" | "unknown";

/**
 * The devices "was this you?" names, from what the last own-roster review
 * recorded.
 *
 * Nothing on a device this account has removed. The prompt asks "was this
 * you?" and offers to accept the addition — both meaningless there, since a
 * revoked device cannot act on the account and the acknowledgement would be
 * recorded against a roster it is not part of. Its own removal is the stronger
 * statement and supersedes this one. The same for a displaced device: its id
 * is someone else's slot, and it answers for nothing on the account.
 */
export function pendingDevicesFrom(
  recorded: {
    self_revoked_at: string | null;
    self_displaced_at: string | null;
    pending_device_ids: string;
    contested_device_ids: string;
    device_ids: string;
  } | null,
  /**
   * Removals signed here that have not landed (`queuedDeviceRemovals`), or
   * null when they could not be read.
   */
  removals: ReadonlyMap<string, "sending" | "stalled"> | null,
): PendingDevice[] {
  if (!recorded || recorded.self_revoked_at || recorded.self_displaced_at) return [];
  const listed = new Set(parseDeviceIds(recorded.device_ids));
  const contested = new Set(parseDeviceIds(recorded.contested_device_ids));
  return parseDeviceIds(recorded.pending_device_ids).map(deviceId => ({
    deviceId,
    listed: listed.has(deviceId),
    contested: contested.has(deviceId),
    removal: removals === null ? "unknown" : (removals.get(deviceId) ?? "none"),
  }));
}

/**
 * Devices that joined AND were removed between two reviews — never listed in
 * either, so a comparison of listed devices cannot see them. The signed roster
 * keeps the revoked set, and an id newly revoked that this device never saw
 * listed is exactly one of those.
 *
 * Best effort by construction: whoever holds the recovery phrase can sign a
 * later roster that leaves the entry out. The rollback guard stops an older
 * roster being served again, not a newer one being thinner.
 */
export function devicesThatCameAndWent(
  previous: { deviceIds: readonly string[]; revokedIds: readonly string[] },
  currentRevokedIds: readonly string[],
  thisDeviceId: string,
): string[] {
  const known = new Set([...previous.deviceIds, ...previous.revokedIds, thisDeviceId]);
  return currentRevokedIds.filter(id => !known.has(id));
}
