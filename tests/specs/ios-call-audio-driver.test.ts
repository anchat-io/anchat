/**
 * The iOS speaker toggle did not hold. Four parties wrote the shared
 * AVAudioSession during a call and every write wiped the route override, so the
 * app's re-apply loop fought them. Now the AnchatCallAudio native module is the one
 * owner, and the JS driver is its thin client: it tells the module the call type,
 * the wanted route and the ringback, and follows the route the module observes.
 *
 * The native module is a recording fake (tests/stubs/anchat-call-audio.js); what is
 * held here is the contract the JavaScript side keeps with it.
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
    startCall: jest.fn(),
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
  native.__calls.filter((c: { name: string }) => c.name === "setRoute").map((c: any) => c.args[0]);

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
  (logger.error as jest.Mock).mockClear();
  useCallStore.getState().setSpeakerOn(false);
});

describe("ordering", () => {
  it("tells the module the type and route BEFORE CallKit starts; the ringback is asked for at once (the module keeps the wish until activation)", () => {
    const atStart: string[] = [];
    ck.startCall.mockImplementation(() => atStart.push(...names()));
    const driver = new IosCallAudioDriver(jest.fn());

    driver.ensureSession(ctx({ isVideo: true }), "speaker");
    driver.startTone(ctx(), "ringback");

    expect(atStart).toEqual(["prepare", "setRoute"]);
    expect(names()).toEqual(["prepare", "setRoute", "startRingback"]);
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
    expect(native.__calls).toContainEqual({ name: "prepare", args: [true] });

    native.__reset();
    const voice = makeController(null);
    voice.controller.attach();
    voice.source.emit("call:state_changed", {
      call: fakeCall({ callType: CallType.AUDIO }),
      previousState: CallState.IDLE,
    });
    expect(routeCalls()).toEqual(["earpiece"]);
    expect(native.__calls).toContainEqual({ name: "prepare", args: [false] });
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
  it("disarms everything: no route is applied or followed after it", () => {
    const call = fakeCall({ callType: CallType.VIDEO, state: CallState.CONNECTED });
    const { source, controller } = makeController(call);
    controller.attach();
    source.emit("call:state_changed", { call, previousState: CallState.CALLING });
    useCallStore.getState().setSpeakerOn(true);
    native.__calls.length = 0;

    source.emit("call:ended", { call, reason: CallEndReason.ENDED_BY_USER });
    expect(names()).toEqual(["stopRingback", "release"]);
    expect(ck.reportCallEnded).toHaveBeenCalledWith("c1", CallEndReason.ENDED_BY_USER);

    // The system moves the route after the call; the module reports it.
    native.__emitRoute("speaker", "categoryChange");
    native.__emitRoute("receiver", "categoryChange");

    expect(routeCalls()).toEqual([]);
    expect(names()).toEqual(["stopRingback", "release"]);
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

  // Seen on an iPhone 13 (unredacted log): the made-up "interruption ended"
  // RNCallKeep posted on CallKit's activation made WebRTC ask the system to
  // deactivate the session (activation count 0 under manual audio), the system's
  // picked route stayed on the receiver, and CallKit's speaker button went dark.
  it("the callkeep patch posts no made-up interruption on CallKit's activation", () => {
    const patch = read("patches/react-native-callkeep.patch");
    expect(patch).toMatch(
      /^- {4}\[\[NSNotificationCenter defaultCenter\] postNotificationName:AVAudioSessionInterruptionNotification object:nil userInfo:userInfo\];$/m,
    );
    expect(patch).not.toMatch(/^\+.*AVAudioSessionInterruptionNotification/m);
    const built = read("node_modules/react-native-callkeep/ios/RNCallKeep/RNCallKeep.m");
    const didActivate = built.slice(
      built.indexOf("didActivateAudioSession:(AVAudioSession *)audioSession"),
      built.indexOf("didDeactivateAudioSession:(AVAudioSession *)audioSession"),
    );
    expect(didActivate).not.toContain("AVAudioSessionInterruptionNotification");
  });

  // Rewriting the category of the session CallKit had just
  // activated left it with an empty "allowed port types" list, and CallKit's
  // speaker button went dark. Apple's Speakerbox writes nothing after activation.
  it("nothing configures the session CallKit has just activated", () => {
    const built = read("node_modules/react-native-callkeep/ios/RNCallKeep/RNCallKeep.m");
    const didActivate = built.slice(
      built.indexOf("didActivateAudioSession:(AVAudioSession *)audioSession"),
      built.indexOf("didDeactivateAudioSession:(AVAudioSession *)audioSession"),
    );
    expect(didActivate).not.toContain("[self configureAudioSession]");
    expect(didActivate).toContain("postNotificationName:AnchatCallAudioDidActivate");
    const swift = code("modules/anchat-call-audio/ios/CallAudioSession.swift");
    const activate = swift.slice(
      swift.indexOf("private func handleDidActivate"),
      swift.indexOf("private func handleDidDeactivate"),
    );
    expect(activate).not.toMatch(/applyConfiguration\(\)/);
    expect(activate).toContain("rtc.audioSessionDidActivate(");
  });

  it("CallKeepService no longer forwards CallKit's activation to the module (it never reaches a cold-started JS)", () => {
    const src = code("src/calling/native/CallKeepService.ios.ts");
    expect(src).not.toMatch(/RTCAudioSession|anchat-call-audio|callAudioDid/);
    expect(src).not.toMatch(/toggleAudioRouteSpeaker|setAudioRoute/);
    expect(src).not.toMatch(/addEventListener\("didActivateAudioSession"/);
    expect(src).not.toMatch(/addEventListener\("didDeactivateAudioSession"/);
  });

  it("the callkeep patch posts the module's notifications at every site, named as the module observes them", () => {
    const patch = read("patches/react-native-callkeep.patch");
    const swift = code("modules/anchat-call-audio/ios/CallAudioSession.swift");
    const names = {
      configureForCall: "io.anchat.callaudio.configureForCall",
      didActivate: "io.anchat.callaudio.didActivate",
      didDeactivate: "io.anchat.callaudio.didDeactivate",
    };
    for (const n of Object.values(names)) {
      expect(patch).toContain(`@"${n}"`);
      expect(swift).toContain(`Notification.Name("${n}")`);
    }
    // configureAudioSession (start and answer; activation no longer calls it) posts "configure".
    expect(patch).toMatch(/^ - \(void\)configureAudioSession$/m);
    expect(patch).toMatch(/^\+.*postNotificationName:AnchatCallAudioConfigureForCall/m);
    expect(patch).toMatch(
      /^\+ +\[\[NSNotificationCenter defaultCenter\] postNotificationName:AnchatCallAudioDidActivate/m,
    );
    expect(patch).toMatch(
      /^\+ +\[\[NSNotificationCenter defaultCenter\] postNotificationName:AnchatCallAudioDidDeactivate/m,
    );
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

  it("the observers are registered synchronously in install(); a deactivation forgets a call JS never ended", () => {
    const swift = code("modules/anchat-call-audio/ios/CallAudioSession.swift");
    const install = swift.slice(
      swift.indexOf("func install()"),
      swift.indexOf("queue.async", swift.indexOf("func install()")),
    );
    expect(install).toContain("observe()");
    const deact = swift.slice(
      swift.indexOf("func handleDidDeactivate"),
      swift.indexOf("func handleMediaServicesReset"),
    );
    // Forgotten only when JS never prepared the call (a hold keeps the route).
    expect(deact).toMatch(
      /if !prepared \{\s*callLive = false[\s\S]*?desired = \.earpiece[\s\S]*?\}/,
    );
    expect(deact).not.toMatch(/prepared = false/);
  });

  it("the audio unit is enabled outside the configuration lock, and a media-services reset is handled", () => {
    const swift = code("modules/anchat-call-audio/ios/CallAudioSession.swift");
    expect(swift).toMatch(
      /rtc\.audioSessionDidActivate\([\s\S]*?holdHeadsetRate\(\)\s*\}\s*(\/\/[^\n]*\n\s*)*rtc\.isAudioEnabled = true/,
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
    expect(hold).toMatch(/guard currentOutput\(\) == \.bluetooth else \{ return \}/);
    expect(hold).toMatch(
      /heldSampleRate = rate[\s\S]*setWebRTC\(configuration\(\)\)[\s\S]*setPreferredSampleRate\(rate\)/,
    );
    expect(swift).toMatch(/if let rate = heldSampleRate \{ config\.sampleRate = rate \}/);
    expect(swift).toMatch(/locked \{ holdHeadsetRate\(\) \}\s*emitDecision/);
    expect(bodyOf("private func handleDidDeactivate")).toContain("heldSampleRate = nil");
  });

  // Second call of a process: equal values rewritten left the empty
  // "allowed port types" list; the first call, from the system default, did not.
  it("gives the session back to the system default once the call is over", () => {
    expect(bodyOf("private func returnToSystemDefault()")).toMatch(
      /try rtc\.setCategory\(\.soloAmbient, with: \[\]\)\s*try rtc\.setMode\(\.default\)/,
    );
    expect(bodyOf("private func handleDidDeactivate")).toMatch(
      /if !callLive \{ locked \{ returnToSystemDefault\(\) \} \}/,
    );
    expect(bodyOf("func release()")).toMatch(
      /if !self\.sessionActive \{ self\.locked \{ self\.returnToSystemDefault\(\) \} \}/,
    );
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
