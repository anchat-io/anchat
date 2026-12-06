/**
 * Fixtures for the signed-prekey lifecycle.
 */
import { PRODUCTION_SPK_POLICY } from "@/data/crypto/v2/signedPrekeyPolicy";
import type { SignedPrekeyJudgement } from "@/data/repositories/DevicePrekeySecretRepository";

/** The server's "now" in these specs, unless one builds its own judgement. */
export const SERVER_NOW = "2026-10-30T12:00:00.000Z";

/** A repository judgement with a fixed server clock and the production grace. */
export const JUDGEMENT: SignedPrekeyJudgement = {
  serverNowMs: () => Date.parse(SERVER_NOW),
  graceMs: PRODUCTION_SPK_POLICY.graceMs,
};

/** A judgement whose server clock the test moves. */
export function movableJudgement(startIso = SERVER_NOW, graceMs = PRODUCTION_SPK_POLICY.graceMs) {
  let now = Date.parse(startIso);
  return {
    judgement: { serverNowMs: () => now, graceMs } satisfies SignedPrekeyJudgement,
    setNow: (iso: string) => {
      now = Date.parse(iso);
    },
    advance: (ms: number) => {
      now += ms;
    },
  };
}
