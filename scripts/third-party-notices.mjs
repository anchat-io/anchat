/**
 * Writes legal/THIRD_PARTY_NOTICES.md: every third-party component that ships in the
 * app and the server, with its licence and copyright, and the full text of
 * each licence named. Generated, never written by hand.
 *
 *   pnpm notices            regenerate legal/THIRD_PARTY_NOTICES.md and its REUSE.toml block
 *   pnpm notices:check      exit 1 if either is not what a regeneration writes
 *
 * (node scripts/third-party-notices.mjs [--check] runs the same.)
 *
 * The native dependencies a release build resolved are read from what the
 * build writes, and kept, normalised, in scripts/native-deps/ (committed):
 *
 *   --native ios=ios/Podfile.lock
 *   --native android-play=<report>    --native android-direct=<report>
 *       <report>: the output of `android/gradlew -p android :app:dependencies
 *       --configuration releaseRuntimeClasspath` for that channel's prebuild.
 *
 * Without --check, each is written to its snapshot and the notices are
 * generated from it; with --check, a snapshot that differs from the build's
 * file fails the check. `--native-only` (with --check) checks only that: the
 * build's native dependencies are the snapshots' and every one is described in
 * scripts/third-party-native.json. scripts/release-build.mjs runs it on every
 * release build, before building; a failure there means: run `pnpm notices`
 * with the same --native arguments, commit, and build again.
 *
 * It reads local data only and downloads nothing:
 * - JavaScript: `pnpm licenses list --json --prod` over the installed
 *   node_modules (run `pnpm install --frozen-lockfile` first), and each
 *   package's own LICENSE / NOTICE files. This is the app's whole production
 *   dependency tree, so it also names build tooling that the app's packages
 *   depend on: a superset of what the JavaScript bundle holds.
 * - Rust: `cargo tree --offline` on native/crypto-core, normal dependencies, for
 *   the targets the app ships (iOS device, Android arm64 and x86_64); licence
 *   and copyright from Cargo.toml and the crate's files in the local cargo
 *   registry (a `cargo fetch` of the crate is what fills it).
 * - Go: the require lines of every go.mod under serverless/ (the functions,
 *   built with TinyGo for WASI) and the module's files in the local module
 *   cache (`go env GOMODCACHE`); plus the Go standard library, TinyGo's runtime
 *   and wasi-libc, which every function links.
 * - Native iOS and Android: the pods and Maven artifacts the release builds
 *   resolved (the snapshots above), transitive ones included, and those the
 *   app's native modules and native packages declare (their build.gradle and
 *   .podspec files: a library built into a prebuilt is seen only there),
 *   described by scripts/third-party-native.json. A resolved or declared
 *   artifact or pod that no entry there covers fails the run: add it to that
 *   file. A pod of an npm package is that package's code, listed with it.
 *
 * A licence is accepted only if its text is in LICENSES/ (the REUSE layout).
 * For a choice (`A OR B`) the first licence in PREFERENCE is the one taken. A
 * licence that is not in LICENSES/, an unknown one, or one that is not allowed
 * (GPL-2.0-only, SSPL, BUSL from others, non-commercial) fails the run; add the
 * text to LICENSES/ only after deciding the licence is acceptable. A native
 * entry marked `undecided` in scripts/third-party-native.json is listed as
 * "under review" without its licence text, and every run names it, until the
 * decision is made and the mark removed.
 *
 * The notices file carries the licence texts of the components it lists, so
 * REUSE.toml gives it those licences; the block between the markers in
 * REUSE.toml is rewritten with the notices file.
 *
 * Exit 0: written (or, with --check, current). Exit 1: --check found a
 * difference, or a component's licence is not accepted. Exit 2: the run could
 * not read its inputs.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const nativeLib = createRequire(import.meta.url)("./native-deps-lib.cjs");
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = "legal/THIRD_PARTY_NOTICES.md";
const REUSE = "REUSE.toml";
const NATIVE = "scripts/third-party-native.json";
const NATIVE_DIR = "scripts/native-deps";
const CRATE = "native/crypto-core";
const RUST_TARGETS = ["aarch64-apple-ios", "aarch64-linux-android", "x86_64-linux-android"];
const REUSE_BEGIN = "# BEGIN third-party notices (written by scripts/third-party-notices.mjs)";
const REUSE_END = "# END third-party notices";

/** For `A OR B`: the first of these that is offered is taken. */
const PREFERENCE = [
  "MIT",
  "ISC",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "Apache-2.0",
  "0BSD",
  "Zlib",
  "Unlicense",
  "CC0-1.0",
  "BSL-1.0",
  "BlueOak-1.0.0",
  "Unicode-3.0",
  "MPL-2.0",
  "LGPL-3.0-only",
  "LGPL-2.0-or-later",
];
/** Never taken, even when offered in a choice. */
const REFUSED =
  /^(GPL-[23]\.0(-only|-or-later)?|AGPL-|SSPL|BUSL|CC-BY-NC|Commons-Clause|LicenseRef-)/;
