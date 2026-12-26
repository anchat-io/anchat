/**
 * A recording stand-in for the call told to the system's call stack (SystemCall): what the app
 * asks of it, by key, and a word the spec settles when it chooses. The native side's own rules
 * (one live telling per key, the first end of a key decides) are kept, so a spec reads what the
 * app would have caused on a phone.
 *
 * Use: jest.mock("@/calling/native/SystemCall", () => require("../helpers/fakeSystemCall").systemCallModule)
 */
import type {
  SystemCall,
  SystemCallEvent,
  SystemCallKind,
  SystemRoute,
  SystemTelling,
  SystemWord,
} from "@/calling/native/SystemCall.types";

export interface FakeTelling extends SystemTelling {
  key: string;
  ended: boolean;
  lastRoute: SystemRoute | null;
  settle(outcome: SystemWord["outcome"], why?: string): void;
}

export interface Recorded {
  name: string;
  key?: string;
  args: unknown[];
}

export class FakeSystemCall implements SystemCall {
  supported = true;
  /** What the next begin reads for "another call holds the audio". */
  otherCallLive = false;
  /** What `active` answers, in order; true once they run out. */
  activeAnswers: boolean[] = [];
  readonly calls: Recorded[] = [];
  /** The ends that ended a live telling: one per key at most. */
  readonly ends: Array<{ key: string; how?: { cause: string; tone: string } }> = [];
  private readonly tellings = new Map<string, FakeTelling>();
  private readonly listeners = new Set<(e: SystemCallEvent) => void>();

  begin(
    key: string,
    kind: SystemCallKind,
    opts: { video: boolean; speaker: boolean },
  ): SystemTelling {
    this.calls.push({ name: "begin", key, args: [kind, opts] });
    const existing = this.tellings.get(key);
    const settledWord = existing?.settled();
    if (existing && !existing.ended && (!settledWord || settledWord.outcome === "owned")) {
      return existing;
    }
    let resolve!: (w: SystemWord) => void;
    const word = new Promise<SystemWord>(r => (resolve = r));
    let settled: SystemWord | null = null;
    const telling: FakeTelling = {
      key,
      kind,
      otherCallLive: this.otherCallLive,
      word,
      ended: false,
      lastRoute: null,
      route: () => telling.lastRoute,
      settled: () => settled,
      settle: (outcome, why = "test") => {
        if (settled) return;
        settled = { outcome, why, ms: 1 };
        resolve(settled);
      },
    };
    this.tellings.set(key, telling);
    return telling;
  }

  /** The telling `key` names, ended or not (for the spec). */
  told(key: string): FakeTelling | undefined {
    return this.tellings.get(key);
  }

  telling(key: string): SystemTelling | null {
    const t = this.tellings.get(key);
    return t && !t.ended ? t : null;
  }

  active(key: string): Promise<boolean> {
    this.calls.push({ name: "active", key, args: [] });
    return Promise.resolve(this.activeAnswers.length ? this.activeAnswers.shift()! : true);
  }

  speaker(key: string, on: boolean): void {
    this.calls.push({ name: "speaker", key, args: [on] });
  }

  ringback(key: string, on: boolean): void {
    this.calls.push({ name: "ringback", key, args: [on] });
  }

  unmute(key: string): void {
    this.calls.push({ name: "unmute", key, args: [] });
  }

  end(key: string, how?: { cause: "local" | "remote"; tone: "none" | "busy" | "ended" }): void {
    this.calls.push({ name: "end", key, args: [how] });
    const t = this.tellings.get(key);
    if (!t || t.ended) return;
    t.ended = true;
    // The native side resolves a word still pending when its call ends.
    t.settle(t.otherCallLive ? "blocked" : "failed", "ended");
    this.ends.push({ key, how });
  }

  appAudio(on: boolean): void {
    this.calls.push({ name: "appAudio", args: [on] });
  }

  endAny(why: string): void {
    this.calls.push({ name: "endAny", args: [why] });
    for (const t of this.tellings.values()) t.ended = true;
  }

  rekey(from: string, to: string): void {
    this.calls.push({ name: "rekey", args: [from, to] });
    const t = this.tellings.get(from);
    if (!t) return;
    this.tellings.delete(from);
    t.key = to;
    this.tellings.set(to, t);
  }

  onEvent(listener: (e: SystemCallEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(e: SystemCallEvent): void {
    if (e.type === "route") {
      const t = this.tellings.get(e.key);
      if (t) t.lastRoute = e.route;
    }
    for (const l of this.listeners) l(e);
  }

  named(name: string): Recorded[] {
    return this.calls.filter(c => c.name === name);
  }

  reset(): void {
    this.supported = true;
    this.otherCallLive = false;
    this.activeAnswers = [];
    this.calls.length = 0;
    this.ends.length = 0;
    this.tellings.clear();
    this.listeners.clear();
  }
}

export const fakeSystemCall = new FakeSystemCall();

export const systemCallModule = { getSystemCall: () => fakeSystemCall };
