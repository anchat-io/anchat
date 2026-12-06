/**
 * What the own-devices screen and the "was this you?" alert show, READ by the
 * stack as lifetime jobs and published. The hooks only subscribe.
 */

import { hasRecoveryKey } from "@/data/crypto/v2/rosterChain";
import { getSelfAccountPublicKey } from "@/data/crypto/v2/selfAccountIdentity";
import { readDeviceInstallId } from "@/data/crypto/v2/deviceInstallId";
import { refreshOwnRoster } from "@/core/use-cases/deviceIdentity/refreshOwnRoster";
import type { DepartureKind, OwnRosterVerdict } from "@/data/crypto/v2/ownRoster";
import type { RevokedEntry, RosterEntry } from "@/data/crypto/v2/canonical";
import {
  ownRosterTopic,
  pendingDevicesFrom,
  type PendingDevice,
} from "@/data/crypto/v2/ownRosterDiff";
import { isStopError } from "@/infrastructure/infraLifetime";
import { logger } from "@/infrastructure/logger";
import type { LocalFirstInfra } from "@/infrastructure/CompositionRoot";

export interface OwnDevices {
  devices: readonly RosterEntry[];
  revoked: readonly RevokedEntry[];
  /**
   * Why each revoked device left: pruned for disuse or removed.
   * A device absent here was never judged — shown as neither.
   */
  departures: ReadonlyMap<string, DepartureKind>;
  rosterVersion: number;
  /** When peers start treating this roster as stalled. */
  expiresAt: string | null;
  /** The id of the device running this code, so the list can mark it. */
  thisDeviceId: string | null;
  /** When each device joined, keyed by device id. */
  joinedAt: Record<string, string>;
  /** What each device calls itself, keyed by device id. */
  names: Record<string, string>;
  /**
   * Set when the account's roster has revoked THIS device. Read from the local
   * record rather than the fetch, so the message survives being offline — a
   * device shut out cannot be made to reach the server to find out why.
   */
  selfRevokedAt: string | null;
  verdict: OwnRosterVerdict["kind"] | null;
  /**
   * Whether the account's genesis committed to recovery words. Null
   * until a roster has been read — unknown, never assumed either way.
   */
  hasRecoveryWords: boolean | null;
  /** The account's primary device; null until a roster has been read. */
  primaryDeviceId: string | null;
  /**
   * Server time when the list was read: what each device's `credExpiresAt`
   * is measured against for "signs out in N days". Null until it
   * has been read — never a zero that would put every lapse decades away.
   */
  readAtMs: number | null;
}

export const EMPTY_OWN_DEVICES: OwnDevices = {
  devices: [],
  revoked: [],
  departures: new Map(),
  rosterVersion: 0,
  expiresAt: null,
  thisDeviceId: null,
  joinedAt: {},
  names: {},
  selfRevokedAt: null,
  verdict: null,
  hasRecoveryWords: null,
  primaryDeviceId: null,
  readAtMs: null,
};

/** One read of the roster plus what the outbox says about removals. */
export interface OwnDevicesRead {
  state: OwnDevices;
  /** Devices "was this you?" asks about; empty on a device this account removed. */
  pendingDevices: PendingDevice[];
  /** Removals signed here that have not landed, and how far each got. */
  removing: ReadonlyMap<string, "sending" | "stalled">;
}

/** The published view: a read plus where the reading stands. */
export interface OwnDevicesView extends OwnDevicesRead {
  /** Nothing to show yet — NOT "a read is running": a list on screen stays. */
  loading: boolean;
  /** Set when the roster could not be read at all, as opposed to being absent. */
  error: string | null;
}

/** What the screen shows before its first read lands. */
export const OWN_DEVICES_LOADING: OwnDevicesView = {
  state: EMPTY_OWN_DEVICES,
  pendingDevices: [],
  removing: new Map(),
  loading: true,
  error: null,
};

export function ownDevicesTopic(userId: string): string {
  return `own_devices_view_changed:${userId}`;
}

export function pendingDevicesTopic(userId: string): string {
  return `pending_devices_changed:${userId}`;
}

type OwnDevicesDeps = Pick<
  LocalFirstInfra,
  | "devicePrekeySecretRepo"
  | "rpc"
  | "ownRosterRepo"
  | "rosterRevokedIdRepo"
  | "ownDeviceCredentialRepo"
  | "serverClock"
  | "outboxRepo"
>;

/**
 * The roster over the network, judged, with the local records beside it. Read,
 * never minted: a screen asking "which of these is me?" must get the id this
 * device actually provisioned under or no answer at all.
 */
