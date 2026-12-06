/**
 * Proves on the produced bundle (and on a built app) that a channel holds only
 * its own payment code and only its own push
 * transport (APNs / FCM / ntfy). The rules are
 * `scripts/channel-scan.cjs` and `scripts/push-channel-scan.cjs`; this file only
 * produces and reads the bytes.
 *
 *   node scripts/channel-check.mjs <channel> [<channel> ...]
 *       Exports each channel's JS bundle for its platform, in release mode
 *       (`expo export --no-bytecode`, ANCHAT_CHANNEL=<channel>), and judges it.
 *       Needs APP_VARIANT, like every build.
 *   node scripts/channel-check.mjs --bundle <export dir> <channel>
 *       Judges an export made already.
 *   node scripts/channel-check.mjs --artifact <app.ipa|app.aab|app.apk> <channel>
 *       Unpacks a built app and judges every file in it, the native rules
 *       included (no Play Billing in the APK; Play Billing in the Play build).
 *       An .apk is also handed to `scripts/push-channel-apk-check.mjs`: the APK
 *       (`direct`) holds no Firebase or Google Play Services code, the Play
 *       build no ntfy foreground service.
 *
 * Exit 0: every channel is clean. Exit 1: findings (each printed). Exit 2: the
 * check could not run (usage, a failed export, an unreadable file).
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { judge: judgePayments, rulesFor, RULES } = require("./channel-scan.cjs");
const { judgeBundle: judgePush } = require("./push-channel-scan.cjs");

/** Payments and push: one list of findings per build. */
function judge(channel, files, opts) {
  return [...judgePayments(channel, files, opts), ...judgePush(channel, files)];
}

const ROOT = process.cwd();

function fail(message) {
  console.error(`[channel-check] ${message}`);
  process.exit(2);
}

function walk(dir) {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

function readFiles(dir, filter) {
  return walk(dir)
    .filter(filter)
    .map(path => ({ name: path.slice(dir.length + 1), bytes: readFileSync(path) }));
}

function report(channel, what, findings) {
  if (findings.length === 0) {
    console.log(`[channel-check] ${channel}: ${what} is clean`);
    return true;
  }
  for (const f of findings) {
    if (f.kind === "missing")
      console.error(`[channel-check] ${channel}: ${what} lacks ${f.needle}`);
    else
      console.error(
        `[channel-check] ${channel}: ${what} holds ${f.needle} (${f.files.join(", ")})`,
      );
  }
  return false;
}

const isBundle = path => /\.(js|hbc|bundle|jsbundle)$/.test(path);

function exportChannel(channel) {
  if (!process.env.APP_VARIANT) fail("APP_VARIANT is not set (development or production)");
  const { platform } = rulesFor(channel);
  const out = mkdtempSync(join(tmpdir(), `channel-check-${channel}-`));
  const run = spawnSync(
    "npx",
    [
      "--no-install",
      "expo",
      "export",
      "--platform",
      platform,
      "--no-bytecode",
      "--output-dir",
      out,
      // A runner states how many transform workers it holds (CI: the step's env). Each
      // worker is its own Node process with the step's heap, so the count, not one heap,
      // decides whether a 6 GiB runner holds the export. Unset: Metro's default.
      ...(process.env.CHANNEL_CHECK_MAX_WORKERS
        ? ["--max-workers", process.env.CHANNEL_CHECK_MAX_WORKERS]
        : []),
    ],
    {
      cwd: ROOT,
      stdio: ["ignore", "ignore", "inherit"],
      env: {
        ...process.env,
        ANCHAT_CHANNEL: channel,
        NODE_OPTIONS: process.env.NODE_OPTIONS ?? "--max-old-space-size=8192",
      },
    },
  );
  if (run.status !== 0) fail(`the ${channel} export failed (exit ${run.status})`);
  try {
    const files = readFiles(out, isBundle);
    if (files.length === 0) fail(`the ${channel} export produced no bundle`);
    return report(channel, `the ${platform} bundle`, judge(channel, files));
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

function checkArtifact(file, channel) {
  rulesFor(channel);
  const out = mkdtempSync(join(tmpdir(), `channel-check-artifact-`));
  try {
    const run = spawnSync("unzip", ["-q", "-o", file, "-d", out], { stdio: "inherit" });
    if (run.status !== 0) fail(`could not unpack ${file}`);
    const files = readFiles(out, () => true);
    // The payment rules read every file (their native rules are the artifact's).
    // The push and QR rules are the JS BUNDLE's (module names its JavaScript asks
    // the runtime for), so they read the bundle the artifact carries
    // (assets/index.android.bundle, main.jsbundle) and nothing else: native code
    // that stays linked by design names them too (expo-camera's ExpoCamera in the
    // APK, plugins/withChannel.js; the anchat-ntfy WakeTransport enum's
    // "AnchatFcm"), and the APK's native push is push-channel-apk-check's below.
    // Read over every file, a correct APK failed.
    const ok = report(channel, file, [
      ...judgePayments(channel, files, { native: true }),
      ...judgePush(
        channel,
        files.filter(f => isBundle(f.name)),
      ),
    ]);
    if (!file.endsWith(".apk")) return ok;
    // The APK's push rules need its manifest and the classes it defines, not a
    // byte search: a script of their own, whose findings are this check's too.
    const push = spawnSync(
      process.execPath,
      [join(ROOT, "scripts", "push-channel-apk-check.mjs"), file, channel],
      { stdio: "inherit" },
    );
    if (push.status !== 0 && push.status !== 1) fail(`the push check of ${file} could not run`);
    return ok && push.status === 0;
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

const args = process.argv.slice(2);
const channels = args[0]?.startsWith("--") ? args.slice(2) : args;
for (const c of channels) if (!RULES[c]) fail(`unknown channel ${JSON.stringify(c)}`);
let ok;
if (args[0] === "--artifact" || args[0] === "--bundle") {
  const [mode, path, channel] = args;
  if (!path || !channel) fail(`usage: node scripts/channel-check.mjs ${mode} <path> <channel>`);
  ok =
    mode === "--artifact"
      ? checkArtifact(path, channel)
      : report(channel, path, judge(channel, readFiles(path, isBundle)));
} else {
  if (args.length === 0) fail("usage: node scripts/channel-check.mjs <channel> [<channel> ...]");
  ok = args.map(exportChannel).every(Boolean);
}
process.exit(ok ? 0 : 1);
