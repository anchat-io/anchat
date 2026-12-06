/**
 * The Rust core linked into the notification extension (`CRYPTO_CORE_LINK`,
 * `linkCryptoCore` in plugins/withNotificationServiceExtension.js), run for real on the
 * Expo-generated Xcode project fixture with a stand-in for the core's artifacts:
 *
 *   - the xcframework goes in the EXTENSION's Frameworks phase (not the app's) as an xcframework;
 *   - the generated Swift binding is compiled into the extension, referenced in place;
 *   - the header folder is on the extension's configurations only;
 *   - a path that does not exist is refused by name, never linked blind.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(__dirname, "..", "..");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const xcode = require(
  require.resolve("xcode", {
    paths: [
      require.resolve("@expo/config-plugins", { paths: [require.resolve("expo/package.json")] }),
    ],
  }),
);
// eslint-disable-next-line @typescript-eslint/no-require-imports
const plugin = require(join(ROOT, "plugins", "withNotificationServiceExtension.js"));

type Section = Record<string, any>;
const unquote = (s: unknown) => String(s).replace(/^"|"$/g, "");

let dir: string;
const coreLink = {
  xcframework: "core/Core.xcframework",
  swiftBinding: "core/bindings/core.swift",
  headers: "core/bindings",
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "core-link-"));
  mkdirSync(join(dir, "core", "Core.xcframework"), { recursive: true });
  mkdirSync(join(dir, "core", "bindings"), { recursive: true });
  writeFileSync(join(dir, "core", "bindings", "core.swift"), "// binding\n");
  mkdirSync(join(dir, "ios"), { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function build(link: typeof coreLink | undefined) {
  const project = xcode.project(join(ROOT, "tests", "fixtures", "expo-app.pbxproj"));
  project.parseSync();
  plugin.addExtensionTarget(project, {
    appBundleId: "com.example.anchat.dev",
    projectRoot: dir,
    platformProjectRoot: join(dir, "ios"),
    coreLink: link,
  });
  return project;
}

function extensionTarget(project: any) {
  const [key, target] = Object.entries(project.pbxNativeTargetSection() as Section).find(
    ([k, t]) => !k.endsWith("_comment") && unquote(t.name) === "NotificationService",
  ) as [string, Section];
  return { key, target };
}

function phaseFiles(project: any, target: Section, section: string): string[] {
  const phases = (project.hash.project.objects as Section)[section] ?? {};
  return target.buildPhases
    .map((p: { value: string }) => phases[p.value])
    .filter(Boolean)
    .flatMap((phase: Section) =>
      phase.files.map((f: { comment: string }) => unquote(f.comment.split(" in ")[0])),
    );
}

describe("linkCryptoCore", () => {
  it("compiles the binding in the extension's ONE Sources phase", () => {
    const project = build(coreLink);
    const { target } = extensionTarget(project);
    const sources = (project.hash.project.objects as Section).PBXSourcesBuildPhase;
    const own = target.buildPhases.filter((p: { value: string }) => sources[p.value]);
    // MUTATION: a second Sources phase for the binding — Xcode plans the target's
    // tasks twice and the build fails with "Unexpected duplicate tasks".
    expect(own).toHaveLength(1);
    expect(phaseFiles(project, target, "PBXSourcesBuildPhase")).toContain("core.swift");
  });

  it("writes no unquoted $(…) as a list item: CocoaPods refuses such a file", () => {
    const written = build(coreLink).writeSync();
    // MUTATION: `["$(inherited)", headers]` unquoted — `pod install` fails with
    // "Array missing ',' in between objects" and the iOS build never starts.
    expect(written).toMatch(/HEADER_SEARCH_PATHS = \(/);
    expect(written).not.toMatch(/^\s*\$\(/m);
  });

  it("puts the xcframework in the extension's Frameworks phase only, as an xcframework", () => {
    const project = build(coreLink);
    const { target } = extensionTarget(project);
    expect(phaseFiles(project, target, "PBXFrameworksBuildPhase")).toEqual(["Core.xcframework"]);
    const app = project.getTarget("com.apple.product-type.application");
    const appFrameworks = (project.hash.project.objects as Section).PBXFrameworksBuildPhase;
    const appFiles = app.target.buildPhases
      .map((p: { value: string }) => appFrameworks[p.value])
      .filter(Boolean)
      .flatMap((phase: Section) => phase.files.map((f: { comment: string }) => f.comment));
    expect(appFiles.join(" ")).not.toContain("Core.xcframework");
    const refs = Object.values((project.hash.project.objects as Section).PBXFileReference).filter(
      (r: any) => typeof r === "object" && unquote(r.path).endsWith("Core.xcframework"),
    ) as Section[];
    expect(refs).toHaveLength(1);
    expect(unquote(refs[0].lastKnownFileType)).toBe("wrapper.xcframework");
    expect(unquote(refs[0].path)).toBe("../core/Core.xcframework");
  });

  it("compiles the generated Swift binding into the extension, in place", () => {
    const project = build(coreLink);
    const { target } = extensionTarget(project);
    expect(phaseFiles(project, target, "PBXSourcesBuildPhase")).toContain("core.swift");
    const group = Object.values((project.hash.project.objects as Section).PBXGroup).find(
      (g: any) => typeof g === "object" && g.name === "AnchatCryptoCoreBinding",
    ) as Section;
    expect(unquote(group.sourceTree)).toBe("SOURCE_ROOT");
    expect(unquote(group.path)).toBe("../core/bindings");
  });

  it("puts the header folder on the extension's configurations and on no other", () => {
    const project = build(coreLink);
    const configs = Object.values(project.pbxXCBuildConfigurationSection() as Section).filter(
      (c: any) => typeof c === "object" && c.buildSettings,
    ) as Section[];
    const withPath = configs.filter(c => c.buildSettings.SWIFT_INCLUDE_PATHS);
    expect(withPath.length).toBeGreaterThan(0);
    for (const c of withPath) {
      expect(unquote(c.buildSettings.PRODUCT_NAME)).toBe("NotificationService");
      expect(c.buildSettings.SWIFT_INCLUDE_PATHS).toContain('"$(SRCROOT)/../core/bindings"');
      expect(c.buildSettings.HEADER_SEARCH_PATHS).toContain('"$(SRCROOT)/../core/bindings"');
    }
  });

  it("is not done when the caller names no core (the target alone)", () => {
    const project = build(undefined);
    const { target } = extensionTarget(project);
    expect(phaseFiles(project, target, "PBXFrameworksBuildPhase")).toEqual([]);
  });

  it.each(["xcframework", "swiftBinding", "headers"] as const)(
    "refuses, naming it, when CRYPTO_CORE_LINK.%s does not exist",
    key => {
      // MUTATION: a missing path linked blind — the extension fails to compile or link far from the cause.
      expect(() => build({ ...coreLink, [key]: "core/missing" })).toThrow(
        `CRYPTO_CORE_LINK.${key} does not exist`,
      );
    },
  );

  it("the real constants are one object with the three paths", () => {
    expect(Object.keys(plugin.CRYPTO_CORE_LINK).sort()).toEqual([
      "headers",
      "swiftBinding",
      "xcframework",
    ]);
  });

  it("the real swift binding and headers are generated files kept in the repo, with the API CoreDepositPeek calls", () => {
    const { readFileSync, existsSync } = require("node:fs");
    const link = plugin.CRYPTO_CORE_LINK;
    expect(link.headers).toBe(join("native", "ios-nse", "CoreBinding"));
    for (const f of ["anchat_crypto_core.swift", "anchat_crypto_coreFFI.h", "module.modulemap"]) {
      expect(existsSync(join(ROOT, link.headers, f))).toBe(true);
    }
    const binding = readFileSync(join(ROOT, link.swiftBinding), "utf8");
    // MUTATION: the core's surface renamed and the bindings not regenerated (`pnpm crypto-core:build:swift`).
    expect(binding).toMatch(
      /public func depositPeek\(deposit: Data, mailboxId: String, ring: \[DeliveryRingKey\]\)\s*throws\s+-> DepositPeek/,
    );
    expect(binding).toMatch(
      /public struct DeliveryRingKey[\s\S]*?public var keyId: Data[\s\S]*?public var x25519Secret: Data[\s\S]*?public var mlkemSeed: Data/,
    );
    expect(binding).toMatch(
      /public struct DepositPeek[\s\S]*?public var tell: UInt8[\s\S]*?public var senderUserId: String/,
    );
    expect(readFileSync(join(ROOT, link.headers, "module.modulemap"), "utf8")).toContain(
      "module anchat_crypto_coreFFI",
    );
  });
});
