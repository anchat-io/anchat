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
  callScreenshotOwner,
  callScreenshotPeople,
} from "@/features/screenshotBlock/callScreenshotGuard";
import {
  acquireScreenCaptureBlock,
  releaseScreenCaptureBlock,
  screenCaptureBlockApplied,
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

  it("is mounted beside the call overlay", () => {
    const layout = readFileSync(join(ROOT, "src/app/_layout.tsx"), "utf8");
    expect(layout).toMatch(/<GlobalCallOverlay \/>\s*<CallScreenshotGuard \/>/);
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
