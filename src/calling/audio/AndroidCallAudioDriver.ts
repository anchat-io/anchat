/**
 * Android call-audio driver — decides, once per call, who runs the call's audio, and routes
 * every transition to it. Never both.
 *
 *   - The system's call stack (AndroidSystemAudioSession), when the system took the call
 *     ("owned": a phone call in progress is then on hold). The system sets the audio mode; the
 *     native side owns the route, the CPU and screen holds, the ringback and the ending tone.
 *   - The app's own audio (AndroidAppAudioSession, InCallManager), when nothing was told to the
 *     system (iOS never reaches here; a device without the call stack), or the system did not
 *     take a call while no other call was live ("failed"). Exactly today's sequence then.
 *   - Nothing, when another call was live and the system did not take ours ("blocked"): the
 *     line's caller refuses that call, it never connects.
 *
 * The one input is the system's word on THIS call (SystemCall, by the call's key). The two
 * owners are intrinsic — devices with and without the system's call stack — like the iOS /
 * Android split in CallAudioDriver.ts; which one ran is logged once per call
 * (`call.audio_owner`).
 *
 * The incoming ring is the app's for every call (no system call exists while ringing).
 *
 * The session of a call whose word is still on its way starts when the word arrives (the native
 * side bounds it); what the app asked for meanwhile — the route, the ringback — is remembered and
 * applied then. Released before the word, nothing starts afterwards.
 */

import { logger } from "@/infrastructure/logger";
import { getSystemCall } from "../native/SystemCall";
import type { SystemCallEvent, SystemTelling, SystemWord } from "../native/SystemCall.types";
import type { CallEndReason } from "../types/CallTypes";
import { AndroidAppAudioSession } from "./AndroidAppAudioSession";
import { AndroidSystemAudioSession } from "./AndroidSystemAudioSession";
import type {
  CallAudioDriver,
  CallAudioContext,
  TerminalTone,
  ContinuousTone,
} from "./CallAudioDriver";
import type { AudioRoute } from "./audioReconcile";
import type { ObservedRoute } from "./IosCallAudioDriver";

type Owner = "pending" | "system" | "app" | "none";

/** The audio of the one call told to the system that this driver runs. */
interface Told {
  readonly telling: SystemTelling;
  readonly system: AndroidSystemAudioSession;
  readonly gen: number;
  owner: Owner;
  ctx: CallAudioContext;
  route: AudioRoute;
  ringback: boolean;
  /** ensureSession was asked, and when. */
  sessionAt: number | null;
  sessionLogged: boolean;
  /** A placed call the other side answered, and its asks to the system to make it active. */
  answered: boolean;
  connected: boolean;
  activeAsking: boolean;
  active: boolean;
  activeRefusals: number;
}

/** A placed call's active step refused this many times moves the call to the app's own audio. */
const ACTIVE_REFUSALS_BEFORE_RESCUE = 2;

export class AndroidCallAudioDriver implements CallAudioDriver {
  private readonly app = new AndroidAppAudioSession();
  private told: Told | null = null;
  private gen = 0;
  /** The call whose audio the app's own session runs, as told to the native side. */
  private appAudioKey: string | null = null;
  private readonly unlisten: () => void;

  constructor(private readonly onObservedRoute: (route: ObservedRoute) => void = () => undefined) {
    const system = getSystemCall();
    this.unlisten = system.supported ? system.onEvent(e => this.onSystemEvent(e)) : () => undefined;
  }

  ensureSession(ctx: CallAudioContext, route: AudioRoute): void {
    this.forgetOtherAppAudio(ctx);
    const t = this.toldFor(ctx);
    if (!t) {
      this.startAppSession(ctx, route);
      const why = getSystemCall().supported ? "not_told" : "unsupported";
      logger.info("call.audio_owner", { owner: "app", why });
      logger.info("call.audio_session_ms", { owner: "app", ms: 0 });
      return;
    }
    t.ctx = ctx;
    t.route = route;
    if (t.sessionAt === null) t.sessionAt = Date.now();
    if (t.owner === "system") t.system.route(route);
    else if (t.owner === "app") this.startAppSession(ctx, route);
    this.logSession(t);
  }

