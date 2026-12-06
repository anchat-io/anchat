/**
 * CallKeepService — TS-resolution base (platform-split entry point).
 *
 * The real implementation lives in platform files:
 *   - CallKeepService.ios.ts     — iOS CallKit + VoIP PushKit (real native modules)
 *   - CallKeepService.android.ts — no-op stub (no iOS native imports)
 *
 * Metro resolves the platform file automatically at runtime (`.android`/`.ios`
 * win over this `.ts`), so this base is NEVER bundled. It exists only so
 * TypeScript — which does not resolve `.ios`/`.android` — gets the correct types
 * for `import … from "@/calling/native/CallKeepService"`. Shared contract +
 * types: CallKeepService.types.ts.
 *
 * Why the split: react-native-callkeep / react-native-voip-push-notification
 * construct a NativeEventEmitter at import over a native module that is absent on
 * Android, which THROWS under bridgeless RN. Keeping those imports out of the
 * Android bundle (via this platform split) is the fix.
 */
export { getCallKeepService, default } from "./CallKeepService.ios";
