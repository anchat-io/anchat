/**
 * The group log's pair doors over the door keeper: the production `GroupPeerPort`.
 *
 * One door per pair, whatever relates them: a co-member's door is an ordinary `contact`
 * door on the ONE contact record kept per peer, the group named in `via_groups`. So:
 *
 * - a door handed for a box comes from this device's pool and is recorded as
 *   handed on the peer's record in the caller's transaction (`handDoorFor`), with its presence
 *   flag; a door a box or a rejoin request brought is adopted the same way (`adoptDoorFrom`);
 * - `door.keys` through a live door or a box's door is verified like every served roster
 *   (`ServedRosterVerifier.verifyServedKeys`: the walk from genesis or from the head held, so
 *   never below what this device holds), the answer refused when it names another
 *   account (`DoorKeysAccountMismatchError`) or its newest roster is past its expiry (a stall
 *   is how a withheld revocation looks, `GroupPeerRosterStaleError`);
 * - the removal cut takes the group out of `via_groups` and only when
 *   no relation remains closes the record, queues `door.revoke` of the doors handed to the peer
 *   behind the removal notice and U(0, 6 h) later, and keeps the peer's door to this account
 *   (the notice's door) until no group control to the peer is unsettled
 *   (`dropPinnedNoticeDoors`, run on the daily pass) or it expires;
 * - blocks are the delivery plane's: a blocked peer is handed nothing and nothing it brings is adopted;
 * - renewal is the delivery plane's (`DoorKeeper.handoverPass` renews `co_member` pairs, and states the door
 *   held so the peer stops owing a box), and a box's door is re-minted on the 3-day epoch by
 *   `GroupLogReach.writeBoxes`;
 * - group controls are `grp.control` rows, DM-class deposits planned by the group flows'
 *   planner (`GROUP_CONTROL_EVENT_TYPES`), each held back by its jitter (`next_attempt_at`).
 */

import { rosterLinkHash } from "@/data/crypto/v2/roster";
import { hasRecoveryKey } from "@/data/crypto/v2/rosterChain";
import type { BoxDoor } from "@/data/crypto/v2/glogMember";
import type { Tx } from "@/infrastructure/db";
import {
  blockedByRecord,
  callBlockedByRecord,
  doorOutlivesTtl,
  DoorPoolEmptyError,
  emitDoorsChanged,
  handedEntry,
  handOverDoors,
  isCoMemberConversationId,
  liveDoorsToPeer,
  mergeDoorsFromPeer,
  newEventId,
  projectHandedDoor,
  readContact,
  scannedQrOf,
  statedDoors,
  type ContactBody,
  type DoorKeeper,
} from "@/infrastructure/delivery/doorKeeper";
import { contactWithGroup, GRP_CONTROL_OP } from "@/infrastructure/delivery/coMemberContact";
import { proveDoorKeys } from "@/infrastructure/delivery/introDoorVerifier";
import type { ServedRosterVerifier } from "@/infrastructure/delivery/servedRosterVerifier";
import type { AccountRecords } from "@/infrastructure/records/AccountRecordSync";
import type { OutboxOpInput } from "@/infrastructure/sync/types";
import { logger } from "@/infrastructure/logger";
import { HANDOVER_SPARES_BOX_MS } from "@/config/deliveryTiming";
import type { GroupLogControlType, GroupPeerPort, HandedDoor, PeerDoorProof } from "./ports";

/** The revoke of the doors handed to a removed peer waits an independent U(0, 6 h). */
export const REMOVAL_REVOKE_DELAY_MAX_MS = 6 * 3_600_000;

export class NoLiveDoorError extends Error {
  constructor() {
    super("GROUP_PEER_NO_LIVE_DOOR: this account holds no live door from the peer");
    this.name = "NoLiveDoorError";
  }
}

export class GroupPeerRosterStaleError extends Error {
  constructor() {
    super("GROUP_PEER_ROSTER_STALE: the newest roster served through the door is past its expiry");
    this.name = "GroupPeerRosterStaleError";
  }
}

