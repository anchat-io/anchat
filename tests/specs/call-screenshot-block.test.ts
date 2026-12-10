/**
 * Screenshot Block during calls, 1:1 and group calls of up to 4: the chat's rule read over
 * the people in the call; held only while the call's own surface covers the app; and a
 * native block that could not be applied (no Activity yet) applied when the app is active.
 *
 * Pure rules, the REAL bridge over a mocked native module and AppState, and source scans
 * of the component's wiring (this suite renders nothing).
 */
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
const mockAppState: { listener: ((s: string) => void) | null } = { listener: null };
jest.mock("react-native", () => ({
  AppState: {
    addEventListener: (_e: string, fn: (s: string) => void) => {
      mockAppState.listener = fn;
      return { remove: () => undefined };
    },
  },
}));
const mockPrevent = jest.fn(async (_o?: unknown) => undefined);
const mockAllow = jest.fn(async (_o?: unknown) => undefined);
jest.mock("react-native-capture-protection", () => ({
  CaptureProtection: {
    prevent: (o: unknown) => mockPrevent(o),
    allow: (o: unknown) => mockAllow(o),
  },
}));

import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  deriveScreenshotGuard,
  personGuard,
} from "@/features/screenshotBlock/hooks/useChatScreenshotGuard";
import {
  blockFailedNotice,
  callGuardActive,
  callScreenshotOwner,
  callScreenshotPeople,
  pipAllowed,
  pipOffNotice,
  ringModalMayShow,
  pipNoticeOpen,
  RING_BLOCK_WAIT_MS,
} from "@/features/screenshotBlock/callScreenshotGuard";
import { ERROR_CODES } from "@/shared/errorMessages";
import { logger } from "@/infrastructure/logger";
import {
  acquireScreenCaptureBlock,
  releaseScreenCaptureBlock,
  screenCaptureBlockApplied,
  screenCaptureState,
} from "@/features/screenshotBlock/ScreenCaptureBridge";
import { PROFILE_TIER_CARD, PROFILE_TIER_FULL } from "@/data/crypto/v2/profileKeys";

const ROOT = join(__dirname, "..", "..");
const held = { profile_state: null, profile_version: 2 };
const row = (id: string, flag: 0 | 1, tier = PROFILE_TIER_FULL) =>
  ({
    user_id: id,
    display_name: id,
    screenshot_block_enabled: flag,
    profile_tier: tier,
    ...held,
  }) as never;
const me = (flag: 0 | 1 = 0) => row("me", flag);

describe("the rule, over the people in a call", () => {
  it("a 1:1 call with a peer whose flag is on holds; both off with the profile held, it does not", () => {
    expect(personGuard(me(), [row("p", 1)]).active).toBe(true);
    expect(personGuard(me(), [row("p", 0)]).active).toBe(false);
    expect(personGuard(me(1), [row("p", 0)])).toMatchObject({ active: true, state: "own-setting" });
  });

  it("a peer with no row, or only a card, holds the block", () => {
    // MUTATION: a missing row read as off — a call with someone whose flag is unknown is open.
    expect(personGuard(me(), [null])).toMatchObject({ active: true, state: "peer-flags-unknown" });
    expect(personGuard(me(), [row("p", 0, PROFILE_TIER_CARD)]).active).toBe(true);
  });

  it("the chat's own rule with no peer row is on", () => {
    // MUTATION: today's code — the guard fell to this account's own flag.
    expect(
      deriveScreenshotGuard({ conversation_type: "DIRECT" } as never, [me()], "me"),
    ).toMatchObject({ active: true, state: "peer-flags-unknown" });
  });

  it("a group call of three with one flagged person holds the block", () => {
    // MUTATION: the first peer read alone.
    expect(personGuard(me(), [row("b", 0), row("c", 1)]).active).toBe(true);
    expect(personGuard(me(), [row("b", 0), row("c", 0)]).active).toBe(false);
  });

  it("whose flags a call reads: the two of a 1:1, every tile of a group call; a Space none", () => {
    const direct = { callerId: "me", calleeId: "p", mesh: undefined, isGroupCall: false };
    expect(callScreenshotPeople(direct, "me", [])).toEqual(["p"]);
    const mesh = {
      callerId: "a",
      calleeId: "me",
      mesh: { originCallId: "c1", ringConversationId: null, ringId: null },
      isGroupCall: false,
    };
    // A tile this phone shows nobody on has no row: unknown, so the call is protected.
    expect(callScreenshotPeople(mesh, "me", ["a", "b", "unnamed:s1"])).toEqual([
      "a",
      "b",
      "unnamed:s1",
    ]);
    expect(callScreenshotPeople({ ...direct, isGroupCall: true }, "me", [])).toBeNull();
    expect(callScreenshotPeople(null, "me", [])).toBeNull();
    expect(callScreenshotOwner("c9")).toBe("call:c9");
  });
});

