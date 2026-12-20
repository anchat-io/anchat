/**
 * release-lib — the judgements behind the local release builds
 * (the operators' release notes): which certificate each build must be signed
 * with, whether the files a build reads belong to its variant, whether a build
 * number was already released, and the hashes and gitleaks configuration a
 * release is checked with. Pure (nothing here reads the disk or runs a tool),
 * so tests/specs/release-build.test.ts holds it without a build.
 *
 * Release binaries are built only on our machines, never by a hosted build
 * service (tests/specs/build-custody.test.ts).
 *
 * WHICH KEY SIGNS WHICH BUILD:
 *   development, any channel  the shared dev keystore: the development policy's digests
 *   production, direct        the APK's own key: the production policy's digests
 *   production, play          the Play UPLOAD key: the overlay's release-signing.json
 *
 * The upload key lives in its own file, beside the attestation policy, and never
 * in it: Play strips the upload signature and re-signs every AAB with the app
 * signing key Google holds, so no installed app ever carries the upload key.
 * The policy names what an INSTALLED app is signed with (the gateway judges
 * devices by it, and the whole `android` section is sent to the gateway as
 * is); the upload key would be a certificate the gateway admits and no device
 * holds. A field in the policy would be sent with it; a key the policy lib
 * ignores would still be a second meaning of one file. So: one file per
 * question, held apart by the spec.
 */

const dotenv = require("dotenv");
const oramaNetwork = require("./orama-network.cjs");
const deployment = require("./deployment-config.cjs");
const deploymentArgs = require("./deployment-args.cjs");
const { appIdentity } = require("./app-identity.cjs");
const { withoutAscKey } = require("./asc-key.cjs");

/**
 * What a variant's build reads, as app.config.js `VARIANTS` names it (the spec
 * holds the two equal), with the deployment's identity from the config overlay
 * (ANCHAT_CONFIG_DIR): the app id of each variant and the Apple team
 * (app-identity.json), the Firebase project of the Google Play build's
 * google-services file (app-identity.json; the APK and iOS take none), the
 * overlay files the build reads (`envConfig`, `googleServicesConfig`,
 * scripts/deployment-config.cjs), and
 * `namespaceId`, the one namespace the variant's release builds are served by
 * (`<network>/<namespace>`, deployments.json `releases`).
 */
const FILES_OF = {
  development: {
    envFile: ".env.dev",
    envConfig: "envDevelopment",
    googleServicesFile: "google-services.dev.json",
    googleServicesConfig: "googleServicesDevelopment",
  },
  production: {
    envFile: ".env.prod",
    envConfig: "envProduction",
    googleServicesFile: "google-services.prod.json",
    googleServicesConfig: "googleServicesProduction",
  },
};

const identityCache = new Map();
/** `{ variants, appleTeamId }` of the overlay `env` names (read once per overlay). */
function releaseIdentity(env = process.env) {
  const dir = deployment.configDir(env);
  if (!identityCache.has(dir)) {
    const identity = appIdentity(env);
    const { releases } = deploymentArgs.readDeployments(env);
    if (!releases) {
      throw new Error(
        "deployments.json (the config overlay) names no `releases`: which deployment each variant's release builds serve",
      );
    }
    const variants = {};
    for (const variant of Object.keys(FILES_OF)) {
      variants[variant] = Object.freeze({
        id: identity.ids[variant],
        namespaceId: releases[variant].namespaceId,
        ...FILES_OF[variant],
        firebaseProject: identity.firebaseProjects[variant],
      });
    }
    identityCache.set(dir, {
      variants: Object.freeze(variants),
      appleTeamId: identity.appleTeamId,
    });
  }
  return identityCache.get(dir);
}
const variantsOf = () => releaseIdentity().variants;

/** The channels each platform ships (plugins/withChannel.js), and what each build makes. */
const ARTIFACTS = {
  play: { platform: "android", ext: "aab", gradleTask: ":app:bundleRelease" },
  direct: { platform: "android", ext: "apk", gradleTask: ":app:assembleRelease" },
  appstore: { platform: "ios", ext: "ipa" },
};

/** The header scripts/env-pull.mjs writes first (app.config.js ENV_PULL_HEADER). */
const ENV_PULL_HEADER = "# Written by scripts/env-pull.mjs";

/** The Apple team that signs both variants (app-identity.json `apple_team_id`). */
function appleTeamIdOf() {
  const team = releaseIdentity().appleTeamId;
  if (team === null)
    throw new Error("app-identity.json (the config overlay) names no apple_team_id");
  return team;
}

