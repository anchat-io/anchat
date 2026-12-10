/**
 * The ends of one ring, device by device: each rung device's ring end (`r` phase end with
 * `call.cancel` or `call.taken`) is owed until its deposit was answered, sent by one end at a
 * time, and sealed once. The 1:1 ring (`CallSignaling.sealRingEnds`) and a group ring
 * (`CallSignaling.sendMeshRingEnds`) keep their ends here alike.
 *
 *   - owed: not sent yet, or its send failed;
 *   - ending: an end is sending it now: a concurrent end skips it, and it is owed again if the
 *     send fails;
 *   - ended: its deposit was answered, or the device can no longer be reached (off the roster,
 *     not behind the door read again, no session): said in the log, never sent again.
 *
 * A device's end is sealed once (its envelope, deposit id and `r` are kept): a later attempt sends
 * that same deposit, never a second seal.
 */

/** How long after a pass that left ends owed the one more pass is made. */
export const RING_END_RETRY_MS = 2_000;

/** One device's ring end as sealed: what every attempt sends. */
export interface SealedRingEnd {
  envelope: Uint8Array;
  depositId: string;
  r: Uint8Array;
}

/** What one device's end came to: its deposit answered, or the device out of reach. */
export type RingEndOutcome = "sent" | "gone";

export class RingEndLedger {
  private readonly ending = new Set<string>();
  private readonly ended = new Set<string>();
  private readonly sealed = new Map<string, SealedRingEnd>();

  isEnded(deviceId: string): boolean {
    return this.ended.has(deviceId);
  }

  /** The devices of `devices` whose end is owed now: neither on its way nor done. */
  owed(devices: readonly string[]): string[] {
    return devices.filter(d => !this.ending.has(d) && !this.ended.has(d));
  }

  allEnded(devices: readonly string[]): boolean {
    return devices.every(d => this.ended.has(d));
  }

  sealedFor(deviceId: string): SealedRingEnd | undefined {
    return this.sealed.get(deviceId);
  }

  keepSealed(deviceId: string, end: SealedRingEnd): void {
    this.sealed.set(deviceId, end);
  }

  begin(devices: readonly string[]): void {
    for (const d of devices) this.ending.add(d);
  }

  /** The end of `deviceId` is over: done (`ok`), or owed again. */
  settle(deviceId: string, ok: boolean): void {
    this.ending.delete(deviceId);
    if (ok) this.ended.add(deviceId);
  }
}

/**
 * Send the ends of `devices` still owed: one pass, then, if any are still owed, one more pass
 * after RING_END_RETRY_MS, then give up (said, with how many). Each device is caught on its own:
 * one that fails does not stop the others. Run inside the call's tracked end flight, so the
 * sessions the ends ride on are held until this settles.
 */
export async function endOwedRings<C>(input: {
  ledger: RingEndLedger;
  devices: readonly string[];
  /** What a pass needs once (the ring key, the door, the roster). */
  prepare: () => Promise<C>;
  /** One device's end: sealed once, sent through the door rule. */
  endOne: (prepared: C, deviceId: string) => Promise<RingEndOutcome>;
  /** A failure said: one device's, or the giving up (`owed`). */
  failed: (fields: Record<string, unknown>) => void;
  wait?: (ms: number) => Promise<void>;
}): Promise<void> {
  const { ledger, devices } = input;
  const wait = input.wait ?? (ms => new Promise<void>(r => setTimeout(r, ms)));
  const pass = async (): Promise<void> => {
    const owed = ledger.owed(devices);
    if (owed.length === 0) return;
    ledger.begin(owed);
    let prepared: C;
    try {
      prepared = await input.prepare();
    } catch (err) {
      for (const d of owed) ledger.settle(d, false);
      input.failed({ error: err instanceof Error ? err.name : "unknown" });
      return;
    }
    for (const d of owed) {
      try {
        await input.endOne(prepared, d);
        ledger.settle(d, true);
      } catch (err) {
        ledger.settle(d, false);
        input.failed({ error: err instanceof Error ? err.name : "unknown" });
      }
    }
  };
  await pass();
  if (ledger.owed(devices).length === 0) return;
  // MUTATION: no second pass — one lost answer leaves a phone ringing for its 30 s.
  await wait(RING_END_RETRY_MS);
  await pass();
  const left = ledger.owed(devices).length;
  if (left > 0) input.failed({ owed: left, gave_up: true });
}
