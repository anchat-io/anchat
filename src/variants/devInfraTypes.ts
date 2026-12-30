/**
 * The development app's infrastructure hooks, as the composition root reaches them
 * (`src/variants/devInfra.ts`). The production app's are `null`s, so none of their code is in
 * its bundle (`scripts/metro-variants.cjs`).
 */
import type { DoorKeyPool } from "@/infrastructure/delivery/deliveryPorts";
import type { DoorPool, DoorSource } from "@/infrastructure/delivery/interfaces";

/** What one claim-only read of a contact's door told; nothing it served is kept. */
export type DoorClaimOnly =
  /** The server spent one one-time prekey of the pool on the named device. */
  | { kind: "claimed" }
  /** The server had no one-time prekey of the pool left to spend (`opk_exhausted`). */
  | { kind: "exhausted" }
  /** The device serves no bundle (`not_published`: no_credential, lapsed, …). */
  | { kind: "not-published"; detail: string }
  /** No door this device may read the contact's keys through (`readableDoorFor`). */
  | { kind: "no-open-door" };

/** ONE one-time prekey of `pool` claimed from a contact's device through its door. */
export type PrekeyClaimOnly = (
  peerUserId: string,
  deviceId: string,
  pool: DoorKeyPool,
) => Promise<DoorClaimOnly>;

/** What the claim-only read is built from: the door pool and the door source. */
export interface PrekeyClaimOnlyDeps {
  caller: Pick<DoorPool, "call">;
  doors: Pick<DoorSource, "openDoorFor">;
}

export interface DevInfra {
  /** A string the bundle check finds: which variant's hooks the bundle holds. */
  sentinel: string;
  /** The prekey drain's one server read (a development app tool). */
  prekeyClaimOnly: ((deps: PrekeyClaimOnlyDeps) => PrekeyClaimOnly) | null;
}
