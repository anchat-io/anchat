/**
 * namespace-keys-lib — the judgement behind the deploy guard's namespace-key
 * check.
 *
 * Orama 0.3 keys expire, after at most 365 days, and one that lapses stops
 * something without a word: the storage key the functions unpin with (storage
 * is never reclaimed again), the admin key every deploy runs under. Login and
 * messaging never depend on a key, so nothing else reminds us. The guard reads the namespace's
 * keys and holds them to the config overlay's `namespace-keys.json`
 * (scripts/deployment-config.cjs), the keys the deployment owns.
 *
 * The guard gathers, this decides, so the decision is tested without a
 * namespace (tests/specs/namespace-keys.test.ts). `readKeyManifest` is the one
 * reader of the filesystem here; everything else is pure, `now` included.
 *
 * Absent is never read as fine: an answer in another shape, a key with no
 * parseable expiry, or a namespace the manifest does not name is an error (the
 * guard exits 2, it could not judge), never an empty list of findings.
 */

const deployment = require("./deployment-config.cjs");
const { shapeOf } = require("./shape.cjs");
const { isNamespaceId } = require("./orama-network.cjs");

/** An active key with fewer days than this left is a finding. */
const KEY_WARN_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;

/** What a key's value looks like; the manifest names where a value lives, and
 *  must never hold one (Orama issues `orama_sk_…` admin and `orama_rk_…`
 *  runtime keys). */
const KEY_VALUE = /orama_[a-z]{2}_[0-9A-Za-z]/;

/**
 * The manifest of the keys we own: `<network>/<namespace>` → entries (the same
 * namespace name is on more than one network, each with its own keys). An entry is the label
 * the key was minted with and what it is for and where its value lives. A key
 * minted without a label (a namespace's first key) is named by its id instead,
 * since a label is how a key is told apart after a rotation changes its id.
 *
 * `{ "<network>/<namespace>": [ { "label": "unpin-fn", "purpose": "…", "value": "…" },
 *                             { "label": "", "id": 1, "purpose": "…", "value": "…" } ] }`
 */
function readKeyManifest(env = process.env) {
  const manifest = deployment.readConfigJson("namespaceKeys", env);
  if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error("namespace-keys.json is not an object of namespace → entries");
  }
  for (const [namespace, entries] of Object.entries(manifest)) {
    if (!isNamespaceId(namespace)) {
      throw new Error(
        `namespace-keys.json: ${JSON.stringify(namespace)} is not <network>/<namespace>`,
      );
    }
    if (!Array.isArray(entries)) {
      throw new Error(`namespace-keys.json: ${namespace} is not a list of entries`);
    }
    const labels = new Set();
    const ids = new Set();
    for (const e of entries) {
      const at = `namespace-keys.json: ${namespace}`;
      if (e === null || typeof e !== "object") throw new Error(`${at} holds a non-object entry`);
      if (typeof e.label !== "string") throw new Error(`${at}: an entry has no label (use "")`);
      for (const field of ["purpose", "value"]) {
        if (typeof e[field] !== "string" || e[field].trim() === "") {
          throw new Error(`${at} ${e.label || `#${e.id}`}: no ${field}`);
        }
      }
      if (KEY_VALUE.test(e.value) || KEY_VALUE.test(e.purpose)) {
        throw new Error(
          `${at} ${e.label || `#${e.id}`}: holds what looks like a key — the manifest names where a value lives, never the value`,
        );
      }
      if (e.label === "") {
        if (!Number.isInteger(e.id) || e.id <= 0) {
          throw new Error(`${at}: an entry with no label needs the key's id`);
        }
        if (ids.has(e.id)) throw new Error(`${at}: key #${e.id} is listed twice`);
        ids.add(e.id);
      } else {
        if (e.id !== undefined)
          throw new Error(
            `${at} ${e.label}: a labelled entry is matched by its label, drop the id`,
          );
        if (labels.has(e.label)) throw new Error(`${at}: ${e.label} is listed twice`);
        labels.add(e.label);
      }
    }
  }
  return manifest;
}

/** The entries for `namespace` (`<network>/<namespace>`); a namespace the manifest does not name is not judged. */
function manifestFor(manifest, namespace) {
  const entries = manifest[namespace];
  if (!entries) {
    throw new Error(
      `namespace-keys.json (the config overlay) names no entries for ${namespace} — list the keys we own there before the guard can judge its keys`,
    );
  }
  return entries;
}

/**
 * A key's `expires_at` as milliseconds, NaN when it is not a time with a known
 * zone. The gateway stores it as UTC in SQLite's own layout, "2006-01-02
 * 15:04:05" with no zone (scoped_keys.go sqliteTime, `.UTC().Format`), and
 * rqlite may hand a TIMESTAMP column back as RFC 3339 (cells.go
 * timestampLayouts). Date.parse reads a zone-less string as LOCAL time, so the
 * first form is read as UTC explicitly, the second with its zone, and any other
 * zone-less string is refused rather than guessed.
 */