/** Licences whose text requires another's to make sense (LGPL is a set of permissions on top of the GPL). */
const COMPANION_TEXTS = { "LGPL-3.0-only": ["GPL-3.0-only"] };
/** Old or informal names some package metadata still uses. */
const ALIASES = {
  "Apache 2.0": "Apache-2.0",
  "Apache License 2.0": "Apache-2.0",
  "Apache License, Version 2.0": "Apache-2.0",
  "Apache-2": "Apache-2.0",
  BSD: "BSD-3-Clause",
  "GPL-2.0": "GPL-2.0-only",
  "LGPL-3.0": "LGPL-3.0-only",
  "MIT/X11": "MIT",
};
/**
 * The licence a package is used under where its metadata names none, or offers
 * a choice: decided by hand, from the package's own files. Keyed by
 * name@version, so a new version is looked at again.
 */
const NPM_OVERRIDES = {
  // LICENSE.md: the Unlicense text ("released into the public domain"); its
  // encoding tables derive from the WHATWG Encoding Standard. Accepted as
  // Unlicense (owner, 03/12).
  "text-encoding-utf-8@1.0.2": "Unlicense",
};
/**
 * Choices decided by hand: the run fails if PREFERENCE would take another
 * licence for one of these, so a decision is never changed silently.
 */
const DECIDED_CHOICES = {
  // Offered as "(BSD-3-Clause OR GPL-2.0)": used under BSD-3-Clause (owner, 03/12).
  "npm node-forge@1.4.3": "BSD-3-Clause",
};
/** Hosts a source link may name; anything else is left out of the file. */
const PUBLIC_SOURCE_HOSTS =
  /^https:\/\/(github\.com|gitlab\.com|bitbucket\.org|codeberg\.org|sr\.ht|[a-z0-9.-]+\.googlesource\.com|crates\.io|docs\.rs|pkg\.go\.dev|www\.boost\.org|lame\.sourceforge\.io|commons\.apache\.org)\//;

const check = process.argv.includes("--check");
const nativeOnly = process.argv.includes("--native-only");

function fail(code, message) {
  console.error(message);
  process.exit(code);
}

