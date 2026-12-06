/**
 * The react-native-webrtc patch carries the native half of a mute: the OS microphone indicator goes out only when the audio device
 * module stops, on Android. Java cannot run here (it needs a device build);
 * this holds that the patch is the build's (registered, with the hash the
 * lockfile pins) and still says its calls, plus the older PiP hunk it extends.
 * The mute has no iOS half: Apple's input mute left the indicator on, and the iOS release is the app's own audio device.
 *
 * The iOS sections are the degradation preference: the stock bridge
 * assigned the JS string ("BALANCED") to RTCRtpParameters.degradationPreference,
 * an NSNumber, which libwebrtc read as 0 = RTCDegradationPreferenceDisabled, so
 * every setParameters turned the iPhone's own adaptation off (960x540 at QP 51
 * for ~40 s). The patch maps each name to the RTCDegradationPreference of the
 * bundled framework (JitsiWebRTC 124.0.2, WebRTC.framework/Headers/
 * RTCRtpParameters.h: Disabled, MaintainFramerate, MaintainResolution, Balanced),
 * refuses any other name (the promise rejects), and reads the number back as the
 * same name.
 *
 * MUTATIONS (each fails the named case, on a copy of the patch):
 *   - `setAudioRecording(enabled)` dropped from the module method → "stops the Android device module"
 *   - `setAudioRecording(microphoneCaptureEnabled)` dropped from peerConnectionInit → "applies the choice to a connection created later"
 *   - a microphone change put in an iOS section                     → "has no iOS half of the mute"
 *   - the string assigned to the property again                     → "maps every name to its RTCDegradationPreference"
 *   - `return nil` of an unknown name replaced by a default         → "refuses an unknown name"
 *   - the read-back serializing the NSNumber itself                 → "reads the number back as its name"
 *   - the patch edited without the lockfile                         → "is the patch pnpm installs"
 *   - the PiP placeholder option not read by the view manager       → "the iOS PiP window draws the person's picture while it has no video"
 *   - the picture read lazily from the protected file                → "the iOS PiP window draws the person's picture while it has no video"
 *
 * The iOS PiP placeholder (follow-up A): the stock window drew
 * nothing of its own while it had no video track (the other side's camera off);
 * the patch draws the person's picture from a decrypted local file the app hands
 * in `iosPIP.placeholder.imagePath`, read into memory at once (the file is
 * protected while the phone is locked), or their initials from its `name`.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(__dirname, "..", "..");
const PATCH_PATH = "patches/react-native-webrtc.patch";

function pnpmPatchHash(content: string): string {
  return createHash("sha256").update(content.replace(/\r\n/g, "\n")).digest("hex");
}

const patch = readFileSync(join(ROOT, PATCH_PATH), "utf8");
const lock = readFileSync(join(ROOT, "pnpm-lock.yaml"), "utf8");
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
  pnpm: { patchedDependencies: Record<string, string> };
};

/** The added lines of one file's section of the patch. */
function added(path: string): string {
  const chunk = patch.split(/^diff --git /m).find(c => c.startsWith(`a/${path} `)) ?? "";
  return chunk
    .split("\n")
    .filter(l => l.startsWith("+") && !l.startsWith("+++"))
    .map(l => l.slice(1))
    .join("\n");
}

