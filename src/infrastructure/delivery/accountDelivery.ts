/**
 * The seams between the delivery packages, joined for one account's stack: C1's
 * transport, C2's content plane, C3's relations and doors, C4's account
 * records, C5's tokens.
 *
 * Each package was built against the pinned interfaces alone; this module is
 * the ONE place their shapes meet. What it adds is translation, never a rule:
 *
 * - C3's `DoorKeeper` hands its doors as a tagged union (`contact`, `own`,
 *   `intro`, `qr`); C1's transport takes a door with the first contact it
 *   carries (`HeldDoor.handshake`). `transportDoorOf` is the one mapping.
 * - An intro door's deposit pays an intro token, and `door.keys` on the same
 *   door shows the same one (the server binds a token to its door):
 *   `IntroTokenLedger` holds one token per door until a deposit through it
 *   lands, so the read and the deposit spend one token, not two.
 * - C1's ports are wired when the transport is built, before this device has
 *   an identity to build the relations with: `lateBoundPorts` answers through
 *   the ports of the relations once they exist, and `NotWiredError` by name
 *   until then — never a silent no-op.
 */

import type { IntroToken } from "@/data/crypto/v2/introToken";
import { DepositTooLargeError } from "@/data/crypto/v2/deposit";
import {
  encodeDmControl,
  encodeDmControlBytes,
  type DmContentEventType,
} from "@/data/crypto/v2/dmEvent";
import { NoDeviceSealedError } from "@/infrastructure/crypto/directTargets";
import { FirstContactNotHandshakeError } from "@/infrastructure/crypto/DirectMessageCryptoAdapter";
import { ROSTER_PROOF_UNFIT, RosterProofUnfitError } from "./rosterProofSource";
import type { DirectMessageCrypto } from "@/infrastructure/crypto/DirectMessageCrypto";
import type { TokenWallet } from "@/infrastructure/tokens/TokenWallet";
import type { DmEventCodec } from "./contactDelivery";
import type { DoorSource as KeeperDoorSource, HeldDoor as KeeperDoor } from "./doorKeeper";
import {
  NotWiredError,
  type DepositSealer,
  type DmEventType,
  type DoorSource,
  type HeldDoor,
  type IntroTokenPurse,
} from "./interfaces";
import type { DeliveryPorts } from "./wireDelivery";

/**
 * C3's door as C1's transport takes it. A contact or own door carries no first
 * contact; an intro or QR door carries the reply door this device minted for
 * the stranger (inside the seal), and whether the deposit pays an intro token
 * (an intro door; a QR door is a contact door the server minted, and takes none).
 */
export function transportDoorOf(door: KeeperDoor): HeldDoor {
  const base = { doorId: door.doorId, token: door.token, expiresMin: door.expiresMin };
  switch (door.kind) {
    case "contact":
    case "own":
      return { ...base, handshake: null };
    case "intro":
    case "qr":
      return {
        ...base,
        handshake: {
          replyDoorToken: door.replyDoor.token,
          replyDoorId: door.replyDoor.door_id,
          replyDoorExpiresAtMin: door.replyDoor.expires_min,
          paysIntroToken: door.kind === "intro",
        },
      };
  }
}

/** C3's `DoorKeeper` as C1's `DoorSource`. */
export function transportDoorSource(keeper: KeeperDoorSource): DoorSource {
  return {
    async openDoorFor(peerUserId, opts) {
      const door = await keeper.openDoorFor(peerUserId, opts);
      return door ? transportDoorOf(door) : null;
    },
    async contactDoorsFor(peerUserId) {
      return (await keeper.contactDoorsFor(peerUserId)).map(transportDoorOf);
    },
    closedDoorIssuers: peerUserId => keeper.closedDoorIssuers(peerUserId),
    closedDoorToken: (peerUserId, token) => keeper.closedDoorToken(peerUserId, token),
    closeDoorsOfUnlistedIssuers: peerUserId => keeper.closeDoorsOfUnlistedIssuers(peerUserId),
    ownRosterDevices: () => keeper.ownRosterDevices(),
    replenishOwnDoors: async () => {
      await keeper.ensureOwnDoors();
    },
    async ownDoor() {
      const door = await keeper.ownDoor();
      return door ? transportDoorOf(door) : null;
    },
    markClosed: (peerUserId, doorId, tx) => keeper.markClosed(peerUserId, doorId, tx),
    awaitsHandover: peerUserId => keeper.awaitsHandover(peerUserId),
    requestDoorGone: peerUserId => keeper.requestDoorGone(peerUserId),
    statedDoorsFor: peerUserId => keeper.statedDoorsFor(peerUserId),
    handedDoorStands: (peerUserId, doorId) => keeper.handedDoorStands(peerUserId, doorId),
    markHandedSealed: (peerUserId, doorId, how, tx) =>
      keeper.markHandedSealed(tx, peerUserId, doorId, how),
  };
}

