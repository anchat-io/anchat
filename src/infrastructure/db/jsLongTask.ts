/**
 * What held the JS thread: `js.long_task` for any turn of the event loop that kept it
 * 100 ms or more, named by the database work that ran in that span.
 *
 * WHY. A lane turn's `hold_ms` is measured in JS, from its grant to its release, so it
 * includes every wait for the JS thread to run the turn's next step: one-row reads were
 * seen holding the lane for 200-800 ms while the loop itself ran 100-700 ms late. That
 * says the thread was busy; it does not say with what. This says, for each long turn,
 * which lane turns and which reads were running across it, so a round on a phone can tell
 * the database's share from everything else's.
 *
 * HOW. A timer asks to run every `PROBE_EVERY_MS`; when it runs `LONG_TASK_MS` or more
 * late, the thread was held for that long by something else. Measurement only, and only
 * while the app is in front: a suspended app's timer also runs late, and that is not a
 * long task. No SQL arguments and no ids: origins and statement heads.
 */

import { AppState, type AppStateStatus, type NativeEventSubscription } from "react-native";
import { logger } from "@/infrastructure/logger";

/** A turn that held the thread this long or longer is logged. */
export const LONG_TASK_MS = 100;
/** How often the probe asks to run. */
const PROBE_EVERY_MS = 50;
/** At most this many names in one report: the first ones that ran in the span. */
const NAMES_MAX = 5;

class JsLongTaskProbe {
  private users = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private appState: NativeEventSubscription | null = null;
  private dueAt = 0;
  /** Lane turns holding now, by turn. */
  private readonly holding = new Map<object, string>();
  /**
   * What ran since the last tick, in order, bounded: the lane turns holding at that tick,
   * then the turns and reads that began after it.
   */
  private ran: string[] = [];

  /** A database that wants the probe; it runs while at least one does. */
  attach(): void {
    this.users += 1;
    if (this.users > 1) return;
    this.appState = AppState.addEventListener("change", (state: AppStateStatus) =>
      state === "active" ? this.run() : this.pause(),
    );
    if (AppState.currentState === "active") this.run();
  }

  detach(): void {
    if (this.users === 0) return;
    this.users -= 1;
    if (this.users > 0) return;
    this.appState?.remove();
    this.appState = null;
    this.pause();
    this.holding.clear();
  }

  /** A lane turn was granted: it runs until `turnEnded`. */
  turnBegan(turn: object, name: string): void {
    if (this.users === 0) return;
    this.holding.set(turn, name);
    this.note(name);
  }

  /** The turn's name became known after its grant (a transaction's first statement). */
  turnNamed(turn: object, name: string): void {
    if (!this.holding.has(turn)) return;
    this.holding.set(turn, name);
    this.note(name);
  }

  turnEnded(turn: object): void {
    this.holding.delete(turn);
  }

  /**
   * A read (`get` / `getAll`) began: named `read <head>`, apart from a lane turn's own name,
   * because a read is answered on the read connection and holds no lane turn.
   */
  readBegan(head: string): void {
    if (this.users === 0) return;
    this.note(`read ${head}`);
  }

  private note(name: string): void {
    if (this.timer === null) return;
    if (this.ran.length < NAMES_MAX && !this.ran.includes(name)) this.ran.push(name);
  }

  private run(): void {
    if (this.timer !== null) return;
    this.schedule();
  }

  private pause(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  private schedule(): void {
    this.ran = [...new Set(this.holding.values())].slice(0, NAMES_MAX);
    this.dueAt = performance.now() + PROBE_EVERY_MS;
    this.timer = setTimeout(this.tick, PROBE_EVERY_MS);
  }

  private readonly tick = (): void => {
    const late = performance.now() - this.dueAt;
    if (late >= LONG_TASK_MS) {
      logger.info("js.long_task", { ms: Math.round(late), during: this.ran });
    }
    this.schedule();
  };
}

/** One probe per JS context: the thread is one, whichever account's database runs on it. */
export const jsLongTask = new JsLongTaskProbe();
