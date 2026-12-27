/**
 * A link the system opens the app with (a public group, a friend code) — held to
 * its end state: it opens only when the app is the person's to open it in, and
 * nothing of it is routed, kept on disk or logged before then.
 *
 *   1. WHAT an address is: a closed list (recogniseOpenedLink). Anything else is
 *      never routed.
 *   2. THE DOOR: `+native-intent` routes no outside address; a recognised link is
 *      parked, the launch address once per process.
 *   3. WHEN it opens: after the lock, with an account serving, on an account's
 *      screen; signed out it is told once; a teardown says nothing; it expires
 *      (decideOpenedLink).
 *   4. EVERY TEARDOWN drops it, the duress wipe included (authStore.setLoggingOut).
 *   5. NOTHING LEAKS: no address, slug or code is logged or stored; no other door
 *      around the gate is left (static).
 *   6. THE GROUP SCREEN waits for an account's stack: a missing stack is never
 *      "Couldn't load this group" (static).
 *
 * RULE FOR THIS FILE: every case traces to that end state.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

jest.mock("@/config/env", () => ({ ENV: { LINK_HOST: "g.anchat.test" } }));
jest.mock("@react-native-async-storage/async-storage", () => ({
  getItem: async () => null,
  setItem: async () => {},
  removeItem: async () => {},
}));

import {
  HELD_LINK_MS,
  decideOpenedLink,
  recogniseOpenedLink,
  routeOf,
  type LinkFacts,
} from "@/features/links/openedLink";
import { isAccountScreen } from "@/features/links/OpenedLinkHost";
import { OPENED_LINK_COPY } from "@/features/auth/components/openedLinkCopy";
import { authStore } from "@/state/stores/authStore";
import { routeShapeForLog } from "@/shared/hooks/useGuardedRouter";
import { openedLink } from "@/state/stores/openedLink";

jest.mock("expo-router", () => ({
  useSegments: () => [],
  usePathname: () => "/",
  useRouter: () => ({}),
  useNavigationContainerRef: () => ({}),
}));
jest.mock("@/infrastructure/logger", () => ({ logger: { info: () => {} } }));
jest.mock("@/providers/BiometricAuthContext", () => ({ useBiometricAuth: () => ({}) }));
jest.mock("@/providers/useDeviceServing", () => ({ useDeviceServing: () => false }));

// A parked link holds a 30-minute timer; fake timers, so none is left running.
jest.useFakeTimers();

const ROOT = resolve(__dirname, "..", "..");
const read = (...parts: string[]) => readFileSync(join(ROOT, ...parts), "utf8");

const HOST = "g.anchat.test";
const FRIEND =
  "u=user1&v=dev1&i=0123456789abcdef0123456789abcdef&x=60&d=tok&s=0123456789abcdef0123456789abcdef&f=fp";

describe("1. what an opened address is: a closed list", () => {
  it("a group link, by either scheme or the deployment's https host, is its slug, lower-cased", () => {
    for (const url of [
      "anchat://g/example-group",
      "anchat-dev://g/example-group",
      "https://g.anchat.test/example-group",
      "https://g.anchat.test/Example-Group/",
      "anchat://g/example-group?utm=x",
    ]) {
      expect(recogniseOpenedLink(url, HOST)).toEqual({ kind: "group", slug: "example-group" });
    }
    expect(routeOf({ kind: "group", slug: "example-group" })).toBe("/g/example-group");
  });

  it("a friend code keeps only its known parameters", () => {
    const got = recogniseOpenedLink(`anchat://friend?${FRIEND}&evil=1`, HOST);
    expect(got).toEqual({ kind: "friend", query: FRIEND });
    expect(routeOf(got as { kind: "friend"; query: string })).toBe(`/friend?${FRIEND}`);
  });

  it("every other address is unknown, of the app's own scheme or not", () => {
    // MUTATION: any host of the scheme taken — a web page opens the recovery phrase screen.
    for (const url of [
      "anchat://settings/show-recovery-phrase",
      "anchat://chat/abc",
      "anchat://report?x=1",
      "anchat://friend",
      "anchat://g/",
      "anchat://g/a",
      "anchat://g/not a slug",
      "https://evil.example/example-group",
      "https://g.anchat.test.evil.example/example-group",
      "http://g.anchat.test.evil/example-group",
      "/chat/abc",
      "anchat-dev://expo-development-client/?url=http%3A%2F%2F192.0.2.1%3A8081",
    ]) {
      expect(recogniseOpenedLink(url, HOST)).toEqual({ kind: "unknown" });
    }
  });

  it("with no link host, an https address is never a group", () => {
    expect(recogniseOpenedLink("https://g.anchat.test/example-group", null)).toEqual({
      kind: "unknown",
    });
  });

  it("the share extension's address is the share's", () => {
    expect(recogniseOpenedLink("anchat://dataUrl=anchatShareKey#media", HOST)).toEqual({
      kind: "share",
    });
  });
});

describe("2. the door: no outside address is routed; each delivery is received once", () => {
  /** A fresh process: the door, the intake, the stores, on `os`, with a fake native slot. */
  function freshProcess(os: "ios" | "android") {
    let door!: typeof import("../../src/app/+native-intent");
    let intake!: typeof import("@/features/links/useAndroidOpenedLinks");
    let store!: typeof import("@/state/stores/openedLink");
    let auth!: typeof import("@/state/stores/authStore");
    const slot: string[] = [];
    const cleared = jest.fn();
    const logged: Array<[string, unknown]> = [];
    jest.isolateModules(() => {
      jest.doMock("react-native", () => ({ Platform: { OS: os } }));
      jest.doMock("expo-linking", () => ({ clearInitialURL: cleared }));
      jest.doMock("anchat-ntfy", () => ({
        // The native slot: taken once, empty after.
        takePendingOpenedLink: () => slot.shift() ?? null,
        addOpenedLinkListener: () => () => {},
      }));
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      door = require(join(ROOT, "src", "app", "+native-intent.tsx"));
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      intake = require("@/features/links/useAndroidOpenedLinks");
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      store = require("@/state/stores/openedLink");
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      auth = require("@/state/stores/authStore");
      // The lines the door and the intake write, as this process's logger takes them.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { logger } = require("@/infrastructure/logger");
      logger.info = (e: string, x: unknown) => logged.push([e, x]);
    });
    return {
      redirect: door.redirectSystemPath,
      take: intake.takeAndroidOpenedLink,
      slot,
      cleared,
      logged,
      store: store.openedLink,
      auth: auth.authStore,
    };
  }

  it("iOS: the launch link is parked once per process, never routed; every warm link is parked", () => {
    const p = freshProcess("ios");
    // MUTATION: the path returned — the group screen opens with no account under it.
    expect(p.redirect({ path: "https://g.anchat.test/example-group", initial: true })).toBe(
      "/",
    );
    expect(p.store.get()?.link).toEqual({ kind: "group", slug: "example-group" });
    // The native registry holds no link after the hand-over.
    // MUTATION: not cleared — a re-ask finds the last link again.
    expect(p.cleared).toHaveBeenCalledTimes(1);
    p.store.take();
    // A rebuilt linking config asks again (a sign-in, a logout, a duress wipe), whatever
    // it carries: nothing is parked.
    // MUTATION: a second `initial` received — a link opened or dropped comes back.
    p.redirect({ path: "anchat://g/example-group", initial: true });
    p.redirect({ path: "anchat://g/another-group", initial: true });
    expect(p.store.get()).toBeNull();
    expect(p.logged).toContainEqual(["link.ignored", { why: "re_ask" }]);
    // Warm: a new delivery every time, the same link twice included.
    // MUTATION: a warm link compared to the last — a real second open is lost.
    expect(p.redirect({ path: `anchat://friend?${FRIEND}`, initial: false })).toBeNull();
    expect(p.store.get()?.link).toEqual({ kind: "friend", query: FRIEND });
    p.store.take();
    p.redirect({ path: `anchat://friend?${FRIEND}`, initial: false });
    expect(p.store.get()?.link).toEqual({ kind: "friend", query: FRIEND });
  });

  it("iOS: the share extension's launch address stays in the registry for the share hook", () => {
    const p = freshProcess("ios");
    // A share into a closed app: the share hook reads this same address after the door.
    // MUTATION: cleared for a share — a share into a closed app opens nothing.
    p.redirect({ path: "anchat://dataUrl=anchatShareKey#media", initial: true });
    expect(p.cleared).not.toHaveBeenCalled();
    expect(p.store.get()).toBeNull();
    // And a re-ask with nothing to open says nothing.
    p.redirect({ path: "anchat:///", initial: true });
    expect(p.logged.filter(([e]) => e === "link.ignored")).toEqual([]);
  });

  it("iOS: an unknown address is ignored and parks nothing", () => {
    const p = freshProcess("ios");
    expect(p.redirect({ path: "anchat://settings/show-recovery-phrase", initial: true })).toBe("/");
    expect(p.redirect({ path: "anchat://chat/abc", initial: false })).toBeNull();
    expect(p.store.get()).toBeNull();
  });

  it("Android: the activity's own address parks nothing; the native slot's link is parked once", () => {
    const p = freshProcess("android");
    // MUTATION: received on Android — a restored activity brings a link back.
    expect(p.redirect({ path: "anchat://g/example-group", initial: true })).toBe("/");
    expect(p.redirect({ path: "anchat://g/example-group", initial: false })).toBeNull();
    expect(p.store.get()).toBeNull();
    expect(p.logged).toContainEqual(["link.ignored", { why: "activity_intent" }]);
    // One delivery, two takes (two listeners, a remount): parked once.
    p.slot.push("anchat://g/example-group");
    p.take();
    expect(p.store.get()?.link).toEqual({ kind: "group", slug: "example-group" });
    p.store.take();
    // MUTATION: the slot read without emptying — a remounted root parks it again.
    p.take();
    expect(p.store.get()).toBeNull();
    // The same link delivered again is a new delivery.
    p.slot.push("anchat://g/example-group");
    p.take();
    expect(p.store.get()?.link).toEqual({ kind: "group", slug: "example-group" });
    expect(p.logged).toContainEqual(["link.parked", { kind: "group", door: "android_slot" }]);
  });

  it("a link arriving while a teardown runs is not kept, and the slot is emptied", () => {
    const p = freshProcess("android");
    p.auth.setLoggingOut(true, undefined, true);
    p.slot.push("anchat://g/example-group");
    // MUTATION: parked during a teardown — the login screen after a duress wipe tells of it.
    p.take();
    expect(p.store.get()).toBeNull();
    expect(p.slot).toEqual([]);
    p.auth.setLoggingOut(false);
    p.take();
    expect(p.store.get()).toBeNull();
    const ios = freshProcess("ios");
    ios.auth.setLoggingOut(true, undefined, true);
    ios.redirect({ path: "anchat://g/example-group", initial: false });
    expect(ios.store.get()).toBeNull();
  });
});

