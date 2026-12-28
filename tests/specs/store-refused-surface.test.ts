/**
 * A phone store that cannot be opened is said by its code, never a loading screen for ever.
 *
 * The open that meets a refusal no retry passes makes the process's verdict `refused`
 * (`phoneStoreVerdict.ts`), and the phone store's gate draws the screen for its code in place of
 * the app's tree (`PhoneStoreGate`; rendered in phone-store-gate-render.test.ts). What the
 * screen says and offers per code is `phoneStoreRefusal` (errorMessages.ts): a lost, wrong or
 * malformed key or a plain file → "Restore with 12 words", whose reset is `phoneStoreReset.ts`; a
 * build that cannot key the store → "Update the app", nothing to press. Held here:
 *
 *   1. every code the store never retries has its screen; the session gate has no surface of its
 *      own for it any more;
 *   2. each code's words and its one action; the approved texts, exactly; support codes registered;
 *   3. the reset's order: the reset, the account sweeps, the landing on the typed 12 words, the
 *      verdict again; a store that opened is only checked again; a reset that failed does nothing
 *      more;
 *   4. the phone store's gate draws the screen and hands it the reset;
 *   5. the account tap decides by the seed (stale-account-tap.test.ts), and erases nothing;
 *   6. the development build's key break: no store build reaches it.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { NEVER_PASSES } from "@/infrastructure/phoneStore/phoneStoreEngine";
import {
  ERROR_CODES,
  PHONE_STORE_FAILED_SUPPORT_CODE,
  phoneStoreRefusal,
} from "@/shared/errorMessages";
import { resetPhoneStore, type PhoneStoreResetDeps } from "@/providers/phoneStoreReset";
import { LOGIN_WORDS_HREF } from "@/features/auth/loginRoutes";

const ROOT = join(__dirname, "..", "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

const CODES = [...NEVER_PASSES];
const RESTORE = [
  "phone_store.key_lost",
  "phone_store.key_wrong",
  "phone_store.key_malformed",
  "db.plaintext_refused",
];
const UPDATE = ["db.cipher_missing", "db.key_refused"];

describe("1. every refusal reaches the screen", () => {
  it("knows the six codes the store never retries, db.key_refused among them", () => {
    // MUTATION: db.key_refused retried for ever — a background with no end.
    expect([...CODES].sort()).toEqual([...RESTORE, ...UPDATE].sort());
  });

  it.each(CODES)("%s: a screen of its own, with one action", code => {
    // MUTATION: a code with no screen — the gate draws a refusal it cannot say.
    expect(["restore_words", "update_app"]).toContain(phoneStoreRefusal(code)?.action);
  });

  it("the session gate draws no surface for it: its tree mounts only over a store that opened", () => {
    expect(read("src/providers/authGateSurface.ts")).not.toMatch(/store_refused|storeRefusal/);
    const auth = read("src/providers/AuthProvider.tsx");
    expect(auth).not.toMatch(/PhoneStoreRefusedScreen|resetPhoneStore|getStoreRefusal/);
  });
});

describe("2. what the screen says and offers", () => {
  it.each(RESTORE)("%s: the approved words, its own support code, the restore", code => {
    const refusal = phoneStoreRefusal(code)!;
    expect(refusal.action).toBe("restore_words");
    expect(refusal.friendly.message).toBe(
      "AnChat can't open its data on this phone. You can restore your account with your 12 words.",
    );
    expect(ERROR_CODES[refusal.friendly.code]).toBeDefined();
  });

  it("each restore code has a support code of its own", () => {
    const supports = RESTORE.map(c => phoneStoreRefusal(c)!.friendly.code);
    expect(new Set(supports).size).toBe(RESTORE.length);
  });

  it.each(UPDATE)(
    "%s: the database's own 'Update the app' words (DB-004/DB-005), nothing to press",
    code => {
      const refusal = phoneStoreRefusal(code)!;
      // MUTATION: the restore offered — it erases a file a correct build opens.
      expect(refusal.action).toBe("update_app");
      expect(refusal.friendly.code).toBe(code === "db.cipher_missing" ? "DB-004" : "DB-005");
    },
  );

  it("draws the approved texts exactly, and no other", () => {
    const screen = read("src/providers/PhoneStoreRefusedScreen.tsx");
    expect(screen).toContain(">Restore with 12 words</Text>");
    expect(screen).toContain('"Restore with your 12 words?"');
    expect(screen).toContain(
      '"Every account is signed out of AnChat on this phone, and what AnChat can no longer open is erased. Your account is not deleted: sign in again with your 12 words to use it here."',
    );
    expect(screen).toMatch(/\{ text: "Cancel", style: "cancel" \}/);
    expect(screen).toMatch(/\{ text: "Continue", style: "destructive"/);
    expect(screen).toContain('showAlert("Couldn\'t erase AnChat\'s data", "Please try again."');
    expect(screen).toContain("<Text style={styles.action}>Update the app</Text>");
    // The update codes draw no button.
    expect(screen).toMatch(
      /refusal\?\.action === "update_app" \? \(\s*<Text style=\{styles\.action\}>/,
    );
  });
});

describe("2b. a store that keeps failing for a reason that is not the lock", () => {
  const screen = read("src/providers/PhoneStoreRefusedScreen.tsx");
  const failed = screen.slice(screen.indexOf("export function PhoneStoreFailedScreen("));

  it("the approved text, with its support code, and nothing to press", () => {
    expect(failed).toContain(
      "{`AnChat can't open its data right now. Restart your phone and try again. If it keeps happening, send this code to support: ${support}`}",
    );
    expect(failed).toContain("const support = PHONE_STORE_FAILED_SUPPORT_CODE;");
    expect(PHONE_STORE_FAILED_SUPPORT_CODE).toBe("DB-014");
    expect(ERROR_CODES[PHONE_STORE_FAILED_SUPPORT_CODE]?.where).toBe(
      "PhoneStoreFailedScreen (PhoneStoreGate)",
    );
    // MUTATION: the reset offered — it erases nothing for these codes, and says it failed.
    expect(failed.slice(0, failed.indexOf("const makeStyles"))).not.toMatch(
      /Pressable|showAlert|reset/,
    );
    // Its code and the failure's name go to the log, never to the screen.
    expect(failed).toContain('logger.info("storeFailed.shown", { code, support_code: support });');
  });

  it("the gate draws it for a store that waits for anything but the lock, past its wait", () => {
    const gate = read("src/providers/PhoneStoreGate.ts");
    expect(gate).toContain(
      'const failing = verdict.kind === "waits" && !verdict.forUnlock ? verdict.code : null;',
    );
    expect(gate).toContain("export const STORE_FAILED_SHOWN_AFTER_MS = 15_000;");
    expect(gate).toContain("createElement(PhoneStoreFailedScreen, { code: failed! })");
  });
});

describe("2c. a drawn screen is said at info; the failure behind it is said where it happens", () => {
  const store = read("src/providers/PhoneStoreRefusedScreen.tsx");
  const database = read("src/providers/DatabaseRefusedScreen.tsx");

  it("the three screens log their mount at info, with the code and its support code", () => {
    expect(store).toContain('logger.info("storeRefused.shown", { code, support_code: support });');
    expect(store).toContain('logger.info("storeFailed.shown", { code, support_code: support });');
    expect(database).toContain(
      'logger.info("dbRefused.shown", { code, support_code: refusal.friendly.code });',
    );
    for (const source of [store, database]) {
      expect(source).not.toMatch(
        /logger\.(error|warn)\("(storeRefused|storeFailed|dbRefused)\.shown"/,
      );
    }
  });

  it("a reset or remove that failed is still an error, and so is the store's open", () => {
    expect(store).toContain('logger.error("storeRefused.reset_failed", err);');
    expect(database).toContain('logger.error("dbRefused.remove_failed", err);');
    expect(read("src/infrastructure/phoneStore/phoneStoreEngine.ts")).toMatch(
      /logger\.error\(\s*"phone_store\.open_failed"/,
    );
  });
});

describe("3. the reset's order", () => {
  function deps(over: Partial<PhoneStoreResetDeps> = {}) {
    const order: string[] = [];
    const d: PhoneStoreResetDeps = {
      reset: async () => (order.push("reset"), "reset"),
      accountSweeps: async () => void order.push("sweeps"),
      recordLanding: href => void order.push(`landing ${href}`),
      recheck: async () => void order.push("recheck"),
      ...over,
    };
    return { d, order };
  }

  it("resets, sweeps in the same run, records the landing on the 12 words, checks again", async () => {
    const { d, order } = deps();
    expect(await resetPhoneStore(d)).toBe("reset");
    // MUTATION: the sweeps left to the next launch — what nothing can open stays until then.
    expect(order).toEqual(["reset", "sweeps", `landing ${LOGIN_WORDS_HREF}`, "recheck"]);
    expect(LOGIN_WORDS_HREF).toBe("/login?open=words");
  });

  it("sweeps that stop (they could not tell) still land and restore", async () => {
    const { d, order } = deps({
      accountSweeps: async () => {
        throw new Error("could not tell");
      },
    });
    expect(await resetPhoneStore(d)).toBe("reset");
    expect(order).toEqual(["reset", `landing ${LOGIN_WORDS_HREF}`, "recheck"]);
  });

  it("a verdict still waiting past the bound gives the screen back; it settles later on its own", async () => {
    let settle!: () => void;
    const { d, order } = deps({
      recheck: () =>
        new Promise<void>(r => {
          order.push("recheck");
          settle = r;
        }),
      boundMs: 20,
    });
    // MUTATION: waited for without a bound — the screen's spinner up with no way off.
    expect(await resetPhoneStore(d)).toBe("reset");
    expect(order).toEqual(["reset", "sweeps", `landing ${LOGIN_WORDS_HREF}`, "recheck"]);
    settle();
  });

  it("a store that opened after all is only checked again", async () => {
    const { d, order } = deps({ reset: async () => "opened" });
    expect(await resetPhoneStore(d)).toBe("opened");
    expect(order).toEqual(["recheck"]);
  });

  it("a reset that did not happen does nothing more, and says so to the screen", async () => {
    const { d, order } = deps({
      reset: async () => {
        throw new Error("phone_store.reset_refused");
      },
    });
    await expect(resetPhoneStore(d)).rejects.toThrow("phone_store.reset_refused");
    expect(order).toEqual([]);
  });

  it("touches nothing but what its deps name", () => {
    const source = read("src/providers/phoneStoreReset.ts");
    expect(source).not.toMatch(/SecureStore|FileSystem|deleteAsync|removeItem|rpc|fetch\(/);
  });
});

describe("4. the phone store's gate draws the screen and hands it the reset", () => {
  const source = read("src/providers/PhoneStoreGate.ts");

  it("draws PhoneStoreRefusedScreen for a refusal, fed the reset", () => {
    expect(source).toMatch(
      /createElement\(PhoneStoreRefusedScreen, \{ code, reset: resetUnopenableStore \}\)/,
    );
  });

  it("the reset runs the engine's reset, the account sweeps once, the landing and the verdict again", () => {
    const at = source.indexOf("const resetUnopenableStore = () =>");
    const body = source.slice(at, at + 400);
    expect(body).toContain("reset: () => phoneStorage.resetUnopenable(),");
    // MUTATION: the chain run again at the session gate's first mount after the reset.
    expect(body).toContain("accountSweeps: accountSweepsOnce,");
    expect(body).toContain("recordLanding: holdGateLanding,");
    expect(body).toContain("recheck: recheckPhoneStore,");
    // The same chain the launch runs, once per process.
    expect(read("src/providers/AuthProvider.tsx")).toContain(
      "void runLaunchSweeps(accountSweepsOnce);",
    );
  });

  it("the login screen opens the typed 12 words for the landing", () => {
    const login = read("src/features/auth/screens/LoginScreen.tsx");
    expect(login).toMatch(
      /open === WORDS_PARAM\) \{\s*openedPicker\.current = true;\s*handleChooseTypedPhrase\(\);/,
    );
  });
});

describe("5. the account tap decides by the seed", () => {
  it("the tap asks it once, with the strict seed read, and erases nothing", () => {
    const flow = read("src/features/auth/hooks/useAuthFlow.ts");
    const tap = flow.slice(flow.indexOf("const handleAccountTap = useCallback("));
    expect(tap.match(/decideStaleTap\(/g)).toHaveLength(1);
    expect(tap.match(/SeedStorage\.seedPresentStrict\(r\)/g)).toHaveLength(1);
    // MUTATION: an erase of a root left on the sign-in tap — an account erased at a tap.
    expect(tap.slice(0, tap.indexOf("sessionRecoveryController.beginAccountSwitch"))).not.toMatch(
      /hasSeed\(|purgeWalletArtifacts|eraseRootFromDevice/,
    );
    expect(flow).not.toMatch(/removeItem\("anchat-device-accounts-v5"\)/);
  });

  it("the strict seed read throws on a failed read, where hasSeed answers absent", async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { SeedStorage } = require("@/data/crypto/mnemonic/SeedStorage");
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const secure = require("expo-secure-store") as {
      __failReads: (m: string | null, only?: string | null) => void;
    };
    secure.__failReads("refused", "anchat-seed-v5_root-x");
    try {
      await expect(SeedStorage.seedPresentStrict("root-x")).rejects.toThrow("refused");
    } finally {
      secure.__failReads(null);
    }
    expect(await SeedStorage.seedPresentStrict("root-x")).toBe(false);
  });
});

describe("6. the development app's key break", () => {
  it("the route is in the developer routes, which the production app's bundle leaves out", () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const variants = require("../../scripts/metro-variants.cjs");
    const files = [
      "src/app/dev-tools/break-phone-store-key.tsx",
      "src/variants/development/BreakPhoneStoreKeyScreen.tsx",
      "src/variants/development/breakKeyForTesting.ts",
    ];
    for (const file of files) {
      const blocked = (variant: string) =>
        variants.variantBlockList(ROOT, variant).some((r: RegExp) => r.test(join(ROOT, file)));
      // MUTATION: the tool outside the blocked directories — a store build carries it.
      expect([file, blocked("production"), blocked("development")]).toEqual([file, true, false]);
    }
  });

  it("the Settings row is the development app's tools' alone", () => {
    const rows = read("src/variants/development/devTools.tsx");
    expect(rows).toContain(`label: "Break the phone store key (testing)"`);
    expect(rows).toContain(`route: "/dev-tools/break-phone-store-key"`);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    expect(require("@/variants/production/devTools").devTools.SettingsRows).toBeNull();
    expect(read("src/features/settings/screens/SettingsScreen.tsx")).not.toMatch(
      /break-phone-store-key|Break the phone store key/,
    );
  });

  it("the break refuses in a production build, before it touches the key", async () => {
    await jest.isolateModulesAsync(async () => {
      jest.doMock("expo-constants", () => ({
        __esModule: true,
        default: {
          expoConfig: {
            extra: { appVariant: "production", anchatChannel: "direct", storePage: "none" },
          },
        },
      }));
      const saved = {
        gateway: process.env.EXPO_PUBLIC_GATEWAY_BASE_URL,
        ntfy: process.env.EXPO_PUBLIC_NTFY_BASE_URL,
        namespace: process.env.EXPO_PUBLIC_NAMESPACE,
      };
      process.env.EXPO_PUBLIC_GATEWAY_BASE_URL = "https://ns-example-ns.testnet.orama.test";
      process.env.EXPO_PUBLIC_NTFY_BASE_URL = "https://push.testnet.orama.test";
      process.env.EXPO_PUBLIC_NAMESPACE = "example-ns";
      // The bundle's variant, as metro.config.js inlines it: held equal to the native one.
      process.env.EXPO_PUBLIC_APP_VARIANT = "production";
      let mod: typeof import("@/variants/development/breakKeyForTesting");
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        mod = require("@/variants/development/breakKeyForTesting");
      } finally {
        process.env.EXPO_PUBLIC_GATEWAY_BASE_URL = saved.gateway;
        process.env.EXPO_PUBLIC_NTFY_BASE_URL = saved.ntfy;
        process.env.EXPO_PUBLIC_NAMESPACE = saved.namespace;
        process.env.EXPO_PUBLIC_APP_VARIANT = "development";
      }
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const secure = require("expo-secure-store") as { __store: Map<string, string> };
      secure.__store.set("anchat-phone-store-key-v1", "kept");
      // MUTATION: the gate dropped — a store build carries a way to lose the phone's data.
      for (const how of ["delete", "replace", "shorten"] as const) {
        await expect(mod.breakPhoneStoreKeyForTesting(how)).rejects.toThrow(/development build/);
      }
      expect(secure.__store.get("anchat-phone-store-key-v1")).toBe("kept");
    });
    jest.dontMock("expo-constants");
  });

  it("in the development build each break leaves the key the refusal it names", async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { breakPhoneStoreKeyForTesting } = require("@/variants/development/breakKeyForTesting");
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const secure = require("expo-secure-store") as { __store: Map<string, string> };
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require("@/data/crypto/rng/healthCheck").runRngHealthCheck();
    const key = "anchat-phone-store-key-v1";
    secure.__store.set(key, Buffer.alloc(32, 1).toString("base64"));
    await breakPhoneStoreKeyForTesting("replace");
    expect(Buffer.from(secure.__store.get(key)!, "base64")).toHaveLength(32);
    expect(secure.__store.get(key)).not.toBe(Buffer.alloc(32, 1).toString("base64"));
    await breakPhoneStoreKeyForTesting("shorten");
    expect(Buffer.from(secure.__store.get(key)!, "base64")).toHaveLength(16);
    await breakPhoneStoreKeyForTesting("delete");
    expect(secure.__store.has(key)).toBe(false);
  });
});
