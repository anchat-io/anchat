/**
 * A voice memo the system stops ends there, on iOS, and the composer follows it.
 *
 * The iOS recorder (`AudioEngineRecorder.swift`) used to observe nothing: a call ringing
 * mid-memo stopped its engine, the tap went quiet, no event reached JS, and the composer
 * stayed "recording". The Swift side compiles only in the iOS build, so its rule is held
 * here by its source:
 *
 *   1. the three ways the system stops the engine are observed: an interruption's `.began`,
 *      a configuration change that left the engine stopped, a media-services reset;
 *   2. the take ends ONCE (recording -> finishing -> finished) and a stop after the system's
 *      end returns the kept outcome; a take the system ended before any sound keeps no file;
 *   3. nothing on the end path touches the audio session: a call may own it now;
 *   4. the module sends "ended" for its current take only, and the stop's result says
 *      `endedBySystem`;
 *   5. the composer ends the take on the event for that take only, claims the stop once, and
 *      skips its closing audio-mode reset after a take the system ended.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (path: string) => readFileSync(join(__dirname, "..", "..", path), "utf8");
const recorder = read("modules/react-native-voice-fx/ios/AudioEngineRecorder.swift");
const voiceFxModule = read("modules/react-native-voice-fx/ios/VoiceFxModule.swift");
const chatInput = read("src/ui/ChatInput/ChatInput.tsx");

/** The source of a Swift function, from its declaration to the next one at the same depth. */
function swiftFunction(source: string, declaration: string): string {
  const start = source.indexOf(declaration);
  if (start < 0) throw new Error(`no ${declaration}`);
  const rest = source.slice(start + declaration.length);
  const next = rest.search(/\n {4}(private |static |)(func|init|deinit|var|let|enum|struct)\b/);
  return declaration + (next < 0 ? rest : rest.slice(0, next));
}

