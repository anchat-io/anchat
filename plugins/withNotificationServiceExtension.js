// Use `expo/config-plugins` (direct dep re-export), not standalone
// `@expo/config-plugins` — see plugins/withAndroidLaunchMode.js.
const {
  withDangerousMod,
  withEntitlementsPlist,
  withXcodeProject,
  IOSConfig,
} = require("expo/config-plugins");
const fs = require("fs");
const path = require("path");
const {
  EXTENSION_TARGET_NAME: TARGET_NAME,
  extensionBundleId,
  INFO_KEY_APP_GROUP,
  INFO_KEY_KEYCHAIN_GROUP,
  notifyAppGroup,
  notifyKeychainGroup,
} = require("./notifyIds");

/**
 * Expo config plugin: the iOS Notification Service Extension that composes each
 * alert push from the device's notification directory.
 *
 * WHY: every push is a content-free wake: title
 * "AnChat", a constant placeholder body. iOS lets only a Notification Service
 * Extension rewrite an alert before it is shown, and it runs in its own process,
 * so the names it needs are read from the sealed directory the app keeps in the
 * App Group container (modules/anchat-notify/FORMAT.md). ios/ is
 * prebuild-managed (gitignored), hence a plugin: it
 *   1. copies the extension's sources, Info.plist and entitlements from
 *      native/ios-nse into ios/NotificationService (tokens filled from
 *      plugins/notifyIds.js, the one place that names the App Group and the
 *      keychain group, which app.config.js gives the app too);
 *   2. adds the `NotificationService` app-extension target to the Xcode project,
 *      bundle id `<app bundle id>.NotificationService`, the app's deployment
 *      target, embedded in the app. It compiles the SAME Swift files the app's
 *      pod does for the directory (NotificationDirectoryStore, NotificationDirectory),
 *      referenced in place, never copied.
 *
 * The prebuild is idempotent (a second run finds the target and adds nothing)
 * and fails loudly on anything it cannot place: no silent default for a missing
 * bundle id, version, deployment target or source.
 */

const PRODUCT_TYPE_APPLICATION = "com.apple.product-type.application";
/** `dstSubfolderSpec` of a Copy Files phase that embeds into the app's PlugIns folder. */
const PLUGINS_DESTINATION = 13;

/** Where the extension's own sources and templates are kept in the repo. */
const SOURCE_DIR_RELATIVE = path.join("native", "ios-nse");
const COPIED_SWIFT_FILES = [
  "NotificationService.swift",
  "WakeComposer.swift",
  // A `deposit` push: the peek, the decision, the one file that
  // touches the Rust core's binding.
  "DepositTeller.swift",
  "DepositTelling.swift",
  "MailboxPeek.swift",
  "PeekShare.swift",
  "CoreDepositPeek.swift",
];

/**
 * WHERE THE RUST CORE'S IOS ARTIFACTS ARE, in one place (`deposit_peek` for the
 * extension). Paths are relative to the project root. A prebuild REFUSES, naming the path, when
 * one is missing (`linkCryptoCore`).
 *
 *  - `xcframework`: the core's static xcframework (device + simulator), a build output of
 *    `pnpm crypto-core:build:ios`, linked into the extension.
 *  - `swiftBinding`: the UniFFI-generated Swift, KEPT IN THE REPO and compiled into the extension.
 *  - `headers`: the folder with the generated C header and `module.modulemap` (`anchat_crypto_coreFFI`),
 *    put on the extension's header and Swift include paths.
 *
 * `swiftBinding` and `headers` are written by `pnpm crypto-core:build:swift`
 * (scripts/crypto-core-build.mjs); regenerate them when the core's exported surface changes.
 */
const CRYPTO_CORE_LINK = {
  xcframework: path.join("modules", "anchat-crypto-core", "AnchatCryptoCoreFramework.xcframework"),
  swiftBinding: path.join("native", "ios-nse", "CoreBinding", "anchat_crypto_core.swift"),
  headers: path.join("native", "ios-nse", "CoreBinding"),
};

