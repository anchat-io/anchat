/**
 * The ONE import site of the build's push transport.
 *
 * `@channel/push` is not a package: Metro resolves it to
 * `src/channels/<ANCHAT_CHANNEL>/push.ts` for the build being bundled
 * (`scripts/metro-channels.cjs`), and blocks the other channels' directories, so
 * the APK's bundle holds no FCM code and no build holds two transports.
 * TypeScript knows it only by its declaration (`channelModule.d.ts`); the specs
 * run as the APK (`tests/jest.config.cjs`), like the build constants they stub.
 * Each implementation is held to `PushChannel` by `satisfies` in its own file.
 * Everything else in the app imports `@/channels/push`, never a channel
 * directory (`tests/specs/push-channel-seam.test.ts`, eslint
 * `no-restricted-imports`).
 */
// eslint-disable-next-line @typescript-eslint/triple-slash-reference -- the declaration of the Metro-resolved name must reach every type check that loads this file, the tests' included (their tsconfig takes no .d.ts from src/)
/// <reference path="./channelModule.d.ts" />
import { pushChannel as resolved } from "@channel/push";
import type { PushChannel } from "./pushTypes";

export const pushChannel: PushChannel = resolved;
export type { PushChannel, PushProvider, PushRegistration } from "./pushTypes";
