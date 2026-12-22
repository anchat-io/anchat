/**
 * A 1:1 call's frames over doors.
 *
 * The bytes of a frame are a call-domain envelope (`CallCrypto`, the sessions of one call, sealed
 * by `CallSignaling`, which holds them). This module carries one envelope to ONE device of the peer:
 * it wraps it in a deposit sealed to that device's delivery key (wire v2, kinds `CALL_HANDSHAKE`
 * 0x14 / `CALL_RATCHET` 0x12 / `CALL_CONFIRM` 0x13, `tell` NOTHING: the push is the ring's own
 * path), and sends it through the peer's contact door, in one of three ways:
 *
 *   STORED   `mailbox.deposit` — the ring (with `ring: {r, phase: "start"}`), its end (`call.cancel`,
 *            `call.taken`, `ring: {r, phase: "end"}`), a decline, and the answer.
 *   RELAYED  `mailbox.relay` — every other frame (ICE, renegotiation, media, end), never stored,
 *            dropped by the server when no device of the peer listens. Size class 1 only (review
 *            item 12): a frame that does not fit one class is STORED instead, by name
 *            (`call.frame_stored_oversize`), never cut.
 *   BOTH     the answer: stored, so a caller whose socket dropped still reads it,
 *            and relayed, so a connected one reads it at once. The SAME blob both ways: the
 *            receiver opens it once (`CallInbox` drops a blob it already took, by digest).
 *
 * The ring `r` rides beside the stored ring: the push handler opens it with the ring key the callee
 * handed the caller (`peer_ring_key`), and the phone names the caller before any JavaScript runs.
 * A call to a person who handed us no ring key is `RING_KEY_MISSING`; one with no open door is
 * `AWAITING_DOOR`: both refused here, before anything is sent ("Can't call right now").
 *
 * TURN is not touched here (`turn.credentials`, account plane). Logs carry counts and
 * outcomes only, never a door, a mailbox, a call or a person.
 */

import { randomBytes } from "@/data/crypto/core";
import { toBase64, toHex } from "@/data/crypto/utils/encoding";
import { DEPOSIT_TELL, sealDeposit } from "@/data/crypto/v2/deposit";
import { DEPOSIT_CLASS_BYTES } from "@/data/crypto/v2/wireSizes.gen";
import { callDepositKind, RELAY_MAX_BYTES } from "./callWire";
import { sendCallFrame } from "./callDoorSend";
import {
  openRing,
  ringToWire,
  sealRing,
  type OpenedRing,
  type RingAead,
  type RingFields,
  type RingPhase,
} from "@/data/crypto/v2/ringSeal";
import type { RingKeyEntry } from "@/data/crypto/v2/ringKey";
import type {
  DeliveryTargets,
  DepositTarget,
  DoorCaller,
  DoorSource,
  HeldDoor,
} from "@/infrastructure/delivery/interfaces";
import { logger } from "@/infrastructure/logger";

export { callDepositKind, isCallDepositKind, RELAY_MAX_BYTES } from "./callWire";

/** The peer handed this account no ring key (not an active contact, or never handed one). */
export class RingKeyMissingError extends Error {
  readonly code = "RING_KEY_MISSING";
  constructor() {
    super("RING_KEY_MISSING: the person handed this account no ring key");
    this.name = "RingKeyMissingError";
  }
}

/** No open door into the peer's mailboxes: a call waits for nothing, it is not placed. */
export class CallAwaitingDoorError extends Error {
  readonly code = "AWAITING_DOOR";
  constructor() {
    super("AWAITING_DOOR: no open door into the person's mailboxes");
    this.name = "CallAwaitingDoorError";
  }
}

/** None of the peer's devices could be rung (no mailbox, no keys, every seal refused). */
export class NoDeviceRungError extends Error {
  readonly code = "NO_DEVICE_RUNG";
  constructor(readonly devices: number) {
    super(`no device of the person could be rung (${devices} listed)`);
    this.name = "NoDeviceRungError";
  }
}