  reportConnected(ctx: CallAudioContext): void {
    this.app.reportConnected(ctx);
    const t = this.told;
    if (!t) return;
    t.connected = true;
    // A placed call the system refused to make active once is asked again here.
    if (t.owner === "system" && t.answered && !t.active && t.activeRefusals > 0) this.askActive(t);
  }

  reportAnswered(_ctx: CallAudioContext): void {
    const t = this.told;
    if (!t || t.telling.kind !== "dialing") return;
    t.answered = true;
    if (t.owner === "system") this.askActive(t);
  }

  releaseSession(ctx: CallAudioContext, terminalTone: TerminalTone, reason?: CallEndReason): void {
    const t = this.told;
    this.told = null;
    if (t && t.owner === "system") {
      // The system's call ends with its tone; the app's audio was never started for it.
      this.app.stopTone();
      t.system.end(terminalTone, reason);
      return;
    }
    if (t && t.owner === "pending") {
      // Released before the word: nothing starts when it comes.
      this.app.stopTone();
      t.system.end("none", reason);
      return;
    }
    this.app.releaseSession(ctx, terminalTone);
    this.endAppAudio();
    getSystemCall().end(t ? t.telling.key : ctx.callId);
  }

  startTone(ctx: CallAudioContext, tone: ContinuousTone): void {
    if (tone === "incoming_ringtone") {
      this.forgetOtherAppAudio(ctx);
      this.app.startTone(ctx, tone);
      return;
    }
    const t = this.toldFor(ctx);
    if (!t) {
      this.app.startTone(ctx, tone);
      return;
    }
    t.ringback = true;
    if (t.owner === "system") t.system.ringback(true);
    else if (t.owner === "app") this.app.startTone(ctx, tone);
  }

  stopTone(): void {
    // The incoming ring and any ringback of the app's own: today's stop, whoever owns the call.
    this.app.stopTone();
    const t = this.told;
    if (!t) return;
    t.ringback = false;
    if (t.owner === "system") t.system.ringback(false);
  }

  setRoute(route: AudioRoute): void {
    const t = this.told;
    if (!t) {
      this.app.setRoute(route);
      return;
    }
    t.route = route;
    if (t.owner === "system") t.system.route(route);
    else if (t.owner === "app") this.app.setRoute(route);
  }

  resetIdleSession(): void {
    this.app.resetIdleSession();
    this.endAppAudio();
    this.told = null;
    const system = getSystemCall();
    if (system.supported) system.endAny("idle_reset");
  }

  dispose(): void {
    const t = this.told;
    this.told = null;
    this.unlisten();
    if (this.appAudioKey !== null) this.endAppAudio();
    if (t && (t.owner === "system" || t.owner === "pending")) {
      this.app.stopTone();
      t.system.end("none");
      return;
    }
    this.app.dispose();
    if (t) getSystemCall().end(t.telling.key);
  }

  // ---------------------------------------------------------------------------------------------

  /**
   * The app's own audio session of the call `ctx` names. The native side hears first, before
   * InCallManager sets the call's mode, that the mode is ours: the ring never takes it for
   * another call's, and the next answer never waits on it.
   */
  private startAppSession(ctx: CallAudioContext, route: AudioRoute): void {
    getSystemCall().appAudio(true);
    this.appAudioKey = ctx.callId;
    this.app.ensureSession(ctx, route);
  }

  /** The app's own audio let go: the mode is no longer ours. */
  private endAppAudio(): void {
    this.appAudioKey = null;
    getSystemCall().appAudio(false);
  }

  /** A new call's first step: what an earlier call left marked as ours is not this one's. */
  private forgetOtherAppAudio(ctx: CallAudioContext): void {
    if (this.appAudioKey !== null && this.appAudioKey !== ctx.callId) this.endAppAudio();
  }