const DIGEST = /^[0-9a-f]{64}$/;

function variantOf(variant) {
  if (!Object.hasOwn(FILES_OF, variant)) {
    throw new Error(`--variant must be one of ${Object.keys(FILES_OF).join(", ")}`);
  }
  const v = variantsOf()[variant];
  return v;
}

function artifactOf(channel) {
  const a = ARTIFACTS[channel];
  if (!a) throw new Error(`--channel must be one of ${Object.keys(ARTIFACTS).join(", ")}`);
  return a;
}

/**
 * The certificates an Android build of `variant` for `channel` may be signed
 * with: `{ digests, what }`. Throws when the variant or channel is not one, or
 * the committed files hold no expectation for it.
 *
 * Development: the development policy's digests (the shared dev keystore).
 * Production direct: the APK's own key alone (release-signing.json (the config overlay)),
 * which the production policy must also admit — never the Play app signing key
 * the policy admits beside it, which Google holds and we never sign with.
 * Production Play: the upload key (release-signing.json (the config overlay)), which no
 * policy names.
 */
function signingExpectation(policy, releaseSigning, variant, channel) {
  if (!Object.hasOwn(FILES_OF, variant)) {
    throw new Error(`--variant must be one of ${Object.keys(FILES_OF).join(", ")}`);
  }
  if (artifactOf(channel).platform !== "android") {
    throw new Error(`${channel} is not an Android channel (play, direct)`);
  }
  if (variant === "production") {
    const field = channel === "play" ? "upload_cert_digest" : "cert_digest";
    const digest = releaseSigning?.production?.[channel]?.[field];
    if (!DIGEST.test(digest ?? "")) {
      throw new Error(
        `release-signing.json (the config overlay) holds no production.${channel}.${field} (lowercase hex SHA-256)`,
      );
    }
    const admitted = policy?.production?.android?.signing_cert_digests ?? [];
    if (channel === "direct" && !admitted.includes(digest)) {
      throw new Error(
        "release-signing.json (the config overlay) production.direct.cert_digest is not one the production attestation policy admits",
      );
    }
    if (channel === "play" && admitted.includes(digest)) {
      throw new Error(
        "the Play upload key is in the production attestation policy: no device holds it",
      );
    }
    return {
      digests: [digest],
      what:
        channel === "play"
          ? "the Play upload key (release-signing.json (the config overlay))"
          : "the APK's own key (release-signing.json (the config overlay))",
    };
  }
  const digests = policy?.[variant]?.android?.signing_cert_digests ?? [];
  if (digests.length === 0 || !digests.every(d => DIGEST.test(d))) {
    throw new Error(
      `attestation-policy.json (the config overlay) holds no ${variant}.android.signing_cert_digests`,
    );
  }
  return {
    digests: [...digests],
    what: `the ${variant} attestation policy (attestation-policy.json (the config overlay))`,
  };
}

/** The SHA-256 keytool prints for a certificate, as lowercase hex, or null. */
function keytoolDigest(listing) {
  const m = /SHA256:\s*([0-9A-F]{2}(?::[0-9A-F]{2}){31})\b/i.exec(listing ?? "");
  return m ? m[1].replaceAll(":", "").toLowerCase() : null;
}

/**
 * The signers `keytool -printcert -jarfile` names (`Signer #1:` …): a release
 * AAB has exactly one, whose certificate is the first `SHA256:` after it.
 */
