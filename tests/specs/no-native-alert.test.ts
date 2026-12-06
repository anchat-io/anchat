/**
 * Every alert goes through the app's one alert function.
 *
 * The owner saw Android's grey Material dialog in the middle of the app's own
 * screens. Every alert now goes through `showAlert` in `@/shared/alert`, which
 * alone decides by platform: the app's themed alert
 * (`ThemedAlert`, drawn by the one host `AlertProvider`) on Android, the system
 * alert on iOS, as it always was. This spec holds that:
 *
 *   1. SCANNED: nothing in src/ names React Native's `Alert` — not imported
 *      under any name, not read as a member of the module (`RN.Alert`,
 *      `require("react-native").Alert`), and no `Alert.alert` / `Alert.prompt`
 *      call under any binding — except `src/shared/alert.ts`, the iOS half of
 *      `showAlert`, which must be found. The scanner is run on planted sources
 *      first, so a scan that finds nothing has been shown able to find something.
 *   2. The platform split: on iOS `showAlert` calls the native alert with the
 *      same arguments, at once, and never touches the host; on Android it never
 *      calls the native alert.
 *   3. On Android `@/shared/alert` hands every alert to the host: one waiting
 *      before any host mounted is not dropped (nor shown natively), the host
 *      registered last is used, and a stale host unregistering leaves the
 *      survivor.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as ts from "typescript";

const SRC = path.join(__dirname, "..", "..", "src");
/** The one file allowed to import React Native's Alert: showAlert's iOS half. */
const ALLOWED = "shared/alert.ts";

