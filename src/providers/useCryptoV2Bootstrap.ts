/**
 * useCryptoV2Bootstrap — brings this device into protocol.
 *
 * WHY IT IS ITS OWN HOOK
 *
 * It used to hang off the end of `syncEncryptionToNetwork`, on the reasoning
 * that it needed the local-first infra and should not delay anything the user
 * was waiting on. Both halves of that were true; the placement was still wrong.
 *
 * That function bails early whenever the active user changes mid-flight —
 * `⏭️ Network sync canceled … userId changed mid-flight` — and every bail is a
 * `return` that skips everything after it, including the bootstrap. Restoring a
 * recovery phrase while another account is active does exactly that. The device
 * authenticated, worked normally, and never provisioned a v2 identity: no
 * credential, no prekeys, absent from its own account's roster, invisible to
 * every peer. Nothing surfaced it, because nothing had failed — the code simply
 * had not run. Observed on a second iPhone restored from @test2's phrase, which
 * registered for push and synced messages while never appearing on the roster.
 *
 * Provisioning is a security step. It must not be conditional on an unrelated
 * sync finishing. Its real dependencies are an authenticated user, a rootId,
 * and infra that is ready — which is exactly what this slot in AuthProvider
 * already gives every other hook mounted beside it.
 *
 * IT RETRIES UNTIL IT LANDS. The dedupe key is the user, but a run that throws
 * releases it: a bootstrap that failed because infra was half-up would
 * otherwise never be attempted again for that account on that launch, which is
 * how the original bug felt to the user — permanent, and silent.
 */

import { useEffect, useRef } from "react";

import { authStore } from "@/state/stores/authStore";
import { logger } from "@/infrastructure/logger";

interface UseCryptoV2BootstrapOptions {
  userId: string | undefined;
  /**
   * The account is live (`useLocalFirstBootstrap().live`): it finished signup
   * on this device, so the seed is saved. During onboarding (`pending_encryption`)
   * the seed does not exist yet; starting then found none and never ran again
   * that session, leaving a freshly signed-up device off its own roster.
   */
  ready: boolean;
}

export function useCryptoV2Bootstrap({ userId, ready }: UseCryptoV2BootstrapOptions): void {
  const doneForRef = useRef<string | null>(null);

  useEffect(() => {
    if (!ready || !userId) return;
    if (doneForRef.current === userId) return;

    const rootId = authStore.getState().rootId;
    if (!rootId) return; // the seed is scoped by rootId; without it there is nothing to derive

    doneForRef.current = userId;
    void (async () => {
      try {
        // Imported lazily so the v2 crypto module is not pulled into the
        // startup bundle of builds that will return from it immediately.
        const { bootstrapDeviceIdentityV2 } =
          await import("@/data/crypto/v2/bootstrapDeviceIdentity");
        await bootstrapDeviceIdentityV2(userId, rootId);
      } catch (err) {
        // Released, so a later render tries again. `bootstrapDeviceIdentityV2`
        // catches its own failures and reports them; reaching here means the
        // import or the infra lookup failed, which is transient by nature.
        doneForRef.current = null;
        logger.warn("cryptoV2.bootstrap_not_started", {
          userId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    })();
  }, [userId, ready]);

  // THIS DEVICE JUST BECAME A DEVICE OF ITS ACCOUNT — its genesis
  // landed, or an approval or a recovery listed it. What a member does at
  // launch (prekeys, its label, the expiry refresher) is owed now, not at the
  // next launch: until its prekeys are published nobody can start a session
  // with it.
  useEffect(() => {
    if (!ready || !userId) return;
    const rootId = authStore.getState().rootId;
    if (!rootId) return;
    let off: (() => void) | null = null;
    let cancelled = false;
    void (async () => {
      const { tryGetLocalFirstInfra } = await import("@/infrastructure/CompositionRoot");
      const infra = tryGetLocalFirstInfra();
      if (cancelled || !infra) return;
      off = infra.emitter.on("own_device_registered", () => {
        void (async () => {
          const { bootstrapDeviceIdentityV2 } =
            await import("@/data/crypto/v2/bootstrapDeviceIdentity");
          await bootstrapDeviceIdentityV2(userId, rootId);
        })().catch(err =>
          logger.warn("cryptoV2.bootstrap_after_admission_failed", {
            userId,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      });
    })();
    return () => {
      cancelled = true;
      off?.();
    };
  }, [userId, ready]);

  // A roster change announced while the app is running is reviewed by the
  // sync layer, not here: `roster.changed` for this account goes through
  // `SenderTrustRefresher` like any account's, which also reopens the messages
  // our own new device sent before this one could judge it.
}