function keytoolSigners(listing) {
  return [...(listing ?? "").matchAll(/^Signer #\d+:/gm)].length;
}

/** Why a certificate digest is not one the expectation admits, or null. */
function digestProblem(expectation, digest) {
  if (!digest) return "no SHA-256 certificate digest could be read";
  if (!expectation.digests.includes(digest)) {
    return `the certificate (${digest}) is not one ${expectation.what} names`;
  }
  return null;
}

/**
 * Why a variant's env file (its text, or null when absent) cannot build that
 * variant: it must be scripts/env-pull.mjs's, name a namespace, and every
 * gateway in it must be on the variant's own network (scripts/orama-network.cjs).
 */
function envFileProblems(text, variant) {
  const v = variantOf(variant);
  const pull = `pnpm env:pull --deployment <the ${variant} release deployment>`;
  if (text == null) return [`${v.envFile} is missing: run \`${pull}\``];
  if (!text.startsWith(ENV_PULL_HEADER)) {
    return [`${v.envFile} was not written by scripts/env-pull.mjs: run \`${pull}\``];
  }
  const vars = dotenv.parse(text);
  const problems = [];
  const namespace = vars.EXPO_PUBLIC_NAMESPACE;
  if (!namespace) problems.push(`${v.envFile} names no EXPO_PUBLIC_NAMESPACE`);
  const gateways = (vars.EXPO_PUBLIC_GATEWAY_BASE_URL ?? "")
    .split(",")
    .map(u => u.trim())
    .filter(Boolean);
  if (gateways.length === 0) problems.push(`${v.envFile} names no EXPO_PUBLIC_GATEWAY_BASE_URL`);
  for (const url of gateways) {
    let network;
    try {
      network = oramaNetwork.oramaNetworkOf(url);
    } catch (err) {
      problems.push(`${v.envFile}: ${err.message}`);
      continue;
    }
    const p = oramaNetwork.variantNetworkProblem(variant, network);
    if (p) {
      problems.push(`${v.envFile}: ${p}`);
      continue;
    }
    // The namespace too, not the network alone: one variant, one namespace.
    if (namespace && oramaNetwork.NAMESPACE_NAME.test(namespace)) {
      const id = oramaNetwork.namespaceIdOf(network, namespace);
      if (id !== v.namespaceId) {
        problems.push(`${v.envFile}: the ${variant} app is served by ${v.namespaceId}, not ${id}`);
      }
    } else if (namespace) {
      problems.push(`${v.envFile}: EXPO_PUBLIC_NAMESPACE is not a namespace name`);
    }
  }
  return problems;
}

/**
 * Why a google-services file (its text, or null) cannot build the Google Play
 * app of `variant`: it must be the variant's Firebase project and name the
 * variant's package and no other.
 */
function googleServicesProblems(text, variant) {
  const v = variantOf(variant);
  const write =
    variant === "production"
      ? "`pnpm release:google-services` (GOOGLE_SERVICES_JSON from your vault)"
      : "the development file from your vault";
  if (text == null) return [`${v.googleServicesFile} is missing: write it with ${write}`];
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    return [`${v.googleServicesFile} is not JSON`];
  }
  const problems = [];
  const project = json?.project_info?.project_id;
  if (project !== v.firebaseProject) {
    problems.push(
      `${v.googleServicesFile} is for Firebase project ${JSON.stringify(project)}, not ${v.firebaseProject}`,
    );
  }
  const packages = (json?.client ?? []).map(c => c?.client_info?.android_client_info?.package_name);
  if (packages.length !== 1 || packages[0] !== v.id) {
    problems.push(
      `${v.googleServicesFile} names the packages ${JSON.stringify(packages)}, not exactly ${v.id}`,
    );
  }
  return problems;
}

/** The API keys a google-services file holds (public by design: they ship in the app). */
function googleServicesApiKeys(text) {
  const json = JSON.parse(text);
  return (json?.client ?? [])
    .flatMap(c => c?.api_key ?? [])
    .map(k => k?.current_key)
    .filter(k => typeof k === "string" && k.length > 0);
}

/** app.config.js `version` (the marketing version, versionName / CFBundleShortVersionString). */
function repoVersion(config) {
  const m = /^\s*version: "(\d+\.\d+\.\d+)",$/m.exec(config);
  if (!m) throw new Error('app.config.js has no `version: "<x.y.z>",`');
  return m[1];
}

/**
 * Why the native project on disk would build another number than the
 * repository's: `expo prebuild` writes the version and the build into
 * android/app/build.gradle and the iOS Info.plist, and nothing re-writes them
 * when app.config.js moves, so a project prebuilt before a bump builds the old
 * number.
 */
function nativeVersionProblems(platform, nativeText, version, build) {
  const prebuild = "prebuild again (pnpm prebuild:<platform>:prod:…)";
  if (platform === "android") {
    const code = /^\s*versionCode (\d+)$/m.exec(nativeText)?.[1];
    const name = /^\s*versionName "([^"]+)"$/m.exec(nativeText)?.[1];
    const problems = [];
    if (Number(code) !== build) {
      problems.push(
        `android/app/build.gradle builds versionCode ${code}, not ${build}: ${prebuild}`,
      );
    }
    if (name !== version) {
      problems.push(
        `android/app/build.gradle builds versionName ${name}, not ${version}: ${prebuild}`,
      );
    }
    return problems;
  }
  const plistValue = key =>
    new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`).exec(nativeText)?.[1];
  const problems = [];
  const bundleVersion = plistValue("CFBundleVersion");
  const shortVersion = plistValue("CFBundleShortVersionString");
  if (bundleVersion !== String(build)) {
    problems.push(
      `the iOS Info.plist builds CFBundleVersion ${bundleVersion}, not ${build}: ${prebuild}`,
    );
  }
  if (shortVersion !== version) {
    problems.push(
      `the iOS Info.plist builds CFBundleShortVersionString ${shortVersion}, not ${version}: ${prebuild}`,
    );
  }
  return problems;
}

/**
 * Why `build` may not be released again for `channel` (releases/builds.json,
 * the production ledger `release:check` writes): a number below the newest
 * released one goes backwards, and a number a channel already shipped would be
 * a second, different binary under one number. The stores refuse both on their
 * own; the APK, served by us, has nobody else to refuse it. `sha256` given: the
 * very artifact already recorded is no problem (release:check run again).
 */
function ledgerProblems(ledger, build, channel, sha256) {
  artifactOf(channel);
  const entries = ledger?.production;
  if (!Array.isArray(entries)) return ["releases/builds.json has no production list"];
  const malformed = entries.filter(
    e =>
      !Number.isInteger(e?.build) ||
      e.build < 1 ||
      typeof e.version !== "string" ||
      !/^\d+\.\d+\.\d+$/.test(e.version) ||
      typeof e.artifacts !== "object" ||
      e.artifacts === null ||
      Object.entries(e.artifacts).some(([c, sha]) => !ARTIFACTS[c] || !DIGEST.test(sha)),
  );
  if (malformed.length > 0) {
    return [`releases/builds.json holds ${malformed.length} malformed entr(y/ies): fix it by hand`];
  }
  if (new Set(entries.map(e => e.build)).size !== entries.length) {
    return ["releases/builds.json names one build twice"];
  }
  const newest = Math.max(0, ...entries.map(e => e.build));
  if (build < newest) {
    return [
      `BUILD_NUMBER ${build} is below ${newest}, the newest production build released (releases/builds.json): raise BUILD_NUMBER in app.config.js`,
    ];
  }
  const held = entries.find(e => e.build === build)?.artifacts?.[channel];
  if (held && held !== sha256) {
    return [
      `build ${build} was already released for ${channel} (releases/builds.json): raise BUILD_NUMBER in app.config.js`,
    ];
  }
  return [];
}

/** The ledger with `channel`'s artifact of `build` recorded (a new object). */
function recordRelease(ledger, { build, version, channel, sha256 }) {
  const problems = ledgerProblems(ledger, build, channel, sha256);
  if (problems.length > 0) throw new Error(problems.join("; "));
  const entries = ledger.production.map(e => ({ ...e, artifacts: { ...e.artifacts } }));
  let entry = entries.find(e => e.build === build);
  if (!entry) {
    entry = { build, version, artifacts: {} };
    entries.push(entry);
  }
  if (entry.version !== version) {
    throw new Error(`build ${build} was released as version ${entry.version}, not ${version}`);
  }
  entry.artifacts[channel] = sha256;
  entries.sort((a, b) => a.build - b.build);
  return { ...ledger, production: entries };
}

/**
 * Where a build's artifacts go: `dist/release/<version>-<build>` for the
 * production app, `dist/rehearsal/<version>-<build>` for a development build
 * made through the same path (never recorded, never shipped).
 */
function releaseDir(variant, version, build) {
  variantOf(variant);
  return `dist/${variant === "production" ? "release" : "rehearsal"}/${version}-${build}`;
}

/** An artifact's file name: `anchat-<version>-<build>-<channel>.<ext>` (`anchat-dev-…` for development). */
function artifactName(variant, version, build, channel) {
  variantOf(variant);
  const app = variant === "production" ? "anchat" : "anchat-dev";
  return `${app}-${version}-${build}-${channel}.${artifactOf(channel).ext}`;
}

/** The channel an artifact file name says, or null. */
function channelOfArtifact(name) {
  const m = /^anchat(?:-dev)?-\d+\.\d+\.\d+-\d+-(play|direct|appstore)\.(aab|apk|ipa)$/.exec(name);
  if (!m || ARTIFACTS[m[1]].ext !== m[2]) return null;
  return m[1];
}

/** HASHES.txt: one `<sha256>  <file>` line per artifact, by name (`shasum -a 256 -c` reads it). */
function hashesText(entries) {
  return (
    [...entries]
      .sort((a, b) => (a.name < b.name ? -1 : 1))
      .map(({ name, sha256 }) => {
        if (!DIGEST.test(sha256)) throw new Error(`${name}: not a sha256`);
        return `${sha256}  ${name}`;
      })
      .join("\n") + "\n"
  );
}

/**
 * The gitleaks configuration a release is scanned with: gitleaks' own rules,
 * and nothing allowed but the exact public values the build put there on
 * purpose (the Google Play build's Firebase API key, read from the very
 * google-services file that built it). Never a path or a rule: a real leak in
 * the same file is still found.
 */
/**
 * Values gitleaks reads as a key in a shipped bundle that are not one, each exact and with
 * its reason. A finding is allowed only when its captured value is one of these.
 *
 * - "migrateV1ToV2The" (build 106): the bundler put two strings of the wallet library
 *   (@rootwallet-io/root-core) side by side, an error message ending "...the token that is
 *   bridge" and the identifier "db:migrateV1ToV2", then "The stage is ..."; generic-api-key
 *   took the word "token" as a key name. A function name, not a secret.
 * - "x1c1fbe6cee3161c6naturalWidthe" (build 111, the App Store bundle only): Hermes packs
 *   the bundle's strings end to end, and three unrelated ones met there. They are a 64-bit hex
 *   constant the build emits beside the crypto core's binding strings ("0x1c1fbe6cee3161c6";
 *   it is in no source file and no build value), the image property name "naturalWidth", and the
 *   start of an error message. An identifier ending in "…HeaderKey" stood before them, so
 *   generic-api-key read a key assignment. The Android bundles hold the same constant between
 *   other strings and pass. Neighbouring strings, not a secret: the bundle carries only public
 *   values by design.
 * - "stroke-opacity=" (build 114, the Play bundle only): the same end-to-end packing put the
 *   wallet library's error message "Could not size the recipient's Token-2022 token account: "
 *   right before the SVG attribute name 'stroke-opacity="'. generic-api-key read the word
 *   "token" as a key name and the attribute as its value. The APK's bundle holds both strings
 *   apart and passes. An attribute name, not a secret.
 * - "migrateV1ToV2_setOpacityToo" (build 120, the APK bundle only): the same packing put the
 *   log text "push:fcmToken send failed" before the wallet library's identifier
 *   "db:migrateV1ToV2", an animation function name "_setOpacity" and the start of the message
 *   "Too late to ask the sender again". generic-api-key read "Token" as a key name and the
 *   identifiers as its value. Names, not a secret.
 */
const BUNDLE_NON_SECRETS = Object.freeze([
  "migrateV1ToV2The",
  "x1c1fbe6cee3161c6naturalWidthe",
  "stroke-opacity=",
  "migrateV1ToV2_setOpacityToo",
]);

function gitleaksConfig(allowedValues) {
  const lines = ["[extend]", "useDefault = true", ""];
  const values = [...new Set(allowedValues)];
  if (values.length > 0) {
    for (const v of values) {
      if (!/^[A-Za-z0-9_=-]+$/.test(v)) throw new Error("an allowed value is not a plain token");
    }
    lines.push(
      "[[allowlists]]",
      'description = "values the build ships on purpose (google-services API keys, bundle strings gitleaks misreads)"',
      'regexTarget = "secret"',
      `regexes = [${values.map(v => `'''^${v}$'''`).join(", ")}]`,
      "",
    );
  }
  return lines.join("\n");
}

/**
 * The bytes gitleaks says it scanned (`scanned ~29323722 bytes (29.32 MB)`), or
 * 0 when it names none: a scan that read nothing found nothing, and proves nothing.
 */
function gitleaksScannedBytes(output) {
  const m = /scanned ~(\d+) bytes/.exec(output ?? "");
  return m ? Number(m[1]) : 0;
}

/**
 * The build machine's own home directory in a shipped artifact (release verification audit,
 * Build 106's APK, AAB and IPA carried it, the user's name with it, and gitleaks did not
 * see it). `count` is how many times `${home}/` occurs in the artifact's unpacked bytes. Other
 * machines' paths baked into prebuilt third-party libraries are not ours to remove, so the check
 * looks for this machine's home only, the one a release built here can leak.
 */
function homePathFindings(home, count) {
  if (!home || home === "/") return ["the build machine's home directory is unknown"];
  return count > 0
    ? [`holds the build machine's home directory ${count} time(s) (a user name)`]
    : [];
}