/**
 * The titles and texts of every wake type are ONE table, shared with the Android
 * composer; the plugin embeds it in the extension as a Swift constant (an extension
 * needs no resource bundle, and a table that is not valid JSON fails the prebuild).
 */
const COMPOSITION_TABLE_RELATIVE = path.join("modules", "anchat-notify", "wake-composition.json");
const GENERATED_TABLE_FILE = "WakeCompositionTable.swift";
const EXTENSION_SWIFT_FILES = [...COPIED_SWIFT_FILES, GENERATED_TABLE_FILE];
// Not plain "Info.plist": the app's group has a file reference of that name, and the
// xcode library reuses a reference with the same path instead of making a new one.
const INFO_PLIST_TEMPLATE = "NotificationService-Info.plist";
const ENTITLEMENTS_TEMPLATE = "NotificationService.entitlements";

/**
 * The module whose Swift files the extension compiles in place: no ExpoModulesCore
 * import in them, the same source the app's pod builds.
 */
const SHARED_MODULE_RELATIVE = path.join("modules", "anchat-notify", "ios");
const SHARED_SWIFT_FILES = [
  "NotificationDirectoryStore.swift",
  "NotificationDirectory.swift",
  // What the app shares for a `deposit` push (keys, mailbox, told_through): both sides compile it.
  "PeekShareStore.swift",
  // The phone's push tag table: a deposit's wake names no account, its tag maps to one.
  "PushTagStore.swift",
];
// The xcode writer emits a group name unquoted, and an unquoted OpenStep string holds no
// space or parenthesis: a name that needs quoting makes the project unreadable to CocoaPods.
const SHARED_GROUP_NAME = "AnchatNotifyShared";

/** Build settings copied from the app target: the extension must agree with its parent. */
const REQUIRED_INHERITED_SETTINGS = ["IPHONEOS_DEPLOYMENT_TARGET", "SWIFT_VERSION"];
const OPTIONAL_INHERITED_SETTINGS = ["TARGETED_DEVICE_FAMILY"];

/** The values every `{{TOKEN}}` of the two templates takes. */
function templateValues({ appBundleId, version, buildNumber }) {
  return {
    BUNDLE_VERSION: buildNumber,
    SHORT_VERSION: version,
    [INFO_KEY_APP_GROUP]: notifyAppGroup(appBundleId),
    [INFO_KEY_KEYCHAIN_GROUP]: notifyKeychainGroup(appBundleId),
  };
}

/**
 * Fills `{{TOKEN}}`s. A token without a value, or a value no token uses, is a
 * mistake in the template or the call, so it throws.
 */
function render(template, values) {
  const used = new Set();
  const out = template.replace(/\{\{([A-Za-z_]+)\}\}/g, (_match, token) => {
    if (!(token in values))
      throw new Error(`[withNotificationServiceExtension] no value for {{${token}}}`);
    used.add(token);
    return values[token];
  });
  return { out, used };
}

/** Renders one template file and checks it used what it was given. */
function renderFile(sourceDir, name, values, expectedTokens) {
  const { out, used } = render(fs.readFileSync(path.join(sourceDir, name), "utf8"), values);
  for (const token of expectedTokens) {
    if (!used.has(token)) {
      throw new Error(`[withNotificationServiceExtension] ${name} does not use {{${token}}}`);
    }
  }
  return out;
}

/**
 * Writes `<ios>/NotificationService/`: the Swift sources copied as they are, the
 * Info.plist and the entitlements rendered. Returns the paths written.
 */
