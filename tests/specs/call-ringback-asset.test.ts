/**
 * The Android outgoing-call ringback loops.
 *
 * `startRingback("_DTMF_")` is a ToneGenerator (one cycle, then silence).
 * `"_BUNDLE_"` loops, but reads the raw resource `incallmanager_ringback` and
 * plays the system ringtone when it is missing. So the driver, the config
 * plugin that ships the resource and the plugin's registration must agree.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const ROOT = path.join(__dirname, "..", "..");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const plugin = require(path.join(ROOT, "plugins", "withCallRingbackAsset.js"));

const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

describe("Android ringback", () => {
  it("the driver starts the bundled looping ringback, not the DTMF tone", () => {
    // The app's own audio session (AndroidAppAudioSession), which the driver routes a call to.
    const src = read("src/calling/audio/AndroidAppAudioSession.ts");
    expect(src).toContain('InCallManager.startRingback("_BUNDLE_")');
    expect(src).not.toContain('startRingback("_DTMF_")');
  });

  it("the library reads the resource name the plugin writes", () => {
    const lib = read(
      "node_modules/react-native-incall-manager/android/src/main/java/com/zxcpoiu/incallmanager/InCallManagerModule.java",
    );
    expect(lib).toContain(`final String fileBundle = "${plugin.RESOURCE_NAME}"`);
  });

  it("is registered in the active config", () => {
    expect(read("app.config.js")).toContain('"./plugins/withCallRingbackAsset"');
  });

  it("copies the iOS ringback to res/raw under the exact resource name", () => {
    const android = fs.mkdtempSync(path.join(os.tmpdir(), "ringback-"));
    try {
      const dest = plugin.copyRingbackAsset(ROOT, android);
      expect(dest).toBe(path.join(android, "app/src/main/res/raw", `${plugin.RESOURCE_NAME}.wav`));
      expect(
        fs.readFileSync(dest).equals(fs.readFileSync(path.join(ROOT, plugin.SOURCE_RELATIVE))),
      ).toBe(true);
    } finally {
      fs.rmSync(android, { recursive: true, force: true });
    }
  });

  it("the iOS module ships the file the plugin copies, and the driver plays it through the module", () => {
    expect(fs.existsSync(path.join(ROOT, plugin.SOURCE_RELATIVE))).toBe(true);
    expect(read("modules/anchat-call-audio/ios/AnchatCallAudio.podspec")).toContain(
      "Resources/*.wav",
    );
    expect(read("src/calling/audio/IosCallAudioDriver.ts")).toContain("startCallRingback");
  });

  it("throws at prebuild when the source is missing", () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "ringback-empty-"));
    try {
      expect(() => plugin.copyRingbackAsset(empty, empty)).toThrow(/ringback source missing/);
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
    }
  });
});
