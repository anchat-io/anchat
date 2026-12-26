/**
 * The native side of the call told to Android's call stack (anchat-ntfy CallTelecom.kt), held
 * by its source: Jest cannot run Kotlin, and only a device shows the behaviour. What is held
 * here are the rules a later edit could quietly break.
 *
 *  - Every call into the system runs inside the one guard, so no exception is lost in an
 *    executor and every failure becomes the session's word.
 *  - The answer names the call's type by CallAttributes' constants, never VideoProfile's.
 *  - The bound for the word runs on the session's own thread, never on a JavaScript timer.
 *  - The CPU hold is taken when a session begins and released by its one close; the module's
 *    destroy and a swipe-away with no JavaScript close whatever lives.
 *  - The account carries no extras and no phone number scheme: nothing in the call log.
 *  - Nothing that names a call crosses the bridge or reaches a log.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const DIR = join(
  __dirname,
  "..",
  "..",
  "modules/anchat-ntfy/android/src/main/java/expo/modules/anchatntfy",
);
const read = (name: string) => readFileSync(join(DIR, name), "utf8");
const telecom = read("CallTelecom.kt");
const module_ = read("AnchatNtfyModule.kt");

describe("every call into the system is guarded", () => {
  it.each([
    "answer",
    "setActive",
    "disconnect",
    "requestCallEndpointChange",
    "requestVideoState",
    "requestMuteState",
  ])("cc.%s", method => {
    const all = [
      ...telecom.matchAll(new RegExp(`(guard\\("\\w+"\\)\\s*\\{\\s*)?cc\\.${method}\\(`, "g")),
    ];
    expect(all.length).toBeGreaterThan(0);
    // MUTATION: a bare call — its exception is lost in the executor and the word never comes.
    for (const m of all) expect(m[1]).toBeDefined();
  });

  it("the account's registration and the add", () => {
    expect(telecom).toMatch(/guard\("registerPhoneAccount"\)\s*\{\s*register\(/);
    expect(telecom).toMatch(/guard\("addCall"\)\s*\{[\s\S]*?telecom\.addCall\(/);
    expect(telecom.match(/telecom\.addCall\(/g)).toHaveLength(1);
    expect(telecom.match(/register\(app, telecom\)/g)).toHaveLength(1);
  });

  it("every callback body", () => {
    for (const cb of [
      "onSetActive",
      "onSetInactive",
      "onAnswer",
      "onDisconnect",
      "onCallStreamingStarted",
      "onCallEndpointChanged",
      "onAvailableCallEndpointsChanged",
      "onMuteStateChanged",
    ]) {
      const at = telecom.indexOf(`override fun ${cb}(`);
      expect(at).toBeGreaterThan(-1);
      const body = telecom.slice(at, telecom.indexOf("\n    }\n", at));
      expect(body).toMatch(/safely\("/);
    }
  });
});

it("the answer names the call's type by CallAttributes, never VideoProfile", () => {
  // MUTATION: VideoProfile's constants — an audio answer read as a video call.
  expect(telecom).not.toMatch(/VideoProfile/);
  expect(telecom).toMatch(/cc\.answer\(callType\(s\)/);
  expect(telecom).toMatch(
    /fun callType\(s: Session\): Int = if \(s\.video\) CallAttributes\.VIDEO_CALL else CallAttributes\.AUDIO_CALL/,
  );
});

it("the word's bound is armed on the session's own thread: 3 s alone, 6 s with another call", () => {
  expect(telecom).toMatch(/HandlerThread\("anchat-system-call"\)/);
  expect(telecom).toMatch(/BOUND_ALONE_MS = 3_000L/);
  expect(telecom).toMatch(/BOUND_OTHER_CALL_MS = 6_000L/);
  expect(telecom).toMatch(
    /handler\.postDelayed\(bound, if \(otherCallLive\) BOUND_OTHER_CALL_MS else BOUND_ALONE_MS\)/,
  );
  // The system's callbacks run on that thread too.
  expect(telecom).toMatch(/private val executor = Executor \{ handler\.post\(it\) \}/);
});

describe("the holds", () => {
  it("the CPU is held from the begin and released by the one close", () => {
    expect(telecom.match(/power\.holdCpu\(\)/g)).toHaveLength(1);
    expect(telecom.match(/power\.releaseCpu\(\)/g)).toHaveLength(1);
    const begin = telecom.slice(telecom.indexOf("private fun beginHere("));
    expect(begin.slice(0, begin.indexOf("\n  }\n"))).toMatch(/power\.holdCpu\(\)/);
    const close = telecom.slice(telecom.indexOf("private fun close("));
    // MUTATION: released only on our own end — a system disconnect leaves the CPU awake.
    expect(close.slice(0, close.indexOf("\n  }\n"))).toMatch(/power\.releaseCpu\(\)/);
    const power = read("SystemCallPower.kt");
    expect(power).toMatch(/PowerManager\.PARTIAL_WAKE_LOCK/);
    expect(power).toMatch(/PROXIMITY_SCREEN_OFF_WAKE_LOCK/);
    expect(power).toMatch(/RELEASE_FLAG_WAIT_FOR_NO_PROXIMITY/);
    expect(power).toMatch(/FLAG_KEEP_SCREEN_ON/);
  });

  it("the module's destroy and a swipe-away with no JavaScript close whatever lives", () => {
    const destroy = module_.slice(module_.indexOf("OnDestroy {"));
    expect(destroy.slice(0, destroy.indexOf("\n    }\n"))).toMatch(
      /CallTelecom\.closeAny\("module_destroy"\)/,
    );
    const service = read("CallMediaForegroundService.kt");
    // MUTATION: no backstop — swiped away with JavaScript gone, the phone call stays held.
    expect(service).toMatch(
      /if \(!CallTaskRemoved\.dispatch\(\)\) CallTelecom\.closeAny\("task_removed_no_js"\)/,
    );
    expect(read("CallTaskRemoved.kt")).toMatch(/fun dispatch\(\): Boolean/);
  });
});

describe("what the system and the logs are told", () => {
  it("the account: no extras, no phone number scheme", () => {
    // MUTATION: the call-log extra — every AnChat call in the phone's call log.
    expect(telecom).not.toMatch(/setExtras|EXTRA_LOG_SELF_MANAGED_CALLS|addExtras|putExtra/);
    expect(telecom).not.toMatch(/"tel"|"sip"|SCHEME_TEL|SCHEME_SIP/);
    expect(telecom).toMatch(/Uri\.fromParts\(SCHEME, "call", null\)/);
    expect(telecom).toMatch(/PhoneAccount\.CAPABILITY_SELF_MANAGED/);
    // Never told it may hold ours: an AnChat call is ended, never held.
    expect(telecom).not.toMatch(/SUPPORTS_SET_INACTIVE\s*(or|\))/);
  });

  it("the bridge takes no string but the kind, the cause, the tone and the why", () => {
    const starts = [...module_.matchAll(/Function\("systemCall\w+"\)/g)].map(m => m.index!);
    expect(starts.length).toBe(10);
    const strings = new Set<string>();
    for (const at of starts) {
      const body = module_.slice(at, module_.indexOf("\n    }\n", at));
      const params = body.includes("->") ? body.slice(0, body.indexOf("->")) : "";
      for (const m of params.matchAll(/(\w+): String/g)) strings.add(m[1]);
    }
    expect([...strings].sort()).toEqual(["cause", "kind", "tone", "why"]);
  });

  it("our own call ending with its tone is not another call", () => {
    expect(telecom).toMatch(/fun ownCallAudio\(\): Boolean = live \|\| ending > 0 \|\| appAudio/);
    // MUTATION: `!live` alone — the next answer waits on our own busy tone as on a phone call.
    expect(telecom).toMatch(
      /fun otherCallLive\(ctx: Context\): Boolean = !ownCallAudio\(\) && isCallMode\(audioMode\(ctx\)\)/,
    );
    const close = telecom.slice(telecom.indexOf("private fun close("));
    expect(close.slice(0, close.indexOf("\n  }\n"))).toMatch(
      /val over = if \(cc != null && disconnect && s\.owned\) endingStarted\(\) else null/,
    );
    // Never stuck: the ending counts at most ENDING_MAX_MS.
    expect(telecom).toMatch(/handler\.postDelayed\(\{ end\(\) \}, ENDING_MAX_MS\)/);
  });

  it("only a call the system took counts as ours while it ends", () => {
    const close = telecom.slice(telecom.indexOf("private fun close("));
    // MUTATION: counted for a refused begin too — a live phone call hidden from the next answer.
    expect(close.slice(0, close.indexOf("\n  }\n"))).toMatch(
      /val over = if \(cc != null && disconnect && s\.owned\) endingStarted\(\) else null/,
    );
  });

  it("a car's or a watch's mute is cleared after every own close of a call the system had", () => {
    const close = telecom.slice(telecom.indexOf("private fun close("));
    const finish = close.slice(close.indexOf("val finish = {"));
    // MUTATION: only when a phone call was live at the begin — the microphone stays muted after.
    expect(finish.slice(0, finish.indexOf("\n    }\n"))).toMatch(
      /if \(own && s\.owned\) afterOwnClose\(s\)/,
    );
    const after = telecom.slice(telecom.indexOf("private fun afterOwnClose("));
    const body = after.slice(0, after.indexOf("\n  }\n"));
    expect(body).toMatch(
      /\n {8}if \(s\.systemMuteSeen && am\.isMicrophoneMute\) \{\n {10}am\.isMicrophoneMute = false/,
    );
    // The held log alone needs the other call at the begin.
    expect(body).toMatch(/if \(s\.otherCallLive && am\.mode == AudioManager\.MODE_IN_CALL\)/);
  });

  it("a begin that throws before its session exists still resolves its word", () => {
    const begin = telecom.slice(telecom.indexOf("fun begin("));
    const caught = begin.slice(begin.indexOf("} catch (t: Throwable)"), begin.indexOf("\n  }\n"));
    // MUTATION: only when no session lives — an older session's begin leaves the answer waiting forever.
    expect(caught).toMatch(/\} else \{[\s\S]*resolve\(word\(/);
    expect(caught).not.toMatch(/else if \(s == null\)/);
  });

  it("a phone call left on hold after ours is logged, and no notice of ours is posted", () => {
    // The Phone app's own notification shows the held call; one of ours could not open it.
    expect(existsSync(join(DIR, "HeldCallNotice.kt"))).toBe(false);
    const sources = readdirSync(DIR).map(f => readFileSync(join(DIR, f), "utf8"));
    for (const src of sources) {
      expect(src).not.toMatch(/Phone call on hold|Open Phone|ACTION_CALL_BUTTON/);
    }
    // MUTATION: a notice posted from the system call — a notice of ours is posted again over the Phone app's own.
    expect(telecom).not.toMatch(/\.notify\(|NotificationCompat|NotificationManager/);
    const check = telecom.slice(telecom.indexOf("private fun afterOwnClose("));
    const body = check.slice(0, check.indexOf("\n  }\n"));
    expect(body).toMatch(/Log\.i\(TAG, "held_after mode=in_call"\)/);
  });

  it("no log line carries the token", () => {
    expect(telecom).not.toMatch(/Log\.[iwe]\([^\n]*token/);
  });

  it("only our own end's causes are given", () => {
    const causes = new Set([...telecom.matchAll(/DisconnectCause\.([A-Z_]+)/g)].map(m => m[1]));
    expect([...causes].sort()).toEqual(["LOCAL", "REMOTE"]);
  });
});