/**
 * Build settings that keep the build machine's paths out of the iOS app's debug info:
 * `-ffile-prefix-map` (C, C++, Objective-C; `__FILE__` too) and `-file-prefix-map` (Swift)
 * rewrite the home directory to `~` and the project root to `.`, the root last because the
 * last matching map wins. Swift's `#filePath` is NOT remapped by any flag (tested, Swift 6.3),
 * which is why a release is built from a checkout outside the home directory
 * (`releaseRootProblems`). Build 106's app carried node_modules paths under the user's home,
 * the user's name with them (release verification audit). `$(inherited)` keeps each
 * target's own flags.
 */
/**
 * Why a release may not be built from `root`: a checkout inside the home directory puts the
 * user's name into every Swift `#filePath` and into the archive's dSYM paths, which no flag
 * removes. Release builds run from a checkout outside it (a git worktree).
 */
function releaseRootProblems(root, home) {
  const inside = home && (root === home || root.startsWith(`${home.replace(/\/+$/, "")}/`));
  return inside
    ? [
        `the checkout is inside your home directory (${root}): a release built here carries your ` +
          "user name in Swift #filePath and the dSYM paths. Build from a git worktree outside it, " +
          "`git worktree add <a directory outside your home> <commit>`",
      ]
    : [];
}