function writeExtensionFiles({
  projectRoot,
  platformProjectRoot,
  appBundleId,
  version,
  buildNumber,
}) {
  const sourceDir = path.join(projectRoot, SOURCE_DIR_RELATIVE);
  const targetDir = path.join(platformProjectRoot, TARGET_NAME);
  fs.mkdirSync(targetDir, { recursive: true });
  const values = templateValues({ appBundleId, version, buildNumber });
  const written = [];
  for (const name of COPIED_SWIFT_FILES) {
    const destination = path.join(targetDir, name);
    fs.copyFileSync(path.join(sourceDir, name), destination);
    written.push(destination);
  }
  const tableDestination = path.join(targetDir, GENERATED_TABLE_FILE);
  fs.writeFileSync(tableDestination, compositionTableSwift(projectRoot), "utf8");
  written.push(tableDestination);
  const rendered = [
    [
      INFO_PLIST_TEMPLATE,
      ["SHORT_VERSION", "BUNDLE_VERSION", INFO_KEY_APP_GROUP, INFO_KEY_KEYCHAIN_GROUP],
    ],
    [ENTITLEMENTS_TEMPLATE, [INFO_KEY_APP_GROUP, INFO_KEY_KEYCHAIN_GROUP]],
  ];
  for (const [name, tokens] of rendered) {
    const destination = path.join(targetDir, name);
    fs.writeFileSync(destination, renderFile(sourceDir, name, values, tokens), "utf8");
    written.push(destination);
  }
  return written;
}

/**
 * `WakeCompositionTable.swift`: the shared table as one Swift string constant. The
 * JSON is re-serialised (a table that does not parse fails here) and put in a raw
 * string, so no character of it is an escape.
 */
function compositionTableSwift(projectRoot) {
  const file = path.join(projectRoot, COMPOSITION_TABLE_RELATIVE);
  const table = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!table.separator || !table.types) {
    throw new Error(`[withNotificationServiceExtension] ${file} lacks "separator" or "types"`);
  }
  const json = JSON.stringify({ separator: table.separator, types: table.types });
  if (json.includes('"#')) {
    throw new Error(
      "[withNotificationServiceExtension] the composition table contains the raw-string terminator",
    );
  }
  return (
    "// Generated by plugins/withNotificationServiceExtension.js from\n" +
    `// ${COMPOSITION_TABLE_RELATIVE.split(path.sep).join("/")}. Do not edit.\n` +
    `enum WakeCompositionTable {\n    static let json = #"${json}"#\n}\n`
  );
}

/** Every build setting the app target's configurations agree on for `key`. */
function appSetting(project, appTarget, key) {
  const entries = IOSConfig.XcodeUtils.getBuildConfigurationsForListId(
    project,
    appTarget.target.buildConfigurationList,
  );
  const values = new Set(entries.map(([, config]) => config.buildSettings[key]).filter(Boolean));
  if (values.size > 1) {
    throw new Error(
      `[withNotificationServiceExtension] the app target's configurations disagree on ${key}: ${[...values].join(", ")}`,
    );
  }
  return values.values().next().value;
}

/** The target's own XCBuildConfiguration entries (found by its product name). */
function extensionConfigurations(project) {
  const quoted = `"${TARGET_NAME}"`;
  return Object.values(project.pbxXCBuildConfigurationSection()).filter(
    config => typeof config === "object" && config.buildSettings?.PRODUCT_NAME === quoted,
  );
}

/** Settings of the extension's own build configurations. */
function applyBuildSettings(project, appTarget) {
  const inherited = {};
  for (const key of REQUIRED_INHERITED_SETTINGS) {
    inherited[key] = appSetting(project, appTarget, key);
    if (!inherited[key]) {
      throw new Error(
        `[withNotificationServiceExtension] the app target names no ${key}: the extension must not guess one`,
      );
    }
  }
  for (const key of OPTIONAL_INHERITED_SETTINGS) {
    inherited[key] = appSetting(project, appTarget, key);
  }
  // Not every project names a team (a release build passes DEVELOPMENT_TEAM to
  // xcodebuild on the command line); one that does passes it on.
  const team = appSetting(project, appTarget, "DEVELOPMENT_TEAM");
  const configurations = extensionConfigurations(project);
  if (configurations.length === 0) {
    throw new Error(
      "[withNotificationServiceExtension] the new target has no build configurations",
    );
  }
  for (const { buildSettings } of configurations) {
    for (const [key, value] of Object.entries(inherited)) {
      if (value) buildSettings[key] = value;
    }
    if (team) buildSettings.DEVELOPMENT_TEAM = team;
    buildSettings.INFOPLIST_FILE = `${TARGET_NAME}/${INFO_PLIST_TEMPLATE}`;
    buildSettings.CODE_SIGN_ENTITLEMENTS = `${TARGET_NAME}/${ENTITLEMENTS_TEMPLATE}`;
    buildSettings.CODE_SIGN_STYLE = "Automatic";
    // An extension may only link extension-safe API.
    buildSettings.APPLICATION_EXTENSION_API_ONLY = "YES";
    buildSettings.CLANG_ENABLE_MODULES = "YES";
  }
  return team;
}

