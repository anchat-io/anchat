/**
 * Which developer tools a bundle may contain: those of the development app, in its bundle alone.
 *
 * The build's variant (`APP_VARIANT`, read by app.config.js with no default) decides, for Metro,
 * the same two things the channel decides for payment code (`scripts/metro-channels.cjs`):
 *
 * 1. `@variant/dev-tools`, the one name the app imports its developer tools by
 *    (`src/variants/devTools.ts`), resolves to `src/variants/<variant>/devTools.ts(x)`: the real
 *    tools in the development app, nothing (`null`s and a sentinel) in the production app.
 * 2. The other variant's directory is on the block list, and so are the developer routes
 *    (`src/app/dev-tools/`) in the production app. A blocked file is left out of Metro's file map,
 *    which is what the router's `require.context` matches, so the routes do not exist there; and
 *    a stray import of a blocked file fails the bundle with "unable to resolve module" instead of
 *    quietly adding the code.
 *
 * A runtime check (`ENV.IS_DEVELOPMENT_VARIANT`) removes no code: Metro does not fold a constant
 * read through another module. Only resolution does.
 *
 * Pure, so `tests/specs/variant-seam.test.ts` holds it without running Metro.
 * `scripts/channel-check.mjs` (with `scripts/variant-scan.cjs`) proves the result on the bundle.
 */
const path = require("path");

const VARIANTS = ["development", "production"];

/** The name the developer tools are imported by; Metro maps it per variant. */
const VARIANT_MODULE = "@variant/dev-tools";

/** The file each variant's directory holds for it. */
const VARIANT_MODULE_FILES = {
  development: "devTools.tsx",
  production: "devTools.ts",
};

/**
 * Every name Metro maps per variant, and the file each variant's directory holds for it: the
 * developer tools (screens), and the infrastructure hooks the composition root wires
 * (`@variant/dev-infra`, src/variants/devInfra.ts).
 */
const VARIANT_MODULES = {
  [VARIANT_MODULE]: VARIANT_MODULE_FILES,
  "@variant/dev-infra": { development: "devInfra.ts", production: "devInfra.ts" },
};

function parseBundleVariant(value) {
  if (VARIANTS.includes(value)) return value;
  throw new Error(
    `metro.config.js: APP_VARIANT must be one of: ${VARIANTS.join(", ")} ` +
      `(got ${JSON.stringify(value)}). The variant decides which developer tools the bundle holds.`,
  );
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The directories (relative to the project) a variant's bundle must never reach. */
function blockedDirs(variant) {
  return parseBundleVariant(variant) === "production"
    ? [path.join("src", "variants", "development"), path.join("src", "app", "dev-tools")]
    : [path.join("src", "variants", "production")];
}

/** The block-list entries for `variant`, one per directory it must not reach. */
function variantBlockList(projectRoot, variant) {
  return blockedDirs(variant).map(
    dir => new RegExp(`^${escapeRegExp(path.resolve(projectRoot, dir))}(/.*)?$`),
  );
}

/** The file `name` (`@variant/dev-tools` when not named) stands for in `variant`'s bundle. */
function variantModulePath(projectRoot, variant, name = VARIANT_MODULE) {
  const v = parseBundleVariant(variant);
  const files = VARIANT_MODULES[name];
  if (!files) throw new Error(`metro-variants: ${JSON.stringify(name)} is not a variant module`);
  return path.resolve(projectRoot, "src", "variants", v, files[v]);
}

/** A `resolveRequest` that maps every variant module name and hands every other name on. */
function variantResolveRequest(projectRoot, variant, upstream) {
  const files = Object.fromEntries(
    Object.keys(VARIANT_MODULES).map(name => [name, variantModulePath(projectRoot, variant, name)]),
  );
  return (context, moduleName, platform) => {
    // MUTATION: one name left unmapped — its import fails, or reaches the other variant.
    if (Object.hasOwn(files, moduleName)) {
      return { type: "sourceFile", filePath: files[moduleName] };
    }
    if (upstream) return upstream(context, moduleName, platform);
    return context.resolveRequest(context, moduleName, platform);
  };
}

module.exports = {
  VARIANTS,
  VARIANT_MODULE,
  VARIANT_MODULE_FILES,
  VARIANT_MODULES,
  parseBundleVariant,
  blockedDirs,
  variantBlockList,
  variantModulePath,
  variantResolveRequest,
};