export interface PairDoorDeps {
  selfUserId: string;
  deviceId: string;
  doors: Pick<
    DoorKeeper,
    | "takeFromPool"
    | "holdsOpenDoorFrom"
    | "queueRevokeHandedTo"
    | "revokeAllHandedTo"
    | "handOverThenRevokeAll"
    | "showsPresenceTo"
    | "queuePresenceFlagsFor"
    | "queueRingFlagsFor"
    | "openDoorFor"
    | "listContacts"
    | "statedDoorsIn"
    | "ownStandingDevices"
    | "wordNow"
  >;
  records: Pick<AccountRecords, "put">;
  outbox: { enqueue(tx: Tx, op: OutboxOpInput): Promise<{ outbox_id: string }> };
  /** A door read through a token this account holds (`DoorSocketPool.callWithToken`). */
  callWithToken: (
    token: string,
    op: "door.keys",
    payload: Record<string, unknown>,
  ) => Promise<unknown>;
  verifier: Pick<ServedRosterVerifier, "verifyServedKeys">;
  /** The database outside any transaction, for the daily sweep. */
  db: { runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> };
  nowMs: () => number;
  random: () => number;
}

/** A control row not settled yet: on its way, or parked (sent again at boot). */
const UNSETTLED_ROW = `(status IN ('PENDING', 'INFLIGHT') OR (status = 'FAILED' AND terminal = 0))`;

const UNSETTLED_CONTROL_TO = `SELECT EXISTS (
    SELECT 1 FROM outbox
     WHERE op = ? AND json_extract(payload, '$.peer_user_id') = ?
       AND ${UNSETTLED_ROW}
  ) AS pending`;

export class PairDoors implements GroupPeerPort {
  constructor(private readonly deps: PairDoorDeps) {}

  private nowMin(): number {
    return Math.floor(this.deps.nowMs() / 60_000);
  }

  async hasLiveDoorFrom(peer: string, tx: Tx): Promise<boolean> {
    const c = await readContact(tx, peer);
    return !!c && this.deps.doors.holdsOpenDoorFrom(c);
  }

  ownStandingDevices(tx: Tx): Promise<ReadonlySet<string> | null> {
    return this.deps.doors.ownStandingDevices(tx);
  }

  async roads(
    peer: string,
    tx: Tx,
    own: ReadonlySet<string> | null,
  ): Promise<{ from: boolean; to: boolean; handing: boolean }> {
    // ONE record read per member: both ways from the same contact record, and the
    // "to" way from the doors the peer has NAMED as held (`statedDoors`). A door on record that
    // the peer never named — its hand-over on its way, refused, or one it cannot open — is no
    // road, so the box stays owed until the peer is seen to hold a door; a renewal in flight
    // beside a stated door changes nothing. No outbox is read here: the reach's transaction
    // stays on the records, and the own roster is read once by the reach (`own`).
    // MUTATION: `doors_to_peer` unexpired counts — the box is dropped for a peer that holds no
    //   door of ours, and it has no road left to this account.
    const c = await readContact(tx, peer);
    if (!c) return { from: false, to: false, handing: false };
    // A hand-over of this generation handed lately (not a box's door, not revoked: the record
    // holds neither a refused nor a revoked one): it is the peer's road to us while it travels,
    // proved when nothing covers. After a removal every co-member is handed one,
    // and a box beside each would be minted for nothing.
    // MUTATION: not asked — a device removal in a 256 group forces a hand-over AND a box per
    //   co-member.
    // So does a live hand-over sealed PROOFED from a standing device of ours: the
    // peer opens it holding no door of ours, whenever it comes back — a co-member merely offline
    // past the door it named is reached by it, and a box beside it is a door for nothing.
    // MUTATION: the proofed hand-over not asked — every offline co-member whose named door
    //   ran out is minted a box each pass of the epoch.
    const now = this.deps.nowMs();
    const nowMin = this.nowMin();
    const handing = handOverDoors(c).some(
      d =>
        d.expires_min > nowMin &&
        (now - d.handed_at < HANDOVER_SPARES_BOX_MS ||
          (d.proofed === true && own !== null && own.has(d.issued_by_device))),
    );
    return {
      from: this.deps.doors.holdsOpenDoorFrom(c),
      to: statedDoors(c, this.nowMin(), own).length > 0,
      handing,
    };
  }

  async handedDoorLive(peer: string, doorId: string, tx: Tx): Promise<boolean> {
    const c = await readContact(tx, peer);
    // The record's reading, for one door: a closed record's are revoked. No hand-over row is
    // asked: the door asked of here is a box's, which the box itself carries (`writeBoxes`).
    if (!c || c.state === "closed") return false;
    const nowMin = this.nowMin();
    return c.doors_to_peer.some(d => d.door_id === doorId && d.expires_min > nowMin);
  }