function expiryMs(value) {
  if (typeof value !== "string") return NaN;
  const stored = /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)$/.exec(value);
  if (stored) return Date.parse(`${stored[1]}T${stored[2]}Z`);
  if (/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/.test(value)) {
    return Date.parse(value.replace(" ", "T"));
  }
  return NaN;
}

/**
 * The gateway's answer to GET /v1/namespace/keys (core pkg/gateway
 * keys_routes.go listNamespaceKeys; KeyInfo in auth/scoped_keys.go) →
 * [{ id, label, permissions, expiresMs, revoked, rotatedFrom }]. A key's
 * `permissions` are `<domain>:<action>:<resource>` strings (Orama chg-410
 * replaced the old scope words and their string field). The namespace the
 * gateway names must be the one asked for: an answer about another namespace
 * is not evidence about this one.
 */
function parseKeys(answer, namespace) {
  if (answer?.namespace !== namespace) {
    throw new Error(
      `the key list is for ${answer?.namespace === undefined ? "no namespace" : "another namespace"}, not ${namespace}`,
    );
  }
  // Go marshals a nil slice as null; the key the guard itself runs under is in
  // the list, so a list with none is an answer that cannot be judged.
  if (!Array.isArray(answer.keys) || answer.keys.length === 0) {
    throw new Error("the key list names no keys (the admin key this runs under is one)");
  }
  return answer.keys.map(k => {
    const permissions = k?.permissions;
    if (
      !Number.isInteger(k?.id) ||
      !Array.isArray(permissions) ||
      permissions.length === 0 ||
      !permissions.every(p => typeof p === "string" && p !== "")
    ) {
      throw new Error(
        `a key in the list has no id or permissions (${shapeOf(k)}, id ${shapeOf(k?.id)}, permissions ${shapeOf(permissions)})`,
      );
    }
    const expiresMs = expiryMs(k.expires_at);
    if (Number.isNaN(expiresMs)) {
      throw new Error(`key #${k.id} names no readable expiry (${shapeOf(k.expires_at)})`);
    }
    return {
      id: k.id,
      label: typeof k.name === "string" ? k.name : "",
      permissions: [...permissions],
      expiresMs,
      revoked: typeof k.revoked_at === "string" && k.revoked_at !== "",
      rotatedFrom: Number.isInteger(k.rotated_from) && k.rotated_from > 0 ? k.rotated_from : null,
    };
  });
}

const isListed = (entry, key) =>
  entry.label !== "" ? entry.label === key.label : entry.id === key.id;
const nameOf = key => `key #${key.id} ${key.label === "" ? "(no label)" : key.label}`;
const dateOf = key => new Date(key.expiresMs).toISOString().slice(0, 10);

/**
 * The findings for a namespace's keys. Revoked and expired keys are ignored:
 * they open nothing and stop nothing any more.
 *
 *   - an active key with fewer than KEY_WARN_DAYS left;
 *   - an active key the manifest does not list (a login key never revoked, or
 *     one someone else minted);
 *   - a manifest entry no active key answers to.
 *
 * A key being rotated (its successor is active, `rotated_from`) is still named
 * when it nears its expiry, with the successor: the overlap exists so the new
 * value is installed before then, and a guard that went quiet for it would be
 * the lapse nobody sees.
 */
function judgeKeys({ keys, entries, now, warnDays = KEY_WARN_DAYS }) {
  const findings = [];
  const active = keys.filter(k => !k.revoked && k.expiresMs > now);
  for (const key of active) {
    const entry = entries.find(e => isListed(e, key));
    if (!entry) {
      findings.push(
        `${nameOf(key)}: active (${key.permissions.join(", ")}, expires ${dateOf(key)}) and not in namespace-keys.json — ` +
          `a login key never revoked, or a key someone else minted`,
      );
    }
    if (key.expiresMs - now < warnDays * DAY_MS) {
      const daysLeft = Math.floor((key.expiresMs - now) / DAY_MS);
      const successor = active.find(k => k.rotatedFrom === key.id);
      findings.push(
        `${nameOf(key)}: expires ${dateOf(key)}, ${daysLeft} day(s) left (${key.permissions.join(", ")}) — ` +
          (entry
            ? `${entry.purpose}; its value lives in ${entry.value}`
            : "purpose unknown (not in the manifest)") +
          (successor
            ? `; rotated to #${successor.id}, put its value in place before then`
            : `; rotate it: orama namespace keys rotate --id ${key.id} --overlap-days 7`),
      );
    }
  }
  for (const entry of entries) {
    if (!active.some(k => isListed(entry, k))) {
      findings.push(
        `${entry.label === "" ? `key #${entry.id}` : entry.label}: namespace-keys.json lists it, ` +
          `no active key answers to it (revoked, expired, or never minted) — ${entry.purpose}`,
      );
    }
  }
  return findings.sort();
}

module.exports = { KEY_WARN_DAYS, readKeyManifest, manifestFor, parseKeys, judgeKeys };
