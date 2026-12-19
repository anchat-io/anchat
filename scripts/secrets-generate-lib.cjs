/**
 * secrets-generate-lib — the text of a new namespace's secrets file
 * (scripts/secrets-generate.mjs, docs/run-your-own.md): every secret the
 * functions read, in the order of secrets-catalog.cjs,
 *
 *   - the generated ones drawn from `randomBytes` (32 bytes, 64 lowercase hex);
 *   - the namespace's two left empty, to fill from the operator's namespace
 *     (secrets-sync refuses until they are);
 *   - NFT_TIER_COLLECTIONS = [] (no NFT grants a tier);
 *   - every optional one empty, which secrets-sync reads as "not configured".
 *
 * Each with a comment saying what it is for. Pure apart from the `randomBytes`
 * it is handed, so tests/specs/secrets-generate.test.ts checks it with a
 * known source. The file is read by secret-source-lib `parseDotenv` and by
 * `node --env-file` (the pin scripts).
 */

const catalog = require("./secrets-catalog.cjs");

/** The secrets that must be backed up because losing them breaks data. */
function permanentNames() {
  return Object.entries(catalog.GENERATED)
    .filter(([, g]) => g.permanent)
    .map(([name]) => name);
}

/** Every name the file holds, in its order. */
function fileNames() {
  return [
    ...Object.keys(catalog.GENERATED),
    ...Object.keys(catalog.FROM_NAMESPACE),
    ...Object.keys(catalog.LISTS),
    ...Object.keys(catalog.OPTIONAL),
  ];
}

/** The file's text. `randomBytes(n)` → a Buffer of n random bytes. */
function renderSecretsFile(randomBytes) {
  const out = [
    "# AnChat function secrets for ONE namespace (pnpm secrets:generate).",
    "# Keep this file outside the repository, in your vault, and back it up.",
    "# pnpm secrets:sync --network <network> --namespace <namespace> --from-file <this file>",
    "",
    "# --- Generated: random, 32 bytes as 64 lowercase hex characters each.",
    `# PERMANENT for a namespace: ${permanentNames().join(", ")}. Losing or changing`,
    "# one breaks the data already stored under it; there is no rotation.",
    "# The others are pinned in the config overlay's keys/ (their pin script): a new value means pinning again.",
  ];
  for (const [name, g] of Object.entries(catalog.GENERATED)) {
    const bytes = randomBytes(catalog.GENERATED_BYTES);
    if (!Buffer.isBuffer(bytes) || bytes.length !== catalog.GENERATED_BYTES) {
      throw new Error(`randomBytes gave no ${catalog.GENERATED_BYTES} bytes for ${name}`);
    }
    const value = bytes.toString("hex");
    if (!catalog.GENERATED_FORM.test(value)) throw new Error(`${name} is not 64 lowercase hex`);
    out.push(
      `# ${g.use}${g.permanent ? " (PERMANENT)" : ""}${g.pin ? `; pin: ${g.pin}` : ""}`,
      `${name}=${value}`,
    );
  }
  out.push(
    "",
    "# --- From your Orama namespace (required: secrets:sync refuses it empty). It says",
    "# which namespace this file is for, and is never set as a function secret.",
  );
  for (const [name, what] of Object.entries(catalog.FROM_NAMESPACE)) {
    out.push(`# ${what}`, `${name}=`);
  }
  out.push("", "# --- A list.");
  for (const [name, l] of Object.entries(catalog.LISTS)) {
    out.push(`# ${l.use}`, `${name}=${l.value}`);
  }
  out.push(
    "",
    "# --- Optional third-party credentials. Empty = not configured: secrets:sync",
    "# sets nothing for it and the feature is off. Quote a multi-line value (a PEM",
    '# key, a JSON key file) in double quotes: "…".',
  );
  for (const [name, o] of Object.entries(catalog.OPTIONAL)) {
    const needs = o.requires ? ` Set it only with ${o.requires.join(", ")}.` : "";
    out.push(`# ${o.feature}. Without it: ${o.without}.${needs}`, `${name}=`);
  }
  out.push("");
  return out.join("\n");
}

module.exports = { permanentNames, fileNames, renderSecretsFile };
