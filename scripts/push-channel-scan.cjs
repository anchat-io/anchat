/**
 * What each channel's build may and must hold of PUSH:
 * the App Store build is APNs, the Google Play
 * build is FCM with no ntfy foreground service, and the APK (`direct`) is ntfy
 * only and holds no Firebase or Google Play Services code at all: no class, no
 * manifest entry, no `google-services` output. That last one is a privacy
 * guarantee, so it is judged on the built APK, not taken from the sources.
 * Neither Android build holds react-native-compressor's MP3 encoder or decoder
 * (the rule `mp3`).
 *
 * Pure. `scripts/channel-check.mjs` feeds `judgeBundle` the bytes of a bundle;
 * `scripts/push-channel-apk-check.mjs` feeds `judgeApk` what it read from a
 * built APK (the manifest's component names, the classes its dex files DEFINE,
 * the file list, the resource table); `tests/specs/push-channel-check.test.ts`
 * holds the rules.
 */
const { contains } = require("./channel-scan.cjs");

/** One per transport, in that channel's `push.ts` alone (`PushChannel.sentinel`). */
const PUSH_SENTINEL = {
  apns: "ANCHAT_PUSH_SENTINEL_APNS",
  fcm: "ANCHAT_PUSH_SENTINEL_FCM",
  ntfy: "ANCHAT_PUSH_SENTINEL_NTFY",
};

/**
 * The QR scanner, in that channel's `qr.tsx` alone (`QrChannel.sentinel`): the
 * store builds scan with expo-camera (Apple's Vision, Google's ML Kit), the APK
 * with its own ZXing view. The native module names are what each side's
 * JavaScript asks the runtime for.
 */
const QR_SENTINEL = {
  camera: "ANCHAT_QR_SENTINEL_CAMERA",
  zxing: "ANCHAT_QR_SENTINEL_ZXING",
};
/** expo-camera's native module (ML Kit on Android) and the APK's ZXing view. */
const QR_CAMERA_JS = [QR_SENTINEL.camera, "ExpoCamera"];
const QR_ZXING_JS = [QR_SENTINEL.zxing, "AnchatQr"];

/** The FCM JavaScript: its sentinel, and the native module's name it asks for. */
const FCM_JS = [PUSH_SENTINEL.fcm, "AnchatFcm"];

const BUNDLE_RULES = {
  appstore: {
    required: [PUSH_SENTINEL.apns, QR_SENTINEL.camera],
    forbidden: [...FCM_JS, PUSH_SENTINEL.ntfy, ...QR_ZXING_JS],
  },
  play: {
    required: [...FCM_JS, QR_SENTINEL.camera],
    forbidden: [PUSH_SENTINEL.apns, PUSH_SENTINEL.ntfy, ...QR_ZXING_JS],
  },
  // The APK's bundle names neither expo-camera's sentinel nor its native module:
  // that scanner is Google's ML Kit (the QR rule of the owner).
  direct: {
    required: [PUSH_SENTINEL.ntfy, QR_SENTINEL.zxing],
    forbidden: [...FCM_JS, PUSH_SENTINEL.apns, ...QR_CAMERA_JS],
  },
};

/** The findings of a JS bundle (`[{ name, bytes }]`) for `channel`, in channel-scan's shape. */
function judgeBundle(channel, files) {
  const rules = BUNDLE_RULES[channel];
  if (!rules) throw new Error(`push-channel-scan: unknown channel ${JSON.stringify(channel)}`);
  const where = needle => files.filter(f => contains(f.bytes, needle)).map(f => f.name);
  const findings = [];
  for (const needle of rules.required) {
    if (where(needle).length === 0) findings.push({ kind: "missing", needle });
  }
  for (const needle of rules.forbidden) {
    const holders = where(needle);
    if (holders.length > 0) findings.push({ kind: "forbidden", needle, files: holders });
  }
  return findings;
}

/**
 * FCM itself: what receives, registers for, or configures a Firebase push. In
 * the APK each of these is a finding of the rule `fcm`.
 */
const FCM_MANIFEST = [
  /^com\.google\.firebase\.messaging\./,
  /^com\.google\.firebase\.MESSAGING_EVENT$/,
  /^com\.google\.firebase\.iid\./,
  /^com\.google\.firebase\.provider\.FirebaseInitProvider$/,
  /^com\.google\.firebase\.components\.ComponentDiscoveryService$/,
  /^com\.google\.android\.c2dm\./,
  /^expo\.modules\.anchatfcm\./,
  /^expo\.modules\.notifications\.service\.ExpoFirebaseMessagingService$/,
];
const FCM_CLASSES = [
  "com.google.firebase.messaging.",
  "com.google.firebase.iid.",
  "com.google.firebase.installations.",
  "com.google.android.gms.cloudmessaging.",
  "expo.modules.anchatfcm.",
];
/** What the `google-services` Gradle plugin leaves in an app: its file, and the resources it generates. */
const GOOGLE_SERVICES_FILE = /(^|\/)google-services\.json$/;
const GOOGLE_SERVICES_RESOURCES = ["google_app_id", "gcm_defaultSenderId"];

