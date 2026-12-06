/**
 * The pure half of the reproducible-build check: how an export
 * is hashed, how two are compared, and which public configuration a release
 * bundle is built with. `bundle-hash.mjs` and `compare.mjs` produce and read the
 * bytes; tests/specs/repro-lib.test.ts holds this file. No I/O here.
 */
const { createHash } = require("node:crypto");
const { gzipSync } = require("node:zlib");

/** sha256 of bytes, lowercase hex. */
function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * The manifest of a set of files: one `<sha256>  <path>` line per file, sorted by
 * path (byte order, never the locale's), the shape `shasum -a 256 -c` reads.
 * Paths are relative, `/`-separated; a duplicate is an error.
 */
function manifestLines(files) {
  const seen = new Set();
  for (const f of files) {
    if (typeof f.path !== "string" || f.path === "" || f.path.startsWith("/"))
      throw new Error(`manifest: a path must be relative (got ${JSON.stringify(f.path)})`);
    if (f.path.includes("\\")) throw new Error(`manifest: a path uses "/" (got ${f.path})`);
    if (seen.has(f.path)) throw new Error(`manifest: ${f.path} is listed twice`);
    if (!/^[0-9a-f]{64}$/.test(f.sha256))
      throw new Error(`manifest: ${f.path} has no sha256 (got ${JSON.stringify(f.sha256)})`);
    seen.add(f.path);
  }
  return [...files]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map(f => `${f.sha256}  ${f.path}`);
}

/** The one hash of a set: sha256 of its manifest text (each line ends in "\n"). */
function overallHash(files) {
  if (files.length === 0) throw new Error("manifest: an export with no files has no hash");
  return sha256(
    Buffer.from(
      manifestLines(files)
        .map(l => `${l}\n`)
        .join(""),
      "utf8",
    ),
  );
}

/** Reads manifest text back into files; a line of any other shape is an error. */
function parseManifest(text) {
  return text
    .split("\n")
    .filter(l => l !== "")
    .map((line, i) => {
      const m = /^([0-9a-f]{64}) {2}(.+)$/.exec(line);
      if (!m) throw new Error(`manifest line ${i + 1} is not "<sha256>  <path>"`);
      return { sha256: m[1], path: m[2] };
    });
}

/** What differs between two sets: paths only in one, and paths whose hash differs. */
function diffManifests(a, b) {
  const byPath = list => new Map(list.map(f => [f.path, f.sha256]));
  const A = byPath(a);
  const B = byPath(b);
  const onlyA = [...A.keys()].filter(p => !B.has(p)).sort();
  const onlyB = [...B.keys()].filter(p => !A.has(p)).sort();
  const differ = [...A.keys()].filter(p => B.has(p) && A.get(p) !== B.get(p)).sort();
  return { onlyA, onlyB, differ, same: onlyA.length + onlyB.length + differ.length === 0 };
}

/**
 * Where two buffers first differ, or null when they are equal. A buffer that is a
 * prefix of the other differs at the shorter one's length.
 */
function firstDifference(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return i;
  return a.length === b.length ? null : n;
}

/** Printable context of `bytes` around `offset`: non-printable bytes as ".". */
function context(bytes, offset, radius = 60) {
  const start = Math.max(0, offset - radius);
  const end = Math.min(bytes.length, offset + radius);
  let out = "";
  for (let i = start; i < end; i++) {
    const c = bytes[i];
    out += c >= 0x20 && c < 0x7f ? String.fromCharCode(c) : ".";
  }
  return { start, end, text: out };
}

/**
 * Things in a built file that tie it to the machine or the moment it was built:
 * absolute home and temp paths, and timestamps. Each hint names the pattern and
 * the first match; nothing found is an empty list (it proves nothing, it only
 * says these patterns are absent).
 */
const HINTS = [
  { name: "absolute macOS home path", re: /\/Users\/[A-Za-z0-9._-]+\// },
  { name: "absolute Linux home path", re: /\/home\/[A-Za-z0-9._-]+\// },
  { name: "temp directory path", re: /\/(?:private\/)?(?:var\/folders|tmp)\/[A-Za-z0-9._/-]{4,}/ },
  { name: "ISO timestamp", re: /\b20\d\d-[01]\d-[0-3]\dT[0-2]\d:[0-5]\d(?::[0-5]\d)?/ },
];

function machineHints(bytes, extraPaths = []) {
  const text = Buffer.from(bytes).toString("latin1");
  const found = [];
  for (const h of HINTS) {
    const m = h.re.exec(text);
    if (m) found.push({ name: h.name, match: m[0], offset: m.index });
  }
  for (const p of extraPaths) {
    const i = text.indexOf(p);
    if (i >= 0) found.push({ name: "this build's own directory", match: p, offset: i });
  }
  return found;
}

/**
 * The names of the app's public configuration: every `EXPO_PUBLIC_<NAME>=` line of
 * `.env.example` (the file that lists them; their values live in the operator's source and,
 * for a release, in its published hashes file).
 */
function publicEnvNames(envExampleText) {
  const names = [];
  for (const line of envExampleText.split("\n")) {
    const m = /^(EXPO_PUBLIC_[A-Z0-9_]+)=/.exec(line.trim());
    if (m) names.push(m[1]);
  }
  if (names.length === 0) throw new Error(".env.example names no EXPO_PUBLIC_ variable");
  return names;
}

/**
 * The public configuration a release bundle is built with, checked against the
 * names `.env.example` lists: every name present as a string, nothing else.
 * EXPO_PUBLIC_USE_RN_FETCH is not configuration (metro.config.js fixes it to "1")
 * and is refused here. Returns the values sorted by name.
 */
function validatePublicEnv(values, names) {
  if (values === null || typeof values !== "object" || Array.isArray(values))
    throw new Error("public env: an object of EXPO_PUBLIC_* names to string values");
  const problems = [];
  for (const n of names)
    if (!(n in values)) problems.push(`${n} is missing`);
    else if (typeof values[n] !== "string") problems.push(`${n} is not a string`);
  for (const k of Object.keys(values))
    if (!names.includes(k))
      problems.push(
        k === "EXPO_PUBLIC_USE_RN_FETCH"
          ? `${k} is not configuration (metro.config.js sets it to "1")`
          : `${k} is not a name .env.example lists`,
      );
  if (problems.length > 0) throw new Error(`public env: ${problems.join("; ")}`);
  return Object.fromEntries([...names].sort().map(n => [n, values[n]]));
}

/**
 * The environment one export runs with: the caller's, minus every EXPO_PUBLIC_*
 * it carries (a value left in someone's shell must not reach a release bundle),
 * plus the release's public values and the fixed build switches.
 */
function exportEnv(base, publicValues, { channel, variant }) {
  const env = {};
  for (const [k, v] of Object.entries(base)) if (!k.startsWith("EXPO_PUBLIC_")) env[k] = v;
  return {
    ...env,
    ...publicValues,
    EXPO_PUBLIC_USE_RN_FETCH: "1",
    APP_VARIANT: variant,
    ANCHAT_CHANNEL: channel,
  };
}

/**
 * The env files that would put values into the bundle other than the ones named:
 * the variant's own (its path in the config overlay: app.config.js loads it over
 * the environment) and the ones
 * Expo's CLI loads for a production export (@expo/env: .env, .env.local,
 * .env.production, .env.production.local).
 */
function interferingEnvFiles(variantEnvFile) {
  return [variantEnvFile, ".env", ".env.local", ".env.production", ".env.production.local"];
}

/** The file name the native build gives the bundle inside the app. */
function embeddedBundleName(platform) {
  if (platform === "ios") return "main.jsbundle";
  if (platform === "android") return "index.android.bundle";
  throw new Error(`no embedded bundle name for platform ${JSON.stringify(platform)}`);
}

/**
 * The name of the packager's source map, as each native build gives it. Metro ends the JS with
 * `//# sourceMappingURL=<that name>`, and the bytecode file's header and footer carry a hash of
 * the JS, so another name gives another file with the same bytecode. React Native's
 * react-native-xcode.sh names it after SOURCEMAP_FILE (`main.jsbundle.map`, release-lib
 * `iosSourcemapSetting`); the Gradle plugin `<bundle>.packager.map` (build 107's rehearsal).
 */
function packagerMapName(platform, name) {
  if (platform === "ios") return `${name}.map`;
  if (platform === "android") return `${name}.packager.map`;
  throw new Error(`no packager map name for platform ${JSON.stringify(platform)}`);
}

/**
 * hermesc's arguments as the native build passes them (react-native 0.86):
 * Android, @react-native/gradle-plugin BundleHermesCTask with the default
 * `hermesFlags` ["-O", "-output-source-map"]; iOS, scripts/react-native-xcode.sh
 * for a Release configuration with a source map.
 */
function hermescArgs(platform, input, output) {
  if (platform === "android")
    return [
      "-w",
      "-emit-binary",
      "-max-diagnostic-width=80",
      "-out",
      output,
      input,
      "-O",
      "-output-source-map",
    ];
  if (platform === "ios")
    return [
      "-emit-binary",
      "-max-diagnostic-width=80",
      "-O",
      "-output-source-map",
      "-out",
      output,
      input,
    ];
  throw new Error(`no hermesc arguments for platform ${JSON.stringify(platform)}`);
}

/**
 * The Cargo config the crypto core is built with (scripts/crypto-core-build.mjs
 * writes it to native/crypto-core/target/remap.toml, and every cargo build of the
 * core reads it with `--config`): CARGO_HOME, an absolute path that differs per
 * machine and ends up in every dependency's panic locations, becomes `/cargo`.
 * A `cfg(all())` table is joined with .cargo/config.toml's aarch64 one and with
 * the Android triple flags ubrn sets; a `[build]` rustflags would be ignored.
 * Cargo's `trim-paths` does this but is unstable in 1.94.
 */
function remapConfigToml(cargoHome) {
  if (typeof cargoHome !== "string" || !cargoHome.startsWith("/"))
    throw new Error(
      `remap: CARGO_HOME must be an absolute path (got ${JSON.stringify(cargoHome)})`,
    );
  const home = cargoHome.replace(/\/+$/, "");
  if (home === "") throw new Error("remap: CARGO_HOME cannot be /");
  return [
    "# Written by scripts/crypto-core-build.mjs; do not edit.",
    "[target.'cfg(all())']",
    `rustflags = [${JSON.stringify(`--remap-path-prefix=${home}=/cargo`)}]`,
    "",
  ].join("\n");
}

/**
 * The Node a bundle is built with is the one `.nvmrc` pins: refuses any other,
 * naming both. `nvmrc` is the file's text, `running` is `process.version`.
 */
function checkNodeVersion(nvmrc, running) {
  const pinned = nvmrc.trim().replace(/^v/, "");
  if (!/^\d+\.\d+\.\d+$/.test(pinned))
    throw new Error(`.nvmrc must name one exact version (got ${JSON.stringify(nvmrc.trim())})`);
  if (running !== `v${pinned}`)
    throw new Error(`Node ${running} is running; the pinned Node is v${pinned} (.nvmrc)`);
  return pinned;
}

const CHANNELS = ["appstore", "play", "direct"];
const RUST_TARGETS = [
  "aarch64-apple-ios",
  "aarch64-apple-ios-sim",
  "aarch64-linux-android",
  "x86_64-linux-android",
];
const HEX64 = /^[0-9a-f]{64}$/;

/**
 * The text of a release's REPRO-HASHES.txt (docs/VERIFY_BUILD.md §1): one fact per
 * line, `<key> <value>`, in a fixed order, so the file is the same for the same
 * release and a verifier can cut out what it compares
 * (`sed -n 's/^bundle-file direct //p' REPRO-HASHES.txt` is that build's shipped.sha256).
 *
 * release: { version, build, tag, commit, publicEnv, bundles: [{ channel,
 * overall, files: [{path, sha256}] }], rust: [{ target, sha256 }], apk?:
 * { sha256, certSha256 }, aab?: { sha256 } }. Every bundle must have been built
 * with `publicEnv` (the caller checks each build-info.json against it).
 */
function hashesFileText(release) {
  const r = release;
  const problems = [];
  if (!/^\d+\.\d+\.\d+$/.test(r.version ?? "")) problems.push("version is not x.y.z");
  if (!Number.isInteger(r.build) || r.build <= 0) problems.push("build is not a positive integer");
  if (typeof r.tag !== "string" || !/^[A-Za-z0-9._/-]+$/.test(r.tag))
    problems.push("tag is not a tag name");
  if (!/^[0-9a-f]{40}$/.test(r.commit ?? "")) problems.push("commit is not a 40-hex git commit");
  if (!Array.isArray(r.bundles) || r.bundles.length === 0) problems.push("no bundle");
  const seen = new Set();
  for (const b of r.bundles ?? []) {
    if (!CHANNELS.includes(b.channel))
      problems.push(`unknown channel ${JSON.stringify(b.channel)}`);
    if (seen.has(b.channel)) problems.push(`channel ${b.channel} twice`);
    seen.add(b.channel);
    if (!HEX64.test(b.overall ?? "")) problems.push(`${b.channel}: overall is not a sha256`);
    else if (overallHash(b.files) !== b.overall)
      problems.push(`${b.channel}: overall does not match its files`);
  }
  const targets = new Set();
  for (const x of r.rust ?? []) {
    if (!RUST_TARGETS.includes(x.target))
      problems.push(`unknown Rust target ${JSON.stringify(x.target)}`);
    if (targets.has(x.target)) problems.push(`Rust target ${x.target} twice`);
    targets.add(x.target);
    if (!HEX64.test(x.sha256 ?? "")) problems.push(`rust ${x.target}: not a sha256`);
  }
  if (r.apk && (!HEX64.test(r.apk.sha256 ?? "") || !HEX64.test(r.apk.certSha256 ?? "")))
    problems.push("apk: sha256 and certSha256 must both be sha256 hex");
  if (r.aab && !HEX64.test(r.aab.sha256 ?? "")) problems.push("aab: not a sha256");
  if (!/^[0-9a-f]{40}$/.test(r.tree ?? "")) problems.push("tree is not a 40-hex git tree");
  if (!/^v\d+\.\d+\.\d+$/.test(r.node ?? "")) problems.push("node is not a vX.Y.Z version");
  if (!r.overlay || !HEX64.test(r.overlay.sha256 ?? "") || !/^[\w.-]+$/.test(r.overlay.name ?? ""))
    problems.push("overlay: a file name and its sha256");
  if (problems.length > 0) throw new Error(`REPRO-HASHES.txt: ${problems.join("; ")}`);

  const env = Object.fromEntries(
    Object.keys(r.publicEnv)
      .sort()
      .map(k => [k, r.publicEnv[k]]),
  );
  const lines = [
    "# AnChat release hashes (REPRO-HASHES.txt). How to check them: docs/VERIFY_BUILD.md.",
    `version ${r.version}`,
    `build ${r.build}`,
    `tag ${r.tag}`,
    `commit ${r.commit}`,
    `tree ${r.tree}`,
    `node ${r.node}`,
    `overlay ${r.overlay.sha256}  ${r.overlay.name}`,
    `public-env ${JSON.stringify(env)}`,
  ];
  const bundles = [...r.bundles].sort(
    (a, b) => CHANNELS.indexOf(a.channel) - CHANNELS.indexOf(b.channel),
  );
  for (const b of bundles) {
    lines.push(`bundle ${b.channel} ${b.overall}`);
    for (const l of manifestLines(b.files)) lines.push(`bundle-file ${b.channel} ${l}`);
  }
  const rust = [...(r.rust ?? [])].sort(
    (a, b) => RUST_TARGETS.indexOf(a.target) - RUST_TARGETS.indexOf(b.target),
  );
  for (const x of rust) lines.push(`rust ${x.target} ${x.sha256}`);
  if (r.apk) lines.push(`apk ${r.apk.sha256}`, `apk-cert-sha256 ${r.apk.certSha256}`);
  if (r.aab) lines.push(`aab ${r.aab.sha256}`);
  return `${lines.join("\n")}\n`;
}

/**
 * The release's config overlay as a gzipped ustar archive whose bytes depend only on the
 * files' names and contents: sorted, mode 0644, owner 0, mtime 0 (docs/VERIFY_BUILD.md §1).
 * `files` is [{ name, bytes }], names relative (`keys/tierKeys.json`), under 100 bytes.
 */
function overlayTarball(files) {
  const blocks = [];
  const sorted = [...files].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const { name, bytes } of sorted) {
    const parts = name.split("/");
    if (parts.some(x => !/^[\w.-]+$/.test(x) || x === "." || x === "..") || name.length >= 100)
      throw new Error(`overlay file name ${JSON.stringify(name)} is not a plain relative path`);
    const h = Buffer.alloc(512);
    const put = (str, off) => h.write(str, off, "ascii");
    put(name, 0);
    put("0000644\0", 100);
    put("0000000\0", 108);
    put("0000000\0", 116);
    put(`${bytes.length.toString(8).padStart(11, "0")}\0`, 124);
    put("00000000000\0", 136);
    put("        ", 148);
    put("0", 156);
    put("ustar\0", 257);
    put("00", 263);
    let sum = 0;
    for (const b of h) sum += b;
    put(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    blocks.push(h, bytes, Buffer.alloc((512 - (bytes.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks), { level: 9 });
}

/** The signer's SHA-256 from `apksigner verify --print-certs`; exactly one signer. */
function apkCertSha256(apksignerOutput) {
  const found = [
    ...apksignerOutput.matchAll(/^Signer #\d+ certificate SHA-256 digest: ([0-9a-f]{64})$/gm),
  ];
  if (found.length !== 1)
    throw new Error(`apksigner names ${found.length} signer certificates; a release APK has one`);
  return found[0][1];
}

module.exports = {
  sha256,
  manifestLines,
  overallHash,
  parseManifest,
  diffManifests,
  firstDifference,
  context,
  machineHints,
  publicEnvNames,
  validatePublicEnv,
  exportEnv,
  interferingEnvFiles,
  embeddedBundleName,
  hermescArgs,
  packagerMapName,
  remapConfigToml,
  checkNodeVersion,
  hashesFileText,
  overlayTarball,
  apkCertSha256,
  CHANNELS,
  RUST_TARGETS,
};