describe("the wiring", () => {
  const src = readFileSync(
    join(ROOT, "src/features/screenshotBlock/components/CallScreenshotGuard.tsx"),
    "utf8",
  );

  it("holds the block only while the call's own surface covers the app, and releases it", () => {
    // MUTATION: held for the whole call — the mini player over another chat blocks it.
    expect(src).toMatch(/selectCallSurfaceCoversApp\(s, Platform\.OS\)/);
    expect(src).toMatch(/const hold = callId !== null && active && covers;/);
    expect(src).toMatch(/return \(\) => releaseScreenCaptureBlock\(owner\);/);
    // Re-read when a person's row changes: a flag turned on mid-call protects at once.
    expect(src).toContain(`"users_changed"`);
  });

  it("reads the rows on the read connection, and only a changed person's again", () => {
    // The first read never queues behind the call's own writes on the write connection.
    // MUTATION: every row read fresh — the call's first seconds wait on the write queue.
    expect(src).toMatch(/ids\.map\(id => readOne\(id, false\)\)/);
    expect(src).toMatch(
      /fresh\s*\?\s*await infra\.userRepo\.findByIdFresh\(id\)\s*:\s*await infra\.userRepo\.findById\(id\)/,
    );
    // A change reads that person's row again, fresh; nobody else's, and nothing on a change
    // that names no one in the call.
    // MUTATION: every row read again on any change.
    expect(src).toMatch(/if \(changed && ids\.includes\(changed\)\) void readOne\(changed, true\)/);
    expect(src).not.toMatch(/!p\?\.userId \|\|/);
  });

  it("is mounted beside the call overlay", () => {
    const layout = readFileSync(join(ROOT, "src/app/_layout.tsx"), "utf8");
    // Beside it, each in a Suspense of its own: the guard's chunk failing takes no call with it.
    expect(layout).toMatch(
      /<GlobalCallOverlay \/>\s*<\/Suspense>[\s\S]{0,200}<CallScreenshotGuardBoundary>\s*<Suspense fallback=\{null\}>\s*<CallScreenshotGuard \/>/,
    );
  });

  it("the Settings info says chats and calls; the group's text is untouched", () => {
    const premium = readFileSync(
      join(ROOT, "src/features/settings/components/PremiumSection/PremiumSection.tsx"),
      "utf8",
    );
    expect(premium).toContain(
      "In your 1-on-1 chats and calls, no one — including you — can take a screenshot or screen recording. Group chats have their own screenshot protection, managed by the group's owner or admins.",
    );
  });
});

