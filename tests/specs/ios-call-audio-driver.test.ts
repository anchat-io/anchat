/**
 * The iOS speaker toggle did not hold. Four parties wrote the shared
 * AVAudioSession during a call and every write wiped the route override, so the
 * app's re-apply loop fought them. Now the AnchatCallAudio native module is the one
 * owner, and the JS driver is its thin client: it tells the module the call type,
 * the wanted route and the ringback, and follows the route the module observes.
 *
 * The native module is a recording fake (tests/stubs/anchat-call-audio.js); what is
 * held here is the contract the JavaScript side keeps with it. Every call to it
 * names the call by the CallKit UUID the CallKeep service returns (the fake
 * service below answers `uuid:<callId>`, so a call id passed instead shows).
 */
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock("react-native-incall-manager", () => ({}));
jest.mock("@/calling/native/CallKeepService", () => {
  const { EventEmitter } = require("events");
  const ck = Object.assign(new EventEmitter(), {
    startCall: jest.fn((callId: string) => `uuid:${callId}`),
    reportOutgoingConnecting: jest.fn(),
    reportCallConnected: jest.fn(),
    reportCallEnded: jest.fn(),
    presentIncomingCall: jest.fn(),
  });
  return { getCallKeepService: () => ck };
});

import { EventEmitter } from "events";
import { logger } from "@/infrastructure/logger";
import { getCallKeepService } from "@/calling/native/CallKeepService";
import { CallAudioController } from "@/calling/audio/CallAudioController";
import { IosCallAudioDriver } from "@/calling/audio/IosCallAudioDriver";
import { useCallStore } from "@/calling/state/callStore";
import {
  CallDirection,
  CallEndReason,
  CallState,
  CallType,
  type Call,
} from "@/calling/types/CallTypes";
import type { CallAudioContext } from "@/calling/audio/CallAudioDriver";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const native = require("anchat-call-audio");
const ck = getCallKeepService() as unknown as EventEmitter & Record<string, jest.Mock>;

const names = () => native.__calls.map((c: { name: string }) => c.name);
const routeCalls = () =>
  native.__calls.filter((c: { name: string }) => c.name === "setRoute").map((c: any) => c.args[1]);
const U1 = "uuid:c1";

const ctx = (over: Partial<CallAudioContext> = {}): CallAudioContext => ({
  callId: "c1",
  isVideo: false,
  direction: CallDirection.OUTGOING,
  isGroupCall: false,
  displayName: "Ann",
  ringId: null,
  ...over,
});

function fakeCall(over: Record<string, unknown> = {}): Call {
  return {
    callId: "c1",
    state: CallState.CALLING,
    direction: CallDirection.OUTGOING,
    callType: CallType.AUDIO,
    isGroupCall: false,
    calleeId: "u2",
    participants: new Map(),
    isSpeakerEnabled: false,
    connectedAt: null,
    ...over,
  } as unknown as Call;
}

function makeController(call: Call | null) {
  const source: any = Object.assign(new EventEmitter(), { getCurrentCall: () => call });
  const controller = new CallAudioController(source);
  return { source, controller };
}

beforeEach(() => {
  native.__reset();
  ck.removeAllListeners();
  Object.values(ck)
    .filter(v => typeof v === "function" && "mockClear" in (v as any))
    .forEach(v => (v as jest.Mock).mockClear());
  ck.startCall.mockImplementation((callId: string) => `uuid:${callId}`);
  (logger.error as jest.Mock).mockClear();
  useCallStore.getState().setSpeakerOn(false);
});

