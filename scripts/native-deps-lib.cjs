/**
 * The native dependencies a build resolved, read from what the build writes:
 * the iOS Podfile.lock and the Android `:app:dependencies` report. Pure
 * functions; scripts/third-party-notices.mjs reads the files, and keeps what
 * they say, normalised, in scripts/native-deps/ (one snapshot per platform and
 * channel), which the notices are generated from.
 */

/** The snapshots: one per platform and channel the release builds. */
const NATIVE_KEYS = ["ios", "android-play", "android-direct"];
const GRADLE_CONFIGURATION = "releaseRuntimeClasspath";

/**
 * The npm package a CocoaPods source path lies in, `repo` for one of this
 * repository's own folders, or null for no path (a pod from a spec repo).
 */
function podSourceOf(path) {
  if (!path) return null;
  const i = path.lastIndexOf("node_modules/");
  if (i === -1) return "repo";
  const parts = path.slice(i + "node_modules/".length).split("/");
  return `npm:${parts[0].startsWith("@") ? `${parts[0]}/${parts[1]}` : parts[0]}`;
}

/**
 * Every pod a Podfile.lock lists (subspecs folded into their pod), with its
 * version and where it comes from: `trunk` (a spec repo), `npm:<package>`, or
 * `repo`. Throws on a file that is not a Podfile.lock.
 */
function parsePodfileLock(text) {
  const sections = {};
  let current = null;
  for (const line of text.split(/\r?\n/)) {
    const head = line.match(/^([A-Z][A-Z ]+):\s*(.*)$/);
    if (head) {
      current = head[1];
      sections[current] = [];
      continue;
    }
    if (current) sections[current].push(line);
  }
  if (!sections.PODS || !sections["SPEC CHECKSUMS"]) {
    throw new Error("not a Podfile.lock: no PODS or SPEC CHECKSUMS section");
  }
  const versions = new Map();
  for (const line of sections.PODS) {
    const m = line.match(/^ {2}- "?([^\s"(]+) \(([^)]+)\)/);
    if (m) versions.set(m[1].split("/")[0], m[2]);
  }
  const paths = new Map();
  let pod = null;
  for (const line of sections["EXTERNAL SOURCES"] || []) {
    const name = line.match(/^ {2}"?([^\s":]+)"?:\s*$/);
    if (name) {
      pod = name[1];
      continue;
    }
    const path = line.match(/^ {4}:(path|podspec|git):\s*"?([^"]+)"?/);
    if (pod && path) paths.set(pod, path[1] === "git" ? null : path[2]);
  }
  const fromSpecRepo = new Set(
    (sections["SPEC REPOS"] || [])
      .map(l => l.match(/^ {4}- "?([^\s"]+)"?/))
      .filter(Boolean)
      .map(m => m[1]),
  );
  return [...versions]
    .map(([name, version]) => ({
      name,
      version,
      source: fromSpecRepo.has(name)
        ? "trunk"
        : paths.has(name)
          ? podSourceOf(paths.get(name)) || "git"
          : "trunk",
    }))
    .sort((a, b) => a.name.localeCompare(b.name, "en"));
}

/**
 * The artifacts of one configuration in a `gradle :app:dependencies
 * --configuration releaseRuntimeClasspath` report, each at the version Gradle
 * resolved it to (`a:b:1 -> 2` is 2). Projects (`project :x`, the app's own
 * modules and its packages' native code) and constraints (`(c)`) are not
 * artifacts. Throws on a report of another configuration, or one in which an
 * artifact did not resolve (`FAILED`): the build would not have it either.
 */