/**
 * Every extension-embed phase of the app goes where Xcode's own template puts it:
 * after Resources, before the script phases. (Left at the end, behind "Embed Pods
 * Frameworks", the build dependencies of the embed and of the script phases cross
 * and Xcode reports a cycle.)
 *
 * ALL of them, not the one this plugin added: the app has a second
 * extension, the Share Extension (expo-share-intent), whose target adds its own
 * "Copy Files" phase. Which phase is first depends on which plugin ran first, so
 * moving "the first one found" moved the wrong extension's and left this one's at
 * the end. They keep their order among themselves.
 */
function moveEmbedPhasesAfterResources(project, appTarget) {
  const phases = project.pbxNativeTargetSection()[appTarget.uuid].buildPhases;
  const copySection = project.hash.project.objects.PBXCopyFilesBuildPhase ?? {};
  const isExtensionEmbed = phase =>
    phase.comment === "Copy Files" &&
    copySection[phase.value]?.dstSubfolderSpec === PLUGINS_DESTINATION;
  const embeds = phases.filter(isExtensionEmbed);
  if (embeds.length === 0) {
    throw new Error(
      "[withNotificationServiceExtension] the app target has no embed (Copy Files) phase",
    );
  }
  const rest = phases.filter(phase => !isExtensionEmbed(phase));
  const resourcesAt = rest.findIndex(phase => phase.comment === "Resources");
  if (resourcesAt === -1) {
    throw new Error("[withNotificationServiceExtension] the app target has no Resources phase");
  }
  rest.splice(resourcesAt + 1, 0, ...embeds);
  phases.splice(0, phases.length, ...rest);
}

/** The library names a target by a comment that keeps its quotes, so compare unquoted. */
function hasExtensionTarget(project) {
  return Object.values(project.pbxNativeTargetSection()).some(
    target =>
      typeof target === "object" && String(target.name).replace(/^"|"$/g, "") === TARGET_NAME,
  );
}

/**
 * The library records a target dependency only when both of its sections exist,
 * and silently records none otherwise: the app would not wait for the extension.
 */
function ensureDependencySections(project) {
  const objects = project.hash.project.objects;
  objects.PBXTargetDependency = objects.PBXTargetDependency ?? {};
  objects.PBXContainerItemProxy = objects.PBXContainerItemProxy ?? {};
}

/**
 * Adds the extension target to `project` (an xcode `pbxProject`). Idempotent.
 *
 * @param {object} project the parsed Xcode project
 * @param {{ appBundleId: string, projectRoot: string, platformProjectRoot: string, coreLink?: { xcframework: string, swiftBinding: string, headers: string } }} options
 *   `coreLink`: the Rust core's artifacts for the extension (`CRYPTO_CORE_LINK`, paths relative to
 *   the project root); the plugin passes them, a caller that only wants the target does not.
 */
