/**
 * The app's runtime configuration — the ONLY module that reads EXPO_PUBLIC_*.
 *
 * WHERE THE VALUES COME FROM. Expo inlines each `process.env.EXPO_PUBLIC_X`
 * into the bundle at build time, from the app variant's env file (.env.dev /
 * .env.prod in the config overlay, chosen by APP_VARIANT in app.config.js),
 * written from the operator's source by `pnpm env:pull` (scripts/env-pull.mjs)
 * — never by hand.
 * The reads below are written out one by one on purpose: Expo inlines only a
 * literal `process.env.EXPO_PUBLIC_X`, never a computed key.
 *
 * FAIL AT LAUNCH, NOT LATER. Every value is validated once, when this module
 * first loads, and a missing or malformed one throws with the variable's name.
 * The alternative was what this replaced: each consumer reading process.env on
 * its own with its own default — localhost:6001, a hardcoded LAN address, an
 * empty API key, a namespace of another deployment — so a build with a broken env
 * file booted, pointed somewhere else, and failed later with an error that
 * named none of this.
 */

import Constants from "expo-constants";
import { MIN_DEV_SPK_MS } from "@/data/crypto/v2/signedPrekeyPolicy";
import { SENDER_KEY_MAX_MESSAGES } from "@/data/crypto/v2/senderKeyRotation";
import {
  NAMESPACE_NAME,
  namespaceIdOf,
  networkHostOf,
  oramaNetworkOf,
  type OramaNetwork,
  variantNetworkProblem,
} from "@/shared/oramaNetwork";

export interface RuntimeEnvInput {
  EXPO_PUBLIC_GATEWAY_BASE_URL: string | undefined;
  EXPO_PUBLIC_NAMESPACE: string | undefined;
  EXPO_PUBLIC_NTFY_BASE_URL: string | undefined;
  EXPO_PUBLIC_DEV_CREDENTIAL_LIFETIME_MS?: string | undefined;
  EXPO_PUBLIC_DEV_SPK_ROTATION_PERIOD_MS?: string | undefined;
  EXPO_PUBLIC_DEV_SPK_GRACE_MS?: string | undefined;
  EXPO_PUBLIC_DEV_SENDER_KEY_MAX_MESSAGES?: string | undefined;
}

interface RuntimeEnv {
  /** Primary gateway; the first of `GATEWAY_URLS`. No trailing slash. */
  GATEWAY_URL: string;
  /** Every configured gateway, primary first (the SDK fails over in order). */
  GATEWAY_URLS: readonly string[];
  /** The namespace every invoke is routed by and every sign-in names. */
  NAMESPACE: string;
  /** The Orama network every gateway is on (a name of the deployment's networks.json), read from their hosts. */
  NETWORK: OramaNetwork;
  /**
   * `<network>/<namespace>`: the key every pin file of the
   * build (the config overlay's `keys/*.json`) is read by. The same namespace name exists on
   * more than one network, so a pin is never looked up by the name alone.
   */
  NAMESPACE_ID: string;
  /** ntfy host the Android push subscriber connects to. No trailing slash. */
  NTFY_BASE_URL: string;
  /**
   * TEST BUILDS ONLY: mint device credentials with this lifetime instead of 90
   * days, so a companion can be watched lapsing. Verifiers hold
   * credentials to an upper bound, so other builds and the server accept the
   * shorter ones. Null — the production lifetime — unless set.
   */
  DEV_CREDENTIAL_LIFETIME_MS: number | null;
  /**
   * DEVELOPMENT BUILDS ONLY: rotate the signed prekey this
   * often instead of daily, so a rotation can be forced on a device. Null — the
   * production day — unless set. `app.config.js` refuses a production build
   * that sets it.
   */
  DEV_SPK_ROTATION_PERIOD_MS: number | null;
  /** DEVELOPMENT BUILDS ONLY: the retired pair's grace, instead of 24 hours. Null unless set. */
  DEV_SPK_GRACE_MS: number | null;
  /**
   * DEVELOPMENT BUILDS ONLY: a group sender key rotates after this many messages
   * instead of 1000, so a rotation can be watched on a device.
   * Null unless set. Applied under `__DEV__` alone (`senderKeyRotation.ts`), and
   * `app.config.js` refuses a production build that sets it.
   */
  DEV_SENDER_KEY_MAX_MESSAGES: number | null;
}

