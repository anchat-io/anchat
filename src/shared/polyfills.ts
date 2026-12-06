/**
 * Polyfills for React Native environment
 * Adds missing Web/Node.js APIs
 */

import Constants from "expo-constants";

import { installCoreGlobalCrypto } from "@/data/crypto/core/globalCrypto";

// Whether this is Expo Go (no native modules at all; the app cannot run there)
export const isExpoGo = Constants.appOwnership === "expo";

// `global.Buffer` is installed by the boot, not here (`shared/installBuffer.ts`):
// this file runs only under the router's root layout, and a headless
// task never reaches it. The global `crypto` is the core's (`boot.ts` installs it
// first; installed again here, idempotent). There is no Expo Go path: without the
// core the app does not boot.
installCoreGlobalCrypto();

// No AbortSignal.timeout / AbortSignal.any here (Expo SDK 57 upgrade): Expo's
// runtime installs both before this file runs (expo/src/winter/AbortSignal.ts,
// with the standard TimeoutError / AbortError reasons), and nothing in the app or
// its SDKs calls either. React Native's fetch rejects an aborted request with an
// `AbortError` whatever the signal's reason, which is what authRpc,
// OramaPushDeviceRegistration, GroupLogRuntime and the refresh classification read.

export {};
