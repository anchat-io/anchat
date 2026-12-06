/**
 * Which payment code, which push transport and which QR scanner a bundle may
 * contain (the APK holds no Google code).
 *
 * The build's channel (`ANCHAT_CHANNEL`, read by app.config.js with no default)
 * decides two things for Metro, and nothing at run time decides them:
 *
 * 1. `@channel/payments`, the one name the app imports payment code by
 *    (`src/channels/payments.ts`), resolves to `src/channels/<channel>/index.ts`;
 *    `@channel/push`, the one name it imports its push transport by
 *    (`src/channels/push.ts`), resolves to `src/channels/<channel>/push.ts`: APNs
 *    for the App Store, FCM for Google Play, ntfy for the APK; `@channel/qr`
 *    (`src/channels/qr.ts`) to `src/channels/<channel>/qr.tsx`: expo-camera's
 *    scanner for the two store builds, the APK's ZXing view for `direct`.
 * 2. The other channels' directories are on the block list, so a stray import of
 *    them (an `@/channels/direct/...` path written by hand) fails the bundle with
 *    "unable to resolve module" instead of quietly adding the code. The App Store
 *    and Play builds never contain the crypto payment code (`direct`), and the APK
 *    never contains the store billing code (`store`, `appstore`, `play`). The
 *    same list keeps the FCM code (`play`) out of the APK's bundle.
 *
 * Pure, so `tests/specs/channel-seam.test.ts` holds it without running Metro.
 * `scripts/channel-check.mjs` proves the result on the bundle a build produces.
 */
const path = require("path");

const CHANNELS = ["appstore", "play", "direct"];

/** The name payment code is imported by; Metro maps it per channel. */
const CHANNEL_MODULE = "@channel/payments";

/** The name the push transport is imported by; Metro maps it per channel. */
const CHANNEL_PUSH_MODULE = "@channel/push";

/** The name the QR scanner is imported by; Metro maps it per channel. */
const CHANNEL_QR_MODULE = "@channel/qr";

/** Each Metro-resolved name, and the file of a channel's directory it stands for. */
const CHANNEL_MODULE_FILES = {
  [CHANNEL_MODULE]: "index.ts",
  [CHANNEL_PUSH_MODULE]: "push.ts",
  [CHANNEL_QR_MODULE]: "qr.tsx",
};

/**
 * The directories under `src/channels/` each channel must never resolve. `store`
 * is the billing adapter appstore and play share.
 */
const BLOCKED_DIRS = {
  appstore: ["direct", "play"],
  play: ["direct", "appstore"],
  direct: ["store", "appstore", "play"],
};

function parseBundleChannel(value) {
  if (CHANNELS.includes(value)) return value;
  throw new Error(
    `metro.config.js: ANCHAT_CHANNEL must be one of: ${CHANNELS.join(", ")} ` +
      `(got ${JSON.stringify(value)}). The channel decides which payment code the bundle holds.`,
  );
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The block-list entries for `channel`, one per directory it must not reach. */
function channelBlockList(projectRoot, channel) {
  return BLOCKED_DIRS[parseBundleChannel(channel)].map(
    dir => new RegExp(`^${escapeRegExp(path.resolve(projectRoot, "src", "channels", dir))}(/.*)?$`),
  );
}

/** The file `name` (default `@channel/payments`) stands for in `channel`'s bundle. */
function channelModulePath(projectRoot, channel, name = CHANNEL_MODULE) {
  const file = CHANNEL_MODULE_FILES[name];
  if (!file) throw new Error(`metro-channels: ${JSON.stringify(name)} is not a channel module`);
  return path.resolve(projectRoot, "src", "channels", parseBundleChannel(channel), file);
}

/**
 * A `resolveRequest` that maps `@channel/payments`, `@channel/push` and `@channel/qr` and hands
 * every other name to the resolver Metro would have used.
 */
function channelResolveRequest(projectRoot, channel, upstream) {
  const files = Object.fromEntries(
    Object.keys(CHANNEL_MODULE_FILES).map(name => [
      name,
      channelModulePath(projectRoot, channel, name),
    ]),
  );
  return (context, moduleName, platform) => {
    if (Object.hasOwn(files, moduleName)) {
      return { type: "sourceFile", filePath: files[moduleName] };
    }
    if (upstream) return upstream(context, moduleName, platform);
    return context.resolveRequest(context, moduleName, platform);
  };
}

module.exports = {
  CHANNELS,
  CHANNEL_MODULE,
  CHANNEL_PUSH_MODULE,
  CHANNEL_QR_MODULE,
  CHANNEL_MODULE_FILES,
  BLOCKED_DIRS,
  parseBundleChannel,
  channelBlockList,
  channelModulePath,
  channelResolveRequest,
};