/** The shortest test lifetime: long enough to approve a device and look around. */
const MIN_DEV_CREDENTIAL_LIFETIME_MS = 60 * 60 * 1000;
const MAX_CREDENTIAL_LIFETIME_MS = 90 * 24 * 60 * 60 * 1000;

function lifetime(name: string, value: string | undefined): number | null {
  if (value === undefined || value.trim() === "") return null;
  const n = Number(value);
  if (
    !Number.isInteger(n) ||
    n < MIN_DEV_CREDENTIAL_LIFETIME_MS ||
    n > MAX_CREDENTIAL_LIFETIME_MS
  ) {
    fail(name, `must be whole milliseconds between 1 hour and 90 days, got "${value}"`);
  }
  // A test build rounds what it signs to a 90th of this (`credentialPolicy`),
  // as production rounds to the day of 90: on a whole number of seconds, so
  // every credential's window ends on that grid.
  if (n % 90_000 !== 0) {
    fail(name, `must be a multiple of 90000 ms (a 90th of it in whole seconds), got "${value}"`);
  }
  return n;
}

/** One day: no development override of the signed prekey is longer than production's. */
const MAX_DEV_SPK_MS = 24 * 60 * 60 * 1000;

function spkDuration(name: string, value: string | undefined): number | null {
  if (value === undefined || value.trim() === "") return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < MIN_DEV_SPK_MS || n > MAX_DEV_SPK_MS) {
    fail(name, `must be whole milliseconds between 2 minutes and 24 hours, got "${value}"`);
  }
  return n;
}

/** A development sender-key message count: whole messages, 1 to production's 1000. */
function senderKeyMessages(name: string, value: string | undefined): number | null {
  if (value === undefined || value.trim() === "") return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > SENDER_KEY_MAX_MESSAGES) {
    fail(
      name,
      `must be a whole number of messages between 1 and ${SENDER_KEY_MAX_MESSAGES}, got "${value}"`,
    );
  }
  return n;
}

// A namespace name: the path segment every HTTP invoke is routed by and the
// namespace every sign-in names. Orama 0.3 keys no longer carry it, so it is
// configured on its own — and never defaulted: a missing one is "default",
// which a namespace gateway refuses. Its shape is `NAMESPACE_NAME` (a host label).

function fail(name: string, problem: string): never {
  throw new Error(
    `[env] ${name} ${problem}. It comes from the app variant's env file ` +
      `(.env.dev / .env.prod) in the config overlay, written by \`pnpm env:pull\`.`,
  );
}

function required(name: string, value: string | undefined): string {
  const trimmed = value?.trim();
  if (!trimmed) fail(name, "is not set");
  return trimmed;
}

function httpUrl(name: string, value: string): string {
  if (!/^https?:\/\/[^\s/]+/.test(value)) fail(name, `is not an http(s) URL: "${value}"`);
  return value.replace(/\/+$/, "");
}

