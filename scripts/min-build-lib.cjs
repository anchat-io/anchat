/**
 * min-build-lib — the judgement behind scripts/min-build.mjs: which minimum builds a namespace may be set to, and how one
 * number becomes both the rpc-router's minimum (`app_min_builds`, migration
 * 0139) and the gateway's attestation policy (`android.min_version_code`,
 * `ios.min_bundle_version`). Pure, so it is held by a spec
 * (tests/specs/min-build.test.ts) without a gateway.
 */

const PLATFORMS = ["ios", "android"];

/** BUILD_NUMBER in app.config.js: the build this repository makes now. */
function repoBuildNumber(config) {
  const m = /^const BUILD_NUMBER = (\d+);$/m.exec(config);
  if (!m) throw new Error("app.config.js has no `const BUILD_NUMBER = <n>;`");
  return Number(m[1]);
}

/**
 * The minimums to set from the command line (`--ios N --android N`, or
 * `--both N`), or why not: `{ problems, minimums }`. A minimum above the
 * build this repository makes would refuse its newest build too.
 */
function requestedMinimums(argv, buildNumber) {
  const opt = name => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const both = opt("--both");
  const raw = { ios: opt("--ios") ?? both, android: opt("--android") ?? both };
  if (raw.ios === undefined && raw.android === undefined) return { problems: [], minimums: null };
  const problems = [];
  if (both !== undefined && (opt("--ios") !== undefined || opt("--android") !== undefined)) {
    problems.push("--both names both platforms: not with --ios or --android");
  }
  const minimums = {};
  for (const p of PLATFORMS) {
    if (raw[p] === undefined) {
      problems.push(`--${p} is missing: a minimum is set for both platforms at once`);
      continue;
    }
    if (!/^\d+$/.test(raw[p])) {
      problems.push(`--${p} ${raw[p]} is not a whole number`);
      continue;
    }
    const n = Number(raw[p]);
    if (n > buildNumber) {
      problems.push(
        `--${p} ${n} is above BUILD_NUMBER ${buildNumber}: it would refuse the newest build too`,
      );
    }
    minimums[p] = n;
  }
  return problems.length > 0 ? { problems, minimums: null } : { problems, minimums };
}

/** `orama function invoke` prints its answer after an "Output:" line. */
function invokeAnswer(stdout) {
  const at = stdout.indexOf("Output:");
  if (at < 0) throw new Error("the invoke printed no Output");
  const answer = JSON.parse(stdout.slice(at + "Output:".length).trim());
  if (answer?.ok !== true) {
    const e = answer?.error ?? {};
    throw new Error(`the function refused: ${e.code ?? "?"}: ${e.message ?? JSON.stringify(e)}`);
  }
  return answer.result;
}

/** The minimums an `app-min-build` answer holds: `{ ios, android }`, both present. */
function heldMinimums(result) {
  const out = {};
  for (const p of PLATFORMS) {
    const n = result?.minimums?.[p]?.min_build;
    if (!Number.isInteger(n) || n < 0) {
      throw new Error(`app_min_builds holds no minimum for ${p}`);
    }
    out[p] = n;
  }
  return out;
}

/**
 * The gateway policy's fields for these minimums. iOS 26 and older signs no
 * version, so there the router's is the one that holds; the gateway's is
 * written all the same, for the iOS that signs one.
 */
function policyMinimums(minimums) {
  return {
    ios: { min_bundle_version: minimums.ios > 0 ? String(minimums.ios) : "" },
    android: { min_version_code: minimums.android },
  };
}

module.exports = { repoBuildNumber, requestedMinimums, invokeAnswer, heldMinimums, policyMinimums };