export async function readOwnDevices(
  deps: OwnDevicesDeps,
  userId: string,
  rootId: string,
): Promise<OwnDevicesRead> {
  const none: OwnDevicesRead = {
    state: EMPTY_OWN_DEVICES,
    pendingDevices: [],
    removing: new Map(),
  };
  const accountPublicKey = await getSelfAccountPublicKey(rootId);
  if (!accountPublicKey) return none;
  const thisDeviceId = await readDeviceInstallId(deps.devicePrekeySecretRepo);
  const { verdict, head, joinedAt, names, departures } = await refreshOwnRoster(
    // A device with no keys matches no roster entry, which is exactly the
    // "missing" verdict the empty id produces — truthful rather than a
    // special case, and the list still renders the account's other devices.
    { userId, deviceId: thisDeviceId ?? "", accountPublicKey },
    {
      rpc: deps.rpc,
      ownRoster: deps.ownRosterRepo,
      revokedIds: deps.rosterRevokedIdRepo,
      ownCredential: deps.ownDeviceCredentialRepo,
      clock: deps.serverClock,
    },
  );
  const roster = head?.roster ?? null;
  const seen = await deps.ownRosterRepo.find(userId);
  // What the reviews recorded, and what this walk saw land since: the
  // newest link reaches this screen before the review records it.
  const judged = new Map(await deps.rosterRevokedIdRepo.departures(userId));
  for (const d of departures) if (!judged.has(d.deviceId)) judged.set(d.deviceId, d.kind);
  const selfRevokedAt =
    verdict.kind === "revoked" ? verdict.revokedAt : (seen?.self_revoked_at ?? null);
  const removing = await deps.outboxRepo.queuedDeviceRemovals(userId);
  return {
    // Suppressed on a removed device: an "is this you?" prompt is inert once
    // this device can no longer answer for the account.
    pendingDevices: selfRevokedAt ? [] : pendingDevicesFrom(seen, removing),
    removing,
    state: {
      selfRevokedAt,
      joinedAt,
      names,
      devices: roster?.devices ?? [],
      revoked: roster?.revoked ?? [],
      departures: judged,
      rosterVersion: roster?.rosterVersion ?? 0,
      expiresAt: roster?.expiresAt ?? null,
      thisDeviceId,
      verdict: verdict.kind,
      hasRecoveryWords: roster ? hasRecoveryKey(roster.recoveryPub) : null,
      primaryDeviceId: roster ? roster.primaryDeviceId : null,
      readAtMs: deps.serverClock.nowMs(),
    },
  };
}

/** The devices the alert names, from the local records only. */
export async function readPendingDevices(
  deps: Pick<LocalFirstInfra, "ownRosterRepo" | "outboxRepo">,
  userId: string,
): Promise<PendingDevice[]> {
  const row = await deps.ownRosterRepo.find(userId);
  // A failed read of the removals must not take the question down with it: the
  // devices are still asked about, their removal "unknown".
  const removals = await deps.outboxRepo.queuedDeviceRemovals(userId).catch(err => {
    if (isStopError(err)) throw err;
    logger.error("pendingDevices.removals_read_failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  });
  return pendingDevicesFrom(row, removals);
}

/**
 * Subscribe `reload` to everything that moves the roster facts: the roster
 * topic, and how far a removal got (its first attempt held back, or its end).
 * Returns the unsubscribe of each.
 */
export function subscribeRosterOrRemovalMoved(
  emitter: { on(topic: string, cb: (payload: unknown) => void): () => void },
  userId: string,
  reload: () => void,
): Array<() => void> {
  const onRemoval = (payload: unknown) => {
    if ((payload as { op?: string } | undefined)?.op === "device.revoke") reload();
  };
  return [
    emitter.on(ownRosterTopic(userId), () => reload()),
    emitter.on("outbox_op_held_back", onRemoval),
    emitter.on("outbox_op_failed", onRemoval),
  ];
}

/**
 * The reference count of screens watching the own-devices list. The first watch
 * calls `start` (which reads and subscribes), the last release (or `stopAll`)
 * calls the stop it returned. A release that comes after `stopAll` — a screen
 * unmounting after the teardown — belongs to an earlier generation and does
 * nothing, so the count never goes below zero or stops a newer watch.
 */
export function makeOwnDevicesWatch(deps: { closing: () => boolean; start: () => () => void }) {
  let count = 0;
  let generation = 0;
  let stop: (() => void) | null = null;
  const stopAll = () => {
    generation++;
    count = 0;
    const end = stop;
    stop = null;
    end?.();
  };
  const watch = (): (() => void) => {
    if (deps.closing()) return () => undefined;
    if (count++ === 0) stop = deps.start();
    const mine = generation;
    let released = false;
    return () => {
      if (released || mine !== generation) return;
      released = true;
      if (--count === 0) stopAll();
    };
  };
  return { watch, stopAll };
}
