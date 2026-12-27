/**
 * The iOS call audio module keeps each call's audio state by CallKit UUID, from
 * CallKit's start or answer to CallKit's end, and CallKit (through the callkeep
 * patch) is the only source of a call's life. JavaScript names calls by the UUID
 * the CallKeep service gives and never ends one in the module.
 *
 * The behaviour of the ledger itself is tested in Swift
 * (modules/anchat-call-audio/ledger-tests, `swift test` in the module); what is
 * held here is the wiring: the patch, the observers and the JavaScript API.
 */
import * as fs from "fs";
import * as path from "path";

const ROOT = path.join(__dirname, "..", "..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const code = (rel: string) =>
  read(rel)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");

describe("the call audio ledger: CallKit alone ends a call", () => {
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
      swift.indexOf("private func enforceConfigurationAtActivation"),
    );
    expect(activate).not.toMatch(/applyConfiguration\(\)/);
    expect(activate).toContain("rtc.audioSessionDidActivate(");
    // The one write after activation is named, guarded and traced: a registered
    // call on a session whose category is not ours.
    expect(activate).toMatch(/locked \{\s*enforceConfigurationAtActivation\(\)/);
    const enforce = swift.slice(
      swift.indexOf("private func enforceConfigurationAtActivation"),
      swift.indexOf("private func handleDidDeactivate"),
    );
    expect(enforce).toMatch(
      /guard callLive, !categoryStands\(\) else \{ return \}\s*trace\("enforced"/,
    );
    expect(swift.match(/enforceConfigurationAtActivation\(\)/g)).toHaveLength(2);
  });

  it("the callkeep patch posts the module's notifications at every site, named as the module observes them", () => {
    const patch = read("patches/react-native-callkeep.patch");
    const swift = code("modules/anchat-call-audio/ios/CallAudioSession.swift");
    const names = {
      configureForCall: "io.anchat.callaudio.configureForCall",
      callEnded: "io.anchat.callaudio.callEnded",
      callHeld: "io.anchat.callaudio.callHeld",
      providerReset: "io.anchat.callaudio.providerReset",
      didActivate: "io.anchat.callaudio.didActivate",
      didDeactivate: "io.anchat.callaudio.didDeactivate",
    };
    for (const n of Object.values(names)) {
      expect(patch).toContain(`@"${n}"`);
      expect(swift).toContain(`Notification.Name("${n}")`);
    }
    // The call notifications name the call under the same keys on both sides.
    expect(patch).toContain('AnchatCallAudioCallUUIDKey = @"callUUID"');
    expect(patch).toContain('AnchatCallAudioOnHoldKey = @"onHold"');
    expect(swift).toContain('static let callUUIDKey = "callUUID"');
    expect(swift).toContain('static let onHoldKey = "onHold"');

    // Each site, in the patch as committed in patches/ and in the library as
    // installed (the patch applied): the same line, in the method it belongs to.
    const added = patch
      .split("\n")
      .filter(l => l.startsWith("+") && !l.startsWith("+++"))
      .map(l => l.slice(1).trim());
    const built = read("node_modules/react-native-callkeep/ios/RNCallKeep/RNCallKeep.m");
    const method = (signature: string): string => {
      const start = built.indexOf(signature);
      expect(start).toBeGreaterThanOrEqual(0);
      return built.slice(start, built.indexOf("\n}\n", start));
    };
    const sites: [method: string, line: string][] = [
      // Start and answer configure for the call they act on; activation no longer does.
      [
        "- (void)configureAudioSessionForCall:(NSUUID *)callUUID",
        "AnchatCallAudioPostForCall(AnchatCallAudioConfigureForCall, callUUID, nil);",
      ],
      [
        "performStartCallAction:(CXStartCallAction *)action",
        "[self configureAudioSessionForCall:action.callUUID];",
      ],
      [
        "performAnswerCallAction:(CXAnswerCallAction *)action",
        "[self configureAudioSessionForCall:action.callUUID];",
      ],
      // Both ends: CallKit's End action (the user, End & Accept, a decline) and the
      // reported end (JavaScript, or the AppDelegate with no JavaScript running).
      [
        "performEndCallAction:(CXEndCallAction *)action",
        "AnchatCallAudioPostForCall(AnchatCallAudioCallEnded, action.callUUID, nil);",
      ],
      [
        "+ (void)endCallWithUUID:(NSString *)uuidString",
        "AnchatCallAudioPostForCall(AnchatCallAudioCallEnded, uuid, nil);",
      ],
      [
        "performSetHeldCallAction:(CXSetHeldCallAction *)action",
        "AnchatCallAudioPostForCall(AnchatCallAudioCallHeld, action.callUUID, @{ AnchatCallAudioOnHoldKey: @(action.onHold) });",
      ],
      [
        "- (void)providerDidReset:(CXProvider *)provider",
        "[[NSNotificationCenter defaultCenter] postNotificationName:AnchatCallAudioProviderReset object:nil];",
      ],
      [
        "didActivateAudioSession:(AVAudioSession *)audioSession",
        "[[NSNotificationCenter defaultCenter] postNotificationName:AnchatCallAudioDidActivate object:nil];",
      ],
      [
        "didDeactivateAudioSession:(AVAudioSession *)audioSession",
        "[[NSNotificationCenter defaultCenter] postNotificationName:AnchatCallAudioDidDeactivate object:nil];",
      ],
    ];
    for (const [signature, line] of sites) {
      expect(added).toContain(line);
      expect(method(signature)).toContain(line);
    }
    expect(added).toContain("- (void)configureAudioSessionForCall:(NSUUID *)callUUID");
    expect(patch).not.toMatch(/^\+.* configureAudioSession\]/m);
    expect(built).not.toMatch(/ configureAudioSession\]/);
    const endAction = method("performEndCallAction:(CXEndCallAction *)action");
    expect(endAction.indexOf("AnchatCallAudioCallEnded")).toBeLessThan(
      endAction.indexOf("[action fulfill]"),
    );
    // An unknown end reason reports nothing to CallKit, so it posts no end either.
    expect(method("+ (void)endCallWithUUID:(NSString *)uuidString")).toMatch(
      /default:\s*\/\/[^\n]*\n\s*return;\s*\}[\s\S]*AnchatCallAudioPostForCall\(AnchatCallAudioCallEnded, uuid, nil\);$/,
    );
    expect(patch).toMatch(
      /^-\s+break;\n\+\s+\/\/ AnChat patch: no end was reported[^\n]*\n\+\s+return;$/m,
    );
    // And the module observes every one of them.
    for (const handler of [
      "add(.configureForCall) { $0.handleConfigureForCall }",
      "add(.callKitCallEnded) { $0.handleCallEnded }",
      "add(.callKitCallHeld) { $0.handleCallHeld }",
      "add(.callKitProviderReset) { $0.handleProviderReset }",
      "add(.callKitDidActivate) { $0.handleDidActivate }",
      "add(.callKitDidDeactivate) { $0.handleDidDeactivate }",
    ]) {
      expect(swift).toContain(handler);
    }
  });

  it("JavaScript names every call by its UUID and never ends one in the module", () => {
    const index = code("modules/anchat-call-audio/src/index.ts");
    expect(index).not.toMatch(/release/i);
    expect(index).toMatch(/prepare\(callUUID: string, isVideo: boolean\): void;/);
    expect(index).toMatch(/setRoute\(callUUID: string, route: WantedCallRoute\): void;/);
    expect(index).toMatch(/startRingback\(callUUID: string\): void;/);
    expect(index).toMatch(/stopRingback\(callUUID: string\): void;/);
    const mod = code("modules/anchat-call-audio/ios/AnchatCallAudioModule.swift");
    expect(mod).not.toMatch(/Function\("release"\)/);
    expect(mod.match(/\(callUUID: String/g)).toHaveLength(4);
    // The UUID is the CallKeep service's, never the call id.
    const driver = code("src/calling/audio/IosCallAudioDriver.ts");
    expect(driver).toMatch(
      /const callUUID = ck\.startCall\(ctx\.callId, ctx\.displayName, ctx\.isVideo\);/,
    );
    expect(driver).not.toMatch(/(prepareCallAudio|setCallAudioRoute|CallRingback)\(ctx\.callId/);
  });

  // End & Accept over a phone call: a deactivation CallKit still owed from the
  // call before landed after the answer, before JavaScript had prepared the new
  // call. It was taken for the new call's end: the session went back to the
  // system default and CallKit activated it with no microphone.
  it("the observers are registered synchronously in install(); a deactivation never forgets a call", () => {
    const swift = code("modules/anchat-call-audio/ios/CallAudioSession.swift");
    const install = swift.slice(
      swift.indexOf("func install()"),
      swift.indexOf("queue.async", swift.indexOf("func install()")),
    );
    expect(install).toContain("observe()");
    expect(swift).not.toMatch(/\bprepared\b/);
    const deact = swift.slice(
      swift.indexOf("private func handleDidDeactivate"),
      swift.indexOf("private func handleCallEnded"),
    );
    expect(deact).toContain("let plan = ledger.didDeactivate()");
    expect(deact).not.toMatch(/callEnded|providerReset|\.end\(|\.reset\(/);
    // Only CallKit's end and reset remove a call.
    expect(swift.match(/ledger\.callEnded\(/g)).toHaveLength(1);
    expect(swift.match(/ledger\.providerReset\(/g)).toHaveLength(1);
    expect(swift).toMatch(/private func handleCallEnded[\s\S]*?ledger\.callEnded\(id\)/);
    expect(swift).toMatch(/private func handleProviderReset[\s\S]*?ledger\.providerReset\(\)/);
    const ledger = code("modules/anchat-call-audio/ios/CallLedger.swift");
    const didDeactivate = ledger.slice(
      ledger.indexOf("mutating func didDeactivate()"),
      ledger.indexOf("mutating func callEnded("),
    );
    expect(didDeactivate).not.toMatch(/remove|end\(|reset\(/);
    expect(didDeactivate).toContain("returnToSystemDefault: isEmpty");
  });

  // A call id or CallKit UUID at rest in the trace file, or in the system log, is
  // metadata kept on the phone: the trace says counts and states, never a call.
  it("no trace, log or event line of the module carries a call's UUID", () => {
    const swift = code("modules/anchat-call-audio/ios/CallAudioSession.swift");
    const argsAt = (from: number): string => {
      let depth = 0;
      for (let i = swift.indexOf("(", from); i < swift.length; i++) {
        if (swift[i] === "(") depth++;
        if (swift[i] === ")" && --depth === 0) return swift.slice(from, i + 1);
      }
      throw new Error("unbalanced call");
    };
    const calls = [...swift.matchAll(/\b(trace|log\.\w+|emit\?)\(/g)].map(m => argsAt(m.index!));
    expect(calls.length).toBeGreaterThan(10);
    for (const call of calls) expect(call).not.toMatch(/uuid|\bid\b|callUUID|CallKitNote/i);
    // The fields the state and decision lines are built from name no call either.
    for (const fn of [
      "private func logState(",
      "private func emitDecision(",
      "private func sayArrival(",
    ]) {
      const start = swift.indexOf(fn);
      expect(start).toBeGreaterThanOrEqual(0);
      expect(swift.slice(start, swift.indexOf("\n  }\n", start))).not.toMatch(
        /uuid|\bid\b|callUUID/i,
      );
    }
  });

  it("the ledger's Swift tests run in pnpm verify", () => {
    const pkg = JSON.parse(read("package.json"));
    expect(pkg.scripts["call-audio:ledger:test"]).toMatch(
      /^cd modules\/anchat-call-audio && swift test\b/,
    );
    expect(pkg.scripts.verify).toMatch(/&& pnpm call-audio:ledger:test &&/);
  });

  it("the ledger is Foundation only and has its own Swift tests", () => {
    const ledger = read("modules/anchat-call-audio/ios/CallLedger.swift");
    expect([...ledger.matchAll(/^import (\w+)/gm)].map(m => m[1])).toEqual(["Foundation"]);
    const pkg = read("modules/anchat-call-audio/Package.swift");
    expect(pkg).toMatch(/sources: \["CallLedger\.swift"\]/);
    const tests = read("modules/anchat-call-audio/ledger-tests/CallLedgerTests.swift");
    expect(tests).toContain("func testAnOwedDeactivationAfterTheAnswerKeepsTheCall()");
    // The podspec builds every Swift file of ios/, the ledger with it, and not the package.
    expect(read("modules/anchat-call-audio/ios/AnchatCallAudio.podspec")).toContain(
      's.source_files = "*.{h,m,swift}"',
    );
  });
});
