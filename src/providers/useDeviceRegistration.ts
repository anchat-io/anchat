/**
 * useDeviceRegistration — registers this device's IDENTITY with the gateway
 * after auth.
 *
 * Fires a single `device.register` RPC after the local-first infra is ready.
 * The gateway upserts a row in `user_devices` keyed by (user_id, platform).
 * This row is identity-only (no push token) — it names the device among the
 * account's own.
 *
 * Push DELIVERY is a SEPARATE concern: every wake reaches the phone through the
 * topics its mailbox rows name, registered with a capability (`PushTopicKeeper`,
 * `useOramaPushRegistration`). No Expo push token is involved anywhere.
 */

import { useEffect, useRef } from "react";
import { Platform } from "react-native";
import * as Device from "expo-device";
import { generateUUID } from "@/shared/uuid";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";

const DEVICE_ID_STORAGE_KEY = "@anchat/device_id";

interface UseDeviceRegistrationOptions {
  userId: string | undefined;
  ready: boolean; // infra ready
}

export function useDeviceRegistration({ userId, ready }: UseDeviceRegistrationOptions): void {
  const registeredKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (!userId || !ready) return;
    const key = `${userId}:${Platform.OS}`;
    let cancelled = false;

    const doRegister = async () => {
      // registeredKeyRef is set only on SUCCESS, so after a failed attempt
      // (e.g. the device.register timeout during a gateway blip) this re-runs
      // and retries; after success it no-ops.
      if (cancelled || registeredKeyRef.current === key) return;
      try {
        const infra = getLocalFirstInfra();

        // Stable per-install device id. Persist in the phone store so we send the
        // SAME id on subsequent launches → server upserts instead of duplicating.
        let deviceId: string | null = null;
        try {
          const phoneStorage = (await import("@/infrastructure/phoneStore/phoneStorage")).default;
          deviceId = await phoneStorage.getItem(DEVICE_ID_STORAGE_KEY);
          if (!deviceId) {
            deviceId = generateUUID();
            await phoneStorage.setItem(DEVICE_ID_STORAGE_KEY, deviceId);
          }
        } catch {
          deviceId = generateUUID();
        }

        const platform = Platform.OS; // 'ios' | 'android' | 'web'
        const fingerprint = Device.modelName ? `${Device.brand}-${Device.modelName}` : "unknown";
        const deviceInfo = JSON.stringify({
          os_version: Device.osVersion,
          model: Device.modelName,
          brand: Device.brand,
        });

        // Identity-only registration. Push DELIVERY is the push topics the
        // device registers with a topic capability and names on its mailbox
        // row. This user_devices row names the device among the
        // account's own and carries no push token: the server refuses one
        // (push_token_retired) and keeps no column for it (migration 0314).
        await infra.rpc.invoke(
          "device.register",
          {
            device_id: deviceId,
            user_id: userId,
            platform,
            fingerprint,
            device_info: deviceInfo,
            registered_at: new Date().toISOString(),
          },
          { idempotencyKey: deviceId },
        );

        registeredKeyRef.current = key;
      } catch (err) {
        console.warn("[useDeviceRegistration] failed (non-fatal)", err);
      }
    };

    void doRegister();

    // Self-heal: if device.register failed during a gateway/auth blip, retry the
    // moment a fresh JWT lands (refresh_succeeded) — registeredKeyRef wasn't set,
    // so doRegister retries; once it succeeds this no-ops. Same recovery signal
    // as the push-device registration.
    let jwtUnsub: (() => void) | null = null;
    void (async () => {
      try {
        const { getJwtSessionManager } = await import("@/infrastructure/auth");
        if (cancelled) return;
        const mgr = getJwtSessionManager();
        const onRefreshed = () => void doRegister();
        mgr.on("refresh_succeeded", onRefreshed);
        jwtUnsub = () => mgr.off("refresh_succeeded", onRefreshed);
      } catch {
        // auth module unavailable — will still register on the next mount/auth change
      }
    })();

    return () => {
      cancelled = true;
      if (jwtUnsub) jwtUnsub();
    };
  }, [userId, ready]);
}
