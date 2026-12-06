/**
 * Orama namespace keys for tests: obviously fake, never issued by Orama.
 *
 * They have the one shape the operator scripts check
 * (`orama_<label>_<payload>_<checksum>`, alphanumeric parts: `ADMIN_KEY` in
 * scripts/deploy-guard-lib.cjs and scripts/gateway-read.cjs, `RUNTIME_KEY` in
 * scripts/infisical-lib.cjs, `KEY_VALUE` in scripts/namespace-keys-lib.cjs);
 * none of them verifies the checksum, so the parts here only spell "fake".
 */

/** A key of the given label (`sk` admin, `rk` runtime) whose payload carries `marker`. */
export function fakeOramaKey(label: "sk" | "rk", marker = "FAKE"): string {
  return `orama_${label}_${marker}0TEST0KEY0NEVER0ISSUED_FAKE0`;
}

/** An admin (service) key: `orama_sk_…`. */
export const FAKE_ADMIN_KEY = fakeOramaKey("sk", "ADMIN");

/** A runtime key: `orama_rk_…`. */
export const FAKE_RUNTIME_KEY = fakeOramaKey("rk", "RUNTIME");

/** A fragment every fake key holds, for "the value is never echoed" checks. */
export const FAKE_KEY_FRAGMENT = "NEVER0ISSUED";
