/**
 * Android: the AnChat call told to the system's call stack (CallTelecom.kt in anchat-ntfy).
 *
 * The key (`nativeCallIdOf(call)`) lives here, in memory only; the bridge and the native side
 * see a small counter minted per begin (the token), so a late end can never close a newer call
 * and nothing that names a call crosses the bridge, is stored or is logged.
 *
 * The system's word comes back from the begin; what the system then does to the call comes as
 * events: it ended it (a phone call answered or resumed over it, a headset's hang-up), which
 * ends the AnChat call as this user's hang-up; it settled the call's route (for the audio
 * driver); a car or a watch muted or unmuted it; a phone call was left on hold after it.
 *
 * A binary built before these functions (a newer bundle on an older app) reads as unsupported:
 * every call then runs on the app's own audio, as before.
 */
import {
  ntfySystemCallBridge,
  type NtfySystemCallBridge,
  type NtfySystemCallEvent,
} from "anchat-ntfy";
import { logger } from "@/infrastructure/logger";
import type {
  SystemCall,
  SystemCallEvent,
  SystemCallKind,
  SystemRoute,
  SystemTelling,
  SystemWord,
} from "./SystemCall.types";

interface Entry {
  key: string;
  readonly token: number;
  readonly kind: SystemCallKind;
  readonly otherCallLive: boolean;
  word: SystemWord | null;
  route: SystemRoute | null;
  ended: boolean;
  telling: SystemTelling | null;
}

const errorName = (err: unknown): string => (err instanceof Error ? err.name : "unknown");

export class AndroidSystemCall implements SystemCall {
  readonly supported: boolean;
  private nextToken = 0;
  private readonly byKey = new Map<string, Entry>();
  private readonly byToken = new Map<number, Entry>();
  private readonly listeners = new Set<(e: SystemCallEvent) => void>();
  private unlisten: (() => void) | null = null;

  constructor(private readonly bridge: NtfySystemCallBridge | null) {
    let supported = false;
    if (!bridge) {
      logger.info("call.system_binary_without_it");
    } else {
      try {
        supported = bridge.supported();
      } catch (err) {
        logger.warn("call.system_supported_threw", { error: errorName(err) });
      }
    }
    this.supported = supported;
  }

  begin(
    key: string,
    kind: SystemCallKind,
    opts: { video: boolean; speaker: boolean },
  ): SystemTelling {
    const bridge = this.bridge;
    if (!this.supported || !bridge)
      throw new Error("the system's call stack is not supported here");
    const existing = this.byKey.get(key);
    if (
      existing?.telling &&
      !existing.ended &&
      (existing.word === null || existing.word.outcome === "owned")
    ) {
      return existing.telling;
    }
    // One call at a time: the native side closes any other session first.
    for (const other of [...this.byKey.values()]) this.forget(other);
    this.listen(bridge);

    let otherCallLive = false;
    try {
      otherCallLive = bridge.otherCallLive();
    } catch (err) {
      logger.warn("call.system_other_call_read_threw", { error: errorName(err) });
    }
    const token = ++this.nextToken;
    const started = Date.now();
    const refused = (why: string): SystemWord => ({
      outcome: otherCallLive ? "blocked" : "failed",
      why,
      ms: Date.now() - started,
    });
    const entry: Entry = {
      key,
      token,
      kind,
      otherCallLive,
      word: null,
      route: null,
      ended: false,
      telling: null,
    };
    const word: Promise<SystemWord> = (async () => {
      try {
        return normalized(
          await bridge.begin(token, kind, opts.video, opts.speaker, otherCallLive),
          otherCallLive,
        );
      } catch (err) {
        return refused(`threw_${errorName(err)}`);
      }
    })().then(w => {
      entry.word = w;
      // Counts and times only.
      logger.info("call.system_begin", {
        kind,
        outcome: w.outcome,
        why: w.why,
        ms: w.ms,
        other_call: otherCallLive,
      });
      return w;
    });
    const telling: SystemTelling = {
      get key() {
        return entry.key;
      },
      kind,
      otherCallLive,
      word,
      settled: () => entry.word,
      route: () => entry.route,
    };
    entry.telling = telling;
    this.byKey.set(key, entry);
    this.byToken.set(token, entry);
    return telling;
  }

  telling(key: string): SystemTelling | null {
    const entry = this.byKey.get(key);
    return entry && !entry.ended ? entry.telling : null;
  }

  active(key: string): Promise<boolean> {
    const entry = this.live(key);
    if (!entry || !this.bridge) return Promise.resolve(false);
    return this.bridge.active(entry.token).catch((err: unknown) => {
      logger.warn("call.system_active_threw", { error: errorName(err) });
      return false;
    });
  }

