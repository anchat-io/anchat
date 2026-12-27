/**
 * The "Set up your phone" step.
 *
 *   1. the decision (`permSetupVerdict`), pure: shown or not under each fact;
 *   2. the cards and what each offers for a status;
 *   3. the account's mark on this install: per root id, an
 *      unreadable or foreign value throws instead of reading `unseen`, a
 *      sign-out and another account's Vanish keep it, the account's erase
 *      removes it;
 *   4. the wiring that cannot be rendered under this suite (node, no React
 *      renderer), pinned by source.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import {
  nextShownLatch,
  permSetupVerdict,
  setupCardsNeed,
  shownOnceFor,
  type SetupInput,
  type ShownLatch,
} from "@/features/permissions/permSetupDecision";
import { cardActionFor, setupCardsFor } from "@/features/permissions/setupCardList";

const showing = (over: Partial<SetupInput> = {}): SetupInput => ({
  signedIn: true,
  mark: "unseen",
  cards: "needed",
  shownOnce: false,
  member: true,
  admissionCover: false,
  appCovered: false,
  callActive: false,
  onAppLockScreen: false,
  ...over,
});

describe("when the step shows", () => {
  it("a signed-in, serving device that has not seen it, with nothing in the way, sees it", () => {
    expect(permSetupVerdict(showing())).toEqual({ show: true });
  });

  it("nobody signed in shows nothing", () => {
    expect(permSetupVerdict(showing({ signedIn: false }))).toEqual({
      show: false,
      reason: "no_account",
    });
  });

  it("an install that has been through it does not see it again", () => {
    expect(permSetupVerdict(showing({ mark: "seen" }))).toEqual({
      show: false,
      reason: "already_seen",
    });
  });

  it("a mark that is not known (not read yet, or unreadable) is not 'unseen'", () => {
    expect(permSetupVerdict(showing({ mark: "unknown" }))).toEqual({
      show: false,
      reason: "mark_unknown",
    });
  });

  it("A device that is not (yet) a member sees nothing: it comes after the recovery words, a join or a recovery", () => {
    expect(permSetupVerdict(showing({ member: false }))).toEqual({
      show: false,
      reason: "not_member",
    });
  });

  it("A member whose session is not bound yet sees it — the step follows the cover with no app frame", () => {
    // The input has no binding: `member` is live and listed (usePermSetupGate), and a permission
    // granted before the binding is registered when it lands (useOramaPushRegistration).
    // MUTATION: the binding back in the decision — the app shows between the cover and the step.
    expect(Object.keys(showing())).not.toContain("deviceServing");
    expect(permSetupVerdict(showing({ member: true }))).toEqual({ show: true });
  });

  it("Nothing to ask (every card granted or not on this platform) never shows, by name", () => {
    expect(permSetupVerdict(showing({ cards: "none" }))).toEqual({
      show: false,
      reason: "nothing_to_ask",
    });
  });

  it("Cards not read yet are not 'nothing to ask'", () => {
    expect(permSetupVerdict(showing({ cards: "unknown" }))).toEqual({
      show: false,
      reason: "cards_unknown",
    });
  });

  it("What the cards ask, from their statuses — App Lock is not one of them", () => {
    const granted = { state: "granted" } as const;
    const unavailable = { state: "unavailable" } as const;
    expect(setupCardsNeed([granted, unavailable, granted])).toBe("none");
    // MUTATION: `every` — one card left to ask, and the step is skipped and marked.
    expect(setupCardsNeed([granted, { state: "undetermined" }])).toBe("needed");
    expect(setupCardsNeed([granted, { state: "denied", canAskAgain: false }])).toBe("needed");
    expect(setupCardsNeed([granted, null])).toBe("unknown");
  });

  it("the admission screen (recovery words, a join, 'setting up') keeps it down", () => {
    expect(permSetupVerdict(showing({ admissionCover: true }))).toEqual({
      show: false,
      reason: "admission_cover",
    });
  });

  it("any other cover (lock screen, removed-device notice, duress hold) keeps it down", () => {
    expect(permSetupVerdict(showing({ appCovered: true }))).toEqual({
      show: false,
      reason: "covered",
    });
  });

  it("a call keeps it down", () => {
    expect(permSetupVerdict(showing({ callActive: true }))).toEqual({
      show: false,
      reason: "call_active",
    });
  });

  it("the App Lock screen its own card opens is never covered by it", () => {
    expect(permSetupVerdict(showing({ onAppLockScreen: true }))).toEqual({
      show: false,
      reason: "on_app_lock_screen",
    });
  });

  it("the mark comes before the surfaces, so a log says why it is gone for good", () => {
    expect(permSetupVerdict(showing({ mark: "seen", callActive: true }))).toEqual({
      show: false,
      reason: "already_seen",
    });
  });
});

describe("once shown, the step stays until Continue", () => {
  it("shown once, every prompt granted (cards none) keeps it up — it never closes itself", () => {
    // MUTATION: the cards read once shown — the step drops before the owner taps Continue.
    expect(permSetupVerdict(showing({ shownOnce: true, cards: "none" }))).toEqual({ show: true });
  });

  it("shown once, cards being read again (unknown) keep it up", () => {
    expect(permSetupVerdict(showing({ shownOnce: true, cards: "unknown" }))).toEqual({
      show: true,
    });
  });

  it("shown once, a cover, a call or the App Lock screen still take it down for the moment", () => {
    const base = { shownOnce: true, cards: "none" } as const;
    expect(permSetupVerdict(showing({ ...base, admissionCover: true }))).toEqual({
      show: false,
      reason: "admission_cover",
    });
    expect(permSetupVerdict(showing({ ...base, appCovered: true }))).toEqual({
      show: false,
      reason: "covered",
    });
    expect(permSetupVerdict(showing({ ...base, callActive: true }))).toEqual({
      show: false,
      reason: "call_active",
    });
    expect(permSetupVerdict(showing({ ...base, onAppLockScreen: true }))).toEqual({
      show: false,
      reason: "on_app_lock_screen",
    });
  });

  it("shown once, the mark seen (Continue) ends it; an unknown mark still holds it", () => {
    expect(permSetupVerdict(showing({ shownOnce: true, mark: "seen" }))).toEqual({
      show: false,
      reason: "already_seen",
    });
    expect(permSetupVerdict(showing({ shownOnce: true, mark: "unknown" }))).toEqual({
      show: false,
      reason: "mark_unknown",
    });
  });

  it("the latch is per account, set the first time it shows, and a hidden verdict keeps it", () => {
    const empty: ShownLatch = { rootId: null };
    expect(shownOnceFor(empty, "root-a")).toBe(false);
    expect(nextShownLatch(empty, "root-a", false)).toBe(empty);
    const a = nextShownLatch(empty, "root-a", true);
    expect(shownOnceFor(a, "root-a")).toBe(true);
    // Unchanged object: the React state update is a no-op.
    expect(nextShownLatch(a, "root-a", true)).toBe(a);
    // MUTATION: a hidden verdict clears it — the step closes for good behind a call.
    expect(nextShownLatch(a, "root-a", false)).toBe(a);
    // Another account is not latched by this one's.
    expect(shownOnceFor(a, "root-b")).toBe(false);
    expect(shownOnceFor(a, null)).toBe(false);
    expect(nextShownLatch(a, null, true)).toBe(a);
  });

  it("the hook's flow — shown, a prompt granted mid-step, a call, Continue", () => {
    // What usePermSetupGate does on each render: verdict from the latch, then the latch.
    let latch: ShownLatch = { rootId: null };
    let mark: SetupInput["mark"] = "unseen";
    const step = (over: Partial<SetupInput>) => {
      const v = permSetupVerdict(
        showing({ mark, shownOnce: shownOnceFor(latch, "root-a"), ...over }),
      );
      latch = nextShownLatch(latch, "root-a", v.show);
      return v;
    };
    expect(step({ cards: "needed" })).toEqual({ show: true });
    expect(step({ cards: "none" })).toEqual({ show: true });
    expect(step({ cards: "none", callActive: true })).toEqual({
      show: false,
      reason: "call_active",
    });
    expect(step({ cards: "none" })).toEqual({ show: true });
    mark = "seen"; // Continue
    expect(step({ cards: "none" })).toEqual({ show: false, reason: "already_seen" });
    // Never shown: nothing to ask is decided by the cards, and named so.
    latch = { rootId: null };
    mark = "unseen";
    expect(step({ cards: "none" })).toEqual({ show: false, reason: "nothing_to_ask" });
  });
});

describe("the cards", () => {
  it("the order, with App Lock fifth", () => {
    expect(setupCardsFor("ios")).toEqual([
      "notifications",
      "microphone",
      "camera",
      "photosSave",
      "appLock",
    ]);
  });

  it("Android adds the lock-screen and battery cards for calls, after App Lock", () => {
    expect(setupCardsFor("android")).toEqual([
      "notifications",
      "microphone",
      "camera",
      "photosSave",
      "appLock",
      "fullScreenIntent",
      "batteryOptimization",
    ]);
  });

  it("what a card offers: ask while the OS can be asked, Settings once it cannot, nothing when granted", () => {
    expect(cardActionFor({ state: "undetermined" })).toBe("allow");
    expect(cardActionFor({ state: "denied", canAskAgain: true })).toBe("allow");
    expect(cardActionFor({ state: "denied", canAskAgain: false })).toBe("open_settings");
    expect(cardActionFor({ state: "granted" })).toBe("none");
    expect(cardActionFor({ state: "unavailable" })).toBe("none");
  });
});

describe("what a skipped card promises", () => {
  it("only the permissions an action asks for say they will be asked at the action", () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { skippedNoteFor } = require("@/features/permissions/setupCopy");
    for (const kind of ["microphone", "camera", "photosSave"]) {
      expect(skippedNoteFor(kind)).toBe("You'll be asked when you first need it.");
    }
    // MUTATION: the promise on notifications — nothing asks for them at an action.
    for (const kind of ["notifications", "fullScreenIntent", "batteryOptimization"]) {
      expect(skippedNoteFor(kind)).toContain("Settings → Permissions");
    }
  });
});

describe("The account's mark on this install", () => {
  type Mark = typeof import("@/features/permissions/setupMark");
  let mark: Mark;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const storage = () => require("@react-native-async-storage/async-storage").default;

  beforeEach(async () => {
    jest.resetModules();
    await storage().clear();
    mark = require("@/features/permissions/setupMark");
  });

  it("One mark per account, under perm_setup.v2.<rootId>; nothing stored is not done", async () => {
    expect(mark.permissionsSetupKey("root-a")).toBe("perm_setup.v2.root-a");
    expect(await mark.isPermissionsSetupDone("root-a")).toBe(false);
    await mark.markPermissionsSetupDone("root-a");
    expect(await mark.isPermissionsSetupDone("root-a")).toBe(true);
    expect(await storage().getItem("perm_setup.v2.root-a")).not.toBeNull();
    // MUTATION: one mark for the install — a second account on the phone never sees the step.
    expect(await mark.isPermissionsSetupDone("root-b")).toBe(false);
  });

  it("a value this app did not write is an error, never 'not done'", async () => {
    await storage().setItem("perm_setup.v2.root-a", "yes please");
    await expect(mark.isPermissionsSetupDone("root-a")).rejects.toBeInstanceOf(
      mark.PermissionsSetupMarkCorruptError,
    );
  });

  it("a store that will not read is an error, never 'not done'", async () => {
    storage().__failReads("storage unavailable");
    try {
      await expect(mark.isPermissionsSetupDone("root-a")).rejects.toThrow("storage unavailable");
    } finally {
      storage().__failReads(null);
    }
  });

  it("An install that answered under the v1 mark is not asked again — every account gets its own, v1 goes", async () => {
    await storage().setItem("perm_setup.v1", "done");
    await storage().setItem(
      "anchat-device-accounts-v5",
      JSON.stringify([{ rootId: "root-b" }, { rootId: "root-c" }]),
    );
    // MUTATION: no migration — the existing member is shown the step again.
    expect(await mark.isPermissionsSetupDone("root-a")).toBe(true);
    expect(await storage().getItem("perm_setup.v1")).toBeNull();
    // The other accounts of the install were carried in the same read.
    expect(await mark.isPermissionsSetupDone("root-b")).toBe(true);
    expect(await mark.isPermissionsSetupDone("root-c")).toBe(true);
    // An account added after the migration has its own step.
    expect(await mark.isPermissionsSetupDone("root-new")).toBe(false);
  });

  it("A v1 mark this app did not write, or a registry that cannot be read, is an error, and v1 stays", async () => {
    await storage().setItem("perm_setup.v1", "yes please");
    await expect(mark.isPermissionsSetupDone("root-a")).rejects.toBeInstanceOf(
      mark.PermissionsSetupMarkCorruptError,
    );
    await storage().setItem("perm_setup.v1", "done");
    await storage().setItem("anchat-device-accounts-v5", "{not a list");
    await expect(mark.isPermissionsSetupDone("root-a")).rejects.toThrow();
    expect(await storage().getItem("perm_setup.v1")).toBe("done");
  });

  it("The account's erase removes its mark only", async () => {
    await mark.markPermissionsSetupDone("root-a");
    await mark.markPermissionsSetupDone("root-b");
    await mark.erasePermissionsSetupMark("root-a");
    expect(await mark.isPermissionsSetupDone("root-a")).toBe(false);
    expect(await mark.isPermissionsSetupDone("root-b")).toBe(true);
  });

  it("it lives in the app sandbox, not the Keychain: an uninstall resets it with the permissions", () => {
    // MUTATION: SecureStore back in setupMark — a reinstall on iOS skips the step.
    const source = readFileSync(
      join(__dirname, "..", "..", "src/features/permissions/setupMark.ts"),
      "utf8",
    );
    // The phone store's key is a Keychain item, but the mark is a row in its file, which an
    // uninstall erases with the sandbox.
    expect(source).toContain('from "@/infrastructure/phoneStore/phoneStorage"');
    expect(source).not.toContain("expo-secure-store");
  });

  it("A sign-out and another account's Vanish keep every account's mark; the v1 mark is gone", () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { keptBySignOut } = require("@/features/settings/services/logoutKeptStorage");
    expect(keptBySignOut("perm_setup.v2.root-a")).toBe(true);
    expect(keptBySignOut("perm_setup.v1")).toBe(false);
    const vanish = readFileSync(
      join(__dirname, "..", "..", "src/features/settings/services/vanishUserService.ts"),
      "utf8",
    );
    // MUTATION: the entry dropped from the protected list — a Vanish shows the step again.
    expect(vanish).toMatch(/protectedPrefixes = \[[\s\S]*PERMISSIONS_SETUP_PREFIX,[\s\S]*\];/);
    expect(vanish).not.toContain("PERMISSIONS_SETUP_KEY");
  });

  it("The account's erase (purgeWalletArtifacts) has a step that removes the mark by rootId", () => {
    const purge = readFileSync(
      join(__dirname, "..", "..", "src/features/settings/services/walletArtifacts.ts"),
      "utf8",
    );
    // MUTATION: the step dropped — a re-import of the same seed is never asked again.
    expect(purge).toContain(
      '{ artifact: "perm-setup-mark", run: () => erasePermissionsSetupMark(rootId) }',
    );
  });

  it("the key is spelled in this one file only", () => {
    const hits = [
      "src/features/permissions/usePermSetupGate.ts",
      "src/features/settings/services/logoutKeptStorage.ts",
      "src/features/settings/services/vanishUserService.ts",
      "src/features/settings/services/walletArtifacts.ts",
      "src/features/subscription/trialWelcome/useTrialWelcome.ts",
    ].filter(f => readFileSync(join(__dirname, "..", "..", f), "utf8").includes("perm_setup"));
    expect(hits).toEqual([]);
  });
});

describe("the wiring", () => {
  const root = join(__dirname, "..", "..");
  const read = (path: string) => readFileSync(join(root, path), "utf8");
  const hook = read("src/features/permissions/usePermSetupGate.ts");
  const cards = read("src/features/permissions/SetupCardViews.tsx");

  it("Continue, or nothing to ask, writes the account's mark — one writer, by rootId", () => {
    // MUTATION: no write on Continue — the step is shown again at every launch.
    expect(hook).toContain('const finish = useCallback(() => markSeen("answered"), [markSeen]);');
    expect(hook).toContain('if (reason === "nothing_to_ask") markSeen("nothing_to_ask");');
    expect(hook.match(/markPermissionsSetupDone\(/g)).toHaveLength(1);
    expect(hook).toContain("markPermissionsSetupDone(rootId)");
    expect(hook).toContain("isPermissionsSetupDone(rootId)");
  });

  it("the hook reads 'shown once' from the module store and hands it to the decision", () => {
    // MUTATION: component state — a cover that unmounts the gate's tree resets it.
    expect(hook).toContain("const latch = useShownLatch();");
    expect(hook).toContain("const shownOnce = shownOnceFor(latch, rootId ?? null);");
    expect(hook).toMatch(/permSetupVerdict\(\{[\s\S]*?shownOnce,/);
    expect(hook).toContain("shownLatchStore.record(rootId ?? null, shown);");
    expect(hook).not.toMatch(/useState<ShownLatch>|useRef/);
  });

  it("The cards are read once signed in with the mark unseen, and again on every change and return", () => {
    expect(hook).toContain('usePermissionCardsNeed(signedIn && mark === "unseen")');
    expect(hook).toContain("subscribePermissionChanges(");
    expect(hook).toMatch(/AppState\.addEventListener\("change"/);
    // MUTATION: App Lock counted — a phone with every permission granted is asked for nothing.
    expect(hook).toContain('id !== "appLock"');
  });

  it("Why it is down is logged once per change of reason", () => {
    expect(hook).toMatch(
      /useEffect\(\(\) => \{\s*if \(reason !== null\) logger\.info\("permSetup\.hidden", \{ reason \}\);\s*\}, \[reason\]\);/,
    );
  });

  it("'Not now' asks for nothing: it only notes the skip", () => {
    // MUTATION: request(kind) in the Not now handler — the OS prompt is spent by a refusal.
    expect(cards).toContain("onPress: () => setSkipped(true)");
    expect(cards.match(/request\(kind\)/g)).toHaveLength(1);
    expect(cards).toMatch(/const allow = useCallback\(\(\) => \{[\s\S]*?request\(kind\)/);
  });

  it("the App Lock card opens the existing setup, and the step stands down there", () => {
    expect(hook).toContain('export const APP_LOCK_ROUTE = "/settings/app-lock";');
    expect(hook).toContain("onAppLockScreen: pathname.startsWith(APP_LOCK_ROUTE)");
    expect(hook).toContain("router.push(APP_LOCK_ROUTE)");
  });

  it("The decision reads membership (not the binding), the cover with the link, and the call", () => {
    // MUTATION: useDeviceServing back — the step waits for the binding, the app shows first.
    expect(hook).not.toContain("useDeviceServing(");
    expect(hook).toContain('member: live && standing?.kind === "member"');
    expect(hook).toContain("admissionCover(status, standing, link) !== null");
    expect(hook).toContain("useAppLockActive()");
    expect(hook).toContain("selectHasActiveCall");
  });

  it("the first-run lock warning is retired: one place to offer App Lock", () => {
    for (const gone of [
      "src/features/auth/appLock/FirstRunLockWarning.tsx",
      "src/features/auth/appLock/useFirstRunLockWarning.ts",
      "src/features/auth/appLock/lockWarningDecision.ts",
      "src/features/auth/appLock/lockWarningMark.ts",
    ]) {
      expect({ gone, exists: existsSync(join(root, gone)) }).toEqual({ gone, exists: false });
    }
    expect(read("src/app/_layout.tsx")).not.toContain("FirstRunLockWarning");
  });

  it("the host is mounted inside the lock gate, so the lock draws over it", () => {
    const layout = read("src/app/_layout.tsx");
    const gate = layout.indexOf("<BiometricAuthGate>");
    const host = layout.indexOf("<PermissionSetupGate />");
    const gateEnd = layout.indexOf("</BiometricAuthGate>");
    expect(host).toBeGreaterThan(gate);
    expect(host).toBeLessThan(gateEnd);
  });

  it("the step sits below every security prompt and cover (z-order)", () => {
    const step = Number(
      read("src/features/permissions/PermissionSetupGate.tsx").match(
        /export const SETUP_Z_INDEX = (\d+);/,
      )?.[1],
    );
    expect(step).toBeGreaterThan(0);
    const layers = [
      "src/features/settings/components/JoinRequestAlert.tsx",
      "src/features/settings/components/AccountRecoveryAlert.tsx",
      "src/providers/DeviceAdmissionGate.tsx",
      "src/providers/DeviceRemovedGate.tsx",
      "src/providers/BiometricLockScreen.tsx",
      "src/providers/BiometricAuthGate.tsx",
    ];
    for (const path of layers) {
      const indices = [...read(path).matchAll(/zIndex: (\d+)/g)].map(m => Number(m[1]));
      expect(indices.length).toBeGreaterThan(0);
      // MUTATION: SETUP_Z_INDEX = 9990 — the step hides a join or recovery prompt.
      for (const z of indices) expect({ path, below: step < z }).toEqual({ path, below: true });
    }
  });

  it("an in-tree View, not a native Modal", () => {
    const gate = read("src/features/permissions/PermissionSetupGate.tsx");
    expect(gate).not.toMatch(/<Modal|import[^;]*\bModal\b/);
  });

  it("the step never draws white on a coloured surface", () => {
    for (const file of ["PermissionSetupGate.tsx", "SetupCard.tsx", "SetupCardViews.tsx"]) {
      expect(read(`src/features/permissions/${file}`)).not.toMatch(/#fff|#ffffff|"white"/i);
    }
  });
});

describe("nothing asks at app mount, nothing asks outside the module", () => {
  const root = join(__dirname, "..", "..", "src");
  const OS_ASKS =
    /requestPermissionsAsync|requestCameraPermissionsAsync|requestRecordingPermissionsAsync|requestMediaLibraryPermissionsAsync|useCameraPermissions|requestNtfyUseFullScreenIntent|requestNtfyIgnoreBatteryOptimizations/;

  function sources(dir: string): string[] {
    return readdirSync(dir).flatMap(name => {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) return sources(full);
      return /\.(ts|tsx)$/.test(name) ? [full] : [];
    });
  }

  it("only the permissions module can show an OS prompt", () => {
    // MUTATION: a requestPermissionsAsync call back in useNotificationSetup.
    const offenders = sources(root).filter(
      file =>
        !file.includes(join("infrastructure", "permissions")) &&
        OS_ASKS.test(readFileSync(file, "utf8")),
    );
    expect(offenders).toEqual([]);
  });

  it("the notification setup at mount creates the channels first and asks nothing", () => {
    const setup = readFileSync(join(root, "shared/hooks/useNotificationSetup.ts"), "utf8");
    expect(setup).not.toMatch(/requestPermissions/);
    expect(setup.indexOf("setupNotificationChannels()")).toBeLessThan(
      setup.indexOf("setupNotificationHandler()"),
    );
  });

  it("the group avatar pickers ask for no library permission", () => {
    for (const file of [
      "features/profile/screens/GroupProfileScreen.tsx",
      "features/chats/components/CreateGroupModal/CreateGroupModal.tsx",
    ]) {
      expect(readFileSync(join(root, file), "utf8")).not.toMatch(/MediaLibraryPermissions/);
    }
  });
});

describe("the latch outlives the gate's tree, not the account", () => {
  type Auth = typeof import("@/state/stores/authStore");
  type Store = typeof import("@/features/permissions/shownLatchStore");

  const load = () => {
    let out!: { auth: Auth; store: Store };
    jest.isolateModules(() => {
      jest.doMock("@react-native-async-storage/async-storage", () => ({
        __esModule: true,
        default: {
          setItem: jest.fn(() => Promise.resolve()),
          removeItem: jest.fn(() => Promise.resolve()),
          getItem: jest.fn(() => Promise.resolve(null)),
        },
      }));
      /* eslint-disable @typescript-eslint/no-require-imports */
      out = {
        auth: require("@/state/stores/authStore"),
        store: require("@/features/permissions/shownLatchStore"),
      };
      /* eslint-enable @typescript-eslint/no-require-imports */
    });
    return out;
  };
  const signIn = (auth: Auth, rootId: string) =>
    auth.authStore.setState({
      status: "authenticated",
      userId: `user-${rootId}`,
      rootId,
      walletAddress: null,
      chainType: null,
    } as never);

  it("survives the reader's unmount and remount (unsubscribe, subscribe again)", () => {
    const { auth, store } = load();
    signIn(auth, "root-a");
    // The mounted gate: one subscriber, told of the latch.
    const told = jest.fn();
    const off = store.shownLatchStore.subscribe(told);
    store.shownLatchStore.record("root-a", true);
    expect(told).toHaveBeenCalledTimes(1);
    off(); // the cover unmounts the gate's tree
    // MUTATION: the latch in component state — the remount reads it empty.
    const offAgain = store.shownLatchStore.subscribe(jest.fn());
    expect(store.shownLatchStore.get().rootId).toBe("root-a");
    // A hidden verdict (a cover, a call) never clears it, and tells nobody.
    const before = store.shownLatchStore.get();
    store.shownLatchStore.record("root-a", false);
    expect(store.shownLatchStore.get()).toBe(before);
    offAgain();
  });

  it("is cleared on a sign-out and on a switch to another account", () => {
    const { auth, store } = load();
    signIn(auth, "root-a");
    store.shownLatchStore.record("root-a", true);
    // The same account, another state change: kept.
    signIn(auth, "root-a");
    expect(store.shownLatchStore.get().rootId).toBe("root-a");
    // MUTATION: no account watch — the next sign-in of this account starts latched.
    auth.authStore.setState({
      status: "unauthenticated",
      userId: null,
      rootId: null,
      walletAddress: null,
      chainType: null,
    } as never);
    expect(store.shownLatchStore.get().rootId).toBeNull();

    signIn(auth, "root-a");
    store.shownLatchStore.record("root-a", true);
    signIn(auth, "root-b");
    expect(store.shownLatchStore.get().rootId).toBeNull();
  });

  it("a status between (a rebuild's pending_encryption, a restore) is the same account: the latch stands", () => {
    const { auth, store } = load();
    signIn(auth, "root-a");
    store.shownLatchStore.record("root-a", true);
    // MUTATION (any status but authenticated clears): a rebuild under the step reopens the
    //   cards' verdict, and the step closes without Continue.
    auth.authStore.setState({ status: "pending_encryption" } as never);
    expect(store.shownLatchStore.get().rootId).toBe("root-a");
    auth.authStore.setState({ status: "loading", rootId: null } as never);
    expect(store.shownLatchStore.get().rootId).toBe("root-a");
    signIn(auth, "root-a");
    expect(store.shownLatchStore.get().rootId).toBe("root-a");
    expect(store.clearsLatch({ rootId: "root-a" }, { status: "unauthenticated" })).toBe(true);
    expect(store.clearsLatch({ rootId: "root-a" }, { status: "loading", rootId: "root-b" })).toBe(
      true,
    );
    expect(store.clearsLatch({ rootId: null }, { status: "unauthenticated" })).toBe(false);
  });
});
