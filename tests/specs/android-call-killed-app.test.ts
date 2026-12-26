/**
 * Seen on a Pixel: an incoming call to an app swiped away (its JS alive, its React
 * tree gone) was answered from the heads-up and nothing followed: the Accept was refused, the
 * App Lock covered the app, and on a locked phone the phone's own PIN showed. And a message
 * notification tapped after the app was opened from its icon only brought the app forward.
 * Each cause, held where it lives.
 */
import * as fs from "node:fs";
import * as path from "node:path";

const root = path.join(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8");
const NTFY = "modules/anchat-ntfy/android/src/main";
const kt = (name: string) => read(`${NTFY}/java/expo/modules/anchatntfy/${name}`);

describe("the notification trampolines live in a task of their own", () => {
  const manifest = read(`${NTFY}/AndroidManifest.xml`);
  it.each(["MessageTapActivity", "CallActionActivity"])("%s has an empty taskAffinity", name => {
    // MUTATION: the app's affinity — a tap that matches the task's root intent only brings the
    // task forward and the trampoline never runs (the chat is never opened).
    const block = manifest.slice(manifest.indexOf(`anchatntfy.${name}"`));
    expect(block.slice(0, block.indexOf("/>"))).toMatch(/android:taskAffinity=""/);
  });
});

describe("the ring's own call notification is kept", () => {
  it("native does not repost a call whose notification is showing", () => {
    const calls = kt("CallNotifications.kt");
    const present = calls.slice(calls.indexOf("fun presentIncoming("));
    // MUTATION: reposted — JS's shorter payload replaces the opened envelope behind Accept.
    expect(present.slice(0, present.indexOf("postIncomingCallNotification"))).toMatch(
      /if \(isPosted\(ctx, callId\)\) \{/,
    );
  });

  it("JS's own post names the call's kind, which its Accept reads back", () => {
    const svc = read("src/calling/native/CallKeepService.android.ts");
    const present = svc.slice(svc.indexOf("presentIncomingCall(payload"));
    // MUTATION: no callKind — `parseEnvelope` refuses the Accept as a wake built wrong.
    expect(present).toMatch(/callKind: mesh \? "mesh" : "p2p"/);
    // The ring is the app's own audio session's (AndroidAppAudioSession), for every call.
    expect(read("src/calling/audio/AndroidAppAudioSession.ts")).toMatch(/ringId: ctx\.ringId,/);
  });
});

describe("a call the manager seated while no screen listened is drawn", () => {
  it("the overlay adopts the live manager's call before replaying the native action", () => {
    const overlay = read("src/calling/components/GlobalCallOverlay.tsx");
    const adopt = overlay.indexOf("call.store_adopted_live_call");
    // MUTATION: not adopted — the store says "no call" and the App Lock covers the ring.
    expect(adopt).toBeGreaterThan(0);
    expect(overlay).toMatch(/manager\.isInCall\(\) \? manager\.getCurrentCall\(\) : null/);
    expect(adopt).toBeLessThan(overlay.indexOf("flushPendingCallActions()"));
  });
});

describe("the call's launch is granted the keyguard natively, and only it", () => {
  it("the call trampoline marks its launch with the launch's nonce; nothing else does", () => {
    expect(kt("CallActionActivity.kt")).toMatch(/AppLaunch\.callSurfaceIntent\(this, nonce\)/);
    expect(kt("MessageTapActivity.kt")).not.toMatch(/callSurfaceIntent|KeyguardCallGrant/);
  });

  it("MainActivity is judged at its creation, on a new intent and at every resume", () => {
    const pkg = kt("AnchatNtfyPackage.kt");
    expect(pkg).toMatch(/import expo\.modules\.core\.interfaces\.Package/);
    expect(pkg).toMatch(/onCreate[\s\S]*onLaunchIntent\(activity, activity\.intent\)/);
    expect(pkg).toMatch(/onNewIntent[\s\S]*onLaunchIntent\(activity, intent\)/);
    expect(pkg).toMatch(/onResume\(activity: Activity\) \{\s*KeyguardCallGrant\.onResume\(activity\)/);
    const grant = kt("KeyguardCallGrant.kt");
    expect(grant).toMatch(/intent\?\.removeExtra\(EXTRA_NONCE\)/);
  });

  it("the grant ends with the ring's end, by its call id, and JS's end releases the call's", () => {
    const calls = kt("CallNotifications.kt");
    expect(calls).toMatch(/KeyguardCallGrant\.clear\(callId, "ring_ended"\)/);
    expect(calls).toMatch(/KeyguardCallGrant\.clear\(callId, "answered_elsewhere"\)/);
    expect(kt("AnchatNtfyModule.kt")).toMatch(
      /AsyncFunction\("setShowWhenLocked"\) \{ enabled: Boolean ->\s*KeyguardCallGrant\.setCallHeld\(enabled\)/,
    );
  });
});

describe("the heads-up's Accept, persisted while no listener lived, is replayed for its call", () => {
  it("a later init replays the action for the live manager's call, and drops any other", () => {
    const overlay = read("src/calling/components/GlobalCallOverlay.tsx");
    // MUTATION: drained whenever the init is not the process's first — accepted twice.
    expect(overlay).toMatch(
      /\} else if \(seatedCall\) \{\s*await getCallKeepService\(\)\.flushPendingCallActionFor\(nativeCallIdOf\(seatedCall\)\);\s*\} else \{\s*await getCallKeepService\(\)\.discardPendingCallActions\(\);/,
    );
    const svc = read("src/calling/native/CallKeepService.android.ts");
    const fn = svc.slice(svc.indexOf("async flushPendingCallActionFor("));
    expect(fn.slice(0, fn.indexOf("async discardPendingCallActions"))).toMatch(
      /if \(named !== callId\) \{[\s\S]*pending_action_dropped[\s\S]*return;\s*\}/,
    );
  });
});

describe("an Accept that lands while the overlay is not wired is kept for it", () => {
  it("no listener: the persisted copy stays for the overlay's replay", () => {
    const svc = read("src/calling/native/CallKeepService.android.ts");
    const accept = svc.slice(svc.indexOf('case "accept": {'));
    const body = accept.slice(0, accept.indexOf("default:"));
    // MUTATION: emitted into no listener and the copy discarded — accepted twice; or the
    // notification cancelled first, whose native cancel clears the kept copy.
    expect(body).toMatch(
      /if \(this\.listenerCount\("callAnswered"\) === 0\) \{[\s\S]*notification_accept_kept_for_overlay[\s\S]*return;\s*\}\s*void cancelNtfyCallNotification\(payload\.callId\);\s*this\.emit\("callAnswered"/,
    );
  });
});
