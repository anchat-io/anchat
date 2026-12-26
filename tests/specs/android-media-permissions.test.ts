/**
 * AnChat only SAVES to the library, so the Android manifest must not
 * carry the read permissions the expo-media-library plugin adds. The blocked
 * list in app.config.js is what removes them; this holds it there.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const config = readFileSync(join(__dirname, "..", "..", "app.config.js"), "utf8");
const blocked = config.match(/blockedPermissions: \[([\s\S]*?)\]/)?.[1] ?? "";

describe("no media read permissions on Android", () => {
  it.each([
    "READ_MEDIA_IMAGES",
    "READ_MEDIA_VIDEO",
    "READ_MEDIA_AUDIO",
    "READ_MEDIA_VISUAL_USER_SELECTED",
    "READ_EXTERNAL_STORAGE",
    "WRITE_EXTERNAL_STORAGE",
  ])("%s stays blocked", name => {
    // MUTATION: the entry removed from blockedPermissions.
    expect(blocked).toContain(`"android.permission.${name}"`);
  });

  it("the app's floor is API 34, where saving needs none of them", () => {
    // The module's save-only path asks for no permission from API 33; a lower floor
    // would need WRITE_EXTERNAL_STORAGE back for the API levels below 29.
    expect(config).toMatch(/minSdkVersion: 34/);
  });

  it("none of them is also asked for in the permissions list", () => {
    const asked = config.match(/permissions: \[([\s\S]*?)\],/)?.[1] ?? "";
    expect(asked).not.toMatch(/READ_MEDIA|READ_EXTERNAL|WRITE_EXTERNAL/);
  });
});

describe("No permission nothing uses", () => {
  it.each([
    "android.permission.CALL_PHONE",
    "android.permission.READ_PHONE_STATE",
    "android.permission.READ_PHONE_NUMBERS",
    "android.permission.FOREGROUND_SERVICE_PHONE_CALL",
    "android.permission.SYSTEM_ALERT_WINDOW",
    "com.google.android.finsky.permission.BIND_GET_INSTALL_REFERRER_SERVICE",
    "android.permission.USE_FINGERPRINT",
  ])("%s stays blocked and is not asked for", name => {
    // MUTATION: the entry removed from blockedPermissions — a library's manifest
    // brings it back.
    expect(blocked).toContain(`"${name}"`);
    const asked = config.match(/permissions: \[([\s\S]*?)\],/)?.[1] ?? "";
    expect(asked).not.toContain(`"${name.replace("android.permission.", "")}"`);
  });

  it("MANAGE_OWN_CALLS alone of the phone set: the call module declares it and nothing blocks it", () => {
    // An answered or placed call is told to the system's call stack as a self-managed call
    // (CallTelecom.kt), so a phone call in progress is put on hold. A normal permission: never
    // asked for.
    // MUTATION: blocked again — the account cannot register and no phone call is ever held.
    const ntfy = readFileSync(
      join(__dirname, "..", "..", "modules/anchat-ntfy/android/src/main/AndroidManifest.xml"),
      "utf8",
    );
    expect(ntfy).toContain(
      '<uses-permission android:name="android.permission.MANAGE_OWN_CALLS" />',
    );
    expect(blocked).not.toContain('"android.permission.MANAGE_OWN_CALLS"');
    const asked = config.match(/permissions: \[([\s\S]*?)\],/)?.[1] ?? "";
    expect(asked).not.toContain('"MANAGE_OWN_CALLS"');
  });

  it("the system's call stack is optional: a phone without it installs and calls as before", () => {
    const ntfy = readFileSync(
      join(__dirname, "..", "..", "modules/anchat-ntfy/android/src/main/AndroidManifest.xml"),
      "utf8",
    );
    // MUTATION: required — the app no longer installs on a phone without the call stack.
    expect(ntfy).toMatch(
      /<uses-feature android:name="android\.software\.telecom" android:required="false" \/>/,
    );
  });

  it("the call's service is never of type phoneCall, which would need one back", () => {
    const ntfy = readFileSync(
      join(__dirname, "..", "..", "modules/anchat-ntfy/android/src/main/AndroidManifest.xml"),
      "utf8",
    );
    expect(ntfy).not.toMatch(/foregroundServiceType="[^"]*phoneCall/);
  });
});

describe("expo-audio declares no foreground service (SDK 57)", () => {
  // Held at 1.0.14 until the Expo SDK 57 upgrade: 1.1.x's library manifest added
  // FOREGROUND_SERVICE, FOREGROUND_SERVICE_MEDIA_PLAYBACK and two services nothing in the
  // app uses — a foreground-service declaration owed to Google Play. From SDK 55 every
  // Expo package carries the SDK's major, so the hold could not outlive the 54 era; at 57
  // the library manifest declares no service, and the services live only in expo-audio's
  // CONFIG PLUGIN, whose defaults turn background playback ON (`enableBackgroundPlayback =
  // true`). So the plugin is never listed: the app sets the microphone strings itself
  // (app.config.js) and records only in the foreground. The playback half of the old
  // reason (1.1's pitch correction above 1x) is a device check of the voice memo.
  const root = join(__dirname, "..", "..");

  it("the installed library declares no foreground service", () => {
    const manifest = readFileSync(
      join(root, "node_modules/expo-audio/android/src/main/AndroidManifest.xml"),
      "utf8",
    );
    // MUTATION: a later expo-audio moving its services back into the library manifest.
    expect(manifest).not.toMatch(/FOREGROUND_SERVICE|<service/);
  });

  // A voice memo keeps playing with the screen
  // locked, so the plugin IS listed, for background PLAYBACK only. Its media-playback service
  // is declared to Google Play (FOREGROUND_SERVICE_MEDIA_PLAYBACK); recording stays in front.
  it("its config plugin is listed for background playback only, never background recording", () => {
    const appConfig = readFileSync(join(root, "app.config.js"), "utf8");
    // MUTATION: background recording turned on — a microphone service nobody declared.
    expect(appConfig).toMatch(/enableBackgroundRecording: false/);
    expect(appConfig).toMatch(/enableBackgroundPlayback: true/);
    expect(appConfig).toContain('"FOREGROUND_SERVICE_MEDIA_PLAYBACK"');
  });
});