/** Validate raw EXPO_PUBLIC_* values into the app's configuration. Pure. */
export function parseRuntimeEnv(raw: RuntimeEnvInput): RuntimeEnv {
  const gatewayUrls = required("EXPO_PUBLIC_GATEWAY_BASE_URL", raw.EXPO_PUBLIC_GATEWAY_BASE_URL)
    .split(",")
    .map(url => url.trim())
    .filter(url => url.length > 0)
    .map(url => httpUrl("EXPO_PUBLIC_GATEWAY_BASE_URL", url));
  if (gatewayUrls.length === 0) fail("EXPO_PUBLIC_GATEWAY_BASE_URL", "lists no URL");

  const namespace = required("EXPO_PUBLIC_NAMESPACE", raw.EXPO_PUBLIC_NAMESPACE);
  if (!NAMESPACE_NAME.test(namespace)) {
    fail("EXPO_PUBLIC_NAMESPACE", `is not a namespace name: "${namespace}"`);
  }

  // Every gateway is on one network: a list that mixes two would read one
  // network's pins and talk to the other's gateway.
  const networks = new Set(
    gatewayUrls.map(url => {
      try {
        return oramaNetworkOf(url);
      } catch (err) {
        return fail(
          "EXPO_PUBLIC_GATEWAY_BASE_URL",
          (err as Error).message.replace(/^\[orama-network\] /, ""),
        );
      }
    }),
  );
  if (networks.size !== 1) {
    fail(
      "EXPO_PUBLIC_GATEWAY_BASE_URL",
      `lists gateways of more than one network (${[...networks].join(", ")})`,
    );
  }
  const network = [...networks][0];
  // Each gateway is THIS namespace's own (`ns-<namespace>.<network host>`,
  // Orama's rule; the host is the deployment's networks.json): an invoke is routed by EXPO_PUBLIC_NAMESPACE in the path, and a
  // gateway of another namespace would refuse it, or worse, answer for its own.
  const ownHost = `ns-${namespace}.${networkHostOf(network)}`;
  for (const url of gatewayUrls) {
    if (new URL(url).hostname.toLowerCase() !== ownHost) {
      fail(
        "EXPO_PUBLIC_GATEWAY_BASE_URL",
        `names ${url}, not the gateway of ${namespace} (${ownHost})`,
      );
    }
  }
  // The push host is on the same network (`push.<network host>`): a
  // device woken by another network's ntfy would never hear its own namespace.
  const ntfy = httpUrl(
    "EXPO_PUBLIC_NTFY_BASE_URL",
    required("EXPO_PUBLIC_NTFY_BASE_URL", raw.EXPO_PUBLIC_NTFY_BASE_URL),
  );
  let ntfyNetwork: OramaNetwork;
  try {
    ntfyNetwork = oramaNetworkOf(ntfy);
  } catch (err) {
    fail("EXPO_PUBLIC_NTFY_BASE_URL", (err as Error).message.replace(/^\[orama-network\] /, ""));
  }
  if (ntfyNetwork !== network) {
    fail("EXPO_PUBLIC_NTFY_BASE_URL", `is on ${ntfyNetwork}, and the gateways on ${network}`);
  }

  return {
    GATEWAY_URL: gatewayUrls[0],
    GATEWAY_URLS: gatewayUrls,
    NAMESPACE: namespace,
    NETWORK: network,
    NAMESPACE_ID: namespaceIdOf(network, namespace),
    NTFY_BASE_URL: ntfy,
    DEV_CREDENTIAL_LIFETIME_MS: lifetime(
      "EXPO_PUBLIC_DEV_CREDENTIAL_LIFETIME_MS",
      raw.EXPO_PUBLIC_DEV_CREDENTIAL_LIFETIME_MS,
    ),
    DEV_SPK_ROTATION_PERIOD_MS: spkDuration(
      "EXPO_PUBLIC_DEV_SPK_ROTATION_PERIOD_MS",
      raw.EXPO_PUBLIC_DEV_SPK_ROTATION_PERIOD_MS,
    ),
    DEV_SPK_GRACE_MS: spkDuration("EXPO_PUBLIC_DEV_SPK_GRACE_MS", raw.EXPO_PUBLIC_DEV_SPK_GRACE_MS),
    DEV_SENDER_KEY_MAX_MESSAGES: senderKeyMessages(
      "EXPO_PUBLIC_DEV_SENDER_KEY_MAX_MESSAGES",
      raw.EXPO_PUBLIC_DEV_SENDER_KEY_MAX_MESSAGES,
    ),
  };
}

/** The two apps a build can be (app.config.js VARIANTS). */
export type AppVariant = "development" | "production";

