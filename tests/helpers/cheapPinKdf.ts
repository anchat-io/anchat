/**
 * The native crypto core with a cheap, deterministic stand-in for Argon2id, for
 * the specs that test the App Lock's ATTEMPT logic (the lockout, its countdown,
 * the step-up, duress, destruct, the teardown) and not the KDF.
 *
 * The PIN check derives `k = Argon2id(PIN, salt, 64 MiB, 3 passes)` on every
 * entry, and a duress PIN doubles it. Those specs make dozens of entries each, so
 * in a parallel suite they took seconds of CPU and memory bandwidth per file,
 * timed out (5 s) under load and starved unrelated suites. What they hold does
 * not depend on the KDF's cost: only that a PIN and a salt give the same key
 * every time and different PINs or salts give different keys. The stand-in keeps
 * exactly that — HMAC-SHA256 keyed by the salt and the parameters, over the PIN —
 * and everything else in the core (and the hardware binding after it) is real.
 *
 * The real Argon2id and the real hardware path stay covered where they are the
 * subject: `pin-hardware-binding.test.ts` and the vectors
 * (`crypto-core-vectors`, `crypto-core-pin.json`).
 *
 * Use, at the top of a spec file (hoisted; it applies to every module registry
 * of that file, isolateModules included):
 *
 *   jest.mock("@/data/crypto/core", () => require("../helpers/cheapPinKdf").coreWithCheapArgon2());
 */
import { createHmac } from "crypto";

import type { Argon2idParams } from "@/data/crypto/core";

/** HMAC-SHA256(salt ‖ m ‖ t ‖ p ‖ version ‖ length, password), cut to the tag length. */
export async function cheapArgon2id(
  password: Uint8Array,
  salt: Uint8Array,
  params: Argon2idParams,
): Promise<Uint8Array> {
  const key = Buffer.concat([
    Buffer.from(salt),
    Buffer.from(
      `${params.memoryKib}/${params.passes}/${params.lanes}/${params.version}/${params.tagLength}`,
    ),
  ]);
  const out = createHmac("sha256", key).update(Buffer.from(password)).digest();
  return new Uint8Array(out.subarray(0, params.tagLength));
}

/** The real core, its `argon2id` replaced by `cheapArgon2id`. */
export function coreWithCheapArgon2(): Record<string, unknown> {
  const actual = jest.requireActual("@/data/crypto/core") as Record<string, unknown>;
  return { __esModule: true, ...actual, argon2id: cheapArgon2id };
}