/**
 * One intro token per intro door until a deposit through it lands: the
 * `door.keys` read before the seal and the deposit after it show the same
 * token, which the server binds to that door. A refused token is said to the
 * wallet and forgotten: the next attempt draws a new one.
 */
export class IntroTokenLedger implements IntroTokenPurse {
  private readonly byDoor = new Map<string, IntroToken>();

  constructor(private readonly wallet: Pick<TokenWallet, "take" | "refused">) {}

  async take(doorId: string): Promise<IntroToken> {
    const held = this.byDoor.get(doorId);
    if (held) return held;
    const token = await this.wallet.take("intro");
    this.byDoor.set(doorId, token);
    return token;
  }

  landed(doorId: string): void {
    this.byDoor.delete(doorId);
  }

  refused(doorId: string, token: IntroToken, code: string): void {
    if (this.byDoor.get(doorId) === token) this.byDoor.delete(doorId);
    this.wallet.refused(token, code);
  }

  /** The stack is torn down: no token outlives it in memory. */
  clear(): void {
    this.byDoor.clear();
  }
}

/**
 * C2's `sealDepositFor` with the refusals that are final for a device:
 * a device none of whose keys verify, a first contact to a device this one
 * already holds a session with, an event past the largest class. Anything else
 * (a Keychain read, the database) may pass, and is retried.
 */
export function depositSealer(
  crypto: Pick<
    DirectMessageCrypto,
    "sealDepositFor" | "needsOneTimePrekey" | "holdsUnansweredSession"
  >,
  proofs: Pick<DepositSealer, "rosterProofFor">,
): DepositSealer {
  return {
    rosterProofFor: peerUserId => proofs.rosterProofFor(peerUserId),
    sealDepositFor: (tx, body, target, self, firstContact, held) =>
      crypto.sealDepositFor(tx, body, target, self, firstContact, held),
    needsOneTimePrekey: (userId, deviceId, firstContact) =>
      crypto.needsOneTimePrekey(userId, deviceId, firstContact),
    holdsUnansweredSession: (userId, deviceId) => crypto.holdsUnansweredSession(userId, deviceId),
    refusalOf(err) {
      if (err instanceof NoDeviceSealedError) {
        return err.isFinal ? `device-refused:${err.refusals.map(r => r.reason).join(",")}` : null;
      }
      if (err instanceof FirstContactNotHandshakeError) return "first-contact-has-session";
      if (err instanceof DepositTooLargeError) return "deposit-too-large";
      // A hand-over whose proof cannot ride as `0x06`: never sent bare.
      if (err instanceof RosterProofUnfitError) return ROSTER_PROOF_UNFIT;
      return null;
    },
  };
}

/** C2's catalogue as the relations frame their controls. */
export const dmEventCodec: DmEventCodec = {
  encode: (type, payload) =>
    encodeDmControl(type as Exclude<DmEventType, DmContentEventType | "retry.resend">, payload),
  encodeBytes: (type, e) => encodeDmControlBytes(type, e),
};

/**
 * C1's ports, answered through whatever `current()` holds now: the relations
 * of this account once they are built (they need this device's identity),
 * `NotWiredError` naming the seam before that.
 */