/** Every place a source reaches React Native's Alert. */
function nativeAlerts(source: string, fileName: string): string[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const out: string[] = [];
  const where = (node: ts.Node) =>
    `${fileName}:${sf.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
  const isReactNative = (node: ts.Node | undefined) =>
    !!node && ts.isStringLiteral(node) && node.text === "react-native";
  const visit = (node: ts.Node) => {
    if (
      ts.isImportSpecifier(node) &&
      (node.propertyName ?? node.name).text === "Alert" &&
      isReactNative(node.parent.parent.parent.moduleSpecifier)
    ) {
      out.push(`${where(node)} imports Alert from react-native`);
    }
    if (ts.isPropertyAccessExpression(node)) {
      if (node.name.text === "Alert" && !ts.isIdentifier(node.expression)) {
        // require("react-native").Alert
        const e = node.expression;
        if (ts.isCallExpression(e) && isReactNative(e.arguments[0])) {
          out.push(`${where(node)} reads require("react-native").Alert`);
        }
      } else if (node.name.text === "Alert") {
        out.push(`${where(node)} reads .Alert`);
      }
      if (
        (node.name.text === "alert" || node.name.text === "prompt") &&
        /(^|\.)Alert$/.test(node.expression.getText(sf))
      ) {
        out.push(`${where(node)} calls Alert.${node.name.text}`);
      }
    }
    if (
      ts.isBindingElement(node) &&
      (node.propertyName ?? node.name).getText(sf) === "Alert" &&
      ts.isVariableDeclaration(node.parent.parent) &&
      node.parent.parent.initializer &&
      ts.isCallExpression(node.parent.parent.initializer) &&
      isReactNative(node.parent.parent.initializer.arguments[0])
    ) {
      out.push(`${where(node)} destructures Alert from require("react-native")`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.(ts|tsx)$/.test(entry.name) ? [full] : [];
  });
}

describe("one alert", () => {
  it("the scanner finds every way of reaching the native alert", () => {
    const planted: Array<[string, number]> = [
      ['import { Alert } from "react-native";', 1],
      ['import { View, Alert as A } from "react-native";', 1],
      ['import { type Alert } from "react-native";', 1],
      ['import * as RN from "react-native";\nRN.Alert.alert("x");', 2],
      ['const { Alert } = require("react-native");', 1],
      ['require("react-native").Alert.alert("x");', 2],
      ['Alert.alert("x", "y", []);', 1],
      ['Alert.prompt("x");', 1],
      ["const f = { alert: Alert.alert };", 1],
      ['import { showAlert } from "@/shared/alert";\nshowAlert("x");', 0],
      ['import { Alert } from "some-other-lib";', 0],
      ["// Alert.alert in a comment", 0],
      ['const s = "Alert.alert";', 0],
      ["const AccountRecoveryAlert = () => null;", 0],
    ];
    for (const [source, expected] of planted) {
      expect([source, nativeAlerts(source, "planted.tsx").length]).toEqual([source, expected]);
    }
  });

  it("nothing in src/ reaches React Native's Alert", () => {
    // Only a file that spells the name can name it; the rest are not parsed.
    const findings = sourceFiles(SRC)
      .map(f => [path.relative(SRC, f), fs.readFileSync(f, "utf8")] as const)
      .filter(([, source]) => source.includes("Alert"))
      .flatMap(([f, source]) => nativeAlerts(source, f));
    // The gauge can show what it rules out: the allowed file is found, once.
    expect(findings.filter(f => f.startsWith(`${ALLOWED}:`))).toEqual([
      expect.stringMatching(/imports Alert from react-native$/),
    ]);
    expect(findings.filter(f => !f.startsWith(`${ALLOWED}:`))).toEqual([]);
  });

  it("the app's alert is the one surface and is mounted at the root", () => {
    const providers = fs.readFileSync(path.join(SRC, "providers/AppProviders.tsx"), "utf8");
    expect(providers).toMatch(/<AlertProvider>/);
    const host = fs.readFileSync(path.join(SRC, "contexts/AlertContext.tsx"), "utf8");
    expect(host).toContain("registerAlertHost(");
    expect(host).toMatch(/<ThemedAlert\b/);
  });

  it("the lock's own escape hatch is drawn above the cover", () => {
    const lock = fs.readFileSync(path.join(SRC, "providers/BiometricLockScreen.tsx"), "utf8");
    expect(lock).toContain("{ aboveCover: true }");
  });
});

type Mod = typeof import("@/shared/alert");
const nativeAlert = jest.fn();
/** A fresh `@/shared/alert` on the platform named, with a recording native alert. */
const fresh = (os: "ios" | "android"): Mod => {
  let mod!: Mod;
  jest.isolateModules(() => {
    jest.doMock("react-native", () => ({
      Platform: { OS: os },
      Alert: { alert: (...a: unknown[]) => nativeAlert(...a) },
    }));
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    mod = require("@/shared/alert") as Mod;
  });
  return mod;
};
beforeEach(() => nativeAlert.mockClear());
afterAll(() => jest.dontMock("react-native"));

describe("showAlert decides by platform: native on iOS, themed on Android", () => {
  const buttons = [
    { text: "Cancel", style: "cancel" as const, onPress: () => undefined },
    { text: "Remove", style: "destructive" as const, onPress: () => undefined },
  ];

  it("iOS: the native alert, at once, with the same arguments; the host is never asked", () => {
    const { showAlert, registerAlertHost } = fresh("ios");
    const host = jest.fn();
    registerAlertHost(host);
    const onDismiss = () => undefined;
    showAlert("Title", "Body", buttons);
    showAlert("Only a title");
    showAlert("Opts", "B", buttons, { cancelable: false, onDismiss, aboveCover: true });
    showAlert("Cover only", undefined, undefined, { aboveCover: true });
    expect(nativeAlert.mock.calls).toEqual([
      ["Title", "Body", buttons],
      ["Only a title", undefined, undefined],
      // cancelable and onDismiss are the native alert's options; aboveCover is not one.
      ["Opts", "B", buttons, { cancelable: false, onDismiss }],
      ["Cover only", undefined, undefined],
    ]);
    // The very buttons, so each style and callback is the caller's own.
    expect(nativeAlert.mock.calls[0][2]).toBe(buttons);
    expect(host).not.toHaveBeenCalled();
  });

  it("iOS: no host mounted yet — still shown at once, nothing queued for a host", () => {
    const { showAlert, registerAlertHost } = fresh("ios");
    showAlert("Before any host");
    expect(nativeAlert).toHaveBeenCalledTimes(1);
    const host = jest.fn();
    registerAlertHost(host);
    expect(host).not.toHaveBeenCalled();
  });

  it("Android: the host draws it; the native alert is never called", () => {
    const { showAlert, registerAlertHost } = fresh("android");
    const host = jest.fn();
    registerAlertHost(host);
    showAlert("Title", "Body", buttons, { cancelable: false, aboveCover: true });
    showAlert("Before nothing");
    expect(host.mock.calls.map(([r]) => [r.title, r.message, r.buttons, r.options])).toEqual([
      ["Title", "Body", buttons, { cancelable: false, aboveCover: true }],
      ["Before nothing", undefined, [{ text: "OK", style: "default" }], {}],
    ]);
    expect(nativeAlert).not.toHaveBeenCalled();
  });
});

describe("Android: @/shared/alert hands every alert to the host", () => {
  it("an alert asked before any host is shown by the first host, in order", () => {
    const { showAlert, registerAlertHost } = fresh("android");
    showAlert("first");
    showAlert("second", "body", [{ text: "Cancel", style: "cancel" }], { cancelable: false });
    const seen: unknown[] = [];
    registerAlertHost(r => seen.push(r));
    expect(seen).toEqual([
      expect.objectContaining({ title: "first", buttons: [{ text: "OK", style: "default" }] }),
      expect.objectContaining({
        title: "second",
        message: "body",
        buttons: [{ text: "Cancel", style: "cancel" }],
        options: { cancelable: false },
      }),
    ]);
  });

  it("the last host registered is used; a stale one unregistering leaves the survivor", () => {
    const { showAlert, registerAlertHost } = fresh("android");
    const a: string[] = [];
    const b: string[] = [];
    const offA = registerAlertHost(r => a.push(r.title));
    const offB = registerAlertHost(r => b.push(r.title));
    showAlert("to b");
    offA();
    showAlert("still b");
    offB();
    showAlert("waits");
    expect([a, b]).toEqual([[], ["to b", "still b"]]);
    const c: string[] = [];
    registerAlertHost(r => c.push(r.title));
    expect(c).toEqual(["waits"]);
    expect(nativeAlert).not.toHaveBeenCalled();
  });
});
