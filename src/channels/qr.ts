/**
 * The ONE import site of the build's QR scanner.
 *
 * `@channel/qr` is not a package: Metro resolves it to
 * `src/channels/<ANCHAT_CHANNEL>/qr.tsx` for the build being bundled
 * (`scripts/metro-channels.cjs`), and blocks the other channels' directories, so
 * the APK's bundle holds no expo-camera (whose scanner is Google's ML Kit) and
 * the store builds hold no ZXing view. TypeScript knows it only by its
 * declaration (`channelModule.d.ts`); the specs run as the APK
 * (`tests/jest.config.cjs`). Each implementation is held to `QrChannel` by
 * `satisfies` in its own file. Everything else imports `@/channels/qr`, never a
 * channel directory (`tests/specs/qr-channel-seam.test.ts`).
 */
// eslint-disable-next-line @typescript-eslint/triple-slash-reference -- the declaration of the Metro-resolved name must reach every type check that loads this file, the tests' included (their tsconfig takes no .d.ts from src/)
/// <reference path="./channelModule.d.ts" />
import { qrChannel as resolved } from "@channel/qr";
import type { QrChannel } from "./qrTypes";

export const qrChannel: QrChannel = resolved;
export type { QrChannel, QrViewProps } from "./qrTypes";
