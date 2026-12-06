/**
 * The pure half of the reproducible-build check (scripts/repro/repro-lib.cjs, docs/VERIFY_BUILD.md): how an export is hashed and
 * compared, which public configuration a release bundle takes, and that the
 * hermesc arguments are the ones the native builds pass.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const lib = require("../../scripts/repro/repro-lib.cjs");

const ROOT = join(__dirname, "..", "..");
const h = (c: string) => c.repeat(64);

/** A macOS home directory's prefix, spelled in pieces (no machine path in the tree). */
const MAC_HOME = ["", "Us" + "ers", ""].join("/");

describe("manifest", () => {
  it("sorts by path in byte order and writes the shasum shape", () => {
    const lines = lib.manifestLines([
      { path: "b/x", sha256: h("1") },
      { path: "B", sha256: h("2") },
      { path: "a", sha256: h("3") },
    ]);
    expect(lines).toEqual([`${h("2")}  B`, `${h("3")}  a`, `${h("1")}  b/x`]);
  });

  it("does not depend on the order files were found in", () => {
    const files = [
      { path: "a", sha256: h("a") },
      { path: "c", sha256: h("c") },
      { path: "b", sha256: h("b") },
    ];
    expect(lib.overallHash(files)).toBe(lib.overallHash([...files].reverse()));
    expect(lib.overallHash(files)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("is the sha256 of the manifest text, so `shasum -a 256 shipped.sha256` prints it", () => {
    const files = [{ path: "x", sha256: h("f") }];
    expect(lib.overallHash(files)).toBe(lib.sha256(Buffer.from(`${h("f")}  x\n`)));
  });

  it("changes when one file's hash changes", () => {
    const a = [{ path: "x", sha256: h("1") }];
    const b = [{ path: "x", sha256: h("2") }];
    expect(lib.overallHash(a)).not.toBe(lib.overallHash(b));
  });

  it("refuses absolute, backslashed and duplicate paths, a bad hash and an empty set", () => {
    expect(() => lib.manifestLines([{ path: "/a", sha256: h("1") }])).toThrow(/relative/);
    expect(() => lib.manifestLines([{ path: "a\\b", sha256: h("1") }])).toThrow(/"\/"/);
    expect(() =>
      lib.manifestLines([
        { path: "a", sha256: h("1") },
        { path: "a", sha256: h("1") },
      ]),
    ).toThrow(/twice/);
    expect(() => lib.manifestLines([{ path: "a", sha256: "abc" }])).toThrow(/sha256/);
    expect(() => lib.overallHash([])).toThrow(/no files/);
  });

  it("reads back what it writes, and refuses another shape", () => {
    const files = [
      { path: "res/raw/a b.ttf", sha256: h("1") },
      { path: "main.jsbundle", sha256: h("2") },
    ];
    const text = lib
      .manifestLines(files)
      .map((l: string) => `${l}\n`)
      .join("");
    expect(lib.parseManifest(text)).toEqual([files[1], files[0]]);
    expect(() => lib.parseManifest(`${h("1")} one-space\n`)).toThrow(/line 1/);
  });
});

describe("diffManifests", () => {
  it("names paths only in one side and paths that differ", () => {
    const a = [
      { path: "same", sha256: h("1") },
      { path: "changed", sha256: h("2") },
      { path: "gone", sha256: h("3") },
    ];
    const b = [
      { path: "same", sha256: h("1") },
      { path: "changed", sha256: h("4") },
      { path: "new", sha256: h("5") },
    ];
    expect(lib.diffManifests(a, b)).toEqual({
      onlyA: ["gone"],
      onlyB: ["new"],
      differ: ["changed"],
      same: false,
    });
    expect(lib.diffManifests(a, a).same).toBe(true);
  });
});

describe("firstDifference and context", () => {
  it("finds the first differing byte, a prefix's end, or null", () => {
    expect(lib.firstDifference(Buffer.from("abcd"), Buffer.from("abXd"))).toBe(2);
    expect(lib.firstDifference(Buffer.from("ab"), Buffer.from("abc"))).toBe(2);
    expect(lib.firstDifference(Buffer.from("ab"), Buffer.from("ab"))).toBeNull();
  });

  it("prints the bytes around an offset, non-printable as dots", () => {
    const c = lib.context(Buffer.from([0x41, 0x00, 0x42, 0x0a, 0x43]), 2, 2);
    expect(c).toEqual({ start: 0, end: 4, text: "A.B." });
  });
});

describe("machineHints", () => {
  it("names home and temp paths, the build's own directory and timestamps", () => {
    const text = `a"${MAC_HOME}someone/dev/x.js" "/home/ci/src/y" /private/var/folders/ab/cd/T/z 2026-11-23T10:00:00 /work/app/q`;
    const names = lib
      .machineHints(Buffer.from(text), ["/work/app"])
      .map((x: { name: string }) => x.name);
    expect(names).toEqual([
      "absolute macOS home path",
      "absolute Linux home path",
      "temp directory path",
      "ISO timestamp",
      "this build's own directory",
    ]);
  });

  it("finds nothing in a clean file", () => {
    expect(lib.machineHints(Buffer.from("var a=1;"), ["/work/app"])).toEqual([]);
  });
});

describe("public configuration", () => {
  const names = lib.publicEnvNames(readFileSync(join(ROOT, ".env.example"), "utf8"));

  it("is the EXPO_PUBLIC_ names .env.example lists", () => {
    expect(names).toEqual(
      expect.arrayContaining(["EXPO_PUBLIC_GATEWAY_BASE_URL", "EXPO_PUBLIC_NAMESPACE"]),
    );
    expect(names.every((n: string) => n.startsWith("EXPO_PUBLIC_"))).toBe(true);
    expect(() => lib.publicEnvNames("# nothing\nFOO=1\n")).toThrow(/names no/);
  });

  const full = Object.fromEntries(names.map((n: string) => [n, `v-${n}`]));

  it("takes every name, as strings, sorted", () => {
    const shuffled = Object.fromEntries(Object.entries(full).reverse());
    expect(Object.keys(lib.validatePublicEnv(shuffled, names))).toEqual([...names].sort());
  });

  it("refuses a missing name, a non-string, an unknown name and the fetch switch", () => {
    const [first, second] = names;
    const missing = { ...full };
    delete missing[first];
    expect(() => lib.validatePublicEnv(missing, names)).toThrow(`${first} is missing`);
    expect(() => lib.validatePublicEnv({ ...full, [second]: 1 }, names)).toThrow(
      `${second} is not a string`,
    );
    expect(() => lib.validatePublicEnv({ ...full, EXPO_PUBLIC_OTHER: "x" }, names)).toThrow(
      /EXPO_PUBLIC_OTHER is not a name/,
    );
    expect(() => lib.validatePublicEnv({ ...full, EXPO_PUBLIC_USE_RN_FETCH: "1" }, names)).toThrow(
      /not configuration/,
    );
    expect(() => lib.validatePublicEnv([], names)).toThrow(/an object/);
  });

  it("drops every EXPO_PUBLIC_ of the shell and sets the build's switches", () => {
    const env = lib.exportEnv(
      { PATH: "/bin", EXPO_PUBLIC_NAMESPACE: "from-shell", EXPO_PUBLIC_STRAY: "x" },
      { EXPO_PUBLIC_NAMESPACE: "release" },
      { channel: "direct", variant: "production" },
    );
    expect(env).toEqual({
      PATH: "/bin",
      EXPO_PUBLIC_NAMESPACE: "release",
      EXPO_PUBLIC_USE_RN_FETCH: "1",
      APP_VARIANT: "production",
      ANCHAT_CHANNEL: "direct",
    });
  });

  it("names the variant's env file among those that would interfere", () => {
    expect(lib.interferingEnvFiles(".env.prod")).toEqual(
      expect.arrayContaining([".env.prod", ".env", ".env.production"]),
    );
    // The variants' files are the ones app.config.js loads, from the config overlay.
    const config = readFileSync(join(ROOT, "app.config.js"), "utf8");
    expect(config).toContain('envFile: "envProduction"');
    expect(config).toContain('envFile: "envDevelopment"');
    expect(config).toContain("const envPath = deployment.configPath(variant.envFile);");
    const hash = readFileSync(join(ROOT, "scripts/repro/bundle-hash.mjs"), "utf8");
    expect(hash).toContain('{ production: "envProduction", development: "envDevelopment" }');
    expect(hash).toContain("lib.interferingEnvFiles(deployment.configPath(");
  });
});

describe("the native build's own steps", () => {
  it("names the bundle as the app does", () => {
    expect(lib.embeddedBundleName("ios")).toBe("main.jsbundle");
    expect(lib.embeddedBundleName("android")).toBe("index.android.bundle");
    expect(() => lib.embeddedBundleName("web")).toThrow();
  });

  const rnDir = dirname(require.resolve("react-native/package.json", { paths: [ROOT] }));

  it("passes hermesc what react-native-xcode.sh passes for a Release build", () => {
    const sh = readFileSync(join(rnDir, "scripts", "react-native-xcode.sh"), "utf8");
    expect(sh).toContain(
      '"$HERMES_CLI_PATH" -emit-binary -max-diagnostic-width=80 $EXTRA_COMPILER_ARGS -out "$DEST/$BUNDLE_NAME.jsbundle" "$BUNDLE_FILE"',
    );
    expect(sh).toContain("EXTRA_COMPILER_ARGS=-O");
    expect(sh).toContain('EXTRA_COMPILER_ARGS="$EXTRA_COMPILER_ARGS -output-source-map"');
    expect(lib.hermescArgs("ios", "in.js", "out")).toEqual([
      "-emit-binary",
      "-max-diagnostic-width=80",
      "-O",
      "-output-source-map",
      "-out",
      "out",
      "in.js",
    ]);
  });

  it("passes hermesc what the Gradle plugin passes, with its default flags", () => {
    const plugin = dirname(
      require.resolve("@react-native/gradle-plugin/package.json", { paths: [rnDir] }),
    );
    const kt = join(
      plugin,
      "react-native-gradle-plugin",
      "src",
      "main",
      "kotlin",
      "com",
      "facebook",
      "react",
    );
    const task = readFileSync(join(kt, "tasks", "BundleHermesCTask.kt"), "utf8");
    expect(task).toMatch(
      /hermesCommand,\s*"-w",\s*"-emit-binary",\s*"-max-diagnostic-width=80",\s*"-out",\s*bytecodeFile\.cliPath\(rootFile\),\s*bundleFile\.cliPath\(rootFile\),\s*\*hermesFlags/,
    );
    const ext = readFileSync(join(kt, "ReactExtension.kt"), "utf8");
    expect(ext).toMatch(
      /hermesFlags[\s\S]{0,200}convention\(listOf\("-O", "-output-source-map"\)\)/,
    );
    expect(lib.hermescArgs("android", "in.js", "out")).toEqual([
      "-w",
      "-emit-binary",
      "-max-diagnostic-width=80",
      "-out",
      "out",
      "in.js",
      "-O",
      "-output-source-map",
    ]);
  });
});

describe("the crypto core's path remap", () => {
  it("writes CARGO_HOME as /cargo in a cfg table that joins the others", () => {
    expect(lib.remapConfigToml(`${MAC_HOME}x/.cargo/`)).toBe(
      [
        "# Written by scripts/crypto-core-build.mjs; do not edit.",
        "[target.'cfg(all())']",
        `rustflags = ["--remap-path-prefix=${MAC_HOME}x/.cargo=/cargo"]`,
        "",
      ].join("\n"),
    );
  });

  it("refuses a relative or root CARGO_HOME", () => {
    expect(() => lib.remapConfigToml(".cargo")).toThrow(/absolute/);
    expect(() => lib.remapConfigToml("/")).toThrow(/cannot be/);
  });

  it("is what every build of the core reads", () => {
    const build = readFileSync(join(ROOT, "scripts", "crypto-core-build.mjs"), "utf8");
    expect(build).toContain('const REMAP_CONFIG = "target/remap.toml"');
    expect(build).toContain('["build", "--release", "--locked", "--config", REMAP_CONFIG]');
    const ubrn = readFileSync(
      join(ROOT, "modules", "anchat-crypto-core", "ubrn.config.yaml"),
      "utf8",
    );
    expect(ubrn.match(/cargoExtras: \["--config", "target\/remap\.toml"\]/g)).toHaveLength(2);
    expect(ubrn).toMatch(/noOverwrite:\n {2}- android\/CMakeLists\.txt/);
    const cmake = readFileSync(
      join(ROOT, "modules", "anchat-crypto-core", "android", "CMakeLists.txt"),
      "utf8",
    );
    expect(cmake).toContain("-ffile-prefix-map=${ANCHAT_REPO_ROOT}=.");
  });

  it("pins the Rust toolchain with the phone targets, and the CI pin agrees", () => {
    const toolchain = readFileSync(
      join(ROOT, "native", "crypto-core", "rust-toolchain.toml"),
      "utf8",
    );
    const channel = /^channel = "([^"]+)"$/m.exec(toolchain)?.[1];
    expect(channel).toBe("1.94.0");
    for (const t of lib.RUST_TARGETS) expect(toolchain).toContain(`"${t}"`);
    const ci = readFileSync(join(ROOT, ".github", "workflows", "ci.yml"), "utf8");
    for (const m of ci.matchAll(/RUST_TOOLCHAIN: "([^"]+)"/g)) expect(m[1]).toBe(channel);
  });
});

describe("checkNodeVersion", () => {
  it("accepts only the .nvmrc version", () => {
    expect(lib.checkNodeVersion("22.23.4\n", "v22.23.4")).toBe("22.23.4");
    expect(() => lib.checkNodeVersion("22.23.4\n", "v22.14.0")).toThrow(/v22.14.0 is running/);
    expect(() => lib.checkNodeVersion("22\n", "v22.0.0")).toThrow(/one exact version/);
  });
});

describe("REPRO-HASHES.txt", () => {
  const files = [
    { path: "index.android.bundle", sha256: h("1") },
    { path: "res/raw/a.ttf", sha256: h("2") },
  ];
  const release = {
    version: "1.0.0",
    build: 105,
    tag: "v1.0.0",
    commit: "a".repeat(40),
    publicEnv: { EXPO_PUBLIC_NAMESPACE: "ns", EXPO_PUBLIC_GATEWAY_BASE_URL: "https://g" },
    bundles: [
      { channel: "direct", overall: lib.overallHash(files), files },
      { channel: "appstore", overall: lib.overallHash(files), files },
    ],
    rust: [
      { target: "x86_64-linux-android", sha256: h("4") },
      { target: "aarch64-apple-ios", sha256: h("3") },
    ],
    apk: { sha256: h("5"), certSha256: h("6") },
    aab: { sha256: h("7") },
    tree: "b".repeat(40),
    node: "v22.23.4",
    overlay: { name: "anchat-1.0.0-105-overlay.tar.gz", sha256: h("8") },
  };

  it("writes one fact per line in a fixed order", () => {
    const text = lib.hashesFileText(release);
    expect(text.split("\n")).toEqual([
      "# AnChat release hashes (REPRO-HASHES.txt). How to check them: docs/VERIFY_BUILD.md.",
      "version 1.0.0",
      "build 105",
      "tag v1.0.0",
      `commit ${"a".repeat(40)}`,
      // A verifier needs the tree, the Node version and the overlay.
      `tree ${"b".repeat(40)}`,
      "node v22.23.4",
      `overlay ${h("8")}  anchat-1.0.0-105-overlay.tar.gz`,
      'public-env {"EXPO_PUBLIC_GATEWAY_BASE_URL":"https://g","EXPO_PUBLIC_NAMESPACE":"ns"}',
      `bundle appstore ${lib.overallHash(files)}`,
      `bundle-file appstore ${h("1")}  index.android.bundle`,
      `bundle-file appstore ${h("2")}  res/raw/a.ttf`,
      `bundle direct ${lib.overallHash(files)}`,
      `bundle-file direct ${h("1")}  index.android.bundle`,
      `bundle-file direct ${h("2")}  res/raw/a.ttf`,
      `rust aarch64-apple-ios ${h("3")}`,
      `rust x86_64-linux-android ${h("4")}`,
      `apk ${h("5")}`,
      `apk-cert-sha256 ${h("6")}`,
      `aab ${h("7")}`,
      "",
    ]);
  });

  it("gives back a channel's shipped.sha256 by its prefix", () => {
    const manifest = lib
      .hashesFileText(release)
      .split("\n")
      .filter((l: string) => l.startsWith("bundle-file direct "))
      .map((l: string) => `${l.slice("bundle-file direct ".length)}\n`)
      .join("");
    expect(lib.overallHash(lib.parseManifest(manifest))).toBe(release.bundles[0].overall);
  });

  it("refuses what does not agree", () => {
    const bad = (patch: object) => () => lib.hashesFileText({ ...release, ...patch });
    expect(bad({ version: "1.0" })).toThrow(/version/);
    expect(bad({ commit: "abc" })).toThrow(/commit/);
    expect(bad({ build: 0 })).toThrow(/build/);
    expect(bad({ bundles: [] })).toThrow(/no bundle/);
    expect(bad({ bundles: [{ channel: "direct", overall: h("9"), files }] })).toThrow(
      /overall does not match/,
    );
    expect(bad({ bundles: [release.bundles[0], release.bundles[0]] })).toThrow(/twice/);
    expect(bad({ rust: [{ target: "wasm32", sha256: h("1") }] })).toThrow(/Rust target/);
    expect(bad({ apk: { sha256: h("1") } })).toThrow(/apk/);
    // MUTATION: a hashes file without any of these leaves a verifier guessing an input.
    expect(bad({ tree: undefined })).toThrow(/tree/);
    expect(bad({ node: "22" })).toThrow(/node/);
    expect(bad({ overlay: { name: "a b", sha256: h("1") } })).toThrow(/overlay/);
  });

  it("archives the overlay the same way from the same files, in any order", () => {
    const { gunzipSync } = require("node:zlib") as typeof import("node:zlib");
    const f = (name: string, text: string) => ({ name, bytes: Buffer.from(text) });
    const one = lib.overlayTarball([f("networks.json", "{}"), f("keys/a.json", "[1]")]);
    const two = lib.overlayTarball([f("keys/a.json", "[1]"), f("networks.json", "{}")]);
    // MUTATION: an mtime, owner or order in the archive — its sha256 changes per run.
    expect(one.equals(two)).toBe(true);
    const tar = gunzipSync(one);
    expect(tar.subarray(0, 11).toString()).toBe("keys/a.json");
    expect(tar.subarray(257, 262).toString()).toBe("ustar");
    expect(tar.subarray(512, 515).toString()).toBe("[1]");
    expect(tar.length).toBe(512 * 6);
    expect(() => lib.overlayTarball([f("../x", "")])).toThrow(/plain relative path/);
  });

  it("reads the one signer's certificate from apksigner", () => {
    const out = `Signer #1 certificate DN: CN=x\nSigner #1 certificate SHA-256 digest: ${h("a")}\nSigner #1 certificate SHA-1 digest: ${"b".repeat(40)}\n`;
    expect(lib.apkCertSha256(out)).toBe(h("a"));
    expect(() => lib.apkCertSha256("nothing")).toThrow(/0 signer/);
    expect(() =>
      lib.apkCertSha256(`${out}Signer #2 certificate SHA-256 digest: ${h("c")}\n`),
    ).toThrow(/2 signer/);
  });
});

// Build 106's rehearsal: the export ran with --minify true while both native builds pass
// --minify false for Hermes, and no rebuild matched a shipped bundle.
describe("bundle-hash exports as the native builds do", () => {
  // Build 107's rehearsal: the iOS bytecode matched but for its JS hash: the map's name differed.
  it("names the packager's source map as each native build does, so the JS ends the same", () => {
    // MUTATION: one name for both — the shipped iOS file differs from every rebuild in 40 bytes.
    expect(lib.packagerMapName("ios", "main.jsbundle")).toBe("main.jsbundle.map");
    expect(lib.packagerMapName("android", "index.android.bundle")).toBe(
      "index.android.bundle.packager.map",
    );
    const xcode = rn("react-native/scripts/react-native-xcode.sh");
    expect(xcode).toContain(
      'PACKAGER_SOURCEMAP_FILE="$CONFIGURATION_BUILD_DIR/$(basename "$SOURCEMAP_FILE")"',
    );
    const releaseLib = readFileSync(join(ROOT, "scripts/release-lib.cjs"), "utf8");
    expect(releaseLib).toContain('join(outDir, "main.jsbundle.map")');
    const script = readFileSync(join(ROOT, "scripts/repro/bundle-hash.mjs"), "utf8");
    expect(script).toContain("join(inter, lib.packagerMapName(platform, name)),");
  });

  const rn = (p: string) => readFileSync(join(ROOT, "node_modules", p), "utf8");
  it("unminified, the way react-native-xcode.sh and the Gradle plugin run it for Hermes", () => {
    const script = readFileSync(join(ROOT, "scripts/repro/bundle-hash.mjs"), "utf8");
    // MUTATION: `"--minify", "true"` back — every rebuilt bundle differs from the app's.
    expect(script).toMatch(/"--minify",\s*"false",/);
    expect(script).not.toMatch(/"--minify",\s*"true"/);
    expect(rn("react-native/scripts/react-native-xcode.sh")).toContain(
      'EXTRA_ARGS+=("--minify" "false")',
    );
  });
});