describe("ordering", () => {
  it("names the call by the UUID CallKeep gives, so the call is started first; type, route and ringback follow before it is reported connecting", () => {
    const atStart: string[] = [];
    ck.startCall.mockImplementation((callId: string) => {
      atStart.push(...names());
      return `uuid:${callId}`;
    });
    const driver = new IosCallAudioDriver(jest.fn());

    // The controller starts the tone before the session: the wish waits for the UUID.
    driver.startTone(ctx({ isVideo: true }), "ringback");
    expect(names()).toEqual([]);
    driver.ensureSession(ctx({ isVideo: true }), "speaker");

    expect(atStart).toEqual([]);
    expect(native.__calls).toEqual([
      { name: "prepare", args: [U1, true] },
      { name: "setRoute", args: [U1, "speaker"] },
      { name: "startRingback", args: [U1] },
    ]);
    expect(ck.reportOutgoingConnecting).toHaveBeenCalledWith("c1");
  });

  it("an outgoing call through the controller: ringback and session reach the module under the call's UUID", () => {
    const { source, controller } = makeController(null);
    controller.attach();
    source.emit("call:state_changed", { call: fakeCall(), previousState: CallState.IDLE });
    expect(native.__calls).toEqual([
      { name: "prepare", args: [U1, false] },
      { name: "setRoute", args: [U1, "earpiece"] },
      { name: "startRingback", args: [U1] },
    ]);
  });

  // A group ring is presented under a CallKit UUID of its own, not its call id:
  // the module must be told the ring's UUID, which only the service knows.
  it("a group ring's call is named by the ring's UUID, never by its call id", () => {
    ck.startCall.mockImplementation(() => "ring-uuid-of-g1");
    const driver = new IosCallAudioDriver(jest.fn());
    driver.ensureSession(
      ctx({ callId: "g1", isGroupCall: true, direction: CallDirection.INCOMING, ringId: "r1" }),
      "earpiece",
    );
    driver.setRoute("speaker");
    driver.stopTone();
    for (const call of native.__calls) expect(call.args[0]).toBe("ring-uuid-of-g1");
    expect(names()).toEqual(["prepare", "setRoute", "setRoute", "stopRingback"]);
  });

  it("sends nothing to the module when the service refuses the call (no CallKit call)", () => {
    ck.startCall.mockImplementation(() => null);
    const driver = new IosCallAudioDriver(jest.fn());
    driver.startTone(ctx(), "ringback");
    driver.ensureSession(ctx(), "earpiece");
    driver.setRoute("speaker");
    expect(names()).toEqual([]);
  });

  it("sends nothing to the module for a call whose session never came up", () => {
    const driver = new IosCallAudioDriver(jest.fn());
    driver.setRoute("speaker");
    driver.stopTone();
    driver.releaseSession(ctx(), "none", CallEndReason.DECLINED);
    expect(names()).toEqual([]);
    expect(ck.reportCallEnded).toHaveBeenCalledWith("c1", CallEndReason.DECLINED);
  });

  // A Space joined from another member's invitation is INCOMING
  // with no CallKit call, so nothing activated the session and it was silent.
  it("starts a CallKit call for every direction (startCall dedups an incoming call's own)", () => {
    const driver = new IosCallAudioDriver(jest.fn());
    driver.ensureSession(ctx({ direction: CallDirection.INCOMING }), "speaker");
    expect(ck.startCall).toHaveBeenCalledTimes(1);
    expect(ck.reportOutgoingConnecting).toHaveBeenCalledTimes(1);
  });

  it("forwards no CallKit activation: JS has no didActivate or didDeactivate to call", () => {
    const driver = new IosCallAudioDriver(jest.fn());
    driver.ensureSession(ctx(), "earpiece");
    driver.startTone(ctx(), "ringback");
    driver.stopTone();
    expect(names()).toEqual(["prepare", "setRoute", "startRingback", "stopRingback"]);
    expect(typeof native.callAudioDidActivate).toBe("undefined");
    expect(typeof native.callAudioDidDeactivate).toBe("undefined");
    expect(ck.listenerCount("audioSessionActivated")).toBe(0);
  });
});

describe("default route and the user's toggle", () => {
  it("a video call defaults to the speaker, a voice call to the earpiece", () => {
    const video = makeController(null);
    video.controller.attach();
    video.source.emit("call:state_changed", {
      call: fakeCall({ callType: CallType.VIDEO }),
      previousState: CallState.IDLE,
    });
    expect(routeCalls()).toEqual(["speaker"]);
    expect(native.__calls).toContainEqual({ name: "prepare", args: [U1, true] });

    native.__reset();
    const voice = makeController(null);
    voice.controller.attach();
    voice.source.emit("call:state_changed", {
      call: fakeCall({ callType: CallType.AUDIO }),
      previousState: CallState.IDLE,
    });
    expect(routeCalls()).toEqual(["earpiece"]);
    expect(native.__calls).toContainEqual({ name: "prepare", args: [U1, false] });
  });

  it("a user toggle survives a re-activation: nothing is re-sent over it", () => {
    const { source, controller } = makeController(null);
    controller.attach();
    source.emit("call:state_changed", {
      call: fakeCall({ state: CallState.CONNECTED }),
      previousState: CallState.CALLING,
    });
    controller.setSpeaker(true);
    native.__calls.length = 0;

    // CallKit deactivates and activates again (a hold, an interruption): that is
    // native now, JS sees nothing and sends nothing.
    expect(routeCalls()).toEqual([]);
    expect(names()).toEqual([]);
    // ...and a later state change keeps the user's choice, not the call's default.
    source.emit("call:state_changed", {
      call: fakeCall({ state: CallState.CONNECTED }),
      previousState: CallState.CONNECTED,
    });
    expect(routeCalls()).toEqual([]);
  });
});