function iosPathMapSettings(root, home) {
  const c = `-ffile-prefix-map=${home}=~ -ffile-prefix-map=${root}=.`;
  const swift = `-file-prefix-map ${home}=~ -file-prefix-map ${root}=.`;
  return [
    `OTHER_CFLAGS=$(inherited) ${c}`,
    `OTHER_CPLUSPLUSFLAGS=$(inherited) ${c}`,
    `OTHER_SWIFT_FLAGS=$(inherited) ${swift}`,
  ];
}

/**
 * The build setting that makes react-native-xcode.sh emit the JS bundle's source map, as
 * `SOURCEMAP_FILE=<dir>/main.jsbundle.map` on the archive's command line (it reaches the
 * "Bundle React Native code and images" phase as an environment variable). Its file is the
 * release's own, beside the archive, and is never shipped.
 */
function iosSourcemapSetting(outDir) {
  return `SOURCEMAP_FILE=${require("node:path").join(outDir, "main.jsbundle.map")}`;
}

/**
 * The signing settings of an iOS release archive, on the xcodebuild command
 * line so they apply to every target (the app and both extensions): automatic
 * signing by the team. No identity and no profile is named: the export signs
 * with the team's cloud-managed Apple Distribution certificate (the team is at
 * its certificate limit; none is created, revoked or kept on the Mac).
 */
