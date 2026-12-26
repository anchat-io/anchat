/**
 * Android: an AnChat ring during a phone call is the soft call-waiting tone in the ear, not the
 * ringtone — and only the tone: no vibration. It plays in every ringer mode (normal, vibrate,
 * silent): it is in the call the user is listening to, never the loud ringer. With no call in progress the ring is today's
 * ringtone and vibration, unchanged. The kind follows the audio mode while it rings (a phone
 * call answered during the ring turns it soft, one that ends turns it back), except while an
 * AnChat call of our own is being set up, which changes the mode itself.
 *
 * Held by source (anchat-ntfy CallRingtonePlayer.kt): Jest cannot run Kotlin; only a device
 * plays the sound.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const DIR = join(
  __dirname,
  "..",
  "..",
  "modules/anchat-ntfy/android/src/main/java/expo/modules/anchatntfy",
);
const ring = readFileSync(join(DIR, "CallRingtonePlayer.kt"), "utf8");
const fn = (name: string) => {
  const at = ring.indexOf(`fun ${name}(`);
  expect(at).toBeGreaterThan(-1);
  return ring.slice(at, ring.indexOf("\n  }\n", at));
};

it("the kind is read from the audio mode when the ring starts", () => {
  // MUTATION: always FULL — the ringtone plays over a phone call.
  expect(fn("start")).toMatch(/kind = kindFor\(am\.mode\)/);
  // A call's mode is another call's only when no call of ours holds the audio.
  // MUTATION: our own call (ending with its tone, run by the app's audio) read as a phone call.
  expect(fn("kindFor")).toMatch(
    /if \(CallTelecom\.isCallMode\(mode\) && !CallTelecom\.ownCallAudio\(\)\) Kind\.WAITING else Kind\.FULL/,
  );
});

it("during a call: the call-waiting tone on the voice-call stream, and nothing else", () => {
  const play = fn("play");
  const waiting = play.slice(play.indexOf("if (kind == Kind.WAITING)"), play.indexOf("return\n"));
  expect(waiting).toMatch(/startWaitingTone\(\)/);
  // MUTATION: a ringer-mode check — vibrate or silent mode silences the tone in the ear.
  expect(waiting).not.toMatch(/ringerMode|RINGER_MODE/);
  // MUTATION: the ring's vibration kept — during a call the ring is the tone alone.
  expect(waiting).not.toMatch(/startVibration|startRingtoneSound|requestRingFocus/);
  const tone = fn("startWaitingTone");
  expect(tone).toMatch(/ToneGenerator\(AudioManager\.STREAM_VOICE_CALL, WAITING_TONE_VOLUME\)/);
  expect(tone).toMatch(/startTone\(ToneGenerator\.TONE_SUP_CALL_WAITING\)/);
  expect(ring).toMatch(/WAITING_TONE_VOLUME = 80/);
  expect(tone).toMatch(/ring\.waiting_tone_failed/);
});

it("with no call in progress the ring is today's: focus, then the ringer mode's sound and vibration", () => {
  const play = fn("play");
  const full = play.slice(play.indexOf("return\n"));
  expect(full).toMatch(/requestRingFocus\(am\)/);
  expect(full).toMatch(/RINGER_MODE_SILENT -> \{/);
  expect(full).toMatch(/RINGER_MODE_VIBRATE -> startVibration\(appCtx\)/);
  expect(full).toMatch(/else -> \{ startVibration\(appCtx\); startRingtoneSound\(appCtx\) \}/);
});

it("follows the mode from start to stop, but not while our own call is set up", () => {
  expect(fn("start")).toMatch(/followMode\(am, generation\)/);
  expect(fn("followMode")).toMatch(/addOnModeChangedListener\(/);
  const changed = fn("onModeChanged");
  // MUTATION: no check — our own call's mode turns its ring into the tone at the answer.
  expect(changed).toMatch(/if \(CallTelecom\.ownCallAudio\(\)\) return/);
  // The flips run off the main thread: a ringtone is prepared there.
  // MUTATION: the main looper — MediaPlayer.prepare() on the UI thread at a flip.
  expect(fn("followMode")).toMatch(/addOnModeChangedListener\(\{ ringHandler\.post\(it\) \}/);
  expect(ring).not.toMatch(/addOnModeChangedListener\(\{ mainHandler/);
  expect(changed).toMatch(/silence\(\)\s*\n\s*kind = next\s*\n\s*play\(ctx, am\)/);
  const stop = fn("stop");
  expect(stop).toMatch(/removeModeListener\(\)/);
  expect(stop).toMatch(/silence\(\)/);
});

it("the mode is read again when a call of ours lets the audio go", () => {
  const telecom = readFileSync(join(DIR, "CallTelecom.kt"), "utf8");
  expect(fn("recheck")).toMatch(/ringHandler\.post/);
  // MUTATION: no re-read — a blocked answer whose phone call ended meanwhile keeps the soft tone.
  expect(telecom).toMatch(/if \(over == null\) CallRingtonePlayer\.recheck\(\)/);
  expect(telecom).toMatch(/if \(ending == 0\) CallRingtonePlayer\.recheck\(\)/);
  expect(telecom).toMatch(/if \(!on\) CallRingtonePlayer\.recheck\(\)/);
});

it("stopping silences both kinds", () => {
  const silence = fn("silence");
  expect(silence).toMatch(/player\?\.stop\(\)/);
  expect(silence).toMatch(/vibrator\?\.cancel\(\)/);
  // MUTATION: the tone left out — call-waiting beeps go on after the ring was answered.
  expect(silence).toMatch(/waitingTone\?\.stopTone\(\)/);
  expect(silence).toMatch(/waitingTone\?\.release\(\)/);
});

it("the notification, its Accept and Decline know nothing of the system's call", () => {
  const notifications = readFileSync(join(DIR, "CallNotifications.kt"), "utf8");
  expect(notifications).not.toMatch(/CallTelecom/);
  for (const name of ["CallActionReceiver.kt", "CallActionActivity.kt", "CallDeclineLedger.kt"]) {
    expect(readFileSync(join(DIR, name), "utf8")).not.toMatch(/CallTelecom/);
  }
});
