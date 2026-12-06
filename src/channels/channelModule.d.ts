/**
 * `@channel/payments`: the build's own channel module, which Metro resolves to
 * `src/channels/<ANCHAT_CHANNEL>/index.ts` (scripts/metro-channels.cjs). TypeScript sees only this declaration, so no type
 * check ever reads one channel through another; each implementation is held to
 * `PaymentChannel` by its own `satisfies`.
 */
declare module "@channel/payments" {
  export const paymentChannel: import("./types").PaymentChannel;
}

/**
 * `@channel/push`: the build's own push transport, which Metro resolves to
 * `src/channels/<ANCHAT_CHANNEL>/push.ts`. Declared, never read through another
 * channel's file, for the same reason as the payments.
 */
declare module "@channel/push" {
  export const pushChannel: import("./pushTypes").PushChannel;
}

/**
 * `@channel/qr`: the build's own QR scanner, which Metro resolves to
 * `src/channels/<ANCHAT_CHANNEL>/qr.tsx`: expo-camera's for the store builds, the
 * APK's ZXing view (no Google code) for `direct`.
 */
declare module "@channel/qr" {
  export const qrChannel: import("./qrTypes").QrChannel;
}