export function lateBoundPorts(current: () => DeliveryPorts | null): DeliveryPorts {
  const ports = (seam: string): DeliveryPorts => {
    const built = current();
    if (!built) throw new NotWiredError(seam);
    return built;
  };
  return {
    doors: {
      openDoorFor: (peer, opts) => ports("DoorSource").doors.openDoorFor(peer, opts),
      contactDoorsFor: peer => ports("DoorSource").doors.contactDoorsFor(peer),
      closedDoorIssuers: peer => ports("DoorSource").doors.closedDoorIssuers(peer),
      closedDoorToken: (peer, token) => ports("DoorSource").doors.closedDoorToken(peer, token),
      closeDoorsOfUnlistedIssuers: peer =>
        ports("DoorSource").doors.closeDoorsOfUnlistedIssuers(peer),
      ownRosterDevices: () => ports("DoorSource").doors.ownRosterDevices(),
      replenishOwnDoors: () => ports("DoorSource").doors.replenishOwnDoors(),
      ownDoor: () => ports("DoorSource").doors.ownDoor(),
      markClosed: (peer, doorId, tx) => ports("DoorSource").doors.markClosed(peer, doorId, tx),
      awaitsHandover: peer => ports("DoorSource").doors.awaitsHandover(peer),
      requestDoorGone: peer => ports("DoorSource").doors.requestDoorGone(peer),
      statedDoorsFor: peer => ports("DoorSource").doors.statedDoorsFor(peer),
      handedDoorStands: (peer, doorId) => ports("DoorSource").doors.handedDoorStands(peer, doorId),
      markHandedSealed: (peer, doorId, how, tx) =>
        ports("DoorSource").doors.markHandedSealed(peer, doorId, how, tx),
    },
    // `opts` is forwarded: a group copy asks for the group lane and claims no prekey, and a binding that dropped it would pace a 256-member send at the DM's
    // 15 sockets a minute and spend one-time prekeys on copies that open no session.
    // MUTATION: `opts` dropped — the group lane and `claim: false` are never heard.
    targets: {
      devicesOf: (userId, door, opts) =>
        ports("DeliveryTargets").targets.devicesOf(userId, door, opts),
      targetOf: (userId, deviceId, door, opts) =>
        ports("DeliveryTargets").targets.targetOf(userId, deviceId, door, opts),
    },
    sealer: {
      sealDepositFor: (tx, body, target, self, firstContact, held) =>
        ports("DepositSealer").sealer.sealDepositFor(tx, body, target, self, firstContact, held),
      needsOneTimePrekey: (userId, deviceId, firstContact) =>
        ports("DepositSealer").sealer.needsOneTimePrekey(userId, deviceId, firstContact),
      holdsUnansweredSession: (userId, deviceId) =>
        ports("DepositSealer").sealer.holdsUnansweredSession(userId, deviceId),
      refusalOf: err => ports("DepositSealer").sealer.refusalOf(err),
      rosterProofFor: peer => ports("DepositSealer").sealer.rosterProofFor(peer),
    },
    vanished: { vanished: input => ports("PeerVanished").vanished.vanished(input) },
    opener: {
      open: (input, tx) => ports("DepositOpener").opener.open(input, tx),
      reverify: (input, tx) => ports("DepositOpener").opener.reverify(input, tx),
    },
    rosters: {
      isFresh: (userId, sender) => ports("SenderRosters").rosters.isFresh(userId, sender),
      refreshViaHeldDoor: userId => ports("SenderRosters").rosters.refreshViaHeldDoor(userId),
      issuedClosedDoor: (userId, deviceId) =>
        ports("SenderRosters").rosters.issuedClosedDoor(userId, deviceId),
      readReplyDoor: (token, how) => ports("SenderRosters").rosters.readReplyDoor(token, how),
      // MUTATION: not forwarded — every 0x06 deposit is a NotWiredError and the new device of a
      //   recovered contact is never judged.
      // MUTATION: `opts` dropped — every retry pass is budgeted as a page.
      acceptCarried: (userId, deviceId, proof, opts) => {
        const accept = ports("SenderRosters").rosters.acceptCarried;
        if (!accept) throw new NotWiredError("SenderRosters.acceptCarried");
        return accept(userId, deviceId, proof, opts);
      },
      holdsReadDoor: userId => {
        const holds = ports("SenderRosters").rosters.holdsReadDoor;
        if (!holds) throw new NotWiredError("SenderRosters.holdsReadDoor");
        return holds(userId);
      },
    },
  };
}