  /** The record of the call `ctx` names, made when its first transition arrives; null when it was not told. */
  private toldFor(ctx: CallAudioContext): Told | null {
    const current = this.told;
    if (current && current.telling.key === ctx.callId) return current;
    const telling = getSystemCall().telling(ctx.callId);
    if (!telling) {
      // Not told (or a device without the call stack): today's audio, and no record of an
      // earlier call stays to mislead the stops and routes of this one.
      this.told = null;
      return null;
    }
    const t: Told = {
      telling,
      system: new AndroidSystemAudioSession(telling),
      gen: ++this.gen,
      owner: "pending",
      ctx,
      route: "earpiece",
      ringback: false,
      sessionAt: null,
      sessionLogged: false,
      answered: false,
      connected: false,
      activeAsking: false,
      active: false,
      activeRefusals: 0,
    };
    this.told = t;
    const word = telling.settled();
    if (word) {
      this.settle(t, word);
    } else {
      void telling.word.then(w => {
        // Released, or another call since: a late word starts nothing.
        if (this.told !== t || t.gen !== this.gen) return;
        this.settle(t, w);
      });
    }
    return t;
  }

  private settle(t: Told, word: SystemWord): void {
    if (t.owner !== "pending") return;
    if (word.outcome === "owned") {
      t.owner = "system";
      this.logOwner("system", word.why, t);
      // A route the system settled on before the word reached here: the button follows it.
      // MUTATION: not replayed — the speaker button shows a route the call does not have.
      const settled = t.telling.route();
      if (settled) this.onObservedRoute(settled);
      if (t.sessionAt !== null) t.system.route(t.route);
      if (t.ringback) t.system.ringback(true);
      if (t.answered) this.askActive(t);
    } else if (word.outcome === "failed") {
      t.owner = "app";
      this.logOwner("app", word.why, t);
      if (t.sessionAt !== null) this.startAppSession(t.ctx, t.route);
      if (t.ringback) this.app.startTone(t.ctx, "ringback");
    } else {
      // The line's caller is refusing the call: it never connects.
      t.owner = "none";
      this.logOwner("none", word.why, t);
    }
  }

  private askActive(t: Told): void {
    if (t.active || t.activeAsking) return;
    t.activeAsking = true;
    void t.system.active().then(ok => {
      t.activeAsking = false;
      if (this.told !== t) return;
      if (ok) {
        t.active = true;
        return;
      }
      t.activeRefusals += 1;
      logger.warn("call.system_active_refused", { refusals: t.activeRefusals });
      if (t.activeRefusals >= ACTIVE_REFUSALS_BEFORE_RESCUE) {
        this.rescue(t);
      } else if (t.connected) {
        this.askActive(t);
      }
    });
  }

  /**
   * The system would not make a placed call active: it would end a healthy call as stuck. The
   * system call goes and the app's own audio takes the call over.
   */
  private rescue(t: Told): void {
    t.system.end("none");
    t.owner = "app";
    this.logOwner("app", "not_active", t);
    this.startAppSession(t.ctx, t.route);
  }

  private onSystemEvent(e: SystemCallEvent): void {
    const t = this.told;
    if (e.type !== "route" || !t || t.owner !== "system" || t.telling.key !== e.key) return;
    // The route the system settled on: the speaker button follows it, nothing is written back.
    this.onObservedRoute(e.route);
  }

  private logOwner(owner: Exclude<Owner, "pending">, why: string, t: Told): void {
    logger.info("call.audio_owner", { owner, why });
    this.logSession(t);
  }

  /** How long the call's audio session waited for its owner, once per call. */
  private logSession(t: Told): void {
    if (t.sessionLogged || t.sessionAt === null || t.owner === "pending") return;
    t.sessionLogged = true;
    logger.info("call.audio_session_ms", { owner: t.owner, ms: Date.now() - t.sessionAt });
  }
}