describe("the bridge applies what is held", () => {
  const flush = () => new Promise(r => setImmediate(r));
  beforeEach(() => {
    mockPrevent.mockReset().mockImplementation(async () => undefined);
    mockAllow.mockReset().mockImplementation(async () => undefined);
  });

  it("a prevent refused (no Activity yet) is applied at the next active", async () => {
    mockPrevent.mockImplementationOnce(async () => {
      throw new Error("Activity is null");
    });
    acquireScreenCaptureBlock("call:x");
    await flush();
    expect(screenCaptureBlockApplied()).toBe(false);
    mockAppState.listener?.("active");
    await flush();
    // MUTATION: marked applied on a refusal — the block is never asked for again.
    expect(mockPrevent).toHaveBeenCalledTimes(2);
    expect(screenCaptureBlockApplied()).toBe(true);
    releaseScreenCaptureBlock("call:x");
    await flush();
    expect(mockAllow).toHaveBeenCalledTimes(1);
  });

  it("active with an owner held asserts the block again; with none, nothing", async () => {
    acquireScreenCaptureBlock("call:y");
    await flush();
    mockAppState.listener?.("active");
    await flush();
    // MUTATION: 0↔1 only — an Activity made again under a held owner is never protected.
    expect(mockPrevent).toHaveBeenCalledTimes(2);
    releaseScreenCaptureBlock("call:y");
    await flush();
    mockAppState.listener?.("active");
    await flush();
    expect(mockPrevent).toHaveBeenCalledTimes(2);
  });
});