function addExtensionTarget(project, { appBundleId, projectRoot, platformProjectRoot, coreLink }) {
  if (hasExtensionTarget(project)) return;
  const appTarget = project.getTarget(PRODUCT_TYPE_APPLICATION);
  if (!appTarget)
    throw new Error(
      "[withNotificationServiceExtension] no application target in the Xcode project",
    );

  const mainGroupKey = project.getFirstProject().firstProject.mainGroup;
  const ownGroup = project.addPbxGroup(
    [...EXTENSION_SWIFT_FILES, INFO_PLIST_TEMPLATE, ENTITLEMENTS_TEMPLATE],
    TARGET_NAME,
    TARGET_NAME,
  );
  project.addToPbxGroup(ownGroup.uuid, mainGroupKey);
  // The shared files stay where the module keeps them: a group rooted at the
  // module folder, relative to the Xcode project's folder.
  const sharedFolder = path.relative(
    platformProjectRoot,
    path.join(projectRoot, SHARED_MODULE_RELATIVE),
  );
  const sharedGroup = project.addPbxGroup(
    SHARED_SWIFT_FILES,
    SHARED_GROUP_NAME,
    sharedFolder,
    '"SOURCE_ROOT"',
  );
  project.addToPbxGroup(sharedGroup.uuid, mainGroupKey);

  ensureDependencySections(project);
  const target = project.addTarget(
    TARGET_NAME,
    "app_extension",
    TARGET_NAME,
    extensionBundleId(appBundleId),
  );
  // The core's paths are checked and its binding's group made BEFORE the Sources phase: the
  // binding compiles in the extension's one Sources phase. A second phase made Xcode plan the
  // target's tasks twice ("Unexpected duplicate tasks").
  const core = coreLink
    ? resolveCryptoCore(project, mainGroupKey, { projectRoot, platformProjectRoot, coreLink })
    : null;
  project.addBuildPhase(
    [...EXTENSION_SWIFT_FILES, ...SHARED_SWIFT_FILES, ...(core ? [core.bindingFile] : [])],
    "PBXSourcesBuildPhase",
    "Sources",
    target.uuid,
  );
  project.addBuildPhase([], "PBXResourcesBuildPhase", "Resources", target.uuid);
  project.addBuildPhase([], "PBXFrameworksBuildPhase", "Frameworks", target.uuid);
  if (core) linkCryptoCore(project, target, core);

  const team = applyBuildSettings(project, appTarget);
  if (team) project.addTargetAttribute("DevelopmentTeam", team, target);
  moveEmbedPhasesAfterResources(project, appTarget);
}

/**
 * Links the Rust core into the extension (`deposit_peek` opens the outer layer of a deposit):
 * the xcframework in the extension's Frameworks phase, the generated Swift binding in its Sources,
 * and the binding's header folder on its include paths. Every path comes from `coreLink`
 * (`CRYPTO_CORE_LINK`) and must exist: a missing one throws, naming it, rather than building an
 * extension that cannot compile or link.
 */
function resolveCryptoCore(project, mainGroupKey, { projectRoot, platformProjectRoot, coreLink }) {
  const resolved = {};
  for (const key of ["xcframework", "swiftBinding", "headers"]) {
    const absolute = path.join(projectRoot, coreLink[key]);
    if (!fs.existsSync(absolute)) {
      throw new Error(
        `[withNotificationServiceExtension] CRYPTO_CORE_LINK.${key} does not exist: ${coreLink[key]}`,
      );
    }
    resolved[key] = absolute;
  }
  const fromProject = absolute => path.relative(platformProjectRoot, absolute);

  // The binding is compiled into the extension, referenced in place like the shared Swift files.
  const bindingFile = path.basename(resolved.swiftBinding);
  const bindingGroup = project.addPbxGroup(
    [bindingFile],
    "AnchatCryptoCoreBinding",
    fromProject(path.dirname(resolved.swiftBinding)),
    '"SOURCE_ROOT"',
  );
  project.addToPbxGroup(bindingGroup.uuid, mainGroupKey);
  return { resolved, fromProject, bindingFile };
}

/**
 * Links the Rust core into the extension (`deposit_peek` opens the outer layer of a deposit):
 * the xcframework in the extension's Frameworks phase and the binding's header folder on its
 * include paths. The binding itself is in the extension's Sources phase (`resolveCryptoCore`).
 */