describe("the iOS recorder ends a take the system stopped", () => {
  it("observes the three ways the system stops the engine", () => {
    const observe = swiftFunction(recorder, "private func observeSystemEnds()");
    // MUTATION: an observer dropped — that end leaves the composer "recording" for good.
    expect(observe).toMatch(/forName: AVAudioSession\.interruptionNotification/);
    expect(observe).toMatch(/InterruptionType\(rawValue: raw\) == \.began/);
    expect(observe).toMatch(/forName: \.AVAudioEngineConfigurationChange,\s*object: engine/);
    expect(observe).toMatch(/!self\.engine\.isRunning/);
    expect(observe).toMatch(/forName: AVAudioSession\.mediaServicesWereResetNotification/);
    expect(observe.match(/endBySystem\("/g)).toHaveLength(3);
    // Added when the take starts, removed when it ends and when the recorder goes.
    expect(swiftFunction(recorder, "func start() throws")).toMatch(/observeSystemEnds\(\)/);
    expect(swiftFunction(recorder, "private func endCapture()")).toMatch(/removeObservers\(\)/);
    expect(swiftFunction(recorder, "func cancel() throws")).toMatch(/removeObservers\(\)/);
    expect(swiftFunction(recorder, "deinit")).toMatch(/removeObservers\(\)/);
  });

  it("ends the take once, and a stop after the system's end gets the kept outcome", () => {
    const end = swiftFunction(recorder, "private func endBySystem(_ reason: String)");
    expect(end).toMatch(/guard phase == \.recording else/);
    expect(end).toMatch(/phase = \.finishing/);
    expect(end).toMatch(/onEnded\(reason\)/);
    const stop = swiftFunction(recorder, "func stop(_ completion:");
    // MUTATION: "Recorder is not active" after the system's end — the memo is lost.
    expect(stop).toMatch(/case \.finished:\s*let result = kept/);
    expect(stop).toMatch(/case \.finishing:\s*waiting\.append\(completion\)/);
    // A take the system ended before any sound keeps no file.
    expect(swiftFunction(recorder, "private func finishFile()")).toMatch(
      /if bySystem && self\.encodedFrameCount == 0 \{[^}]*cancelWriting\(\)/,
    );
  });

  it("never touches the audio session on the end path", () => {
    for (const name of [
      "private func endBySystem(_ reason: String)",
      "private func endCapture()",
      "private func finishFile()",
      "private func settle(",
      "private func observeSystemEnds()",
      "func stop(_ completion:",
    ]) {
      // MUTATION: a setActive / setCategory here — the session of a ringing call is changed.
      expect(swiftFunction(recorder, name)).not.toMatch(/setActive|setCategory|setMode/);
    }
  });

  it("a cancel during the finish still settles the file; a writer error leaves no partial file", () => {
    const finish = swiftFunction(recorder, "private func finishFile()");
    // MUTATION: [weak self] — a recorder let go while finishing leaves its writer open and its file.
    expect(finish).toMatch(/processingQueue\.async \{ \[self\] in/);
    expect(finish).not.toMatch(/weak self/);
    expect(finish).toMatch(
      /if let err = writer\.error \{\s*(\/\/[^\n]*\n\s*)*try\? FileManager\.default\.removeItem\(at: self\.fileURL\)\s*self\.settle\(\.failure\(err\)\)/,
    );
  });

  it("the module lets go of a recorder only for its own take, and drops an old take's `ended`", () => {
    const start = voiceFxModule.slice(
      voiceFxModule.indexOf('AsyncFunction("startRecording")'),
      voiceFxModule.indexOf("let effectType"),
    );
    // MUTATION: only an active recorder cancelled — a finished take nobody collected keeps its file.
    expect(start).toMatch(
      /if let held = self\.recorder \{\s*self\.clearCurrentTake\(\)\s*try held\.cancel\(\)\s*self\.recorder = nil/,
    );
    const stop = voiceFxModule.slice(
      voiceFxModule.indexOf('AsyncFunction("stopRecording")'),
      voiceFxModule.indexOf('AsyncFunction("cancelRecording")'),
    );
    // MUTATION: cleared unconditionally — a stop settling after a new take drops that take's recorder.
    expect(stop).toMatch(/if self\.recorder === recorder \{\s*self\.recorder = nil\s*\}/);
    expect(stop).not.toMatch(/\n\s*self\.recorder = nil\n\s*switch/);
    expect(stop.indexOf("self.clearCurrentTake()")).toBeLessThan(stop.indexOf("recorder.stop {"));
    const cancel = voiceFxModule.slice(
      voiceFxModule.indexOf('AsyncFunction("cancelRecording")'),
      voiceFxModule.indexOf('AsyncFunction("releaseAudioSession")'),
    );
    // MUTATION: not cleared — an `ended` queued before a re-acquire's cancel stops the new take.
    expect(cancel.indexOf("self.clearCurrentTake()")).toBeGreaterThan(-1);
    expect(cancel.indexOf("self.clearCurrentTake()")).toBeLessThan(
      cancel.indexOf("self.recorder?.cancel()"),
    );
  });

  it("the module sends `ended` for its current take, and the stop says endedBySystem", () => {
    expect(voiceFxModule).toMatch(/Events\("meter", "duration", "ended"\)/);
    expect(voiceFxModule).toMatch(
      /onEnded: \{ \[weak self\] reason in\s*guard let self = self, self\.isCurrentTake\(take\) else \{ return \}\s*self\.sendEvent\("ended", \["reason": reason\]\)/,
    );
    expect(voiceFxModule).toMatch(/"endedBySystem": outcome\.endedBySystem/);
  });
});

describe("the composer follows a take the system ended", () => {
  it("ends the take on the event of that take only", () => {
    // MUTATION: the take not checked — an older take's end stops the memo being recorded now.
    const onEnded = chatInput.slice(chatInput.indexOf("onEnded: reason => {"));
    expect(onEnded).toMatch(/^onEnded: reason => \{\s*if \(takeSeqRef\.current !== take\) return;/);
    // The rule decides (`endsTakeOnSystemEnd`), from the live recorder and what was captured.
    expect(onEnded).toMatch(
      /const ends = endsTakeOnSystemEnd\(\{\s*reason,\s*recorderLive: voiceFxActiveRef\.current,\s*capturedMs: actualDurationRef\.current,\s*\}\);/,
    );
    expect(onEnded).toMatch(/if \(ends\) void endTakeBySystemRef\.current\(\);/);
    expect(chatInput).toMatch(/endTakeBySystemRef\.current = \(\) => stopTakeOnce\(true\);/);
  });

  it("claims the stop once: the tap and the event never both reach the recorder", () => {
    const once = chatInput.slice(
      chatInput.indexOf("const stopTakeOnce = async"),
      chatInput.indexOf("const stopRecording = () => stopTakeOnce(false);"),
    );
    expect(once).toMatch(/if \(!takeStopRef\.current\.claim\(\)\) \{[\s\S]{0,200}?return;\s*\}/);
    expect(once).toMatch(/finally \{\s*takeStopRef\.current\.release\(\);/);
    // Every stop goes through the claim.
    expect(chatInput.match(/await voiceFx\.stopRecording\(\)/g)).toHaveLength(1);
    expect(chatInput).not.toMatch(/const stopRecording = async/);
  });

  it("knows the system ended the take from the event or from the stop's result", () => {
    expect(chatInput).toMatch(/let endedBySystem = endedBySystemEvent;/);
    expect(chatInput).toMatch(/endedBySystem = endedBySystem \|\| result\.endedBySystem === true;/);
  });

  it("skips the closing audio-mode reset after a take the system ended, and says no empty take aloud", () => {
    const end = chatInput.slice(chatInput.indexOf("const endTake = async"));
    // MUTATION: reset anyway — expo-audio sets the category of a ringing call's session.
    expect(end).toMatch(/if \(after\.resetAudioMode\) \{\s*await setAudioModeAsync\(\{/);
    expect(end.match(/setAudioModeAsync\(/g)).toHaveLength(1);
    expect(end).toMatch(/if \(after\.sayNoSound\) \{\s*showAlert\(\s*"No sound was recorded"/);
    expect(end).toMatch(
      /if \(after\.emptyIsFailure\) \{\s*logger\.error\("voicememo\.record\.captured_silence"/,
    );
  });
});
