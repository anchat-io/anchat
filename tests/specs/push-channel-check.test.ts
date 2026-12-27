/**
 * The rules a produced bundle and a BUILT APK are judged by for push
 * (scripts/push-channel-scan.cjs): the
 * APK (`direct`) holds no FCM and no other Firebase / Google Play Services code,
 * the Play build holds FCM and declares no ntfy transport, and each bundle holds
 * its own transport only. The source cannot prove what a build contains: a
 * library's own dependency puts classes in an APK no source of ours names.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(__dirname, "..", "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

interface ApkFacts {
  manifestNames: { element: string; name: string }[];
  classes: string[];
  entries: string[];
  resources: Buffer;
}
type ApkFinding = { rule: string; kind: "forbidden" | "missing"; what: string; found: string[] };

// eslint-disable-next-line @typescript-eslint/no-require-imports -- the scan is CommonJS, as the scripts load it
const scan = require("../../scripts/push-channel-scan.cjs") as {
  PUSH_SENTINEL: Record<"apns" | "fcm" | "ntfy", string>;
  judgeBundle(
    channel: string,
    files: { name: string; bytes: Buffer }[],
  ): { kind: "missing" | "forbidden"; needle: string; files?: string[] }[];
  judgeApk(channel: string, apk: ApkFacts): ApkFinding[];
  definedClasses(dex: Buffer): string[];
  manifestNamesOf(xmltree: string): { element: string; name: string }[];
};
const { PUSH_SENTINEL, judgeBundle, judgeApk, definedClasses, manifestNamesOf } = scan;
const CAMERA = "ANCHAT_QR_SENTINEL_CAMERA";
const ZXING = "ANCHAT_QR_SENTINEL_ZXING";

const file = (name: string, text: string) => ({ name, bytes: Buffer.from(text, "utf8") });
const needles = (f: ReturnType<typeof judgeBundle>) => f.map(x => `${x.kind}:${x.needle}`);

describe("what each channel's bundle holds of push", () => {
  const bundles = {
    appstore: `x;"${PUSH_SENTINEL.apns}";"${CAMERA}";requireNativeView("ExpoCamera");`,
    play: `x;"${PUSH_SENTINEL.fcm}";requireNativeModule("AnchatFcm");"${CAMERA}";requireNativeView("ExpoCamera");`,
    direct: `x;"${PUSH_SENTINEL.ntfy}";"${ZXING}";requireNativeView("AnchatQr");`,
  };

  it("passes each channel's own bundle", () => {
    for (const [channel, bundle] of Object.entries(bundles)) {
      expect([channel, judgeBundle(channel, [file("b.js", bundle)])]).toEqual([channel, []]);
    }
  });

  it("refuses the FCM code in the APK's bundle", () => {
    const fcmOnly = `"${PUSH_SENTINEL.fcm}";requireNativeModule("AnchatFcm");`;
    const findings = judgeBundle("direct", [file("d.js", bundles.direct + fcmOnly)]);
    // MUTATION: the FCM needles dropped from the APK's rules - its bundle may ask for the Firebase module.
    expect(needles(findings)).toEqual([`forbidden:${PUSH_SENTINEL.fcm}`, "forbidden:AnchatFcm"]);
  });

  it("refuses expo-camera's scanner (ML Kit) in the APK's bundle, and the ZXing view in a store bundle", () => {
    const camera = `"${CAMERA}";requireNativeView("ExpoCamera");`;
    // MUTATION: the camera needles dropped from the APK's rules - its bundle may scan with Google's ML Kit.
    expect(needles(judgeBundle("direct", [file("d.js", bundles.direct + camera)]))).toEqual([
      `forbidden:${CAMERA}`,
      "forbidden:ExpoCamera",
    ]);
    const zxing = `"${ZXING}";requireNativeView("AnchatQr");`;
    for (const channel of ["appstore", "play"] as const) {
      // MUTATION: the ZXing needles dropped from the store builds' rules - a store bundle holds both scanners.
      expect(needles(judgeBundle(channel, [file("s.js", bundles[channel] + zxing)]))).toEqual([
        `forbidden:${ZXING}`,
        "forbidden:AnchatQr",
      ]);
    }
  });

  it("refuses the ntfy transport in the Play bundle, and any other transport in the App Store's", () => {
    const ntfyOnly = `"${PUSH_SENTINEL.ntfy}";`;
    expect(needles(judgeBundle("play", [file("p.js", bundles.play + ntfyOnly)]))).toEqual([
      `forbidden:${PUSH_SENTINEL.ntfy}`,
    ]);
    const fcmOnly = `"${PUSH_SENTINEL.fcm}";requireNativeModule("AnchatFcm");`;
    expect(needles(judgeBundle("appstore", [file("a.js", bundles.appstore + fcmOnly)]))).toEqual([
      `forbidden:${PUSH_SENTINEL.fcm}`,
      "forbidden:AnchatFcm",
    ]);
  });

  it("cannot pass vacuously: a bundle without its own transport is a finding", () => {
    // MUTATION: `required` ignored - a Play bundle that registers nothing passes.
    expect(needles(judgeBundle("play", [file("empty.js", "")]))).toEqual([
      `missing:${PUSH_SENTINEL.fcm}`,
      "missing:AnchatFcm",
      `missing:${CAMERA}`,
    ]);
    expect(needles(judgeBundle("direct", [file("empty.js", "")]))).toEqual([
      `missing:${PUSH_SENTINEL.ntfy}`,
      `missing:${ZXING}`,
    ]);
  });

  it("channel-check judges payments and push together, and hands an .apk to the APK check", () => {
    const check = read("scripts/channel-check.mjs");
    // With the variant's developer tools beside them (scripts/variant-scan.cjs).
    expect(check).toMatch(
      /return \[\s*\.\.\.judgePayments\(channel, files, opts\),\s*\.\.\.judgePush\(channel, files\),\s*\.\.\.judgeVariant\(bundleVariant\(\), files\),\s*\];/,
    );
    expect(check).toContain('join(ROOT, "scripts", "push-channel-apk-check.mjs"), file, channel');
    // MUTATION: the bundle's rules over an artifact's native files — expo-camera's classes,
    // linked in the APK by design, fail a correct APK.
    expect(check).toContain("const bundles = files.filter(f => isBundle(f.name));");
    expect(check).toContain("...judgePush(channel, bundles),");
    // MUTATION: the push check's failure not carried - `channel:check:artifact` passes an APK holding Firebase.
    expect(check).toContain("return ok && push.status === 0;");
    const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> };
    expect(pkg.scripts["push:check:apk"]).toBe("node scripts/push-channel-apk-check.mjs");
  });
});

describe("what a built APK holds of push", () => {
  const clean = (): ApkFacts => ({
    manifestNames: [
      { element: "application", name: "com.example.anchat.MainApplication" },
      { element: "service", name: "expo.modules.anchatntfy.NtfyForegroundService" },
      { element: "receiver", name: "expo.modules.anchatntfy.BootReceiver" },
      { element: "uses-permission", name: "android.permission.FOREGROUND_SERVICE_SPECIAL_USE" },
    ],
    classes: ["com.example.anchat.MainActivity", "expo.modules.anchatntfy.WakeDispatch"],
    entries: ["AndroidManifest.xml", "classes.dex", "resources.arsc"],
    resources: Buffer.from("app_name"),
  });
  const rules = (f: ApkFinding[]) => f.map(x => `${x.rule}:${x.kind}:${x.what}`);

  it("passes an APK that holds the ntfy transport and nothing of Google", () => {
    expect(judgeApk("direct", clean())).toEqual([]);
  });

  it("refuses FCM in the APK: a manifest entry, a class, the config file, a generated resource", () => {
    const apk = clean();
    apk.manifestNames.push(
      { element: "service", name: "com.google.firebase.messaging.FirebaseMessagingService" },
      { element: "uses-permission", name: "com.google.android.c2dm.permission.RECEIVE" },
      { element: "service", name: "expo.modules.anchatfcm.AnchatFcmService" },
    );
    apk.classes.push(
      "com.google.firebase.messaging.FirebaseMessaging",
      "com.google.firebase.messaging.RemoteMessage",
      "expo.modules.anchatfcm.AnchatFcmService",
    );
    apk.entries.push("assets/google-services.json");
    apk.resources = Buffer.from("app_name google_app_id", "utf16le");
    const findings = judgeApk("direct", apk);
    // MUTATION: the APK's FCM rules emptied - the privacy guarantee is a convention again.
    expect(rules(findings)).toEqual([
      "fcm:forbidden:manifest entries of FCM",
      "fcm:forbidden:classes of FCM",
      "fcm:forbidden:google-services.json",
      "fcm:forbidden:resources the google-services plugin generates",
    ]);
    expect(findings[0].found).toEqual([
      "<service> com.google.firebase.messaging.FirebaseMessagingService",
      "<uses-permission> com.google.android.c2dm.permission.RECEIVE",
      "<service> expo.modules.anchatfcm.AnchatFcmService",
    ]);
    // Classes are named by library, with how many.
    expect(findings[1].found).toEqual([
      "com.google.firebase.messaging (2)",
      "expo.modules.anchatfcm (1)",
    ]);
  });

  it("refuses any other Firebase or Google Play Services code in the APK, under its own rule", () => {
    const apk = clean();
    apk.classes.push(
      "com.google.android.gms.common.GoogleApiAvailability",
      "com.google.mlkit.vision.barcode.BarcodeScanner",
      "com.google.firebase.components.ComponentRuntime",
    );
    apk.manifestNames.push({
      element: "provider",
      name: "com.google.mlkit.common.internal.MlKitInitProvider",
    });
    // MUTATION: only FCM judged - Play Services brought by another library ships in the APK unseen.
    expect(rules(judgeApk("direct", apk))).toEqual([
      "google:forbidden:manifest entries of other Firebase / Google Play Services code",
      "google:forbidden:classes of other Firebase / Google Play Services code",
    ]);
  });

  it("passes the APK's own scanner: CameraX, ZXing and its view, with expo-camera's classes inert", () => {
    const apk = clean();
    apk.manifestNames.push({ element: "uses-permission", name: "android.permission.CAMERA" });
    apk.classes.push(
      "expo.modules.anchatqr.AnchatQrView",
      "androidx.camera.core.ImageAnalysis",
      "com.google.zxing.qrcode.QRCodeReader",
      // expo-camera stays linked and its classes ship: they name ML Kit types, but
      // the library is not resolved, so no class of it is DEFINED.
      "expo.modules.camera.CameraViewModule",
    );
    // MUTATION: ZXing's `com.google.zxing` namespace added to the rules - the chosen decoder is refused.
    expect(judgeApk("direct", apk)).toEqual([]);
  });

  it("refuses expo-camera's scanner in the APK: ML Kit's barcode scanning, Play Services' code scanner, the telemetry transport", () => {
    const apk = clean();
    apk.classes.push(
      "com.google.mlkit.vision.barcode.BarcodeScanning",
      "com.google.android.gms.internal.mlkit_vision_barcode.zzabc",
      "com.google.android.gms.common.api.GoogleApi",
      "com.google.android.datatransport.runtime.TransportRuntime",
    );
    apk.manifestNames.push({
      element: "service",
      name: "com.google.mlkit.common.internal.MlKitComponentDiscoveryService",
    });
    const findings = judgeApk("direct", apk);
    // MUTATION: ML Kit / Play Services taken off the APK's `google` rule - the scanner ships in the APK again.
    expect(rules(findings)).toEqual([
      "google:forbidden:manifest entries of other Firebase / Google Play Services code",
      "google:forbidden:classes of other Firebase / Google Play Services code",
    ]);
    expect(findings[1].found).toEqual([
      "com.google.android.gms (2)",
      "com.google.mlkit.vision (1)",
      "com.google.android.datatransport (1)",
    ]);
  });

  const playApk = (): ApkFacts => ({
    manifestNames: [
      { element: "service", name: "expo.modules.anchatfcm.AnchatFcmService" },
      { element: "action", name: "com.google.firebase.MESSAGING_EVENT" },
      { element: "service", name: "expo.modules.anchatntfy.AnchatMailboxTaskService" },
      { element: "service", name: "expo.modules.anchatntfy.CallMediaForegroundService" },
    ],
    classes: [
      "expo.modules.anchatfcm.AnchatFcmService",
      "com.google.firebase.messaging.FirebaseMessagingService",
      // Dead code in a Play build: the class is compiled, the manifest does not declare it.
      "expo.modules.anchatntfy.NtfyForegroundService",
      // firebase-messaging's own dependency: interfaces, not the analytics SDK.
      "com.google.firebase.analytics.connector.AnalyticsConnector",
    ],
    entries: ["AndroidManifest.xml", "classes.dex", "resources.arsc"],
    resources: Buffer.from("google_app_id"),
  });

  it("passes a Play APK that holds FCM and declares no ntfy transport", () => {
    expect(judgeApk("play", playApk())).toEqual([]);
  });

  it("refuses the ntfy foreground service, the boot receiver and the two permissions in the Play APK", () => {
    const apk = playApk();
    apk.manifestNames.push(
      { element: "service", name: "expo.modules.anchatntfy.NtfyForegroundService" },
      { element: "property", name: "android.app.PROPERTY_SPECIAL_USE_FGS_SUBTYPE" },
      { element: "receiver", name: "expo.modules.anchatntfy.BootReceiver" },
      { element: "uses-permission", name: "android.permission.FOREGROUND_SERVICE_SPECIAL_USE" },
      {
        element: "uses-permission",
        name: "android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS",
      },
    );
    const findings = judgeApk("play", apk);
    // MUTATION: the Play rules emptied - a specialUse service and the battery exemption ship to Play.
    expect(rules(findings)).toEqual(["ntfy:forbidden:manifest entries of the ntfy transport"]);
    expect(findings[0].found).toHaveLength(5);
  });

  it("requires FCM in the Play APK, configured, and refuses analytics", () => {
    const apk = playApk();
    apk.manifestNames = apk.manifestNames.slice(2);
    apk.classes = ["com.google.android.gms.measurement.AppMeasurement"];
    apk.resources = Buffer.from("app_name");
    expect(rules(judgeApk("play", apk))).toEqual([
      "analytics:forbidden:classes of Firebase Analytics",
      "fcm:missing:the FCM service in the manifest",
      "fcm:missing:the FCM classes",
      "fcm:missing:the google-services resources",
    ]);
  });

  it("refuses expo-application's Install Referrer client in the APK, and leaves it to the Play build", () => {
    const apk = clean();
    apk.classes.push(
      "com.android.installreferrer.api.InstallReferrerClient",
      "com.android.installreferrer.api.ReferrerDetails",
      // expo-application's own module stays: it names the client in one function only.
      "expo.modules.application.ApplicationModule",
    );
    const findings = judgeApk("direct", apk);
    // MUTATION: the Install Referrer prefix dropped - build 108's APK passes with it.
    expect(rules(findings)).toEqual([
      "google:forbidden:classes of other Firebase / Google Play Services code",
    ]);
    expect(findings[0].found).toEqual(["com.android.installreferrer.api (2)"]);
    const play = playApk();
    play.classes.push("com.android.installreferrer.api.InstallReferrerClient");
    expect(judgeApk("play", play)).toEqual([]);
  });

  it("refuses the MP3 encoder and decoder in both Android builds, keeping the video compressor", () => {
    const mp3 = (apk: ApkFacts) => {
      apk.classes.push(
        "com.naman14.androidlame.AndroidLame",
        "javazoom.jl.converter.Converter",
        "javazoom.jl.decoder.Decoder",
        "com.reactnativecompressor.Video.VideoMain",
      );
      apk.entries.push("lib/arm64-v8a/libandroidlame.so", "lib/arm64-v8a/libsqlcipher.so");
      return apk;
    };
    for (const [channel, apk] of [
      ["direct", mp3(clean())],
      ["play", mp3(playApk())],
    ] as const) {
      const findings = judgeApk(channel, apk);
      // MUTATION: the rule judged for one channel only - the other ships LAME and JLayer.
      expect([channel, rules(findings)]).toEqual([
        channel,
        [
          "mp3:forbidden:classes of the MP3 encoder or decoder",
          "mp3:forbidden:the LAME native library",
        ],
      ]);
      expect(findings[0].found).toEqual([
        "com.naman14.androidlame (1)",
        "javazoom.jl.converter (1)",
        "javazoom.jl.decoder (1)",
      ]);
      expect(findings[1].found).toEqual(["lib/arm64-v8a/libandroidlame.so"]);
    }
    // The video compressor's own classes are not a finding.
    const videoOnly = clean();
    videoOnly.classes.push("com.reactnativecompressor.Video.VideoMain");
    expect(judgeApk("direct", videoOnly)).toEqual([]);
  });

  it("no APK is built for the App Store channel", () => {
    expect(() => judgeApk("appstore", clean())).toThrow(/no APK is built/);
  });
});

describe("reading an APK", () => {
  /** A minimal dex: a header, two strings, two types, ONE class definition (the second type is only referred to). */
  function dexOf(defined: string, referenced: string): Buffer {
    const strings = [defined, referenced].map(s => Buffer.from(`\x00${s}\x00`, "latin1"));
    const header = Buffer.alloc(0x70);
    header.write("dex\n035\0", 0, "latin1");
    const stringIdsOff = 0x70;
    const typeIdsOff = stringIdsOff + 8;
    const classDefsOff = typeIdsOff + 8;
    const dataOff = classDefsOff + 32;
    header.writeUInt32LE(2, 0x38);
    header.writeUInt32LE(stringIdsOff, 0x3c);
    header.writeUInt32LE(2, 0x40);
    header.writeUInt32LE(typeIdsOff, 0x44);
    header.writeUInt32LE(1, 0x60);
    header.writeUInt32LE(classDefsOff, 0x64);
    const stringIds = Buffer.alloc(8);
    stringIds.writeUInt32LE(dataOff, 0);
    stringIds.writeUInt32LE(dataOff + strings[0].length, 4);
    const typeIds = Buffer.alloc(8);
    typeIds.writeUInt32LE(0, 0);
    typeIds.writeUInt32LE(1, 4);
    const classDefs = Buffer.alloc(32);
    classDefs.writeUInt32LE(0, 0);
    // The length prefix is a ULEB128 the reader skips; one byte for a short name.
    strings.forEach((s, i) => s.writeUInt8([defined, referenced][i].length, 0));
    return Buffer.concat([header, stringIds, typeIds, classDefs, ...strings]);
  }

  it("lists the classes a dex DEFINES, not the ones it only refers to", () => {
    const dex = dexOf(
      "Lexpo/modules/notifications/PushTokenModule;",
      "Lcom/google/firebase/messaging/FirebaseMessaging;",
    );
    // MUTATION: every type listed - a reference to a class that is not in the APK reads as the class.
    expect(definedClasses(dex)).toEqual(["expo.modules.notifications.PushTokenModule"]);
    expect(() => definedClasses(Buffer.from("PK\x03\x04"))).toThrow(/not a dex file/);
  });

  it("reads every android:name of an aapt2 manifest dump, with its element", () => {
    const dump = [
      "N: android=http://schemas.android.com/apk/res/android (line=1)",
      "  E: manifest (line=1)",
      '    A: package="com.example.anchat.dev" (Raw: "com.example.anchat.dev")',
      "    E: uses-permission (line=3)",
      '      A: http://schemas.android.com/apk/res/android:name(0x01010003)="android.permission.INTERNET" (Raw: "android.permission.INTERNET")',
      "    E: application (line=10)",
      "      E: service (line=12)",
      '        A: http://schemas.android.com/apk/res/android:name(0x01010003)="expo.modules.anchatntfy.NtfyForegroundService" (Raw: "expo.modules.anchatntfy.NtfyForegroundService")',
      "        A: http://schemas.android.com/apk/res/android:exported(0x01010010)=false",
      "        E: property (line=13)",
      '          A: http://schemas.android.com/apk/res/android:name(0x01010003)="android.app.PROPERTY_SPECIAL_USE_FGS_SUBTYPE" (Raw: "android.app.PROPERTY_SPECIAL_USE_FGS_SUBTYPE")',
    ].join("\n");
    expect(manifestNamesOf(dump)).toEqual([
      { element: "uses-permission", name: "android.permission.INTERNET" },
      { element: "service", name: "expo.modules.anchatntfy.NtfyForegroundService" },
      { element: "property", name: "android.app.PROPERTY_SPECIAL_USE_FGS_SUBTYPE" },
    ]);
  });

  it("the APK script reads the manifest with aapt2 and refuses to pass on one it could not read", () => {
    const script = read("scripts/push-channel-apk-check.mjs");
    expect(script).toContain('["dump", "xmltree", "--file", "AndroidManifest.xml", apkPath]');
    // MUTATION: an empty dump judged - an aapt2 whose output changed makes every APK clean.
    expect(script).toMatch(/if \(apk\.manifestNames\.length === 0\)\s*fail\(/);
    expect(script).toMatch(/if \(dexFiles\.length === 0\) fail\(/);
  });
});