/**
 * Any Firebase or Google Play Services code at all, FCM or not (the rule
 * `google`): the owner's guarantee for the APK is the whole of it.
 */
const GOOGLE_CLASSES = [
  "com.google.firebase.",
  "com.google.android.gms.",
  "com.google.mlkit.",
  "com.google.android.datatransport.",
  // Google Play's Install Referrer client, expo-application's dependency.
  "com.android.installreferrer.",
];
const GOOGLE_MANIFEST = [
  /^com\.google\.firebase\b/,
  /^com\.google\.android\.gms\b/,
  /^com\.google\.mlkit\b/,
  /^com\.google\.android\.datatransport\b/,
];

/** The ntfy transport, which the Play build must not declare (Play policy: no `specialUse` service, no battery exemption). */
const NTFY_MANIFEST = [
  "expo.modules.anchatntfy.NtfyForegroundService",
  "expo.modules.anchatntfy.BootReceiver",
  "android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS",
  "android.permission.FOREGROUND_SERVICE_SPECIAL_USE",
  "android.app.PROPERTY_SPECIAL_USE_FGS_SUBTYPE",
];
/**
 * Analytics: `firebase-messaging` is the Play build's only Firebase artifact.
 * The SDK itself, not `com.google.firebase.analytics.connector`: those few
 * interfaces are firebase-messaging's own dependency and collect nothing.
 */
const ANALYTICS_CLASSES = [
  "com.google.firebase.analytics.FirebaseAnalytics",
  "com.google.android.gms.measurement.",
];

/**
 * react-native-compressor's MP3 encoder (LAME through TAndroidLame: its Java
 * wrapper and native library) and decoder (JLayer), which no Android build
 * holds (the rule `mp3`, plugins/withChannel.js `NO_MP3_MODULES`): the app
 * compresses video only.
 */
const MP3_CLASSES = ["com.naman14.androidlame.", "javazoom."];
const MP3_NATIVE_LIB = /^lib\/[^/]+\/libandroidlame\.so$/;

const PLAY_REQUIRED_MANIFEST = ["expo.modules.anchatfcm.AnchatFcmService"];
const PLAY_REQUIRED_CLASSES = [
  "expo.modules.anchatfcm.AnchatFcmService",
  "com.google.firebase.messaging.FirebaseMessagingService",
];

/** `a.b.c.D` -> `a.b.c`, cut to four segments: enough to name the library. */
function packageOf(className) {
  return className.split(".").slice(0, -1).slice(0, 4).join(".");
}

