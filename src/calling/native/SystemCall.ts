/**
 * SystemCall — TS-resolution base (platform-split entry point), as CallKeepService.ts is.
 *
 * The real implementations live in SystemCall.android.ts (the call told to Android's call
 * stack) and SystemCall.ios.ts (nothing: CallKit owns the call). Metro resolves the platform
 * file at runtime, so this base is never bundled; TypeScript and Jest read it, and it re-exports
 * the iOS no-op. Shared contract: SystemCall.types.ts.
 */
export { getSystemCall } from "./SystemCall.ios";
export type {
  SystemCall,
  SystemCallEvent,
  SystemCallKind,
  SystemRoute,
  SystemTelling,
  SystemWord,
} from "./SystemCall.types";