  async handDoorFor(tx: Tx, peer: string, conversationId: string): Promise<HandedDoor> {
    if (await blockedByRecord(tx, peer)) return { refused: "GROUP_PEER_BLOCKED" };
    let door;
    try {
      [door] = await this.deps.doors.takeFromPool(tx, 1);
    } catch (err) {
      // The pool refills on the door pass; the box is owed at the next slot write.
      if (err instanceof DoorPoolEmptyError) return { refused: "DOOR_POOL_EMPTY" };
      throw err;
    }
    const now = this.deps.nowMs();
    const base = contactWithGroup(await readContact(tx, peer), peer, conversationId, now);
    const next: ContactBody = {
      ...base,
      doors_to_peer: [
        ...liveDoorsToPeer(base.doors_to_peer, this.nowMin()),
        // A box's door: never the newest hand-over, so it postpones no renewal.
        { ...handedEntry(door, this.deps.deviceId, now, base), box: true },
      ],
    };
    await this.deps.records.put("contact", peer, next, tx);
    await projectHandedDoor(tx, door.door_id, peer);
    // Only a hide changes a fresh door's flag (`shows_presence = 1`): a `show` spends the shared
    // door-flag budget on a no-op.
    if (!(await this.deps.doors.showsPresenceTo(tx, next))) {
      await this.deps.doors.queuePresenceFlagsFor(tx, [{ doorId: door.door_id, show: false }]);
    }
    // A door is minted silent; a contact holds our ring key and may ring through ANY door of ours
    // it holds, this pair door included (it may well be the one `openDoorFor` picks). So a door
    // handed to an active contact whose calls we did not block is raised here, in the hand-over's
    // transaction, as `DoorKeeper.queueHandover` raises its own. A co-member's
    // door stays silent until a hand-over with a ring key raises every door it holds.
    // MUTATION: never raised — a friend who shares a private group cannot call us.
    if (next.state === "active" && !(await callBlockedByRecord(tx, peer))) {
      await this.deps.doors.queueRingFlagsFor(tx, [{ doorId: door.door_id, rings: true }]);
    }
    return {
      door: {
        doorId: door.door_id,
        token: door.token,
        expiresMin: door.expires_min,
        issuerDevice: this.deps.deviceId,
      },
    };
  }

  async proveDoor(door: BoxDoor | null, peer: string): Promise<PeerDoorProof> {
    let token: string;
    if (door) token = door.token;
    else {
      const held = await this.deps.doors.openDoorFor(peer);
      // Only a pair's contact door proves the pair: an intro or a QR door is a stranger's.
      if (!held || held.kind !== "contact") throw new NoLiveDoorError();
      token = held.token;
    }
    const keys = await proveDoorKeys(
      { tokens: { callWithToken: this.deps.callWithToken }, verifier: this.deps.verifier },
      token,
      peer,
    );
    if (keys.verdict?.stalled) throw new GroupPeerRosterStaleError();
    const devices = new Map<string, Uint8Array>();
    for (const d of keys.roster.devices) {
      const k = keys.identityKeyOf(d.deviceId);
      if (k) devices.set(d.deviceId, k);
    }
    return {
      accountPublicKey: keys.accountPublicKey,
      rosterHead: { version: keys.roster.rosterVersion, hash: rosterLinkHash(keys.roster) },
      recoveryPub: hasRecoveryKey(keys.roster.recoveryPub) ? keys.roster.recoveryPub : null,
      devices,
    };
  }

  async adoptDoorFrom(tx: Tx, peer: string, conversationId: string, door: BoxDoor): Promise<void> {
    if (await blockedByRecord(tx, peer)) {
      logger.info("glog.door_not_adopted", { reason: "blocked" });
      return;
    }
    // A pair door is a co-member's word too: a life past the TTL would push out the live ones.
    if (doorOutlivesTtl({ expires_min: door.expiresMin }, this.nowMin())) {
      logger.warn("glog.door_not_adopted", { reason: "door-outlives-ttl" });
      return;
    }
    const now = this.deps.nowMs();
    const base = contactWithGroup(await readContact(tx, peer), peer, conversationId, now);
    const fresh = !base.doors_from_peer.some(d => d.door_id === door.doorId);
    const next: ContactBody = {
      ...base,
      doors_from_peer: mergeDoorsFromPeer(
        base.doors_from_peer,
        [
          {
            door_id: door.doorId,
            token: door.token,
            expires_min: door.expiresMin,
            issuer_device: door.issuerDevice,
            received_at: now,
          },
        ],
        this.nowMin(),
        // A pair door adopted while our friend-QR request waits never pushes out its QR door.
        scannedQrOf(base),
      ),
      // A door the peer put in a box (or an invitation, a rejoin) is its word that it reaches us
      // by no door of ours: `peer_names` says none, and the door pass answers with
      // a hand-over of its own door, proved — the one forced hand-over of a co-member pair. A door
      // already held is no new word.
      // MUTATION: the older word kept — a pair whose box door arrived owes no hand-over, and the
      //   box is minted again at every reach.
      // Only while the peer names no standing door of ours: a co-member that holds
      // one still puts a box while WE have stated none of its doors, and that says nothing of
      // ours. Stamped on the server's clock, as the peer's own words are.
      // MUTATION: unconditional — a box from a peer that named our live door unsays it, and the
      //   pass forces a hand-over and a box for a pair already connected.
      ...(fresh && (await this.deps.doors.statedDoorsIn(tx, base)).length === 0
        ? { peer_names: { door_id: null, at: this.deps.doors.wordNow() } }
        : {}),
    };
    await this.deps.records.put("contact", peer, next, tx);
    emitDoorsChanged(tx, peer);
  }

