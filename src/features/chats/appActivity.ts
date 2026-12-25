/**
 * Whether the app is in front, for the reads a chat infers from being on screen: the same
 * source App Lock decides by (`lockAppStateSource`). On Android that is the native visibility
 * stream, not React Native's AppState, which drops events when the react instance re-attaches
 * (after a picker): a dropped `active` would withhold every read of the open chat until the
 * next leave and return. Visible in split screen counts as in front; a call's picture in
 * picture as away. On iOS it is AppState, where only `active` is in front.
 */
import {
  currentLockAppState,
  subscribeLockAppState,
} from "@/features/auth/appLock/lockAppStateSource";
import type { AppActivity } from "./onScreenRead";

export const appActivity: AppActivity = {
  isActive: () => currentLockAppState() === "active",
  subscribe: listener => subscribeLockAppState(next => listener(next === "active")),
};
