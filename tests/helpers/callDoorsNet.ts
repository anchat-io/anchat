/**
 * A door network for call specs that run REAL CallSignaling instances on the real
 * v2 call crypto (`callDeviceCrypto.ts`): every device's signaling by device id, a
 * transport that records each envelope it carried (and how), and hands it to the
 * device it was sealed for. A carried envelope can be delivered again as it was
 * (`deliverAgain`): a replay, byte for byte.
 */
import type { CallSignaling, CallSignalingInfra } from "@/calling/managers/CallSignaling";
import type { CallDevice, CallLink, CallRoute } from "@/calling/delivery/CallOverDoors";
import { envelopeKind, ENVELOPE_HANDSHAKE } from "@/data/crypto/v2/directEnvelope";
import type { RingFields } from "@/data/crypto/v2/ringSeal";

/** One envelope as the door transport carried it. */
export interface Carried {
  from: string;
  fromUser: string;
  to: string;
  route: CallRoute;
  handshake: boolean;
  envelope: Uint8Array;
}

export class CallDoorsNet {
  readonly carried: Carried[] = [];
  readonly sinks = new Map<string, { userId: string; sig: CallSignaling }>();
  readonly devicesOf = new Map<string, string[]>();

  /** The infra a device's CallSignaling runs on: its crypto, and this network as its doors. */
  infraFor(
    self: { userId: string; deviceId: string },
    callCrypto: CallSignalingInfra["callCrypto"],
  ): CallSignalingInfra {
    return {
      callCrypto,
      callDoors: this.as(self),
      callInbox: { attach: () => () => undefined },
      db: {},
      blockRepo: { isUserBlocked: async () => false, isCallBlocked: async () => false },
    } as unknown as CallSignalingInfra;
  }

  /** `c` handed to its device once more, as it was carried. */
  deliverAgain(c: Carried): Promise<void> {
    const sink = this.sinks.get(c.to);
    if (!sink) throw new Error(`no device ${c.to} on the network`);
    return sink.sig.receive({
      senderUserId: c.fromUser,
      senderDeviceId: c.from,
      envelope: c.envelope,
      handshake: c.handshake,
      via: c.route.kind === "stored" ? "stored" : "relayed",
    });
  }

  private as(self: { userId: string; deviceId: string }) {
    return {
      requireRingKey: async () => "A".repeat(43) + "=",
      openLink: async (userId: string, opts: { own?: boolean } = {}): Promise<CallLink> => ({
        userId,
        door: { doorId: "d".repeat(32), token: "t", expiresMin: 1, handshake: null },
        devices: (this.devicesOf.get(userId) ?? [])
          .filter(d => !(opts.own && d === self.deviceId))
          .map(deviceId => ({
            deviceId,
            target: { mailboxId: `m-${deviceId}` } as CallDevice["target"],
          })),
      }),
      newDepositId: () => Math.random().toString(16).slice(2).padEnd(32, "0").slice(0, 32),
      sealRingFor: async (
        device: CallDevice,
        _key: string,
        fields: Omit<RingFields, "ringDepositId">,
        ringDepositId: string,
      ) => {
        const r = new Uint8Array(797);
        r.set(new TextEncoder().encode(`${device.deviceId}|${fields.phase}|${ringDepositId}`), 13);
        return r;
      },
      ownRingKey: async () => "B".repeat(43) + "=",
      send: async (_link: CallLink, device: CallDevice, envelope: Uint8Array, route: CallRoute) => {
        const c: Carried = {
          from: self.deviceId,
          fromUser: self.userId,
          to: device.deviceId,
          route,
          handshake: envelopeKind(envelope) === ENVELOPE_HANDSHAKE,
          envelope,
        };
        this.carried.push(c);
        if (!this.sinks.has(device.deviceId)) return;
        setTimeout(() => void this.deliverAgain(c), 0);
      },
    };
  }
}

export async function until(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 400 && !check(); i++) await new Promise(r => setTimeout(r, 5));
  if (!check()) throw new Error(`timed out waiting for ${what}`);
}