describe("a call whose people are not known, and the in-app ring", () => {
  it("a live call with nobody else named holds the block", () => {
    // MUTATION: an empty list read as nobody with the flag.
    expect(callGuardActive(me(), [])).toBe(true);
    expect(callGuardActive(me(), [row("p", 0)])).toBe(false);
  });

  it("Android's ring window opens once the guard decided, and once the block it needs landed", () => {
    const idle = { applied: false, pending: false, failed: false };
    const may = (over: Partial<Parameters<typeof ringModalMayShow>[0]>) =>
      ringModalMayShow({
        os: "android",
        callId: "c1",
        decision: { callId: "c1", active: true, needed: true, read: true },
        capture: idle,
        noActivity: false,
        waitedMs: 0,
        ...over,
      });
    // MUTATION: opened at once — the dialog's window is made before FLAG_SECURE lands.
    expect(may({ decision: null })).toBe(false);
    expect(may({ decision: { callId: "other", active: false, needed: false, read: true } })).toBe(
      false,
    );
    expect(may({ capture: { applied: false, pending: true, failed: false } })).toBe(false);
    expect(may({ capture: { applied: true, pending: false, failed: false } })).toBe(true);
    // Not needed for this call: at once. A prevent that failed: all the same (a ring seen).
    expect(may({ decision: { callId: "c1", active: false, needed: false, read: true } })).toBe(
      true,
    );
    expect(may({ capture: idle })).toBe(true);
    expect(may({ os: "ios", decision: null })).toBe(true);
  });

  it("a ring on a locked phone, or with the app not in front, waits for nothing", () => {
    const pending = { applied: false, pending: true, failed: false };
    const locked = (over: Partial<Parameters<typeof ringModalMayShow>[0]>) =>
      ringModalMayShow({
        os: "android",
        callId: "c1",
        decision: { callId: "c1", active: true, needed: true, read: true },
        capture: pending,
        noActivity: true,
        waitedMs: 0,
        ...over,
      });
    // MUTATION: gated while locked — a request that never settles with no Activity hides it.
    expect(locked({})).toBe(true);
    expect(locked({ decision: null })).toBe(true);
    // The same ring with the app in front waits for the block, as before.
    expect(locked({ noActivity: false })).toBe(false);
  });

  it("the ring opens at 300 ms with `prevent` still pending", () => {
    const pending = { applied: false, pending: true, failed: false };
    const may = (waitedMs: number) =>
      ringModalMayShow({
        os: "android",
        callId: "c1",
        decision: { callId: "c1", active: true, needed: true, read: true },
        capture: pending,
        noActivity: false,
        waitedMs,
      });
    expect(RING_BLOCK_WAIT_MS).toBe(300);
    expect(may(0)).toBe(false);
    expect(may(RING_BLOCK_WAIT_MS - 1)).toBe(false);
    // MUTATION: the bound removed — a prevent that never settles hides the ring for good.
    expect(may(RING_BLOCK_WAIT_MS)).toBe(true);
  });

  it("the ring opens with no decision ever published", () => {
    const may = (waitedMs: number) =>
      ringModalMayShow({
        os: "android",
        callId: "c1",
        decision: null,
        capture: { applied: false, pending: false, failed: false },
        noActivity: false,
        waitedMs,
      });
    expect(may(0)).toBe(false);
    // MUTATION: `decision?.callId !== callId` answering false for ever — a guard that failed to
    // load hides every ring.
    expect(may(RING_BLOCK_WAIT_MS)).toBe(true);
  });

  it("the overlay times each ring's wait, and the guard fails apart from the overlay", () => {
    const overlay = readFileSync(
      join(ROOT, "src/calling/components/GlobalCallOverlay.tsx"),
      "utf8",
    );
    // A timer per ringing call that redraws the ring at the bound.
    expect(overlay).toMatch(/setTimeout\([\s\S]*?over: true[\s\S]*?RING_BLOCK_WAIT_MS,\s*\)/);
    expect(overlay).toMatch(/waitedMs:/);
    const layout = readFileSync(join(ROOT, "src/app/_layout.tsx"), "utf8");
    const overlayAt = layout.indexOf("<GlobalCallOverlay />");
    const guardAt = layout.indexOf("<CallScreenshotGuard />");
    // MUTATION: one Suspense for both — a guard whose chunk fails takes every incoming call.
    const between = layout.slice(overlayAt, guardAt);
    expect(between).toContain("</Suspense>");
    expect(between).toContain("<CallScreenshotGuardBoundary>");
  });

  it("the ring is told when the phone is locked or the app is not in front", () => {
    const overlay = readFileSync(
      join(ROOT, "src/calling/components/GlobalCallOverlay.tsx"),
      "utf8",
    );
    expect(overlay).toMatch(/const keyguardLocked = useKeyguardLocked\(\);/);
    expect(overlay).toMatch(
      /AppState\.addEventListener\("change", s => setAppActive\(s === "active"\)\)/,
    );
    // MUTATION: never passed — the ring on a locked phone waits for the block.
    expect(overlay).toMatch(/noActivity: keyguardLocked \|\| !appActive,/);
  });

  it("the bridge says a prevent is on its way until it lands", async () => {
    let land!: () => void;
    mockPrevent.mockImplementationOnce(
      () => new Promise<undefined>(r => (land = () => r(undefined))),
    );
    acquireScreenCaptureBlock("call:z");
    expect(screenCaptureState()).toEqual({ applied: false, pending: true, failed: false });
    land();
    await new Promise(r => setImmediate(r));
    expect(screenCaptureState()).toEqual({ applied: true, pending: false, failed: false });
    releaseScreenCaptureBlock("call:z");
    await new Promise(r => setImmediate(r));
    expect(screenCaptureState().applied).toBe(false);
  });

  it("the ring reads the gate, and the guard says its decision after its acquire", () => {
    const overlay = readFileSync(
      join(ROOT, "src/calling/components/GlobalCallOverlay.tsx"),
      "utf8",
    );
    const ring = overlay.slice(overlay.indexOf("const renderIncomingCallModal"));
    // MUTATION: the gate read and ignored — the window opens before the flag.
    expect(ring).toMatch(/if \(\s*!ringModalMayShow\(\{[\s\S]*?\}\)\s*\)\s*\{\s*return null;/);
    expect(ring.indexOf("ringModalMayShow(")).toBeLessThan(ring.indexOf("<Modal"));
    const guard = readFileSync(
      join(ROOT, "src/features/screenshotBlock/components/CallScreenshotGuard.tsx"),
      "utf8",
    );
    expect(guard.indexOf("acquireScreenCaptureBlock(owner)")).toBeLessThan(
      guard.indexOf("publishCallScreenshotDecision("),
    );
  });
});

describe("a block that did not turn on is said, with its code", () => {
  const flush = () => new Promise(r => setImmediate(r));
  const needed = { callId: "c1", active: true, needed: true, read: true };

  it("the platform refusing the block: logged at ERROR with its cause, and the notice says so", async () => {
    mockPrevent.mockImplementationOnce(async () => {
      throw new Error("Activity is null");
    });
    acquireScreenCaptureBlock("call:f");
    await flush();
    // MUTATION: a warning, the cause lost — nobody sees an unprotected call.
    expect(logger.error).toHaveBeenCalledWith("screenshot_block.prevent_failed", {
      error: "Error: Activity is null",
    });
    expect(screenCaptureState().failed).toBe(true);
    // MUTATION: nothing said — a call the user believes protected can be captured.
    expect(blockFailedNotice("c1", needed, screenCaptureState())).toBe(
      "Screenshot Block didn't turn on for this call. (CALL-007)",
    );
    expect(ERROR_CODES["CALL-007"]).toBeDefined();
    // The ring opens all the same: a call is never missed for it.
    expect(
      ringModalMayShow({
        os: "android",
        callId: "c1",
        decision: needed,
        capture: screenCaptureState(),
        noActivity: false,
        waitedMs: 0,
      }),
    ).toBe(true);
    releaseScreenCaptureBlock("call:f");
    await flush();
    expect(screenCaptureState().failed).toBe(false);
  });

  it("a block in force, or a call that does not need it, says nothing", async () => {
    acquireScreenCaptureBlock("call:g");
    await flush();
    expect(blockFailedNotice("c1", needed, screenCaptureState())).toBeNull();
    releaseScreenCaptureBlock("call:g");
    await flush();
    const failedState = { applied: false, pending: false, failed: true };
    expect(
      blockFailedNotice(
        "c1",
        { callId: "c1", active: false, needed: false, read: true },
        failedState,
      ),
    ).toBeNull();
    expect(blockFailedNotice("c1", { ...needed, callId: "c2" }, failedState)).toBeNull();
  });

  it("the call screen and the ring show it", () => {
    const screen = readFileSync(join(ROOT, "src/calling/components/CallScreen.tsx"), "utf8");
    expect(screen).toMatch(/blockFailedNotice\(shownCallId, screenshotDecision, captureState\)/);
    expect(screen).toMatch(/<Text style=\{styles\.noticeText\}>\{failedNotice\}<\/Text>/);
    const overlay = readFileSync(
      join(ROOT, "src/calling/components/GlobalCallOverlay.tsx"),
      "utf8",
    );
    const ring = overlay.slice(overlay.indexOf("const renderIncomingCallModal"));
    const head = ring.slice(0, ring.indexOf("incomingActions"));
    expect(head).toContain("blockFailedNotice(");
    // MUTATION: computed and not drawn — the ring opens silent.
    expect(head).toMatch(
      /return notice \? <Text style=\{styles\.incomingType\}>\{notice\}<\/Text> : null;/,
    );
  });
});

describe("iPhone picture-in-picture while the block protects the call", () => {
  const needed = { callId: "c1", active: true, needed: true, read: true };
  const free = { callId: "c1", active: false, needed: false, read: true };

  it("is off while the call needs the block, and before the guard decided; on otherwise", () => {
    // MUTATION: PiP left on — the system's PiP window shows a protected call's picture.
    expect(pipAllowed("c1", needed)).toBe(false);
    expect(pipAllowed("c1", null)).toBe(false);
    expect(pipAllowed("c1", { ...free, callId: "c2" })).toBe(false);
    expect(pipAllowed("c1", free)).toBe(true);
    // Under the mini player the block is let go, and PiP stays off: it follows the need.
    expect(pipAllowed("c1", { callId: "c1", active: false, needed: true, read: true })).toBe(false);
  });

  it("the iPhone says why, in the call screen's secondary text; nothing elsewhere", () => {
    expect(pipOffNotice("ios", "c1", needed)).toBe(
      "Picture-in-picture is off while Screenshot Block protects this call.",
    );
    expect(pipOffNotice("android", "c1", needed)).toBeNull();
    expect(pipOffNotice("ios", "c1", free)).toBeNull();
  });

  it("PiP is off from the start, but nothing is said before the rows were read", () => {
    // The guard's first word for a call: unknown reads as needed (fail-closed), rows unread.
    const guessed = { callId: "c1", active: true, needed: true, read: false };
    expect(pipAllowed("c1", guessed)).toBe(false);
    // MUTATION: said on the guess — a call that turns out not to need the block flashes it.
    expect(pipOffNotice("ios", "c1", guessed)).toBeNull();
    // The rows read: this call needs no block. Nothing was said, and PiP is on now.
    expect(pipOffNotice("ios", "c1", free)).toBeNull();
    expect(pipAllowed("c1", free)).toBe(true);
  });

  it("the guard says whether it read the rows of everyone in the call", () => {
    const guard = readFileSync(
      join(ROOT, "src/features/screenshotBlock/components/CallScreenshotGuard.tsx"),
      "utf8",
    );
    expect(guard).toMatch(/const rowsRead = people !== null && rows\?\.key === peopleKey;/);
    expect(guard).toMatch(/read: rowsRead \}/);
  });

  it("every PiP of a call reads it: the full-screen view, the grid's tile, the close", () => {
    const remote = readFileSync(join(ROOT, "src/calling/components/RemoteFullScreen.tsx"), "utf8");
    expect(remote).toMatch(
      /iosPIP=\{pipAllowed \? remotePipOptions\(displayName, picture\) : undefined\}/,
    );
    const mesh = readFileSync(join(ROOT, "src/calling/components/MeshCallView.tsx"), "utf8");
    expect(mesh).toContain("pip: pipAllowed && t.userId === pipId");
    expect(mesh).toContain("pipAllowed={pipAllowed}");
    const screen = readFileSync(join(ROOT, "src/calling/components/CallScreen.tsx"), "utf8");
    expect(screen.match(/pipAllowed=\{pipOk\}/g)?.length).toBe(2);
    expect(screen).toMatch(
      /if \(Platform\.OS !== "ios" \|\| pipOk\) return;\s*try \{\s*stopIOSPIP\(remoteRtcRef\)/,
    );
    // Readable over a light picture as over a dark one: white on a dark translucent pill.
    // MUTATION: the bare secondary text — white over a bright video.
    expect(screen).toMatch(
      /style=\{styles\.noticePill\}[\s\S]{0,300}<Text style=\{styles\.noticeText\}>\{pipNotice\}/,
    );
    expect(screen).toMatch(/noticePill: \{\s*backgroundColor: "rgba\(0,0,0,0\.6\)"/);
  });
});

describe('the PiP notice behind its "!"', () => {
  const text = "Picture-in-picture is off while Screenshot Block protects this call.";

  it('is closed until the "!" is tapped in this call; the next call starts closed', () => {
    expect(pipNoticeOpen(text, "c1", null)).toBe(false);
    // MUTATION: open without a tap — the notice back over the call's picture.
    expect(pipNoticeOpen(text, "c1", "c1")).toBe(true);
    expect(pipNoticeOpen(text, "c2", "c1")).toBe(false);
    expect(pipNoticeOpen(null, "c1", "c1")).toBe(false);
  });

  it('the "!" sits in the top bar, left of the quality pill, and toggles the notice', () => {
    const screen = readFileSync(join(ROOT, "src/calling/components/CallScreen.tsx"), "utf8");
    expect(screen).toMatch(
      /\{pipNotice !== null && \([\s\S]{0,700}<IconSymbol name="exclamationmark"[\s\S]{0,400}\{renderQualityIndicator\(\)\}/,
    );
    expect(screen).toMatch(
      /onPress=\{\(\) => setPipInfoOpenFor\(pipInfoOpen \? null : shownCallId\)\}/,
    );
    expect(screen).toMatch(/onPress=\{\(\) => setPipInfoOpenFor\(null\)\}/);
  });
});
