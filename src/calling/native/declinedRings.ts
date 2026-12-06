/**
 * The rings this device declined on CallKit, by the CallKit UUID
 * each was shown under. Pure: no CallKit, no I/O.
 *
 * A VoIP push for a declined ring — the replay at boot, which runs after the
 * replayed End, or a duplicate delivery — must not ring again: CallKit ended
 * it. A 1:1 call's UUID is its id, which rings once. A group ring's UUID is its
 * own (callKitRing.ts): the declined ring's push derives the same
 * UUID and is swallowed, and a later invitation into the same group call
 * derives another and rings. Keyed by the group call's id, the second ring was
 * ended the moment its push arrived.
 */

export class DeclinedRings {
  /** CallKit UUIDs (lower case), oldest first. */
  private readonly uuids = new Set<string>();

  constructor(private readonly max: number) {}

  /** This device declined the ring shown under `callUUID`. */
  declined(callUUID: string): void {
    const id = callUUID.toLowerCase();
    this.uuids.delete(id);
    this.uuids.add(id);
    if (this.uuids.size > this.max) {
      const oldest = this.uuids.values().next().value;
      if (oldest !== undefined) this.uuids.delete(oldest);
    }
  }

  /** Whether a ring push reported under `callUUID` is a declined ring's: ended at once, never rung. */
  swallows(callUUID: string): boolean {
    return this.uuids.has(callUUID.toLowerCase());
  }
}
