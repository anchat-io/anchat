/**
 * A code on screen for another phone's camera: the screen kept on, and at full brightness where
 * the caller hands a way to raise it, while the person is with it. A screen that dims or sleeps while two people line up
 * their phones is the commonest way a scan fails; an older screen at low brightness flickers in
 * bands a camera sees across the code.
 *
 * BOUNDED. Only while the code is on screen, the app in front, and the person touched the screen
 * within `CODE_LIGHT_IDLE_MS`: a phone left on the table goes dark as it always did, and the code
 * on it runs out by itself within its ten minutes. A touch, or the app coming back to the front, starts
 * the time again. Leaving the screen, the app going inactive or to the background, or the time
 * running out each hand the screen back as the person set it.
 *
 * The screen is held on by `expo-keep-awake`; the brightness, when given, is the caller's
 * (`screenLight.ts`).
 */
import { useEffect, useMemo } from "react";
import { AppState } from "react-native";
import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake";

import { logger } from "@/infrastructure/logger";

/** How long the screen is held on and bright after the person's last touch. */
export const CODE_LIGHT_IDLE_MS = 2 * 60 * 1000;

/** What the bound acts through: the screen held on, the brightness raised (if any), and a clock. */
export interface CodeLightPorts {
  hold(on: boolean): void;
  bright?(on: boolean): void;
  setTimer(fire: () => void, ms: number): unknown;
  clearTimer(timer: unknown): void;
}

/**
 * The bound itself, apart from React: told when the code is on screen, when the person touches
 * it, and when the app leaves or comes back to the front; it holds the screen exactly while all
 * three allow and the time since the last touch has not run out.
 */
export class CodeLight {
  private showing = false;
  private foreground = true;
  private idle = false;
  private applied = false;
  private timer: unknown = null;

  constructor(private readonly ports: CodeLightPorts) {}

  /** The code is on screen, or no longer is (left, used, expired, failed, another tab). */
  show(on: boolean): void {
    if (on === this.showing) return;
    this.showing = on;
    if (on) this.restart();
    else this.stopTimer();
    this.apply();
  }

  /** The person touched the screen: the time starts again. */
  touch(): void {
    if (!this.showing) return;
    this.restart();
    this.apply();
  }

  /** The app came to the front (the time starts again), or left it. */
  appActive(active: boolean): void {
    this.foreground = active;
    if (active && this.showing) this.restart();
    this.apply();
  }

  private restart(): void {
    this.idle = false;
    this.stopTimer();
    this.timer = this.ports.setTimer(() => {
      this.timer = null;
      this.idle = true;
      this.apply();
    }, CODE_LIGHT_IDLE_MS);
  }

  private stopTimer(): void {
    if (this.timer !== null) this.ports.clearTimer(this.timer);
    this.timer = null;
  }

  private apply(): void {
    // MUTATION: the time since the last touch not read — a phone left on the table with a code
    //   stays lit and awake until its battery runs out.
    const want = this.showing && this.foreground && !this.idle;
    if (want === this.applied) return;
    this.applied = want;
    this.ports.hold(want);
    this.ports.bright?.(want);
  }
}

/**
 * Hold the screen for a code while `on` (`CodeLight`), under `tag` (one keep-awake per feature,
 * so it never releases another's); `bright`, when given, raises and restores the brightness with
 * it. Answers the touch handler for the screen's root view.
 */
export function useCodeOnScreen(
  on: boolean,
  tag: string,
  bright?: (raised: boolean) => void,
): () => void {
  const light = useMemo(
    () =>
      new CodeLight({
        hold: held => {
          const done = held ? activateKeepAwakeAsync(tag) : deactivateKeepAwake(tag);
          done.catch((err: unknown) =>
            logger.warn("code_light.hold_failed", { tag, held, err: String(err) }),
          );
        },
        ...(bright ? { bright } : {}),
        setTimer: (fire, ms) => setTimeout(fire, ms),
        clearTimer: timer => clearTimeout(timer as ReturnType<typeof setTimeout>),
      }),
    [tag, bright],
  );

  useEffect(() => {
    light.show(on);
  }, [light, on]);

  useEffect(() => {
    const sub = AppState.addEventListener("change", s => light.appActive(s === "active"));
    // Unmounted: the screen as the person set it.
    return () => {
      sub.remove();
      light.show(false);
    };
  }, [light]);

  return light.touch.bind(light);
}
