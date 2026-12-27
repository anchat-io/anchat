/**
 * F2b: the whole tree was built twice at a sign-in, a QR link and a
 * logout. The session gate (`AuthProvider`) returned its cover instead of its children,
 * which unmounted the expo-router Stack, and a `router.replace` issued while it was
 * unmounted diverged at expo-router's root stack, whose REPLACE gives the root route a new
 * key: the root layout remounted. Held here (the render half is gate-freeze-render.test.ts):
 *
 *   1. `gateTree`: a teardown (`logging_out`, `silent_teardown`) unmounts the tree; every
 *      wait freezes it; `app` shows it; a wait for another account than the one the tree
 *      was shown for unmounts it;
 *   2. AuthProvider returns no cover of its own: every surface is drawn through
 *      `AuthGateTree`, which freezes (never React's `Activity`), and the gate applies a
 *      recorded teardown target once the app is shown;
 *   3. under a teardown cover, `navigateAfterTeardown` records the target instead of
 *      replacing; the gate applies only a target other than /login (the fresh Stack lands
 *      on /login itself, through BaselineScreen's redirect), once; outside a teardown it
 *      replaces at once;
 *   4. no site in src/ replaces (or pushes) to /login directly.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const mockReplace = jest.fn();
jest.mock("expo-router", () => ({ router: { replace: (...a: unknown[]) => mockReplace(...a) } }));

import { gateTree, type AuthGateSurface } from "@/providers/authGateSurface";
import {
  applyTeardownTarget,
  holdGateLanding,
  navigateAfterTeardown,
} from "@/providers/navigateAfterTeardown";
import { authStore } from "@/state/stores/authStore";

const ROOT = join(__dirname, "..", "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

const WAITS: AuthGateSurface["kind"][] = [
  "loading",
  "arriving",
  "infra_failed",
  "database_refused",
];
const TEARDOWNS: AuthGateSurface["kind"][] = ["logging_out", "silent_teardown"];

describe("gateTree", () => {
  it("unmounts the tree only on a teardown, for any owner", () => {
    for (const kind of TEARDOWNS) {
      expect(gateTree(kind, null, "u1")).toBe("unmounted");
      expect(gateTree(kind, { userId: "u1" }, "u1")).toBe("unmounted");
      expect(gateTree(kind, { userId: undefined }, undefined)).toBe("unmounted");
    }
  });

  it("freezes the tree on every wait: never shown, signed out, or the same account", () => {
    for (const kind of WAITS) {
      expect(gateTree(kind, null, "u1")).toBe("frozen");
      expect(gateTree(kind, { userId: undefined }, "u1")).toBe("frozen");
      expect(gateTree(kind, { userId: "u1" }, "u1")).toBe("frozen");
    }
  });

  it("unmounts a tree shown for another account while this one is waited for", () => {
    for (const kind of WAITS) {
      expect(gateTree(kind, { userId: "u-a" }, "u-b")).toBe("unmounted");
      expect(gateTree(kind, { userId: "u-a" }, undefined)).toBe("unmounted");
    }
  });

  it("shows the tree on app, whoever it was shown for", () => {
    expect(gateTree("app", null, undefined)).toBe("shown");
    expect(gateTree("app", { userId: "u-a" }, "u-b")).toBe("shown");
  });

  it("knows every surface kind authGateSurface.ts declares", () => {
    const source = read("src/providers/authGateSurface.ts");
    const decl = /export type AuthGateSurface\s*=([\s\S]+?);\n/.exec(source);
    if (!decl) throw new Error("AuthGateSurface not found");
    const kinds = [...decl[1].matchAll(/kind: "([a-z_]+)"/g)].map(m => m[1]).sort();
    expect(kinds).toEqual([...WAITS, ...TEARDOWNS, "app"].sort());
  });
});

describe("AuthProvider draws every surface through the one slot", () => {
  const source = read("src/providers/AuthProvider.tsx");

  it("returns no cover in place of its children", () => {
    for (const cover of [
      "SilentTeardownScreen",
      "LoadingOverlay",
      "DatabaseRefusedScreen",
      "InfraFailedScreen",
      "GateArrivalScreen",
      "GateLoadingScreen",
    ]) {
      expect(source).not.toMatch(new RegExp(`return \\(?\\s*<${cover}\\b`));
    }
    expect(source).toMatch(
      /<AuthGateTree kind=\{surface\.kind\} userId=\{userId\} cover=\{cover\}>/,
    );
    expect(source).toMatch(/\{children\}\s*<\/AuthGateTree>/);
  });

  it("applies a recorded teardown target once the app is shown", () => {
    expect(source).toMatch(/if \(surfaceKind === "app"\) applyTeardownTarget\(\);/);
  });

  it("freezes with react-freeze, never with Activity", () => {
    const tree = read("src/providers/AuthGateTree.ts");
    expect(tree).toMatch(/import \{ Freeze \} from "react-freeze";/);
    expect(tree).not.toMatch(/import \{[^}]*\bActivity\b[^}]*\} from "react"/);
    const pkg = JSON.parse(read("package.json")) as { dependencies: Record<string, string> };
    expect(pkg.dependencies["react-freeze"]).toBe("1.0.4");
  });
});

describe("navigateAfterTeardown", () => {
  afterEach(() => {
    authStore.setLoggingOut(false);
    applyTeardownTarget();
    mockReplace.mockClear();
  });

  it("replaces at once outside a teardown", () => {
    navigateAfterTeardown("/login");
    expect(mockReplace).toHaveBeenCalledWith("/login");
  });

  it("records /login under a teardown and leaves it to the fresh Stack's landing", () => {
    authStore.setLoggingOut(true);
    navigateAfterTeardown("/login");
    expect(mockReplace).not.toHaveBeenCalled();
    authStore.setLoggingOut(false);
    applyTeardownTarget();
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it("applies another recorded target once, when the gate shows the app", () => {
    authStore.setLoggingOut(true, undefined, true);
    navigateAfterTeardown("/login?open=account-picker");
    expect(mockReplace).not.toHaveBeenCalled();
    authStore.setLoggingOut(false);
    applyTeardownTarget();
    expect(mockReplace).toHaveBeenCalledTimes(1);
    expect(mockReplace).toHaveBeenCalledWith("/login?open=account-picker");
    applyTeardownTarget();
    expect(mockReplace).toHaveBeenCalledTimes(1);
  });
});

describe("holdGateLanding", () => {
  afterEach(() => {
    applyTeardownTarget();
    mockReplace.mockClear();
  });

  it("records the landing under any cover and the gate applies it once, when it shows the app", () => {
    // Under the phone-store screen: no teardown is running, and the app was never shown.
    holdGateLanding("/login?open=words");
    // MUTATION: replaced at once — there is no Stack under a cover never shown to reach.
    expect(mockReplace).not.toHaveBeenCalled();
    applyTeardownTarget();
    expect(mockReplace).toHaveBeenCalledTimes(1);
    expect(mockReplace).toHaveBeenCalledWith("/login?open=words");
    applyTeardownTarget();
    expect(mockReplace).toHaveBeenCalledTimes(1);
  });
});

describe("no site leaves for /login on its own", () => {
  function files(dir: string): string[] {
    return readdirSync(dir).flatMap(name => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return files(path);
      return /\.(ts|tsx)$/.test(name) ? [path] : [];
    });
  }

  it("routes every /login navigation through navigateAfterTeardown", () => {
    const direct = /\brouter\.(replace|push|navigate)\(\s*(["'`]\/login|LOGIN_)/;
    const offenders = files(join(ROOT, "src"))
      .filter(path => !path.endsWith("navigateAfterTeardown.ts"))
      .filter(path =>
        readFileSync(path, "utf8")
          .split("\n")
          .some(line => !/^\s*(\/\/|\*)/.test(line) && direct.test(line)),
      )
      .map(path => relative(ROOT, path));
    expect(offenders).toEqual([]);
  });
});