/** Classes grouped by package, most first: a finding names libraries, not ten thousand classes. */
function byPackage(classes) {
  const counts = new Map();
  for (const c of classes) counts.set(packageOf(c), (counts.get(packageOf(c)) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([pkg, n]) => `${pkg} (${n})`);
}

/**
 * Judges a built APK for `channel`. `apk` is what the caller read from it:
 *   - `manifestNames`: `[{ element, name }]`, every `android:name` of the merged manifest;
 *   - `classes`: the dotted names of the classes its dex files DEFINE (a
 *     reference to a class that is not in the APK is not the class);
 *   - `entries`: the file names in the archive;
 *   - `resources`: the bytes of `resources.arsc`.
 * Returns `[{ rule, kind: "forbidden" | "missing", what, found }]`, empty when
 * the build is right.
 */
function judgeApk(channel, apk) {
  if (channel !== "play" && channel !== "direct") {
    throw new Error(`push-channel-scan: no APK is built for ${JSON.stringify(channel)}`);
  }
  const findings = [];
  const forbid = (rule, what, found) => {
    if (found.length > 0) findings.push({ rule, kind: "forbidden", what, found });
  };
  const manifestHits = patterns =>
    apk.manifestNames
      .filter(m => patterns.some(p => (typeof p === "string" ? m.name === p : p.test(m.name))))
      .map(m => `<${m.element}> ${m.name}`);
  const classHits = prefixes => apk.classes.filter(c => prefixes.some(p => c.startsWith(p)));
  const resourceHits = names => names.filter(n => contains(apk.resources, n));

  forbid("mp3", "classes of the MP3 encoder or decoder", byPackage(classHits(MP3_CLASSES)));
  forbid(
    "mp3",
    "the LAME native library",
    apk.entries.filter(e => MP3_NATIVE_LIB.test(e)),
  );

  if (channel === "direct") {
    const fcmManifest = manifestHits(FCM_MANIFEST);
    const fcmClasses = classHits(FCM_CLASSES);
    forbid("fcm", "manifest entries of FCM", fcmManifest);
    forbid("fcm", "classes of FCM", byPackage(fcmClasses));
    forbid(
      "fcm",
      "google-services.json",
      apk.entries.filter(e => GOOGLE_SERVICES_FILE.test(e)),
    );
    forbid(
      "fcm",
      "resources the google-services plugin generates",
      resourceHits(GOOGLE_SERVICES_RESOURCES),
    );
    const seenManifest = new Set(fcmManifest);
    const seenClasses = new Set(fcmClasses);
    forbid(
      "google",
      "manifest entries of other Firebase / Google Play Services code",
      manifestHits(GOOGLE_MANIFEST).filter(m => !seenManifest.has(m)),
    );
    forbid(
      "google",
      "classes of other Firebase / Google Play Services code",
      byPackage(classHits(GOOGLE_CLASSES).filter(c => !seenClasses.has(c))),
    );
    return findings;
  }

  forbid("ntfy", "manifest entries of the ntfy transport", manifestHits(NTFY_MANIFEST));
  forbid("analytics", "classes of Firebase Analytics", byPackage(classHits(ANALYTICS_CLASSES)));
  const names = new Set(apk.manifestNames.map(m => m.name));
  const classes = new Set(apk.classes);
  const require = (what, wanted, has) => {
    const missing = wanted.filter(w => !has(w));
    if (missing.length > 0) findings.push({ rule: "fcm", kind: "missing", what, found: missing });
  };
  require("the FCM service in the manifest", PLAY_REQUIRED_MANIFEST, n => names.has(n));
  require("the FCM classes", PLAY_REQUIRED_CLASSES, c => classes.has(c));
  require("the google-services resources", ["google_app_id"], r => contains(apk.resources, r));
  return findings;
}

/**
 * The class names a dex file DEFINES (its class_defs), dotted. The format is
 * Android's "Dalvik Executable format": header offsets 0x38.. for the string,
 * type and class-def tables.
 */
function definedClasses(dex) {
  if (dex.length < 0x70 || dex.toString("latin1", 0, 3) !== "dex") {
    throw new Error("push-channel-scan: not a dex file");
  }
  const stringIdsOff = dex.readUInt32LE(0x3c);
  const typeIdsOff = dex.readUInt32LE(0x44);
  const classDefsSize = dex.readUInt32LE(0x60);
  const classDefsOff = dex.readUInt32LE(0x64);
  const stringAt = index => {
    let at = dex.readUInt32LE(stringIdsOff + index * 4);
    // The string's UTF-16 length as ULEB128, then MUTF-8 up to a zero byte.
    while (dex[at] & 0x80) at++;
    at++;
    let end = at;
    while (dex[end] !== 0) end++;
    return dex.toString("utf8", at, end);
  };
  const out = [];
  for (let i = 0; i < classDefsSize; i++) {
    const typeIndex = dex.readUInt32LE(classDefsOff + i * 32);
    const descriptor = stringAt(dex.readUInt32LE(typeIdsOff + typeIndex * 4));
    // `Lcom/example/Name;`
    out.push(descriptor.slice(1, -1).replace(/\//g, "."));
  }
  return out;
}

/**
 * Every `android:name` in `aapt2 dump xmltree --file AndroidManifest.xml`, with
 * the element it is on. That output has one `E: <element>` line per element and
 * one `A: ...:name(0x01010003)="value"` line per name attribute under it.
 */
function manifestNamesOf(xmltree) {
  const names = [];
  let element = "";
  for (const line of xmltree.split("\n")) {
    const e = line.match(/^\s*E: (\S+)/);
    if (e) {
      element = e[1];
      continue;
    }
    const a = line.match(/^\s*A: \S*:name\(0x[0-9a-f]+\)="([^"]*)"/);
    if (a) names.push({ element, name: a[1] });
  }
  return names;
}

module.exports = {
  PUSH_SENTINEL,
  QR_SENTINEL,
  BUNDLE_RULES,
  GOOGLE_CLASSES,
  MP3_CLASSES,
  judgeBundle,
  judgeApk,
  definedClasses,
  manifestNamesOf,
};
