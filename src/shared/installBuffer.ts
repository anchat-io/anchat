/**
 * Installs `globalThis.Buffer` — the ONE place it is installed.
 *
 * React Native has no Buffer, and libraries the app loads (the wallet SDK, the
 * Solana and EVM stacks) use Node's global one. It used to be installed by
 * `shared/polyfills.ts`, which only the router's root layout imports — so a
 * headless task (`index.js` → `headless/registerHeadlessTasks.ts`, started by the
 * native side with no screen) ran with no Buffer at all, and the first
 * `Buffer.from` in it (a session-key binding, an owed session's proof, a JWT
 * claim read) threw "Buffer doesn't exist". Imported FIRST by the crypto boot
 * (`data/crypto/core/boot.ts`), which is the first import of the app's entry
 * file, so every JS context the bundle starts — the app and each headless task —
 * has it before any library evaluates.
 *
 * The app's own source never leans on the global: every file that uses Buffer
 * imports it from "buffer" (`tests/specs/buffer-import.test.ts`), so a file is
 * correct whatever started the context it runs in.
 */

import { Buffer } from "buffer";

(globalThis as { Buffer?: typeof Buffer }).Buffer = Buffer;

export {};