/**
 * Which app this build is: app.config.js writes `APP_VARIANT` into the
 * config's `extra.appVariant`, which the build carries (expo-constants). It has
 * no default: a build that carries none, or another value, fails at launch —
 * what only the development build shows must never show on a guess. Pure.
 */
export function parseAppVariant(value: unknown): AppVariant {
  if (value === "development" || value === "production") return value;
  throw new Error(
    `[env] the build's appVariant (app.config.js extra.appVariant, from APP_VARIANT) ` +
      `must be "development" or "production", got ${JSON.stringify(value)}.`,
  );
}

/** Where a build is distributed (app.config.js CHANNELS). */
export type Channel = "appstore" | "play" | "direct";

/**
 * Which channel this build is: app.config.js writes `ANCHAT_CHANNEL` into the
 * config's `extra.anchatChannel`. No default, like the variant: a build that
 * carries none, or another value, fails at launch. Pure.
 */
export function parseChannel(value: unknown): Channel {
  if (value === "appstore" || value === "play" || value === "direct") return value;
  throw new Error(
    `[env] the build's anchatChannel (app.config.js extra.anchatChannel, from ANCHAT_CHANNEL) ` +
      `must be "appstore", "play" or "direct", got ${JSON.stringify(value)}.`,
  );
}

/**
 * The page an update of this build comes from: app.config.js
 * decides it from the build's variant and channel (scripts/store-page.cjs) and
 * writes it into `extra.storePage` — the App Store page of the production App
 * Store build, the Play page of the production Play build, `"none"` for the APK
 * (Obtainium updates it) and the development app (no store page), read here as
 * null. `"none"` is a decision, and a string because Expo's config serializer
 * turns a null in `extra` into `{}`; a build that carries no `storePage`, or
 * anything but `"none"` or one of the two store links, fails at launch. Pure.
 */
/**
 * The https host of the deployment's group links (app.config.js extra.linkHost,
 * the config overlay's app-identity.json `link_host`), or null when it has none:
 * then the app makes no https group link and opens only its own scheme's. Pure.
 */
export function parseLinkHost(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (
    typeof value === "string" &&
    /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(value)
  ) {
    return value;
  }
  throw new Error(
    `[env] the build's linkHost (app.config.js extra.linkHost, app-identity.json link_host) ` +
      `must be a host name or null, got ${JSON.stringify(value)}.`,
  );
}