describe("react-native-webrtc.patch", () => {
  it("is the patch pnpm installs", () => {
    expect(pkg.pnpm.patchedDependencies["react-native-webrtc"]).toBe(PATCH_PATH);
    // One entry for the package: a second, versioned one would double-apply.
    expect(
      Object.keys(pkg.pnpm.patchedDependencies).filter(k => k.startsWith("react-native-webrtc")),
    ).toEqual(["react-native-webrtc"]);
    const m = /\n {2}react-native-webrtc:\n {4}hash: ([a-z0-9]+)\n {4}path: (\S+)/.exec(lock);
    expect(m?.[2]).toBe(PATCH_PATH);
    expect(m?.[1]).toBe(pnpmPatchHash(patch));
  });

  it("keeps the PiP hunk it extends", () => {
    expect(added("android/src/main/java/com/oney/WebRTCModule/WebRTCModule.java")).toContain(
      "public MediaStream getStreamForReactTag(String streamReactTag) {",
    );
  });

  const java = added("android/src/main/java/com/oney/WebRTCModule/WebRTCModule.java");

  it("stops the Android device module on every open connection", () => {
    expect(java).toMatch(
      /public void setMicrophoneCaptureEnabled\(boolean enabled, Promise promise\) \{\n\s*ThreadUtils\.runOnExecutor\(/,
    );
    expect(java).toMatch(/microphoneCaptureEnabled = enabled;/);
    expect(java).toMatch(/peerConnection\.setAudioRecording\(enabled\);/);
    expect(java).toMatch(/result\.putBoolean\("applied", applied > 0\);/);
    expect(java).toMatch(/promise\.reject\(e\);/);
  });

  it("applies the choice to a connection created later", () => {
    expect(java).toMatch(/peerConnection\.setAudioRecording\(microphoneCaptureEnabled\);/);
  });

  it("has no iOS half of the mute (the app's own audio device owns it)", () => {
    const iosSections = patch
      .split(/^diff --git /m)
      .filter(c => c.startsWith("a/ios/"))
      .map(c => c.slice(0, c.indexOf(" ")));
    expect(iosSections).toEqual([
      "a/ios/RCTWebRTC/SerializeUtils.h",
      "a/ios/RCTWebRTC/SerializeUtils.m",
      "a/ios/RCTWebRTC/WebRTCModule+Transceivers.m",
      "a/ios/RCTWebRTC/PIPController.h",
      "a/ios/RCTWebRTC/PIPController.m",
      "a/ios/RCTWebRTC/RTCVideoViewManager.m",
    ]);
    for (const f of iosSections) {
      expect(added(f.slice(2))).not.toMatch(/AudioRecording|microphone|Microphone/);
    }
  });

  it("the iOS PiP window draws the person's picture while it has no video", () => {
    const manager = added("ios/RCTWebRTC/RTCVideoViewManager.m");
    expect(manager).toContain('NSDictionary *placeholder = pipOptions[@"placeholder"];');
    expect(manager).toContain("[_pipController setPlaceholderName:");
    const controller = added("ios/RCTWebRTC/PIPController.m");
    // In memory at once: the decrypted copy is NSFileProtectionComplete.
    expect(controller).toContain("[UIImage imageWithContentsOfFile:path]");
    // The initials when there is no picture, or it does not decode.
    expect(controller).toContain("_placeholderInitials.hidden = image != nil;");
    expect(controller).toContain("[self buildPlaceholder];");
    expect(added("ios/RCTWebRTC/PIPController.h")).toContain(
      "- (void)setPlaceholderName:(NSString *)name imagePath:(NSString *)imagePath;",
    );
  });

  describe("iOS degradation preference", () => {
    const utils = added("ios/RCTWebRTC/SerializeUtils.m");
    const transceivers = added("ios/RCTWebRTC/WebRTCModule+Transceivers.m");

    it("maps every name to its RTCDegradationPreference", () => {
      for (const [name, value] of [
        ["DISABLED", "Disabled"],
        ["MAINTAIN_FRAMERATE", "MaintainFramerate"],
        ["MAINTAIN_RESOLUTION", "MaintainResolution"],
        ["BALANCED", "Balanced"],
      ]) {
        expect(utils).toMatch(
          new RegExp(
            `isEqualToString:@"${name}"\\]\\) \\{\\n\\s*return @\\(RTCDegradationPreference${value}\\);`,
          ),
        );
      }
      expect(transceivers).toMatch(
        /NSNumber \*preference = \[SerializeUtils parseDegradationPreference:degradation\];/,
      );
      expect(transceivers).toMatch(/params\.degradationPreference = preference;/);
      // The stock line, the string assigned to the NSNumber property, is gone.
      expect(patch).toMatch(
        /^-\s*params\.degradationPreference = \[options objectForKey:@"degradationPreference"\];$/m,
      );
    });

    it("refuses an unknown name", () => {
      expect(utils).toMatch(
        /return @\(RTCDegradationPreferenceBalanced\);\n\s*\}\n\s*return nil;\n\}/,
      );
      expect(transceivers).toMatch(
        /if \(preference == nil\) \{\n\s*\*refusal = \[NSString stringWithFormat:@"setParameters: unknown degradationPreference %@", degradation\];\n\s*return nil;/,
      );
      expect(transceivers).toMatch(
        /if \(updated == nil\) \{\n\s*reject\(@"E_INVALID", refusal, nil\);\n\s*return;/,
      );
    });

    it("reads the number back as its name", () => {
      expect(utils).toMatch(
        /paramsDictionary\[@"degradationPreference"\] =\n\s*\[SerializeUtils serializeDegradationPreference:params\.degradationPreference\];/,
      );
      for (const [value, name] of [
        ["Disabled", "DISABLED"],
        ["MaintainFramerate", "MAINTAIN_FRAMERATE"],
        ["MaintainResolution", "MAINTAIN_RESOLUTION"],
        ["Balanced", "BALANCED"],
      ]) {
        expect(utils).toMatch(
          new RegExp(`case RTCDegradationPreference${value}:\\n\\s*return @"${name}";`),
        );
      }
      expect(patch).toMatch(
        /^-\s*paramsDictionary\[@"degradationPreference"\] = params\.degradationPreference;$/m,
      );
    });
  });
});