function linkCryptoCore(project, target, { resolved, fromProject }) {
  // `customFramework` stays off: it would add the search path to every target of the project.
  const framework = project.addFramework(fromProject(resolved.xcframework), {
    target: target.uuid,
    link: true,
    lastKnownFileType: "wrapper.xcframework",
    sourceTree: '"SOURCE_ROOT"',
  });
  if (!framework) {
    throw new Error(
      "[withNotificationServiceExtension] the core's xcframework was already in the project",
    );
  }
  const headers = `"$(SRCROOT)/${fromProject(resolved.headers).split(path.sep).join("/")}"`;
  // Quoted as the project file needs: the xcode library writes a value verbatim, and an
  // unquoted `$(inherited)` inside a list is a file CocoaPods refuses to parse
  // ("Array missing ',' in between objects").
  const inherited = '"$(inherited)"';
  for (const { buildSettings } of extensionConfigurations(project)) {
    buildSettings.HEADER_SEARCH_PATHS = [inherited, headers];
    buildSettings.SWIFT_INCLUDE_PATHS = [inherited, headers];
  }
}

/** The values the plugin reads from the Expo config, each required. */
function requiredConfig(config) {
  const appBundleId = config.ios?.bundleIdentifier;
  const buildNumber = config.ios?.buildNumber;
  const version = config.version;
  if (!appBundleId || !buildNumber || !version) {
    throw new Error(
      "[withNotificationServiceExtension] ios.bundleIdentifier, ios.buildNumber and version must be set in the Expo config",
    );
  }
  return { appBundleId, buildNumber: String(buildNumber), version };
}

const APP_GROUPS_KEY = "com.apple.security.application-groups";

/**
 * The app's App Groups as signed: exactly the notification directory's group,
 * once. It is the one group of the app (app.config.js sets it; the share
 * extension uses it too, plugins/shareIntentConfig.js), but expo-share-intent 8
 * PREPENDS its group to the list app.config.js wrote, so the entitlement named it
 * twice (Expo SDK 57 upgrade). Any other group is refused: a
 * second group is a capability nobody provisioned.
 */
function singleAppGroup(groups, group) {
  if (!Array.isArray(groups) || groups.length === 0) {
    throw new Error(
      `[withNotificationServiceExtension] the app's ${APP_GROUPS_KEY} is missing (expected [${group}])`,
    );
  }
  const others = groups.filter(g => g !== group);
  if (others.length > 0) {
    throw new Error(
      `[withNotificationServiceExtension] the app's ${APP_GROUPS_KEY} names ${others.join(", ")} beside ${group}: one group only`,
    );
  }
  return [group];
}

/** @type {import("@expo/config-plugins").ConfigPlugin} */
function withNotificationServiceExtension(config) {
  const { appBundleId, buildNumber, version } = requiredConfig(config);
  // Listed ABOVE expo-share-intent in app.config.js, so this entitlements mod runs
  // AFTER the share plugin's (a mod registered earlier runs later).
  config = withEntitlementsPlist(config, innerConfig => {
    innerConfig.modResults[APP_GROUPS_KEY] = singleAppGroup(
      innerConfig.modResults[APP_GROUPS_KEY],
      notifyAppGroup(appBundleId),
    );
    return innerConfig;
  });
  config = withDangerousMod(config, [
    "ios",
    async innerConfig => {
      writeExtensionFiles({
        projectRoot: innerConfig.modRequest.projectRoot,
        platformProjectRoot: innerConfig.modRequest.platformProjectRoot,
        appBundleId,
        version,
        buildNumber,
      });
      return innerConfig;
    },
  ]);
  return withXcodeProject(config, innerConfig => {
    addExtensionTarget(innerConfig.modResults, {
      appBundleId,
      projectRoot: innerConfig.modRequest.projectRoot,
      platformProjectRoot: innerConfig.modRequest.platformProjectRoot,
      coreLink: CRYPTO_CORE_LINK,
    });
    return innerConfig;
  });
}

module.exports = withNotificationServiceExtension;
module.exports.addExtensionTarget = addExtensionTarget;
module.exports.writeExtensionFiles = writeExtensionFiles;
module.exports.extensionBundleId = extensionBundleId;
module.exports.TARGET_NAME = TARGET_NAME;
module.exports.CRYPTO_CORE_LINK = CRYPTO_CORE_LINK;
module.exports.linkCryptoCore = linkCryptoCore;
module.exports.render = render;
module.exports.compositionTableSwift = compositionTableSwift;
module.exports.singleAppGroup = singleAppGroup;