export function parseStorePage(value: unknown): string | null {
  if (value === "none") return null;
  if (
    typeof value === "string" &&
    (/^itms-apps:\/\/apps\.apple\.com\/app\/id[0-9]+$/.test(value) ||
      /^market:\/\/details\?id=[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/.test(value))
  ) {
    return value;
  }
  throw new Error(
    `[env] the build's storePage (app.config.js extra.storePage, scripts/store-page.cjs) ` +
      `must be an App Store or Google Play link, or "none", got ${JSON.stringify(value)}.`,
  );
}

/**
 * The variant talks to its own network alone (the deployment's networks.json
 * `variants`, `VARIANT_NETWORK`): per-device values (the device key alias, the App
 * Attest key id, the trial mark, removal evidence) are keyed by the bare namespace
 * name, and the two variants' namespaces may share that name. A mismatch fails at
 * launch by name; app.config.js and env-pull refuse it before a build. Pure.
 */
export function assertVariantNetwork(variant: AppVariant, network: OramaNetwork): void {
  const problem = variantNetworkProblem(variant, network);
  if (problem) fail("EXPO_PUBLIC_GATEWAY_BASE_URL", `is wrong for this build: ${problem}`);
}

/**
 * The bundle's variant against the native shell's. `bundle` is the build constant the bundler
 * inlined (`EXPO_PUBLIC_APP_VARIANT`, set by metro.config.js from APP_VARIANT): it decided which
 * developer tools the bundle holds. `native` is the shell's `extra.appVariant` (app.config.js). A
 * shell made for the other variant around this bundle fails at launch, by name. Pure.
 */
export function assertNativeVariant(bundle: AppVariant, native: unknown): void {
  const shell = parseAppVariant(native);
  if (shell !== bundle) {
    throw new Error(
      `[env] this bundle was built for the ${bundle} app and runs in a ${shell} app ` +
        `(app.config.js extra.appVariant): rebuild the native project for APP_VARIANT=${bundle}.`,
    );
  }
}

/**
 * The bundle's variant, the build constant metro.config.js inlines from APP_VARIANT. Missing, the
 * bundle was not made by this project's Metro config (or a test did not set it): said as that,
 * not as a bad value. Pure.
 */
export function parseBundleAppVariant(value: unknown): AppVariant {
  if (value === undefined) {
    throw new Error(
      "[env] EXPO_PUBLIC_APP_VARIANT is missing: metro.config.js sets it from APP_VARIANT for " +
        "every bundle, so this bundle was made without it (a test sets it in tests/env.ts).",
    );
  }
  return parseAppVariant(value);
}

// MUTATION: the variant read from the native config alone — a bundle built for the other
// variant runs with its developer tools under the wrong app.
const APP_VARIANT = parseBundleAppVariant(process.env.EXPO_PUBLIC_APP_VARIANT);
assertNativeVariant(APP_VARIANT, Constants.expoConfig?.extra?.appVariant);
const CHANNEL = parseChannel(Constants.expoConfig?.extra?.anchatChannel);
const STORE_PAGE = parseStorePage(Constants.expoConfig?.extra?.storePage);
const LINK_HOST = parseLinkHost(Constants.expoConfig?.extra?.linkHost);

const RUNTIME = parseRuntimeEnv({
  EXPO_PUBLIC_GATEWAY_BASE_URL: process.env.EXPO_PUBLIC_GATEWAY_BASE_URL,
  EXPO_PUBLIC_NAMESPACE: process.env.EXPO_PUBLIC_NAMESPACE,
  EXPO_PUBLIC_NTFY_BASE_URL: process.env.EXPO_PUBLIC_NTFY_BASE_URL,
  EXPO_PUBLIC_DEV_CREDENTIAL_LIFETIME_MS: process.env.EXPO_PUBLIC_DEV_CREDENTIAL_LIFETIME_MS,
  EXPO_PUBLIC_DEV_SPK_ROTATION_PERIOD_MS: process.env.EXPO_PUBLIC_DEV_SPK_ROTATION_PERIOD_MS,
  EXPO_PUBLIC_DEV_SPK_GRACE_MS: process.env.EXPO_PUBLIC_DEV_SPK_GRACE_MS,
  EXPO_PUBLIC_DEV_SENDER_KEY_MAX_MESSAGES: process.env.EXPO_PUBLIC_DEV_SENDER_KEY_MAX_MESSAGES,
});
assertVariantNetwork(APP_VARIANT, RUNTIME.NETWORK);

export const ENV = {
  ...RUNTIME,
  // Product links, not deployment configuration: the same in every build.
  // Neutral company homepage, surfaced from Settings → About. NOT a purchase CTA
  // (no price/subscribe framing) — compliant on every storefront. Users who want
  // more info or to subscribe find their way from there.
  WEBSITE_URL: "https://anchat.io",
  IS_DEV: __DEV__,
  /** Which app this build is (app.config.js APP_VARIANT). */
  APP_VARIANT,
  /**
   * The development build (AnChat (Dev), on the development namespace): the only one that
   * shows the tools for testing, such as the tier switch. Not `__DEV__`, which
   * says how the JS was bundled, not which app it is.
   */
  IS_DEVELOPMENT_VARIANT: APP_VARIANT === "development",
  /** Where this build is distributed: the stores' builds or the APK (`direct`). */
  CHANNEL,
  /**
   * The store page an update of this build comes from, or null (the APK, the
   * development app): what the update-required banner opens.
   */
  STORE_PAGE,
  /** The https host of group links, or null: none made, none opened (app-identity.json `link_host`). */
  LINK_HOST,
} as const;