  isBlocked(peer: string, tx: Tx): Promise<boolean> {
    return blockedByRecord(tx, peer);
  }

  async removalCut(
    tx: Tx,
    conversationId: string,
    peer: string,
    afterOutboxId: string | null,
  ): Promise<void> {
    const c = await readContact(tx, peer);
    if (!c) return;
    const left = (c.via_groups ?? []).filter(g => g !== conversationId);
    const next: ContactBody = { ...c };
    if (left.length > 0) next.via_groups = left;
    else delete next.via_groups;
    // A relation remains: another group, or a contact (asked, asking or active). Doors kept.
    if (left.length > 0 || c.state !== "co_member") {
      if (left.length !== (c.via_groups ?? []).length)
        await this.deps.records.put("contact", peer, next, tx);
      return;
    }
    delete next.intro_pending;
    // The peer's door to this account stays on the closed record: the removal notice goes
    // through it (`openDoorFor` reads a closed record's doors) until it lands or expires.
    await this.deps.records.put(
      "contact",
      peer,
      { ...next, state: "closed", state_at: this.deps.nowMs() },
      tx,
    );
    const ids = await this.deps.doors.queueRevokeHandedTo(
      tx,
      c,
      afterOutboxId ? { afterOutboxId } : {},
    );
    const at = this.deps.nowMs() + Math.floor(this.deps.random() * REMOVAL_REVOKE_DELAY_MAX_MS);
    for (const id of ids) await delayRow(tx, id, at);
  }

  async rehandAfterRevocation(
    tx: Tx,
    peer: string,
    roster: { version: number; deviceIds: readonly string[] },
  ): Promise<void> {
    const c = await readContact(tx, peer);
    if (!c || c.state === "closed" || (await blockedByRecord(tx, peer))) return;
    // Once per roster head, whichever group's page carried it: a second group's page of the same
    // revocation would revoke the door the first group's pass had just put in a box.
    // MUTATION: per group — the pair's second group kills the first group's fresh box.
    if (c.rehanded_for_roster !== undefined && c.rehanded_for_roster >= roster.version) {
      logger.info("glog.rehand_already_done", { roster_version: roster.version });
      return;
    }
    // A door the peer's revoked device issued is dead: closed here, in the revocation's own
    // transaction, so neither a hand-over nor the reach's "connected both ways" rests on it.
    // MUTATION: kept open — the hand-over goes over a dead door, the reach owes no box, and the
    //   pair waits.
    const listed = new Set(roster.deviceIds);
    const at = this.deps.nowMs();
    const doorsFromPeer = c.doors_from_peer.map(d =>
      d.closed_at === undefined && !listed.has(d.issuer_device) ? { ...d, closed_at: at } : d,
    );
    // The revoked device of the peer may hold the doors handed to it: all revoked, under the
    // next generation, so no sibling's copy brings them back.
    const changed: Partial<ContactBody> = {
      doors_from_peer: doorsFromPeer,
      rehanded_for_roster: roster.version,
    };
    if (this.deps.doors.holdsOpenDoorFrom({ ...c, ...changed })) {
      // Over the live door, to the peer's other devices, and the revoke BEHIND that hand-over
      // (the door rotation rule, `handOverThenRevokeAll`): the peer never holds
      // only closed doors of ours. Otherwise by a box: the box already in the log carries a door
      // revoked here, so the next reach pass (the page's own, right after this commit) mints
      // another (`GroupLogReach.writeBoxes` asks `handedDoorLive`).
      // MUTATION: revoked first (`revokeAllHandedTo`, then `queueHandover`) — the revoke lands
      //   alone when the app dies before the hand-over.
      try {
        await this.deps.doors.handOverThenRevokeAll(tx, peer, c, changed);
        return;
      } catch (err) {
        // The pool is empty: `takeFromPool` threw before anything was written, so
        // the revocation stands in this transaction, with the page's removals, and the box path
        // takes over (the reach mints a box when the pool refills, `handDoorFor`).
        // MUTATION: rethrown — the page's whole report rolls back, its removal cuts included.
        if (!(err instanceof DoorPoolEmptyError)) throw err;
        logger.info("glog.rehand_pool_empty", { roster_version: roster.version });
      }
    }
    // No hand-over to wait behind (no open door of the peer's, or the pool is empty): the revoke
    // is queued now, with no replacement queued — the box is put by an online call of the next
    // reach pass (`GroupLogReach.putBoxes`), no outbox row a revoke could wait for. Stated
    // residual: a removed device's doors close at once, and the peer reaches us only
    // once that box lands.
    await this.deps.records.put(
      "contact",
      peer,
      { ...(await this.deps.doors.revokeAllHandedTo(tx, c)), ...changed },
      tx,
    );
  }