describe("the observed route", () => {
  function liveCall() {
    const call = fakeCall({ callType: CallType.VIDEO, state: CallState.CONNECTED });
    const h = makeController(call);
    h.controller.attach();
    h.source.emit("call:state_changed", { call, previousState: CallState.CALLING });
    native.__calls.length = 0;
    return { ...h, call };
  }

  it("Bluetooth drops the forced route: the speaker button goes off and nothing forces it back", () => {
    const { source, call } = liveCall();
    useCallStore.getState().setSpeakerOn(true);

    native.__emitRoute("bluetooth", "newDeviceAvailable");

    expect(useCallStore.getState().isSpeakerOn).toBe(false);
    expect(call.isSpeakerEnabled).toBe(false);
    // The video call's own default (speaker) must not come back over the headset.
    source.emit("call:state_changed", { call, previousState: CallState.CONNECTED });
    expect(routeCalls()).toEqual([]);
  });

  it("a route chosen in CallKit's own UI becomes the UI state", () => {
    const { call } = liveCall();
    useCallStore.getState().setSpeakerOn(true);

    native.__emitRoute("receiver", "override");
    expect(useCallStore.getState().isSpeakerOn).toBe(false);
    expect(call.isSpeakerEnabled).toBe(false);

    native.__emitRoute("speaker", "override");
    expect(useCallStore.getState().isSpeakerOn).toBe(true);
    expect(call.isSpeakerEnabled).toBe(true);
    // Followed, never written back.
    expect(routeCalls()).toEqual([]);
  });

  it("a native failure is logged, not swallowed", () => {
    liveCall();
    native.__emitError({ operation: "overrideOutputAudioPort", message: "boom" });
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining("native audio session call failed"),
      expect.objectContaining({ operation: "overrideOutputAudioPort" }),
    );
  });
});

describe("the end of a call", () => {
  // A previous call's end while a newer call is live: the shared audio and the
  // new call's tones are left alone, but the old call's CallKit call is ended,
  // or it stayed on CallKit and in the native module.
  it("an older call's end, with a newer call live, ends its CallKit call and nothing else", () => {
    const older = fakeCall({ callId: "c-old", state: CallState.CONNECTED });
    const newer = fakeCall({ callId: "c-new", direction: CallDirection.INCOMING });
    const { source, controller } = makeController(newer);
    controller.attach();
    useCallStore.getState().setCurrentCall(newer);
    try {
      source.emit("call:ended", { call: older, reason: CallEndReason.ENDED_BY_REMOTE });
      expect(ck.reportCallEnded).toHaveBeenCalledWith("c-old", CallEndReason.ENDED_BY_REMOTE);
      expect(names()).toEqual([]);
    } finally {
      useCallStore.getState().setCurrentCall(null);
    }
  });

  it("an older call's end never ends the CallKit call the live group call grew from", () => {
    const origin = fakeCall({ callId: "c-origin", state: CallState.CONNECTED });
    const group = fakeCall({
      callId: "g-live",
      mesh: { originCallId: "c-origin", ringConversationId: null, ringId: null },
    });
    const { source, controller } = makeController(group);
    controller.attach();
    useCallStore.getState().setCurrentCall(group);
    try {
      source.emit("call:ended", { call: origin, reason: CallEndReason.ENDED_BY_USER });
      expect(ck.reportCallEnded).not.toHaveBeenCalled();
      expect(names()).toEqual([]);
    } finally {
      useCallStore.getState().setCurrentCall(null);
    }
  });

  it("disarms everything and ends nothing in the module: CallKit's end does", () => {
    const call = fakeCall({ callType: CallType.VIDEO, state: CallState.CONNECTED });
    const { source, controller } = makeController(call);
    controller.attach();
    source.emit("call:state_changed", { call, previousState: CallState.CALLING });
    useCallStore.getState().setSpeakerOn(true);
    native.__calls.length = 0;

    source.emit("call:ended", { call, reason: CallEndReason.ENDED_BY_USER });
    expect(native.__calls).toEqual([{ name: "stopRingback", args: [U1] }]);
    expect(ck.reportCallEnded).toHaveBeenCalledWith("c1", CallEndReason.ENDED_BY_USER);
    expect(typeof native.releaseCallAudio).toBe("undefined");

    // The system moves the route after the call; the module reports it.
    native.__emitRoute("speaker", "categoryChange");
    native.__emitRoute("receiver", "categoryChange");

    expect(routeCalls()).toEqual([]);
    expect(names()).toEqual(["stopRingback"]);
    expect(useCallStore.getState().isSpeakerOn).toBe(true); // untouched by post-call reports
  });

  it("dispose removes every listener it added", () => {
    const driver = new IosCallAudioDriver(jest.fn());
    expect(native.__listenerCount()).toBe(3);
    driver.dispose();
    expect(native.__listenerCount()).toBe(0);
  });
});