function run(cmd, args, cwd = ROOT) {
  try {
    return execFileSync(cmd, args, {
      cwd,
      encoding: "utf8",
      maxBuffer: 1 << 28,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (e) {
    fail(2, `third-party-notices: \`${cmd} ${args.join(" ")}\` failed:\n${e.stderr || e.message}`);
  }
}

// ---------------------------------------------------------------- licences

const LICENCE_TEXTS = new Set(
  readdirSync(join(ROOT, "LICENSES"))
    .filter(f => f.endsWith(".txt"))
    .map(f => f.slice(0, -4)),
);

/** Parse an SPDX expression into a tree: {op, args} or {id}. `MIT/Apache-2.0` (old cargo) is an OR. */
function parseSpdx(text) {
  const tokens = text
    .replace(/\//g, " OR ")
    .replace(/[()]/g, m => ` ${m} `)
    .trim()
    .split(/\s+/);
  let i = 0;
  function primary() {
    const t = tokens[i++];
    if (t === "(") {
      const e = or();
      if (tokens[i++] !== ")") throw new Error(`unbalanced: ${text}`);
      return e;
    }
    if (t === undefined) throw new Error(`incomplete: ${text}`);
    if (tokens[i] === "WITH") {
      i++;
      return { id: t, exception: tokens[i++] };
    }
    return { id: ALIASES[t] || t };
  }
  function and() {
    const args = [primary()];
    while (tokens[i] === "AND") {
      i++;
      args.push(primary());
    }
    return args.length === 1 ? args[0] : { op: "AND", args };
  }
  function or() {
    const args = [and()];
    while (tokens[i] === "OR") {
      i++;
      args.push(and());
    }
    return args.length === 1 ? args[0] : { op: "OR", args };
  }
  const tree = or();
  if (i !== tokens.length) throw new Error(`trailing tokens: ${text}`);
  return tree;
}

/** The licences taken from a tree (a list, all of which apply), or null if none is acceptable. */
function choose(tree) {
  if (tree.id) {
    if (tree.exception) return null; // the plain alternative is preferred when offered
    if (REFUSED.test(tree.id) || !LICENCE_TEXTS.has(tree.id)) return null;
    return [tree.id];
  }
  if (tree.op === "AND") {
    const parts = tree.args.map(choose);
    return parts.includes(null) ? null : [...new Set(parts.flat())];
  }
  const options = tree.args.map(choose).filter(Boolean);
  if (options.length === 0) return null;
  const rank = ids =>
    Math.max(...ids.map(id => (PREFERENCE.includes(id) ? PREFERENCE.indexOf(id) : 99)));
  return options.sort((a, b) => rank(a) - rank(b) || a.length - b.length)[0];
}

const refusals = [];
/** {declared, used} for a declared expression; records a refusal if nothing acceptable is offered. */
function licenceOf(declared, who) {
  const normalised = ALIASES[declared] || declared;
  let used = null;
  try {
    used = choose(parseSpdx(normalised));
  } catch {
    used = null;
  }
  if (!used) refusals.push(`${who}: "${declared}"`);
  const decided = DECIDED_CHOICES[who];
  if (used && decided && used.join(" AND ") !== decided) {
    refusals.push(
      `${who}: "${declared}" would be used under ${used.join(" AND ")}, decided: ${decided}`,
    );
  }
  return { declared: normalised, used: used || [] };
}

// ---------------------------------------------------------------- reading a component's files

const LICENCE_FILE = /^(licen[cs]e|copying|copyright|unlicense)([-._].*)?$/i;
const NOTICE_FILE = /^notice([-._].*)?$/i;
const TEMPLATE =
  /<year>|\[yyyy\]|\{yyyy\}|<owner>|<copyright holders>|\[name of copyright owner\]|\{name of copyright owner\}|free software foundation|copyright notice|copyright holders? (and|or|be|nor)|copyright (law|and related|owner|holder)s?\b|copyright license|copyright status|copyright interest/i;

function filesIn(dir, re) {
  if (!dir || !existsSync(dir)) return [];
  return readdirSync(dir)
    .filter(f => re.test(f))
    .map(f => join(dir, f))
    .filter(p => statSync(p).isFile())
    .sort();
}

function copyrightLines(texts) {
  const out = [];
  for (const text of texts) {
    for (const raw of text.split(/\r?\n/)) {
      const line = raw
        .replace(/^[\s/*#;-]+/, "")
        .replace(/\s+/g, " ")
        .trim();
      // "Copyright" (any case) followed by a year, a name or "the …"; or "(c)" / "©" and a year.
      // Not a licence's own prose ("copyright notice", "(c) You must retain").
      const holder = line.match(/^(?:Copyright|COPYRIGHT)\s*:?\s*(?:\([cC]\)|©)?\s*(.*)$/u);
      const isLine = holder
        ? /^(\d|\p{Lu}|the\s)/u.test(holder[1])
        : /^(\([cC]\)|©)\s*\d/u.test(line);
      if (!isLine || TEMPLATE.test(line) || line.length > 200) continue;
      if (!out.includes(line)) out.push(line);
    }
  }
  return out.slice(0, 8);
}

function componentFiles(dir) {
  const licences = filesIn(dir, LICENCE_FILE).map(p => readFileSync(p, "utf8"));
  const notices = filesIn(dir, NOTICE_FILE).map(p => readFileSync(p, "utf8").trim());
  return { copyright: copyrightLines(licences), notices };
}

function publicSource(url) {
  if (typeof url !== "string") return null;
  const clean = url
    .replace(/^git\+/, "")
    .replace(/^git:\/\//, "https://")
    .replace(/^ssh:\/\/git@/, "https://")
    .replace(/^git@([^:]+):/, "https://$1/")
    .replace(/\.git(#.*)?$/, "")
    .replace(/#readme$/, "");
  return PUBLIC_SOURCE_HOSTS.test(clean) ? clean : null;
}

// ---------------------------------------------------------------- JavaScript

function pnpmCommand() {
  const exec = process.env.npm_execpath;
  if (exec && /pnpm/.test(exec))
    return exec.endsWith(".cjs") || exec.endsWith(".js") ? [process.execPath, [exec]] : [exec, []];
  return ["pnpm", []];
}

/** Every installed production package's directory; our own (workspace links) are not third-party. */
function installedPackageDirs() {
  if (!existsSync(join(ROOT, "node_modules")))
    fail(2, "third-party-notices: no node_modules (run `pnpm install --frozen-lockfile`)");
  const [cmd, pre] = pnpmCommand();
  const listed = JSON.parse(run(cmd, [...pre, "licenses", "list", "--json", "--prod"]));
  const dirs = [];
  for (const group of Object.values(listed)) {
    for (const pkg of group) {
      for (const dir of pkg.paths)
        if (dir.split(/[\\/]/).includes("node_modules")) dirs.push({ name: pkg.name, dir });
    }
  }
  return dirs;
}

function javascriptComponents(dirs) {
  const out = [];
  const seen = new Set();
  for (const { dir } of dirs) {
    const meta = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    const key = `${meta.name}@${meta.version}`;
    // A package bound to an OS or CPU is a build tool's binary for the machine
    // that builds (pnpm installs only the one matching it): never in the app,
    // and listing it would make the file differ from one machine to another.
    if (meta.os || meta.cpu) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    const declared = NPM_OVERRIDES[key] || declaredNpmLicence(meta);
    const files = componentFiles(dir);
    out.push({
      name: meta.name,
      version: meta.version,
      licence: licenceOf(declared, `npm ${key}`),
      copyright: files.copyright.length ? files.copyright : authorOf(meta),
      notices: files.notices,
      source: publicSource(
        typeof meta.repository === "string" ? meta.repository : meta.repository?.url,
      ),
    });
  }
  return out.sort(byName);
}

function declaredNpmLicence(meta) {
  if (typeof meta.license === "string") return meta.license;
  if (meta.license?.type) return meta.license.type;
  if (Array.isArray(meta.licenses)) return meta.licenses.map(l => l.type || l).join(" OR ");
  return "UNKNOWN";
}

function authorOf(meta) {
  const a = meta.author;
  const name = typeof a === "string" ? a.replace(/\s*[<(].*$/, "") : a?.name;
  return name ? [`${name} (the package's author; no copyright line in its files)`] : [];
}

// ---------------------------------------------------------------- Rust

function rustComponents() {
  const cwd = join(ROOT, CRATE);
  const tree = run(
    "cargo",
    [
      "tree",
      "--offline",
      "--locked",
      "-e",
      "normal",
      ...RUST_TARGETS.flatMap(t => ["--target", t]),
      "--prefix",
      "none",
      "--format",
      "{p}",
    ],
    cwd,
  );
  const wanted = new Set(
    tree
      .split("\n")
      .map(l => l.replace(/ \(.*$/, "").trim())
      .filter(Boolean),
  );
  const meta = JSON.parse(
    run("cargo", ["metadata", "--offline", "--locked", "--format-version", "1"], cwd),
  );
  const out = [];
  for (const p of meta.packages) {
    if (!wanted.has(`${p.name} v${p.version}`) || p.source === null) continue; // null source: our own crate
    const files = componentFiles(dirname(p.manifest_path));
    out.push({
      name: p.name,
      version: p.version,
      licence: licenceOf(p.license || "UNKNOWN", `crate ${p.name} ${p.version}`),
      copyright: files.copyright.length
        ? files.copyright
        : p.authors.map(
            a =>
              `${a.replace(/\s*<.*>/, "")} (the crate's authors; no copyright line in its files)`,
          ),
      notices: files.notices,
      source: publicSource(p.repository),
    });
  }
  return out.sort(byName);
}

// ---------------------------------------------------------------- Go

/** Go's module cache spells an upper-case letter as `!` and the lower-case one. */
const escapeModule = path => path.replace(/[A-Z]/g, c => `!${c.toLowerCase()}`);

function detectLicence(text) {
  if (/Apache License,?\s+Version 2\.0/i.test(text)) return "Apache-2.0";
  if (/Mozilla Public License,? (v\. |version )2\.0/i.test(text)) return "MPL-2.0";
  if (/Permission is hereby granted, free of charge/i.test(text)) return "MIT";
  if (/Permission to use, copy, modify, and\/or distribute/i.test(text)) return "ISC";
  if (/Neither the name|names of its\s+contributors may be used/i.test(text)) return "BSD-3-Clause";
  if (/Redistribution and use in source and binary forms/i.test(text)) return "BSD-2-Clause";
  return "UNKNOWN";
}

function goComponents() {
  const cache = run("go", ["env", "GOMODCACHE"]).trim();
  const required = new Map();
  const goVersions = new Set();
  const visit = dir => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) visit(join(dir, e.name));
      else if (e.name === "go.mod") {
        const text = readFileSync(join(dir, e.name), "utf8");
        for (const m of text.matchAll(/^go\s+(\S+)/gm)) goVersions.add(m[1]);
        const local = new Set(
          [...text.matchAll(/^replace\s+(\S+)\s+=>\s+\.{1,2}\//gm)].map(m => m[1]),
        );
        const lines = [
          ...text.matchAll(/^require\s+(\S+)\s+(v\S+)/gm),
          ...[...text.matchAll(/^require\s*\(([\s\S]*?)^\)/gm)].flatMap(b => [
            ...b[1].matchAll(/^\s*(\S+)\s+(v\S+)/gm),
          ]),
        ];
        for (const [, mod, version] of lines)
          if (!local.has(mod)) required.set(`${mod}@${version}`, { mod, version });
      }
    }
  };
  visit(join(ROOT, "serverless"));
  const out = [];
  for (const { mod, version } of required.values()) {
    const dir = join(cache, `${escapeModule(mod)}@${version}`);
    if (!existsSync(dir))
      fail(
        2,
        `third-party-notices: ${mod}@${version} is not in the Go module cache (run \`go mod download\` in its function)`,
      );
    const files = componentFiles(dir);
    const licenceText = filesIn(dir, LICENCE_FILE)
      .map(p => readFileSync(p, "utf8"))
      .join("\n");
    out.push({
      name: mod,
      version,
      licence: licenceOf(detectLicence(licenceText), `Go module ${mod}@${version}`),
      copyright: files.copyright,
      notices: files.notices,
      source: publicSource(`https://${mod}`) || publicSource(`https://pkg.go.dev/${mod}`),
    });
  }
  // The go.mod language versions, not the local toolchain's: the file must not depend on the machine.
  const goVersion = [...goVersions].sort().join(", ");
  out.push(
    {
      name: "Go standard library",
      version: goVersion,
      licence: licenceOf("BSD-3-Clause", "Go standard library"),
      copyright: ["Copyright 2009 The Go Authors."],
      notices: [],
      source: "https://go.googlesource.com/go",
      patents: "Go",
    },
    {
      name: "TinyGo runtime",
      version: "the TinyGo release the functions are built with",
      licence: licenceOf("BSD-3-Clause", "TinyGo runtime"),
      copyright: ["Copyright (c) The TinyGo Authors. All rights reserved."],
      notices: [],
      source: "https://github.com/tinygo-org/tinygo",
    },
    {
      name: "wasi-libc (linked by TinyGo's wasi target)",
      version: "the one TinyGo bundles",
      licence: licenceOf("Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT", "wasi-libc"),
      copyright: ["Copyright (c) the wasi-libc contributors"],
      notices: [],
      source: "https://github.com/WebAssembly/wasi-libc",
    },
  );
  return out.sort(byName);
}

// ---------------------------------------------------------------- native

function walk(dir, depth, fn) {
  if (depth < 0 || !existsSync(dir)) return;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name.startsWith(".") || e.name === "build") continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, depth - 1, fn);
    else fn(p, e.name);
  }
}

/** Every Maven artifact and pod the native code declares, and the pods that have a podspec of their own here. */
function nativeDeclarations(packageDirs) {
  const maven = new Map();
  const pods = new Map();
  const localPods = new Set();
  const note = (map, key, by, version) => {
    const entry = map.get(key) || { by: new Set(), versions: new Set() };
    entry.by.add(by);
    if (version && !/[$+]|undefined/.test(version)) entry.versions.add(version);
    map.set(key, entry);
  };
  for (const [name, dir] of packageDirs) {
    walk(join(dir, "android"), 1, (p, f) => {
      if (!/\.gradle(\.kts)?$/.test(f)) return;
      for (const line of readFileSync(p, "utf8").split("\n")) {
        const m = line.match(
          /^\s*(implementation|api)\s*\(?\s*["']([\w.-]+):([\w.-]+)(?::([^"'@]+))?/,
        );
        if (m) note(maven, `${m[2]}:${m[3]}`, name, m[4]);
      }
    });
    walk(dir, name === "react-native" ? 6 : 2, (p, f) => {
      if (!f.endsWith(".podspec")) return;
      localPods.add(f.slice(0, -".podspec".length));
      for (const line of readFileSync(p, "utf8").split("\n")) {
        const m = line.match(/\.dependency\s*\(?\s*["']([^"'/]+)["'/](?:\s*,\s*["']([^"']+))?/);
        if (m) note(pods, m[1], name, m[2]);
      }
    });
  }
  return { maven, pods, localPods };
}

const { matches } = nativeLib;

/** `--native <key>=<file>` arguments: what a build resolved, by snapshot key. */
function nativeInputs() {
  const inputs = {};
  process.argv.forEach((arg, i) => {
    if (arg !== "--native") return;
    const [key, file] = (process.argv[i + 1] || "").split(/=(.*)/s);
    if (!nativeLib.NATIVE_KEYS.includes(key) || !file) {
      fail(2, `third-party-notices: --native takes <${nativeLib.NATIVE_KEYS.join("|")}>=<file>`);
    }
    if (!existsSync(file)) fail(2, `third-party-notices: --native ${key}: no file ${file}`);
    inputs[key] = file;
  });
  return inputs;
}

/**
 * The native dependencies the builds resolved: the snapshots in NATIVE_DIR, with
 * any `--native` input read in their place (written back unless checking, and
 * compared with the snapshot when checking). Returns the entries by key, the
 * npm packages the iOS input's pods come from, and the snapshots that differ.
 */
function resolvedNative(spec) {
  const resolved = {};
  for (const key of nativeLib.NATIVE_KEYS) {
    const path = join(ROOT, NATIVE_DIR, `${key}.txt`);
    if (existsSync(path)) resolved[key] = nativeLib.parseSnapshot(readFileSync(path, "utf8"));
  }
  const stale = [];
  const podPackages = new Set();
  for (const [key, file] of Object.entries(nativeInputs())) {
    let entries;
    try {
      const text = readFileSync(file, "utf8");
      if (key === "ios") {
        const pods = nativeLib.parsePodfileLock(text);
        for (const p of pods) if (p.source.startsWith("npm:")) podPackages.add(p.source.slice(4));
        entries = nativeLib.iosSnapshotEntries(spec, pods);
      } else {
        entries = nativeLib.parseGradleDependencies(text);
      }
    } catch (e) {
      fail(2, `third-party-notices: --native ${key}=${file}: ${e.message}`);
    }
    const snapshot = join(ROOT, NATIVE_DIR, `${key}.txt`);
    const next = nativeLib.formatSnapshot(entries);
    if (check) {
      if (!existsSync(snapshot) || readFileSync(snapshot, "utf8") !== next) {
        stale.push(`${NATIVE_DIR}/${key}.txt (the build's ${file} differs)`);
      }
    } else {
      mkdirSync(join(ROOT, NATIVE_DIR), { recursive: true });
      writeFileSync(snapshot, next);
    }
    resolved[key] = entries;
  }
  return { resolved, podPackages, stale };
}

function rnNativeVersions() {
  const toml = join(ROOT, "node_modules/react-native/gradle/libs.versions.toml");
  const versions = {};
  if (!existsSync(toml)) return versions;
  for (const m of readFileSync(toml, "utf8").matchAll(/^([\w-]+)\s*=\s*"([^"]+)"/gm))
    versions[m[1]] = m[2];
  return versions;
}

/**
 * What the builds hold, by `kind:key`: the versions, and for Android the
 * channels. The resolved snapshots are the authority; a declaration no
 * snapshot has (a platform not yet snapshotted, or a library built into a
 * prebuilt, which no resolver sees) is added with its declared version.
 */
function nativeParts(maven, pods, resolved) {
  const parts = new Map();
  const add = (id, version, channel) => {
    const p = parts.get(id) || { versions: new Set(), channels: new Set() };
    if (version) p.versions.add(version);
    if (channel) p.channels.add(channel);
    parts.set(id, p);
  };
  for (const [key, entries] of Object.entries(resolved)) {
    for (const e of entries) {
      if (key === "ios") add(`pod:${e.name}`, e.version);
      else add(`maven:${e.name}`, e.version, key.replace("android-", ""));
    }
  }
  const androidSnapshots = Object.keys(resolved).filter(k => k.startsWith("android-"));
  // With an Android snapshot, an artifact a package declares but the release
  // graph does not hold is not in the app (excluded, or development only). A
  // pod the Podfile.lock does not hold can be inside a prebuilt framework
  // (expo-image's SDWebImage), so a declared pod is always kept.
  const sources = [["pod", pods]];
  if (androidSnapshots.length === 0) sources.push(["maven", maven]);
  for (const [kind, map] of sources) {
    for (const [key, entry] of map) {
      const id = `${kind}:${key}`;
      if (parts.has(id)) continue;
      add(id);
      for (const v of entry.versions) parts.get(id).versions.add(v);
    }
  }
  const label = (id, p) => {
    const name = id.slice(id.indexOf(":") + 1);
    const versions = p.versions.size ? ` ${[...p.versions].sort().join(", ")}` : "";
    const only =
      androidSnapshots.length > 1 && p.channels.size === 1
        ? ` (${[...p.channels][0] === "play" ? "Play build" : "APK"} only)`
        : "";
    return `${name}${versions}${only}`;
  };
  return { parts, label };
}

function nativeComponents(jsPackages, spec, resolved) {
  const dirs = [];
  for (const base of ["modules", "modules-play"]) {
    for (const m of readdirSync(join(ROOT, base))) dirs.push([m, join(ROOT, base, m)]);
  }
  for (const p of jsPackages) dirs.push([p.name, p.dir]);
  const { maven, pods, localPods } = nativeDeclarations(dirs);
  const rn = rnNativeVersions();

  const uncovered = nativeLib.coverageProblems(spec, resolved);
  for (const key of maven.keys())
    if (!nativeLib.covered(spec, "maven", key))
      uncovered.push(`maven:${key} (declared by ${[...maven.get(key).by].join(", ")})`);
  for (const key of pods.keys()) {
    if (localPods.has(key) || nativeLib.covered(spec, "pod", key)) continue;
    uncovered.push(`pod:${key} (declared by ${[...pods.get(key).by].join(", ")})`);
  }
  if (uncovered.length) {
    fail(
      1,
      `third-party-notices: native dependencies that ${NATIVE} does not describe:\n  ${uncovered.join("\n  ")}`,
    );
  }

  const { parts, label } = nativeParts(maven, pods, resolved);
  const out = [];
  for (const c of spec.components) {
    const hits = [];
    for (const [id, p] of parts) {
      const kind = id.slice(0, id.indexOf(":"));
      if (c.match.some(m => matches(m, kind, id.slice(kind.length + 1)))) hits.push(label(id, p));
    }
    if (!hits.length && c.match.length && !c.always) continue;
    const version = c.version || (c.versionFrom && rn[c.versionFrom]) || "as resolved by the build";
    out.push({
      name: c.name,
      version,
      licence: c.proprietary
        ? { declared: c.proprietary, used: [], proprietary: true }
        : c.undecided
          ? { declared: c.license, used: [], undecided: c.undecided }
          : licenceOf(c.license, `native ${c.name}`),
      copyright: c.copyright,
      notices: c.notice ? [c.notice] : [],
      source: publicSource(c.source),
      parts: hits.sort(),
      note: c.note,
      unverified: c.unverified,
      patents: c.patents,
      includes: (c.includes || []).map(i => ({
        ...i,
        licence: licenceOf(i.license, `native ${c.name} / ${i.name}`),
      })),
    });
  }
  return out;
}

// ---------------------------------------------------------------- output

const byName = (a, b) =>
  a.name.localeCompare(b.name, "en") || a.version.localeCompare(b.version, "en");
const md = text => String(text).replace(/([\\`*_[\]<>|])/g, "\\$1");

function entry(c) {
  const lines = [];
  const licence = c.licence.proprietary
    ? `not open source: ${c.licence.declared}`
    : c.licence.undecided
      ? `${c.licence.declared} (under review: ${c.licence.undecided})`
      : c.licence.used.join(" AND ") === c.licence.declared
        ? c.licence.declared
        : `${c.licence.declared}, used under ${c.licence.used.join(" AND ")}`;
  lines.push(`- **${md(c.name)}** ${md(c.version)} — ${md(licence)}`);
  for (const line of c.copyright.length
    ? c.copyright
    : ["(no copyright line in the component's files)"])
    lines.push(`  - ${md(line)}`);
  if (c.parts?.length) lines.push(`  - Artifacts: ${md(c.parts.join("; "))}`);
  for (const i of c.includes || [])
    lines.push(
      `  - Includes ${md(i.name)} — ${md(i.licence.declared)}: ${md(i.copyright.join("; "))}`,
    );
  if (c.note) lines.push(`  - ${md(c.note)}`);
  if (c.unverified) lines.push(`  - Licence not verified: ${md(c.unverified)}.`);
  if (c.patents) lines.push(`  - Additional patent grant: under Patent grants, below.`);
  if (c.source && (c.licence.used.some(id => /^(MPL|LGPL)/.test(id)) || c.unverified || c.parts))
    lines.push(`  - Source: ${c.source}`);
  return lines.join("\n");
}

function render(sections, patents) {
  const all = sections.flatMap(s => s.components);
  const used = new Set();
  for (const c of all) {
    for (const id of c.licence.used) used.add(id);
    for (const i of c.includes || []) for (const id of i.licence.used) used.add(id);
  }
  for (const id of [...used])
    for (const companion of COMPANION_TEXTS[id] || []) used.add(companion);
  const texts = [...used].sort();

  const out = [];
  out.push("# Third-party notices", "");
  out.push(
    "Generated by `scripts/third-party-notices.mjs` (`pnpm notices`); do not edit by hand.",
    "",
    "AnChat includes the third-party components below, each under its own licence. For each one: its name, version, licence (and, where it offers a choice, the licence AnChat uses it under) and its copyright lines, as its own files state them. The full text of every licence named is at the end of this file.",
    "",
    "The JavaScript list is the app's whole production dependency tree, so it also names tools the app's packages depend on at build time; the Rust list is the crypto core's dependencies for the targets the app ships; the Go list is what the server's functions link.",
    "",
  );
  out.push("## Licences", "");
  const count = new Map();
  for (const c of all) {
    const key = c.licence.proprietary
      ? "not open source"
      : c.licence.undecided
        ? "under review"
        : c.licence.used.join(" AND ");
    count.set(key, (count.get(key) || 0) + 1);
  }
  for (const [k, n] of [...count].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])))
    out.push(`- ${md(k)}: ${n}`);
  out.push("");
  for (const s of sections) {
    out.push(`## ${s.title}`, "", s.intro, "");
    for (const c of s.components) out.push(entry(c));
    out.push("");
  }
  const notices = all.filter(c => c.notices.length);
  if (notices.length) {
    out.push("## NOTICE files", "", "The NOTICE files the components carry, verbatim.", "");
    for (const c of notices) {
      for (const n of c.notices)
        out.push(
          `### ${md(c.name)} ${md(c.version)}`,
          "",
          "```text",
          n.replace(/```/g, "'''"),
          "```",
          "",
        );
    }
  }
  const grants = [...new Set(all.map(c => c.patents).filter(Boolean))].sort();
  if (grants.length) {
    out.push(
      "## Patent grants",
      "",
      "Additional patent grants that come with components above.",
      "",
    );
    for (const key of grants) {
      const grant = patents?.[key];
      if (!grant) fail(2, `third-party-notices: no patent grant "${key}" in ${NATIVE}`);
      out.push(
        `### ${md(grant.title)}`,
        "",
        md(grant.origin),
        "",
        "```text",
        grant.text.join("\n"),
        "```",
        "",
      );
    }
  }
  out.push("## Licence texts", "");
  for (const id of texts) {
    out.push(
      `### ${id}`,
      "",
      "```text",
      readFileSync(join(ROOT, "LICENSES", `${id}.txt`), "utf8")
        .trimEnd()
        .replace(/```/g, "'''"),
      "```",
      "",
    );
  }
  return { text: `${out.join("\n").trimEnd()}\n`, licences: texts };
}

function reuseBlock(licences) {
  return [
    REUSE_BEGIN,
    "# The third-party notices: the copyright lines and licence texts of the",
    "# components they list, each under its own licence.",
    "[[annotations]]",
    `path = "${OUT}"`,
    'precedence = "override"',
    'SPDX-FileCopyrightText = "The copyright holders of the components it lists"',
    `SPDX-License-Identifier = "${licences.join(" AND ")}"`,
    REUSE_END,
  ].join("\n");
}

function withReuseBlock(current, block) {
  const begin = current.indexOf(REUSE_BEGIN);
  const end = current.indexOf(REUSE_END);
  if ((begin === -1) !== (end === -1))
    fail(2, `third-party-notices: ${REUSE} has one of its markers without the other`);
  if (begin === -1) return `${current.trimEnd()}\n\n${block}\n`;
  return current.slice(0, begin) + block + current.slice(end + REUSE_END.length);
}

// ---------------------------------------------------------------- main

const spec = JSON.parse(readFileSync(join(ROOT, NATIVE), "utf8"));
const native = resolvedNative(spec);

if (nativeOnly) {
  // The release build's check: the build's native dependencies against the
  // snapshots and the descriptions, without the JavaScript, Rust and Go lists.
  const problems = nativeLib.coverageProblems(spec, native.resolved);
  if (problems.length) {
    fail(
      1,
      `third-party-notices: native dependencies that ${NATIVE} does not describe:\n  ${problems.join("\n  ")}`,
    );
  }
  if (native.stale.length) {
    fail(
      1,
      `third-party-notices: not current: ${native.stale.join(", ")}; run \`pnpm notices --native <key>=<file>\` with the same files and commit the result`,
    );
  }
  console.log("the build's native dependencies are the snapshots' and all are described");
  process.exit(0);
}

const jsDirs = installedPackageDirs();
const js = javascriptComponents(jsDirs);
// A pod of an npm package is that package's code, listed with the JavaScript
// packages: a pod of a package that list does not hold is a dependency no list covers.
const jsNames = new Set(jsDirs.map(d => d.name));
const strayPods = [...native.podPackages].filter(p => !jsNames.has(p));
if (strayPods.length) {
  fail(
    1,
    `third-party-notices: the Podfile.lock has pods of npm packages the production dependency list does not hold: ${strayPods.join(", ")}`,
  );
}
const sections = [
  {
    title: "JavaScript packages (the app)",
    intro: "From `pnpm licenses list --prod` over the installed packages.",
    components: js,
  },
  {
    title: "Rust crates (the crypto core)",
    intro: `The normal dependencies of ${CRATE} for ${RUST_TARGETS.join(", ")}.`,
    components: rustComponents(),
  },
  {
    title: "Go modules (the server's functions)",
    intro:
      "The modules the functions in serverless/ require, and what every function built with TinyGo for WASI links.",
    components: goComponents(),
  },
  {
    title: "Native libraries (iOS and Android)",
    intro: `The Maven artifacts and pods the release builds resolved (${NATIVE_DIR}/: the iOS Podfile.lock, and the Android release runtime classpath of each channel), and those the app's native code and native packages declare, as described in ${NATIVE}. React Native and Expo's own native code is listed with their JavaScript packages.`,
    components: nativeComponents(jsDirs, spec, native.resolved),
  },
];

if (refusals.length) {
  fail(
    1,
    `third-party-notices: no accepted licence (unknown, not allowed, or its text is not in LICENSES/):\n  ${refusals.join("\n  ")}\nDecide each one; add a licence text to LICENSES/ only once the licence is accepted.`,
  );
}

const { text, licences } = render(sections, spec.patents);
const reuseNow = readFileSync(join(ROOT, REUSE), "utf8");
const reuseNext = withReuseBlock(reuseNow, reuseBlock(licences));
const outPath = join(ROOT, OUT);
const outNow = existsSync(outPath) ? readFileSync(outPath, "utf8") : "";

if (check) {
  const stale = [outNow !== text && OUT, reuseNow !== reuseNext && REUSE, ...native.stale].filter(
    Boolean,
  );
  if (stale.length)
    fail(
      1,
      `third-party-notices: not current: ${stale.join(", ")}; run \`pnpm notices\` (with the same --native arguments, if any) and commit the result`,
    );
  console.log(`${OUT} is current`);
} else {
  writeFileSync(outPath, text);
  writeFileSync(join(ROOT, REUSE), reuseNext);
  const n = sections.reduce((s, x) => s + x.components.length, 0);
  console.log(`wrote ${relative(ROOT, outPath)}: ${n} components, ${licences.length} licences`);
}
for (const c of sections.flatMap(s => s.components)) {
  if (c.licence.undecided)
    console.warn(`licence under review: ${c.name} (${c.licence.declared}): ${c.licence.undecided}`);
}