function iosSigningSettings() {
  return ["CODE_SIGN_STYLE=Automatic", `DEVELOPMENT_TEAM=${appleTeamIdOf()}`];
}

/**
 * Why a bundle of an App Store IPA (its `codesign -dvv` output) is not signed
 * for the App Store by `teamId`: its leaf authority must be a distribution
 * identity (the cloud-managed Apple Distribution certificate is one), never a
 * development one, and its team the team. `what` names the bundle.
 */
function iosSignatureProblems(what, codesignOutput, teamId) {
  const leaf = /^Authority=(.+)$/m.exec(codesignOutput ?? "")?.[1];
  const problems = [];
  if (!leaf) problems.push(`${what}: codesign names no signing authority`);
  else if (!/^(Apple|iPhone) Distribution\b/.test(leaf)) {
    problems.push(`${what}: signed by "${leaf}", not a distribution identity`);
  }
  if (!new RegExp(`^TeamIdentifier=${teamId}$`, "m").test(codesignOutput ?? "")) {
    problems.push(`${what}: not signed by team ${teamId}`);
  }
  return problems;
}

/**
 * The ExportOptions.plist of an App Store Connect export, signed automatically
 * by `teamId`. Never a `signingCertificate` or `provisioningProfiles`: Xcode
 * picks the team's cloud-managed distribution certificate and the profiles of
 * every target itself.
 */