describe("3. when a parked link opens", () => {
  const link = { kind: "group" as const, slug: "example-group" };
  const NOW = 1_000_000;
  const base: LinkFacts = {
    held: { link, heldAt: NOW, told: false },
    lock: "no_lock",
    serving: true,
    signedOut: false,
    tearingDown: false,
    onAccountScreen: true,
    now: NOW,
  };
  const decide = (over: Partial<LinkFacts>) => decideOpenedLink({ ...base, ...over });

  it("opens with the lock passed or off, an account serving, on an account's screen", () => {
    expect(decide({})).toEqual({ step: "open", link });
    expect(decide({ lock: "unlocked" })).toEqual({ step: "open", link });
  });

  it("nothing parked: nothing", () => {
    expect(decide({ held: null })).toEqual({ step: "idle" });
  });

  it("holds while the lock is unknown or up; never sent under the lock", () => {
    expect(decide({ lock: "resolving" })).toEqual({ step: "hold", why: "resolving" });
    // MUTATION: opened while locked — the group's lookup leaves under the lock.
    expect(decide({ lock: "locked" })).toEqual({ step: "hold", why: "locked" });
    expect(decide({ lock: "locked", signedOut: true })).toEqual({ step: "hold", why: "locked" });
  });

  it("signed out: told once, then held for the sign-in", () => {
    expect(decide({ signedOut: true, serving: false })).toEqual({ step: "tell_sign_in" });
    expect(
      decide({ signedOut: true, serving: false, held: { link, heldAt: NOW, told: true } }),
    ).toEqual({ step: "hold", why: "not_serving" });
  });

  it("an account that does not serve yet (onboarding, admission, the stack opening) waits in silence", () => {
    // MUTATION: opened without serving — the preview opens over the twelve words.
    expect(decide({ serving: false })).toEqual({ step: "hold", why: "not_serving" });
  });

  it("not on the login screen or the root index: waits to be placed", () => {
    expect(decide({ onAccountScreen: false })).toEqual({ step: "hold", why: "not_placed" });
    expect(isAccountScreen([])).toBe(false);
    expect(isAccountScreen(["login"])).toBe(false);
    expect(isAccountScreen(["(tabs)"])).toBe(true);
    expect(isAccountScreen(["chat", "[id]"])).toBe(true);
  });

  it("a teardown says nothing and opens nothing", () => {
    // MUTATION: told during a teardown — the notice appears after a duress wipe.
    expect(decide({ tearingDown: true, signedOut: true, serving: false })).toEqual({
      step: "hold",
      why: "not_serving",
    });
    expect(decide({ tearingDown: true })).toEqual({ step: "hold", why: "not_serving" });
  });

  it("waited longer than it may: dropped, whatever else holds", () => {
    // MUTATION: no expiry — a link opens hours later, under another account.
    expect(decide({ now: NOW + HELD_LINK_MS + 1 })).toEqual({ step: "expired" });
    expect(decide({ now: NOW + HELD_LINK_MS + 1, signedOut: true })).toEqual({ step: "expired" });
    expect(decide({ now: NOW + HELD_LINK_MS })).toEqual({ step: "open", link });
    expect(HELD_LINK_MS).toBe(30 * 60 * 1000);
  });

  it("the store: one slot, taken once, told once, dropped", () => {
    openedLink.drop();
    openedLink.park(link, NOW);
    openedLink.park({ kind: "group", slug: "newer-group" }, NOW + 1);
    openedLink.markTold();
    expect(openedLink.get()).toEqual({
      link: { kind: "group", slug: "newer-group" },
      heldAt: NOW + 1,
      told: true,
    });
    expect(openedLink.take()).toEqual({ kind: "group", slug: "newer-group" });
    expect(openedLink.take()).toBeNull();
  });

  it("a parked link is gone when its time is up, whether or not anything renders", () => {
    try {
      openedLink.drop();
      openedLink.park(link);
      jest.advanceTimersByTime(HELD_LINK_MS - 1);
      expect(openedLink.get()).not.toBeNull();
      // MUTATION: no timer — the link stays in memory past its time on an idle screen.
      jest.advanceTimersByTime(1);
      expect(openedLink.get()).toBeNull();
      // A taken link leaves no timer behind to drop a newer one.
      openedLink.park(link);
      jest.advanceTimersByTime(HELD_LINK_MS - 10);
      openedLink.take();
      openedLink.park({ kind: "group", slug: "newer-group" });
      jest.advanceTimersByTime(20);
      expect(openedLink.get()?.link).toEqual({ kind: "group", slug: "newer-group" });
    } finally {
      openedLink.drop();
    }
  });

  it("the notice names no group and shows no code", () => {
    for (const copy of Object.values(OPENED_LINK_COPY)) {
      expect(`${copy.title} ${copy.body}`).not.toMatch(/example-group|slug|\{|\$/);
    }
  });
});

describe("4. every teardown drops it, the duress wipe included", () => {
  afterEach(() => authStore.setLoggingOut(false));

  it.each([
    ["a logout", undefined],
    ["a silent teardown (duress)", true],
  ])("%s", (_name, silent) => {
    openedLink.park({ kind: "group", slug: "example-group" });
    // MUTATION: dropped only on a teardown that is not silent.
    authStore.setLoggingOut(true, undefined, silent);
    expect(openedLink.get()).toBeNull();
  });
});

describe("5. nothing leaks, and no other door is left", () => {
  const sources = [
    read("src", "features", "links", "openedLink.ts"),
    read("src", "features", "links", "OpenedLinkHost.tsx"),
    read("src", "state", "stores", "openedLink.ts"),
    read("src", "app", "+native-intent.tsx"),
    read("src", "features", "auth", "components", "OpenedLinkNotice.tsx"),
    read("src", "features", "links", "openedLinkIntake.ts"),
    read("src", "features", "links", "useAndroidOpenedLinks.ts"),
  ];

  it("no address, slug or code reaches a log line: a kind or a reason only", () => {
    const calls = sources.flatMap(src => src.match(/logger\.\w+\([^;]*?\);/g) ?? []);
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      // MUTATION: the slug added to `link.opened`.
      expect(call).toMatch(
        /^logger\.info\("link\.\w+", \{ (kind: link\.kind|kind: recognised\.kind, door|reason: "\w+"|why: "\w+"|why: holdWhy) \}\);$/,
      );
    }
    for (const src of sources) expect(src).not.toMatch(/console\./);
  });

  it("it is kept in memory only", () => {
    for (const src of sources) {
      expect(src).not.toMatch(/AsyncStorage|phoneStorage|SecureStore|expo-sqlite|@\/db\b/);
    }
  });

  it("no outside address is routed around the door", () => {
    // MUTATION: the old redirect restored — a second door around the gate.
    expect(read("src", "app", "+not-found.tsx")).not.toMatch(/extractGroupSlugFromUrl|useURL/);
    const lifecycle = read("src", "shared", "hooks", "useAppLifecycle.ts");
    expect(lifecycle).not.toMatch(/useDeepLinks|handleDeepLink|Linking\.addEventListener\("url"/);
    expect(read("src", "services", "DeepLinkService.ts")).not.toMatch(/handleDeepLink|router/);
  });

  it("the not-found screen logs no address it was opened with", () => {
    expect(read("src", "app", "+not-found.tsx")).not.toMatch(/route\.not_found",\s*\{[^}]*url/);
  });

  it("the router's drop log names the screen, never a slug, an id or a code", () => {
    // MUTATION: the href logged as it is — the slug or the friend code's secret in the log.
    expect(routeShapeForLog("/g/example-group")).toBe("/g/:");
    expect(routeShapeForLog(`/friend?${FRIEND}`)).toBe("/friend");
    expect(routeShapeForLog("/chat/abc?x=1")).toBe("/chat/:");
    expect(routeShapeForLog("/")).toBe("/");
    const guard = read("src", "shared", "hooks", "useGuardedRouter.ts");
    const drops = guard.match(/logger\.info\("nav\.push_dropped", \{[^}]*\}/g) ?? [];
    expect(drops).toHaveLength(3);
    for (const drop of drops) {
      expect(drop).not.toMatch(/href(,|: (path|key|href)\b)/);
      expect(drop).not.toMatch(/previous: lastPushPath/);
    }
    const host = read("src", "features", "links", "OpenedLinkHost.tsx");
    // A second link in one tick is opened: the effect follows the parked link's time.
    expect(host).toMatch(/\[verdict\.step, held\?\.heldAt, router, pathname\]/);
  });

  it("the notice is told only at the login screen's entry, never over a sign-up form", () => {
    const login = read("src", "features", "auth", "screens", "LoginScreen.tsx");
    expect(login).toContain("<OpenedLinkNotice atEntry />");
    expect(login).toContain('<OpenedLinkNotice atEntry={step === "welcome"} />');
    expect(read("src", "features", "auth", "components", "OpenedLinkNotice.tsx")).toMatch(
      /const visible = atEntry && verdict\.step === "tell_sign_in";/,
    );
  });

  it("the host sits inside the lock gate, beside the share host", () => {
    const layout = read("src", "app", "_layout.tsx");
    const gate = layout.indexOf("<BiometricAuthGate>");
    const host = layout.indexOf("<OpenedLinkHost />");
    const gateEnd = layout.indexOf("</BiometricAuthGate>");
    expect(gate).toBeGreaterThan(-1);
    expect(host).toBeGreaterThan(gate);
    expect(host).toBeLessThan(gateEnd);
  });
});

describe("6. the group screen waits for an account's stack", () => {
  const screen = read("src", "app", "g", "[slug].tsx");

  it("a missing stack is not a failed lookup", () => {
    // MUTATION: the singleton read again — with no account the throw shows
    // "Couldn't load this group" and Try again never sends anything.
    expect(screen).not.toMatch(/getLocalFirstInfra/);
    expect(screen).toMatch(/if \(!liveInfra\) return;\s*let cancelled = false;/);
    expect(screen).toMatch(/liveInfra\.rpc\.invoke/);
    expect(screen).toMatch(/\}, \[slug, userId, attempt, liveInfra\]\);/);
  });
});