/** One of the peer's devices as a call reaches it: its deposit target, read through the door. */
export interface CallDevice {
  deviceId: string;
  target: DepositTarget;
}

/** The peer's door and the devices a call reaches through it, read once per call. */
export interface CallLink {
  userId: string;
  door: HeldDoor;
  devices: CallDevice[];
}

/** How one envelope goes. */
export type CallRoute =
  | { kind: "stored"; ring?: { r: Uint8Array; phase: RingPhase }; depositId?: string }
  | { kind: "relayed" }
  /** Stored and relayed. `storedBeside`: the relay is waited for, the stored copy is not. */
  | { kind: "both"; storedBeside?: boolean };

export interface CallOverDoorsDeps {
  selfUserId: string;
  selfDeviceId(): Promise<string>;
  doors: Pick<DoorSource, "openDoorFor" | "ownDoor"> & {
    /** Record `doorId` of `peerUserId` closed (the keeper's one rule for a DOOR_CLOSED answer). */
    markClosedNow(peerUserId: string, doorId: string): Promise<void>;
  };
  targets: Pick<DeliveryTargets, "devicesOf" | "targetOf">;
  pool: Pick<DoorCaller, "call">;
  /** The ring key `peerUserId` handed us (`peerRingKey`), or null. */
  peerRingKey(peerUserId: string): Promise<{ key: string; generation: number } | null>;
  /**
   * Every key this account opens rings with (`ringKeyDirectoryEntries`): the active contacts'
   * keys, the previous generation's for 7 days, and the own key (generation 0).
   */
  ringKeys(): Promise<RingKeyEntry[]>;
  /** The own ring key `K_ring(self→self, 0)`, standard base64 (the ring ends between own devices). */
  ownRingKey(): Promise<string>;
  /** This device's own mailbox, or null before it registered one. */
  ownMailboxId(): Promise<string | null>;
  aead: RingAead;
}

const hex16 = (): string => toHex(randomBytes(16));

export class CallOverDoors {
  constructor(private readonly deps: CallOverDoorsDeps) {}

  get selfUserId(): string {
    return this.deps.selfUserId;
  }

  /** The peer's ring key, or `RingKeyMissingError`: checked before anything else of a call. */
  async requireRingKey(peerUserId: string): Promise<string> {
    const held = await this.deps.peerRingKey(peerUserId);
    if (!held) throw new RingKeyMissingError();
    return held.key;
  }

  /**
   * The peer's door and devices: `door.keys` through the door, each device's delivery keys and
   * mailbox. A device with no mailbox is not reached (it was never published): said by count.
   * `own`: this account's own other devices, through an own door.
   */
  async openLink(userId: string, opts: { own?: boolean } = {}): Promise<CallLink> {
    const door = opts.own
      ? await this.deps.doors.ownDoor()
      : await this.deps.doors.openDoorFor(userId);
    // A stranger's door (an intro or a QR door) never carries a call: only a contact rings.
    if (!door || door.handshake !== null) throw new CallAwaitingDoorError();
    const self = await this.deps.selfDeviceId();
    // The person is placing or answering the call.
    const listed = await this.deps.targets.devicesOf(userId, door, { cls: "interactive" });
    const devices: CallDevice[] = [];
    let unreached = 0;
    for (const d of listed) {
      if (opts.own && d.deviceId === self) continue;
      if (!("mailboxId" in d)) {
        unreached++;
        continue;
      }
      // No prekey is claimed here: the call's handshake claims its own (`callPrekeyBundle`).
      const target = await this.deps.targets.targetOf(userId, d.deviceId, door, {
        claim: false,
        cls: "interactive",
      });
      if (!("mailboxId" in target)) {
        unreached++;
        continue;
      }
      devices.push({ deviceId: d.deviceId, target });
    }
    if (unreached > 0) logger.info("call.doors.devices_unreached", { unreached, own: !!opts.own });
    return { userId, door, devices };
  }

  /**
   * The server answered DOOR_CLOSED through `link`'s door: recorded closed, as a deposit's
   * answer is, so the next read of the person's door hands out another one, or none.
   */
  async doorClosed(link: CallLink): Promise<void> {
    await this.deps.doors.markClosedNow(link.userId, link.door.doorId);
  }