  async sendControl(
    tx: Tx,
    peer: string,
    type: GroupLogControlType,
    body: Record<string, unknown>,
    opts: { conversationId: string; delayMs: number },
  ): Promise<string> {
    const id = await this.enqueueControl(tx, peer, type, body, opts.conversationId, false);
    if (opts.delayMs > 0) await delayRow(tx, id, this.deps.nowMs() + opts.delayMs);
    return id;
  }

  async sendToOwnDevices(
    tx: Tx,
    type: GroupLogControlType,
    body: Record<string, unknown>,
    opts: { conversationId: string; toDevice?: string },
  ): Promise<void> {
    // The own copy alone: the scheduler drops this account from the peers and deposits to its
    // other devices by own door; `toDevice` names the one it is for (the planner's
    // `toDevice`, which seals to that device alone and refuses the row by name if it is not
    // published).
    await this.enqueueControl(
      tx,
      this.deps.selfUserId,
      type,
      body,
      opts.conversationId,
      true,
      opts.toDevice ?? null,
    );
  }

  private async enqueueControl(
    tx: Tx,
    peer: string,
    type: GroupLogControlType,
    body: Record<string, unknown>,
    conversationId: string,
    ownCopy: boolean,
    toDevice: string | null = null,
  ): Promise<string> {
    const eventId = newEventId();
    const { outbox_id } = await this.deps.outbox.enqueue(tx, {
      op: GRP_CONTROL_OP,
      idempotency_key: eventId,
      conversation_id: conversationId,
      payload: {
        type,
        peer_user_id: peer,
        event_id: eventId,
        own_copy: ownCopy,
        ...(toDevice !== null ? { to_device_id: toDevice } : {}),
        body,
      },
    });
    return outbox_id;
  }

  /**
   * Dropped once the notice lands or the door expires: a closed co-member record keeps
   * the peer's door only while a group control to the peer is unsettled. Run on the daily
   * pass; a crash between the notice and this changes nothing but when it runs.
   */
  async dropPinnedNoticeDoors(): Promise<number> {
    const closed = await this.deps.db.runInTransaction(tx =>
      this.deps.doors.listContacts(["closed"], tx),
    );
    let dropped = 0;
    for (const { peerUserId, contact } of closed) {
      if (!isCoMemberConversationId(contact.conversation_id)) continue;
      if (contact.doors_from_peer.length === 0) continue;
      const done = await this.deps.db.runInTransaction(async tx => {
        const pending = await tx.get<{ pending: number }>(UNSETTLED_CONTROL_TO, [
          GRP_CONTROL_OP,
          peerUserId,
        ]);
        if (pending?.pending === 1) return false;
        const c = await readContact(tx, peerUserId);
        if (!c || c.state !== "closed") return false;
        await this.deps.records.put("contact", peerUserId, { ...c, doors_from_peer: [] }, tx);
        return true;
      });
      if (done) dropped++;
    }
    return dropped;
  }
}

async function delayRow(tx: Tx, outboxId: string, atMs: number): Promise<void> {
  await tx.execute(`UPDATE outbox SET next_attempt_at = ? WHERE outbox_id = ?`, [
    new Date(atMs).toISOString(),
    outboxId,
  ]);
}