function parseGradleDependencies(text) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex(l => l.startsWith(`${GRADLE_CONFIGURATION} - `));
  if (start === -1) {
    throw new Error(
      `not a Gradle dependency report of ${GRADLE_CONFIGURATION} (run \`gradlew :app:dependencies --configuration ${GRADLE_CONFIGURATION}\`)`,
    );
  }
  const deps = new Map();
  const failed = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === "") break; // the configuration's tree ends at a blank line
    const body = line
      .replace(/^[|\\+\- ]+/, "")
      .replace(/\{(?:strictly|require|prefer)\s+([^}]+)\}/, "$1")
      .trim();
    if (body.startsWith("project ") || body.endsWith("(c)") || body.endsWith("(n)")) continue;
    if (/\bFAILED$/.test(body)) {
      failed.push(body.replace(/\s+FAILED$/, ""));
      continue;
    }
    const m = body.match(/^([\w.-]+):([\w.-]+)(?::([^\s]+))?(?:\s+->\s+([^\s]+))?/);
    if (!m) continue;
    const version = m[4] || m[3] || "";
    if (!version) continue;
    deps.set(`${m[1]}:${m[2]}`, version);
  }
  if (failed.length) throw new Error(`artifacts that did not resolve: ${failed.join(", ")}`);
  if (deps.size === 0) throw new Error(`the ${GRADLE_CONFIGURATION} report lists no artifact`);
  return [...deps]
    .map(([name, version]) => ({ name, version }))
    .sort((a, b) => a.name.localeCompare(b.name, "en"));
}

const SNAPSHOT_HEADER = [
  "# Written by scripts/third-party-notices.mjs (pnpm notices --native <key>=<file>); do not edit.",
  "# The native dependencies a build resolved; legal/THIRD_PARTY_NOTICES.md is generated from them.",
];

/** A snapshot's text: one `name version [source]` line per component. */
function formatSnapshot(entries) {
  return `${[...SNAPSHOT_HEADER, ...entries.map(e => [e.name, e.version, e.source].filter(Boolean).join(" "))].join("\n")}\n`;
}

function parseSnapshot(text) {
  return text
    .split(/\r?\n/)
    .filter(l => l.trim() && !l.startsWith("#"))
    .map(l => {
      const [name, version, source] = l.trim().split(/\s+/);
      return source ? { name, version, source } : { name, version };
    });
}

/**
 * Whether a scripts/third-party-native.json pattern (`maven:group:artifact`,
 * `maven:group:*`, `maven:group.*` for a group and those below it, `pod:Name`)
 * names `key` of `kind` (`maven` or `pod`).
 */
function matches(pattern, kind, key) {
  if (!pattern.startsWith(`${kind}:`)) return false;
  const want = pattern.slice(kind.length + 1);
  const group = key.split(":")[0];
  if (want.endsWith(".*"))
    return group.startsWith(want.slice(0, -1)) || group === want.slice(0, -2);
  if (want.endsWith(":*")) return group === want.slice(0, -2);
  return key === want;
}

/** Whether an entry of scripts/third-party-native.json, or one of its ignores, covers `key`. */
function covered(spec, kind, key) {
  return (
    spec.components.some(c => c.match.some(m => matches(m, kind, key))) ||
    spec.ignore.some(i => matches(i.match, kind, key))
  );
}

/**
 * What a snapshot keeps of a Podfile.lock: the pods from a spec repo or git
 * (third-party code no package of the app describes), and the pods of npm
 * packages that an entry describes on its own (a prebuilt of React Native's,
 * say). The other pods are the code of the npm package they come from, listed
 * with it, or this repository's own.
 */
function iosSnapshotEntries(spec, pods) {
  return pods.filter(
    p =>
      p.source === "trunk" ||
      p.source === "git" ||
      (p.source.startsWith("npm:") && spec.components.some(c => c.match.includes(`pod:${p.name}`))),
  );
}

/**
 * The resolved components no entry of scripts/third-party-native.json covers:
 * every Android artifact, and every iOS pod a snapshot keeps that is not an
 * npm package's own. `resolved` maps a snapshot key to its entries.
 */
function coverageProblems(spec, resolved) {
  const problems = [];
  for (const [key, entries] of Object.entries(resolved)) {
    const kind = key === "ios" ? "pod" : "maven";
    for (const e of entries) {
      if (kind === "pod" && e.source && e.source.startsWith("npm:")) continue;
      if (!covered(spec, kind, e.name)) problems.push(`${kind}:${e.name} ${e.version} (${key})`);
    }
  }
  return problems;
}

module.exports = {
  NATIVE_KEYS,
  matches,
  covered,
  iosSnapshotEntries,
  coverageProblems,
  GRADLE_CONFIGURATION,
  podSourceOf,
  parsePodfileLock,
  parseGradleDependencies,
  formatSnapshot,
  parseSnapshot,
};