  /** `r` for one device: the ring's fields sealed under `key` and bound to that device's mailbox. */
  async sealRingFor(
    device: CallDevice,
    key: string,
    fields: Omit<RingFields, "ringDepositId">,
    ringDepositId: string,
  ): Promise<Uint8Array> {
    return sealRing({
      aead: this.deps.aead,
      key,
      mailboxId: device.target.mailboxId,
      fields: { ...fields, ringDepositId },
    });
  }

  /** The own ring key (standard base64): a ring's end to this account's own other devices. */
  ownRingKey(): Promise<string> {
    return this.deps.ownRingKey();
  }

  /** A fresh 32-hex deposit id: the ring's `r` names the deposit it rides with. */
  newDepositId(): string {
    return hex16();
  }

  /**
   * Carry `envelope` (a call-domain envelope for `device`) to it. Resolves when the server
   * answered; a refusal rejects as the door socket's `RpcError` (`RING_NEEDS_CONTACT`,
   * `CALL_DECLINED_BY_RECIPIENT`, `RATE_LIMITED`, `DOOR_CLOSED` …).
   */
  async send(
    link: CallLink,
    device: CallDevice,
    envelope: Uint8Array,
    route: CallRoute,
  ): Promise<void> {
    const t = device.target;
    const blob = sealDeposit({
      suite: t.credentialSuite,
      mailboxId: t.mailboxId,
      recipient: {
        x25519Pub: t.deliveryX25519Pub,
        mlkemPub: t.deliveryMlkemPub,
        deliveryKeysHash: t.deliveryKeysHash,
      },
      kind: callDepositKind(envelope),
      senderUserId: this.deps.selfUserId,
      senderDeviceId: await this.deps.selfDeviceId(),
      body: envelope,
      tell: DEPOSIT_TELL.NOTHING,
    });
    const wire = toBase64(blob);
    let kind = route.kind;
    if (kind === "relayed" && blob.length > RELAY_MAX_BYTES) {
      // One relay class at most: a larger frame (a renegotiation's SDP) is
      // stored, never cut and never refused for its size.
      logger.info("call.frame_stored_oversize", { classes: blob.length / DEPOSIT_CLASS_BYTES });
      kind = "stored";
    }
    const relays = (kind === "relayed" || kind === "both") && blob.length <= RELAY_MAX_BYTES;
    if (kind === "stored" || kind === "both") {
      const ring = route.kind === "stored" ? route.ring : undefined;
      const depositId = (route.kind === "stored" && route.depositId) || hex16();
      const storing = sendCallFrame(this.deps.pool, link.door, "mailbox.deposit", {
        mailbox_id: t.mailboxId,
        deposit_id: depositId,
        blob: wire,
        urgent: false,
        ...(ring ? { ring: { r: ringToWire(ring.r), phase: ring.phase } } : {}),
      });
      if (route.kind === "both" && route.storedBeside && relays) {
        // Beside the relay, which is what is waited for: the same blob, kept for a socket that
        // blinked. A failure is said; the relay stands.
        storing.catch((err: unknown) =>
          logger.warn("call.frame_stored_copy_failed", {
            error: err instanceof Error ? err.name : "unknown",
          }),
        );
      } else {
        await storing;
      }
    }
    if (relays) {
      await sendCallFrame(this.deps.pool, link.door, "mailbox.relay", {
        mailbox_id: t.mailboxId,
        relay_id: hex16(),
        blob: wire,
      });
    }
  }

  /**
   * Open a ring's seal with this account's ring keys, bound to this device's mailbox: what an
   * iPhone's `ring.end` push (content-available, opened in JS) names. Null when no key opens it.
   */
  async openRingSeal(r: Uint8Array): Promise<OpenedRing | null> {
    const mailboxId = await this.deps.ownMailboxId();
    if (!mailboxId) return null;
    return openRing({ aead: this.deps.aead, keys: await this.deps.ringKeys(), mailboxId, r });
  }
}