  speaker(key: string, on: boolean): void {
    const entry = this.live(key);
    if (entry) this.send("speaker", b => b.speaker(entry.token, on));
  }

  ringback(key: string, on: boolean): void {
    const entry = this.live(key);
    if (entry) this.send("ringback", b => b.ringback(entry.token, on));
  }

  unmute(key: string): void {
    const entry = this.live(key);
    if (entry) this.send("unmute", b => b.unmute(entry.token));
  }

  end(key: string, how?: { cause: "local" | "remote"; tone: "none" | "busy" | "ended" }): void {
    const entry = this.live(key);
    if (!entry) return;
    this.forget(entry);
    const cause = how?.cause ?? "local";
    const tone = how?.tone ?? "none";
    this.send("end", b => b.end(entry.token, cause, tone));
  }

  appAudio(on: boolean): void {
    // Also where the system's call stack is missing: the ring reads the mode either way.
    try {
      this.bridge?.appAudio(on);
    } catch (err) {
      logger.warn("call.system_bridge_failed", { what: "app_audio", error: errorName(err) });
    }
  }

  endAny(why: string): void {
    if (!this.supported) return;
    for (const entry of [...this.byKey.values()]) this.forget(entry);
    this.send("end_any", b => b.endAny(why));
  }

  rekey(from: string, to: string): void {
    const entry = this.byKey.get(from);
    if (!entry || from === to) return;
    this.byKey.delete(from);
    entry.key = to;
    this.byKey.set(to, entry);
  }

  onEvent(listener: (e: SystemCallEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private live(key: string): Entry | null {
    const entry = this.byKey.get(key);
    return entry && !entry.ended ? entry : null;
  }

  private forget(entry: Entry): void {
    entry.ended = true;
    if (this.byKey.get(entry.key) === entry) this.byKey.delete(entry.key);
    this.byToken.delete(entry.token);
  }

  private send(what: string, call: (b: NtfySystemCallBridge) => Promise<unknown>): void {
    const bridge = this.bridge;
    if (!bridge) return;
    try {
      void call(bridge).catch((err: unknown) =>
        logger.warn("call.system_bridge_failed", { what, error: errorName(err) }),
      );
    } catch (err) {
      logger.warn("call.system_bridge_failed", { what, error: errorName(err) });
    }
  }

  private listen(bridge: NtfySystemCallBridge): void {
    if (this.unlisten) return;
    this.unlisten = bridge.listen(e => this.onNative(e));
  }

  private onNative(e: NtfySystemCallEvent): void {
    const entry = this.byToken.get(e.token);
    // An event for a call that is over here, or for a token of an earlier run: nothing to do.
    if (!entry || entry.ended) return;
    switch (e.type) {
      case "route":
        entry.route = e.route;
        this.emit({ type: "route", key: entry.key, route: e.route });
        return;
      case "ended": {
        this.forget(entry);
        const key = entry.key;
        this.emit({ type: "ended", key });
        void (async () => {
          const { peekCallManager } = await import("../managers/CallManager");
          await peekCallManager()?.endedBySystem(key);
        })().catch((err: unknown) =>
          logger.warn("call.ended_by_system_failed", { error: errorName(err) }),
        );
        return;
      }
      case "mute": {
        const key = entry.key;
        const muted = e.muted;
        void (async () => {
          const { peekCallManager } = await import("../managers/CallManager");
          peekCallManager()?.systemMuted(key, muted);
        })().catch((err: unknown) =>
          logger.warn("call.system_mute_failed", { error: errorName(err) }),
        );
        return;
      }
      case "held":
        logger.info("call.phone_call_held_after");
        return;
    }
  }

  private emit(e: SystemCallEvent): void {
    for (const l of [...this.listeners]) {
      try {
        l(e);
      } catch (err) {
        logger.warn("call.system_event_listener_threw", { type: e.type, error: errorName(err) });
      }
    }
  }
}

/** The native word, held to its three outcomes; anything else is the refusal by the same rule. */
function normalized(w: SystemWord | null | undefined, otherCallLive: boolean): SystemWord {
  const refusal = otherCallLive ? "blocked" : "failed";
  if (!w || (w.outcome !== "owned" && w.outcome !== "blocked" && w.outcome !== "failed")) {
    return { outcome: refusal, why: "no_word", ms: 0 };
  }
  // A refusal says what the reading at the begin made it, whatever the native side said.
  const outcome = w.outcome === "owned" ? "owned" : refusal;
  return {
    outcome,
    why: typeof w.why === "string" ? w.why : "unknown",
    ms: typeof w.ms === "number" ? w.ms : 0,
  };
}

let instance: AndroidSystemCall | null = null;

export function getSystemCall(): SystemCall {
  if (!instance) instance = new AndroidSystemCall(ntfySystemCallBridge());
  return instance;
}