function exportOptionsPlist(teamId) {
  if (!/^[A-Z0-9]{10}$/.test(teamId)) throw new Error("the team id is not ten letters and digits");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>method</key>
  <string>app-store-connect</string>
  <key>destination</key>
  <string>export</string>
  <key>signingStyle</key>
  <string>automatic</string>
  <key>teamID</key>
  <string>${teamId}</string>
  <key>uploadSymbols</key>
  <true/>
  <key>manageAppVersionAndBuildNumber</key>
  <false/>
</dict>
</plist>
`;
}

/**
 * A java.util.Properties file holding `values` (escaped as Properties.store
 * escapes: backslash, separators, comment marks, leading spaces, control and
 * non-ASCII characters). The keystore's password reaches Gradle through such a
 * file, 0600 beside the keystore, never through an environment variable.
 */
function javaPropertiesText(values) {
  const esc = (str, isKey) => {
    let out = "";
    for (let i = 0; i < str.length; i++) {
      const c = str[i];
      const code = str.charCodeAt(i);
      if (c === "\\") out += "\\\\";
      else if (c === "\t") out += "\\t";
      else if (c === "\n") out += "\\n";
      else if (c === "\r") out += "\\r";
      else if (c === "\f") out += "\\f";
      else if ("=:#!".includes(c)) out += `\\${c}`;
      else if (c === " " && (isKey || i === 0)) out += "\\ ";
      else if (code < 0x20 || code > 0x7e) out += `\\u${code.toString(16).padStart(4, "0")}`;
      else out += c;
    }
    return out;
  };
  return (
    Object.entries(values)
      .map(([k, v]) => `${esc(k, true)}=${esc(String(v), false)}`)
      .join("\n") + "\n"
  );
}

/** The variant an app id belongs to (`<app id>` → production), or null. */
function variantOfAppId(id) {
  const variants = variantsOf();
  return Object.keys(variants).find(name => variants[name].id === id) ?? null;
}

/** `aapt2 dump badging`'s first line: `{ package, versionCode, versionName }`, or null. */
function aaptBadging(output) {
  const m = /^package: name='([^']+)' versionCode='(\d+)' versionName='([^']*)'/m.exec(
    output ?? "",
  );
  return m ? { package: m[1], versionCode: Number(m[2]), versionName: m[3] } : null;
}

/**
 * Why an Android artifact's own identity (its manifest's package, versionCode
 * and versionName) is not the one expected of it: the variant its file name
 * claims, and the repository's version and build.
 */
function androidIdentityProblems(identity, { variant, version, build }) {
  if (!identity) return ["its manifest's package and version could not be read"];
  const problems = [];
  const want = variantOf(variant).id;
  if (identity.package !== want) problems.push(`its package is ${identity.package}, not ${want}`);
  if (identity.versionCode !== build) {
    problems.push(`its versionCode is ${identity.versionCode}, not ${build}`);
  }
  if (identity.versionName !== version) {
    problems.push(`its versionName is ${identity.versionName}, not ${version}`);
  }
  return problems;
}

/**
 * Why one bundle of a production IPA (its Info.plist and entitlements, as JSON
 * objects) is not the App Store build of `<app id>`: the app is `<app id>`
 * and an extension `<app id>.<name>`, each at the repository's version and
 * build, and the entitlements are a distribution build's (`get-task-allow`
 * false, `aps-environment` production wherever it is present and on the app,
 * `application-identifier` the team's prefix and the bundle id).
 */
function iosBundleProblems(what, info, entitlements, { appId, version, build, teamId, isApp }) {
  const problems = [];
  const id = info?.CFBundleIdentifier;
  const idOk = isApp ? id === appId : typeof id === "string" && id.startsWith(`${appId}.`);
  if (!idOk)
    problems.push(`${what}: CFBundleIdentifier ${id}, not ${isApp ? appId : `${appId}.*`}`);
  if (info?.CFBundleVersion !== String(build)) {
    problems.push(`${what}: CFBundleVersion ${info?.CFBundleVersion}, not ${build}`);
  }
  if (info?.CFBundleShortVersionString !== version) {
    problems.push(
      `${what}: CFBundleShortVersionString ${info?.CFBundleShortVersionString}, not ${version}`,
    );
  }
  if (!entitlements) {
    problems.push(`${what}: no entitlements could be read`);
    return problems;
  }
  if (entitlements["get-task-allow"] !== false) {
    problems.push(`${what}: get-task-allow is ${entitlements["get-task-allow"]}, not false`);
  }
  const aps = entitlements["aps-environment"];
  if ((isApp || aps !== undefined) && aps !== "production") {
    problems.push(`${what}: aps-environment is ${aps}, not production`);
  }
  if (entitlements["application-identifier"] !== `${teamId}.${id}`) {
    problems.push(
      `${what}: application-identifier is ${entitlements["application-identifier"]}, not ${teamId}.${id}`,
    );
  }
  return problems;
}

/** The prefix of the temporary directory a keystore lives in for one build. */
const KEYSTORE_DIR_PREFIX = "anchat-keystore-";

/**
 * Every variable that names or holds a keystore or its password, by name: the
 * Infisical ones and the ones the build was once handed. None reaches a build's
 * environment.
 */
const KEYSTORE_ENV = /^(ANDROID_KEYSTORE_|ANDROID_KEY_ALIAS$|ANCHAT_KEYSTORE_|ANCHAT_KEY_ALIAS$)/;

/** `env` without a keystore variable (a new object). */
function withoutKeystoreEnv(env) {
  return Object.fromEntries(Object.entries(env).filter(([k]) => !KEYSTORE_ENV.test(k)));
}

/** Whether the process `pid` still runs (`kill(pid, 0)`); a missing or bad pid is not. */
function pidAlive(pid, kill) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

/** The system's own tool directories, in macOS's order. */
const SYSTEM_PATH_DIRS = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];

/**
 * `path` with the system's tool directories first: the PATH of the App Store
 * export. Xcode packs the IPA with /usr/bin/rsync, which starts its other end
 * as whatever `rsync` the PATH finds first, and a Homebrew rsync 3.x there
 * refuses the flags Apple's passes (`--extended-attributes`: "Copy failed").
 * The export runs no tool of ours, so nothing it needs is lost.
 */
function systemFirstPath(path) {
  const rest = String(path ?? "")
    .split(":")
    .filter(d => d && !SYSTEM_PATH_DIRS.includes(d));
  return [...SYSTEM_PATH_DIRS, ...rest].join(":");
}

/** Gradle's flags for a release build: no Gradle daemon, no Kotlin daemon. */
const RELEASE_GRADLE_FLAGS = ["--no-daemon", "-Pkotlin.compiler.execution.strategy=in-process"];

/**
 * A build step's environment: the shell's, without any keystore variable and
 * without any EXPO_PUBLIC_* (the bundle inlines those, and they must be the
 * variant's env file's alone, loaded by app.config.js).
 */
function buildEnv(env) {
  return Object.fromEntries(
    Object.entries(withoutAscKey(withoutKeystoreEnv(env))).filter(
      ([k]) => !k.startsWith("EXPO_PUBLIC_"),
    ),
  );
}

/**
 * Why the google-services copy in android/app (what Gradle reads) is not the
 * variant's: missing, not the variant's own, or not the root file's bytes.
 */
function googleServicesCopyProblems(copy, root, variant) {
  if (copy == null) return ["android/app/google-services.json is missing"];
  const problems = googleServicesProblems(copy, variant).map(p =>
    p.replace(variantOf(variant).googleServicesFile, "android/app/google-services.json"),
  );
  if (root != null && copy !== root) {
    problems.push(
      `android/app/google-services.json differs from ${variantOf(variant).googleServicesFile}`,
    );
  }
  return problems;
}

/** The exit code gitleaks is told to give findings, apart from its own failures (1). */
const GITLEAKS_FINDINGS_EXIT = 3;

/** `bundletool dump manifest`'s <manifest> element: `{ package, versionCode, versionName }`, or null. */
function bundletoolManifestIdentity(xml) {
  const tag = /<manifest\b[^>]*>/.exec(xml ?? "")?.[0];
  if (!tag) return null;
  const attr = name => new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];
  const pkg = attr("package");
  const code = attr("android:versionCode");
  if (!pkg || !/^\d+$/.test(code ?? "")) return null;
  return { package: pkg, versionCode: Number(code), versionName: attr("android:versionName") };
}

module.exports = {
  homePathFindings,
  releaseRootProblems,
  iosPathMapSettings,
  iosSourcemapSetting,
  BUNDLE_NON_SECRETS,
  GITLEAKS_FINDINGS_EXIT,
  bundletoolManifestIdentity,
  RELEASE_GRADLE_FLAGS,
  buildEnv,
  googleServicesCopyProblems,
  KEYSTORE_DIR_PREFIX,
  KEYSTORE_ENV,
  withoutKeystoreEnv,
  pidAlive,
  javaPropertiesText,
  variantOfAppId,
  aaptBadging,
  androidIdentityProblems,
  iosBundleProblems,
  keytoolSigners,
  ARTIFACTS,
  VARIANT_NAMES: Object.keys(FILES_OF),
  ENV_PULL_HEADER,
  releaseIdentity,
  signingExpectation,
  keytoolDigest,
  digestProblem,
  envFileProblems,
  googleServicesProblems,
  googleServicesApiKeys,
  repoVersion,
  nativeVersionProblems,
  ledgerProblems,
  recordRelease,
  releaseDir,
  artifactName,
  channelOfArtifact,
  hashesText,
  gitleaksConfig,
  gitleaksScannedBytes,
  exportOptionsPlist,
  iosSignatureProblems,
  systemFirstPath,
};
// The deployment's identity, read from the config overlay when first asked (a
// script that never asks needs none): `VARIANTS`, the Apple team, its signing settings.
Object.defineProperties(module.exports, {
  VARIANTS: { enumerable: true, get: () => variantsOf() },
  APPLE_TEAM_ID: { enumerable: true, get: () => appleTeamIdOf() },
  IOS_SIGNING_SETTINGS: { enumerable: true, get: () => iosSigningSettings() },
});