describe("source-level guarantees", () => {
  const ROOT = path.join(__dirname, "..", "..");
  const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");
  const code = (rel: string) =>
    read(rel)
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");

  it("the iOS driver imports neither InCallManager nor expo-audio", () => {
    const src = code("src/calling/audio/IosCallAudioDriver.ts");
    expect(src).not.toMatch(/incall-manager|InCallManager/);
    expect(src).not.toMatch(/expo-audio|createAudioPlayer/);
    expect(src).not.toMatch(/setForceSpeakerphoneOn|onAudioRouteChanged|lastRoute/);
  });

  it("RNCallKeep's configureAudioSession is neutralised by our patch", () => {
    const patch = read("patches/react-native-callkeep.patch");
    // The body is replaced: no category, mode, rate or setActive remains in the method.
    expect(patch).toMatch(/^- {4}\[audioSession setCategory:AVAudioSessionCategoryPlayAndRecord/m);
    expect(patch).toMatch(/^- {4}\[audioSession setActive:TRUE error:nil\];$/m);
    expect(patch).not.toMatch(/^\+\s+\[audioSession /m);
    expect(patch).toMatch(
      /^\+.*configureAudioSession\] AnchatCallAudio configures the audio session/m,
    );
  });

  it("CallKeepService no longer forwards CallKit's activation to the module (it never reaches a cold-started JS)", () => {
    const src = code("src/calling/native/CallKeepService.ios.ts");
    expect(src).not.toMatch(/RTCAudioSession|anchat-call-audio|callAudioDid/);
    expect(src).not.toMatch(/toggleAudioRouteSpeaker|setAudioRoute/);
    expect(src).not.toMatch(/addEventListener\("didActivateAudioSession"/);
    expect(src).not.toMatch(/addEventListener\("didDeactivateAudioSession"/);
  });

  it("the session exists before PushKit can deliver, and a JS reload neither reinstalls nor mutes it", () => {
    const config = JSON.parse(read("modules/anchat-call-audio/expo-module.config.json"));
    expect(config.apple.appDelegateSubscribers).toEqual(["AnchatCallAudioAppDelegateSubscriber"]);
    const sub = code("modules/anchat-call-audio/ios/AnchatCallAudioAppDelegateSubscriber.swift");
    expect(sub).toMatch(/subscriberDidRegister\(\)[\s\S]*install\(\)/);
    const mod = code("modules/anchat-call-audio/ios/AnchatCallAudioModule.swift");
    expect(mod).not.toMatch(/\.install\(\)/);
    expect(mod).not.toMatch(/uninstall/);
    expect(code("modules/anchat-call-audio/ios/CallAudioSession.swift")).toMatch(
      /if !self\.rtc\.isActive \{ self\.rtc\.isAudioEnabled = false \}/,
    );
  });

  it("the audio unit is enabled outside the configuration lock, and a media-services reset is handled", () => {
    const swift = code("modules/anchat-call-audio/ios/CallAudioSession.swift");
    expect(swift).toMatch(
      /rtc\.audioSessionDidActivate\([\s\S]*?holdHeadsetRate\(\)\s*\}\s*(\/\/[^\n]*\n\s*)*if plan\.restartAudio \{ rtc\.isAudioEnabled = false \}\s*if let enabled = plan\.audioEnabled \{ rtc\.isAudioEnabled = enabled \}/,
    );
    expect(swift).toContain("mediaServicesWereResetNotification");
  });

  it("the module never calls setActive and writes the session only under the lock", () => {
    const swift = code("modules/anchat-call-audio/ios/CallAudioSession.swift");
    expect(swift).not.toMatch(/\.setActive\(|setActive:|setConfiguration\([^)]*active/);
    expect(swift).toContain("useManualAudio = true");
    expect(swift).toMatch(/\brtc\.lockForConfiguration\(\)/);
    expect(swift).toMatch(/defer \{ rtc\.unlockForConfiguration\(\) \}/);
  });

  it("the callkeep patch is the one the lockfile pins (a frozen install refuses a stale hash)", () => {
    // pnpm 10's patch hash: the sha256 of the file, lower-case hex
    // (see expo-modules-core-patch, which proves it on the other patches).
    const patch = fs.readFileSync(path.join(ROOT, "patches/react-native-callkeep.patch"));
    const hash = crypto.createHash("sha256").update(patch).digest("hex");
    const lock = read("pnpm-lock.yaml");
    expect(lock).toMatch(new RegExp(`\\n  react-native-callkeep:\\n    hash: ${hash}\\n`));
    const used = [
      ...lock.matchAll(/react-native-callkeep@4\.3\.16\(patch_hash=([a-z0-9]+)\)/g),
    ].map(m => m[1]);
    expect(used.length).toBeGreaterThan(0);
    expect(new Set(used)).toEqual(new Set([hash]));
  });

  it("Android keeps InCallManager and knows nothing of the module", () => {
    // The app's own audio session is InCallManager's (AndroidAppAudioSession); the driver
    // routes a call to it or to the system's call stack.
    const src = read("src/calling/audio/AndroidAppAudioSession.ts");
    expect(src).toMatch(/react-native-incall-manager/);
    expect(src).not.toMatch(/anchat-call-audio/);
    expect(read("src/calling/audio/AndroidCallAudioDriver.ts")).not.toMatch(/anchat-call-audio/);
    // The controller picks the driver per platform.
    expect(read("src/calling/audio/CallAudioController.ts")).toMatch(
      /Platform\.OS === "ios"[\s\S]*new IosCallAudioDriver[\s\S]*new AndroidCallAudioDriver\(/,
    );
  });
});

describe("whose override it is, is read from the notification, never counted", () => {
  // Seen on an iPhone 13 (lock screen): speaker on, then off in CallKit's
  // UI, and the audio stayed on the speaker. A count of our own pending writes
  // was raced by CallKit's override-then-category-change and swallowed the off.
  const swift = fs.readFileSync(
    path.join(__dirname, "..", "..", "modules/anchat-call-audio/ios/CallAudioSession.swift"),
    "utf8",
  );

  it("keeps no count of its own writes", () => {
    expect(swift).not.toMatch(/ownOverridesPending|overridesPending/);
  });

  it("reads the previous route from the notification and adopts only an override that left the wanted route", () => {
    expect(swift).toContain("AVAudioSessionRouteChangePreviousRouteKey");
    expect(swift).toContain("case .override: action = adoptForeignOverride(previous: previous)");
    expect(swift).toMatch(/let leftWanted = \(previous == \.speaker\) == \(desired == \.speaker\)/);
    expect(swift).toMatch(/guard leftWanted else \{ return "toward-wanted" \}\s*adopt\(intent\)/);
  });

  // Apple's CallKit sample on the same iPhone 13: ON arrives as an override,
  // OFF as a category change to the receiver, and the app writes nothing. Our write
  // over CallKit's choice left its speaker button unpressed.
  const bodyOf = (signature: string): string => {
    const start = swift.indexOf(signature);
    expect(start).toBeGreaterThanOrEqual(0);
    return swift.slice(start, swift.indexOf("\n  }\n", start));
  };

  // Speakerbox with WebRTC's one-call setCategory:mode:options: showed the same
  // dark button; with category and mode apart it stays lit.
  it("writes the category and the mode in two calls and never through WebRTC's setConfiguration", () => {
    const apply = bodyOf("private func applyConfiguration()");
    expect(apply).toMatch(
      /try rtc\.setCategory\(category, with: config\.categoryOptions\)[\s\S]*try rtc\.setMode\(/,
    );
    expect(swift).not.toMatch(/rtc\.setConfiguration\(/);
    // Every category write is followed by a mode write, equal or not.
    expect(apply).toMatch(
      /if writesCategory \|\| rtc\.mode != config\.mode \{\s*try rtc\.setMode\(/,
    );
    expect(swift).not.toMatch(/setCategory\([^)]*mode:/);
  });

  // AirPods: a 24 kHz to 48 kHz change made WebRTC restart its unit, and
  // iOS routed the "started playing" session back to the AirPods.
  it("holds the headset's sample rate for the rest of the call", () => {
    const hold = bodyOf("private func holdHeadsetRate()");
    expect(hold).toMatch(/guard callLive, currentOutput\(\) == \.bluetooth else \{ return \}/);
    expect(hold).toMatch(
      /ledger\.updateCurrent \{ \$0\.heldSampleRate = rate \}[\s\S]*setWebRTC\(configuration\(\)\)[\s\S]*setPreferredSampleRate\(rate\)/,
    );
    expect(swift).toMatch(/if let rate = heldSampleRate \{ config\.sampleRate = rate \}/);
    expect(swift).toMatch(/locked \{ holdHeadsetRate\(\) \}\s*emitDecision/);
    // The rate is the call's: a hold (a deactivation) keeps it, the call's end drops it.
    expect(bodyOf("private func handleDidDeactivate")).not.toContain("heldSampleRate");
    expect(
      fs.readFileSync(
        path.join(__dirname, "..", "..", "modules/anchat-call-audio/ios/CallLedger.swift"),
        "utf8",
      ),
    ).toMatch(/struct CallRecord[\s\S]*var heldSampleRate: Double\?/);
  });

  // Second call of a process: equal values rewritten left the empty
  // "allowed port types" list; the first call, from the system default, did not.
  it("gives the session back to the system default once the call is over", () => {
    expect(bodyOf("private func returnToSystemDefault()")).toMatch(
      /try rtc\.setCategory\(\.soloAmbient, with: \[\]\)\s*try rtc\.setMode\(\.default\)/,
    );
    // At the deactivation once no call is left, or at the last call's end once
    // the session is inactive (the ledger's plan decides which).
    expect(bodyOf("private func handleDidDeactivate")).toMatch(
      /if plan\.returnToSystemDefault \{ locked \{ returnToSystemDefault\(\) \} \}/,
    );
    expect(bodyOf("private func carryRemoval(")).toMatch(
      /if plan\.returnToSystemDefault \{ locked \{ returnToSystemDefault\(\) \} \}/,
    );
    expect(swift).not.toMatch(/func release\(/);
  });

  it("adopts a route the system chose without writing to the session", () => {
    const adopt = bodyOf("private func adopt(_ route: WantedRoute)");
    expect(adopt).not.toMatch(/applyRoute|applyConfiguration|overrideOutputAudioPort|locked/);
  });

  it("adopts where a category change left the audio while our category stands", () => {
    const enforce = bodyOf("private func enforce(previous: OutputKind?)");
    expect(enforce).toMatch(
      /if categoryStands\(\) \{\s*let intent: WantedRoute = currentOutput\(\) == \.speaker \? \.speaker : \.earpiece\s*guard intent != desired else \{ return "kept" \}\s*adopt\(intent\)/,
    );
    expect(enforce).not.toContain("reapplied-speaker");
  });

  it("reports each decision to JavaScript, which logs it", () => {
    expect(swift).toContain('emit?("routeDecision"');
    expect(
      fs.readFileSync(
        path.join(__dirname, "..", "..", "src/calling/audio/IosCallAudioDriver.ts"),
        "utf8",
      ),
    ).toContain('logger.info("call.audio_route", { ...e })');
  });
});
