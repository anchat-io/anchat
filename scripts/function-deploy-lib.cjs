/**
 * function-deploy-lib — what scripts/deploy-run.cjs sends for a function, decided
 * without the world (tests/specs/function-deploy-lib.test.ts).
 *
 * The run builds with TinyGo and deploys over HTTP with one session instead of
 * the CLI (whose every process traded the admin key, a handful a minute), so
 * what the CLI decided is decided here, the same way:
 *
 *   - function.yaml, read STRICTLY: the subset this repo writes, nothing else.
 *     The CLI's yaml.v3 reader would take any key; a reader of ours that dropped
 *     one it did not know would deploy the function without that setting, so a
 *     key or a shape outside the subset is an error naming the file and the key;
 *   - the TinyGo arguments: `-no-debug`, because the DWARF line tables of the
 *     shared oramahost package changed EVERY function's hash on any edit there
 *     (measured: without them an unrelated oramahost change left
 *     message-create and sync-deltas byte-identical; 2.4 MB → 0.9 MB, the `name`
 *     section stays so a trap still names its function);
 *   - the form fields as the CLI writes them (helpers.go uploadWASMFunction,
 *     deployMetadata), whether the answer names the build sent, and the two
 *     waves (the functions another names in `invocable_by` first).
 */

const { shapeOf } = require("./shape.cjs");

/** Orama's defaults for what function.yaml leaves unset (helpers.go LoadConfig). */
const DEFAULT_MEMORY_MB = 64;
const DEFAULT_TIMEOUT_S = 30;
const DEFAULT_RETRY_DELAY_S = 5;
/** Orama's bounds (LoadConfig): a value outside them is refused at deploy. */
const MEMORY_MAX_MB = 256;
const TIMEOUT_MAX_S = 300;
/** A function name, as the CLI and the gateway take one (validNameRegex). */
const FUNCTION_NAME = /^[a-zA-Z][a-zA-Z0-9_-]*$/;
/** The only value Orama takes for `ws_auth` besides none (ValidateWSAuth). */
const WS_AUTH_CAPABILITY = "capability";
/** The WASM magic `\0asm` and the smallest header the CLI accepts (ValidateWASM). */
const WASM_MAGIC = Buffer.from([0x00, 0x61, 0x73, 0x6d]);
const WASM_HEADER_BYTES = 8;
const WASM_EXPORT_SECTION = 7;

const asBool = (v, key) => {
  if (v === "true" || v === "false") return v === "true";
  throw new Error(`${key} must be true or false, got: ${v}`);
};
const asInt = (min, max) => (v, key) => {
  if (!/^\d+$/.test(v) || Number(v) < min || Number(v) > max) {
    throw new Error(`${key} must be a whole number from ${min} to ${max}, got: ${v}`);
  }
  return Number(v);
};
const asNameList = (v, key) => {
  const m = /^\[\s*([^\]]*?)\s*\]$/.exec(v);
  const names = m ? (m[1] === "" ? [] : m[1].split(",").map(n => n.trim())) : null;
  if (!names || names.some(n => !FUNCTION_NAME.test(n))) {
    throw new Error(`${key} must be a one-line list like [rpc-router], got: ${v}`);
  }
  return names;
};
/** A scalar that must match `pattern` exactly. */
const asMatch = (pattern, what) => (v, key) => {
  if (!pattern.test(v)) throw new Error(`${key} must be ${what}, got: ${v}`);
  return v;
};
const UNBOUNDED = Number.MAX_SAFE_INTEGER;

/** The top-level keys this repo writes, each with the one shape it is read in.
 *  The CLI's 0 means "the default" for memory, timeout and retry delay, so 0 is
 *  read as written and the default applied after, as LoadConfig does. */
const TOP_KEYS = {
  name: asMatch(FUNCTION_NAME, "a function name"),
  public: asBool,
  internal: asBool,
  memory: asInt(0, MEMORY_MAX_MB),
  timeout: asInt(0, TIMEOUT_MAX_S),
  ws_persistent: asBool,
  ws_idle_timeout_sec: asInt(0, UNBOUNDED),
  ws_max_frame_bytes: asInt(0, UNBOUNDED),
  ws_max_inflight_per_conn: asInt(0, UNBOUNDED),
  raw_http_response: asBool,
  ws_auth: asMatch(new RegExp(`^${WS_AUTH_CAPABILITY}$`), WS_AUTH_CAPABILITY),
  invocable_by: asNameList,
  open_to_pending_devices: asBool,
  // What the function's invocation records keep and for how long: off, minimal or full, and 1 to 90
  // days (Orama validateInvocationLog, MaxInvocationLogRetentionDays).
  invocation_log: asMatch(/^(off|minimal|full)$/, "off, minimal or full"),
  invocation_log_retention_days: asInt(1, 90),
};
const RETRY_KEYS = { count: asInt(0, UNBOUNDED), delay: asInt(0, UNBOUNDED) };
/** Keys the CLI does not read (no FunctionConfig field): notes for a person,
 *  never sent. `secrets` only as the `[]` the repo writes: a list of names would
 *  read as a setting that does not exist. */
const NOTE_KEYS = new Set(["description", "runtime", "entrypoint"]);

/** `key: value` of a line, its ` # comment` dropped; null when it is not one. */
function keyValue(line) {
  const m = /^([A-Za-z_][\w-]*):(?:[ ]+(.*?))?[ ]*$/.exec(line);
  return m ? { key: m[1], value: (m[2] ?? "").replace(/(^|\s+)#.*$/, "") } : null;
}

/** The raw `key → value` of a function.yaml (retry's keys as `retry.count`). */
function rawEntries(text) {
  const seen = new Map();
  let block = null;
  for (const line of text.split("\n")) {
    if (/^\s*(#.*)?$/.test(line)) continue;
    const nested = /^ +\S/.test(line);
    const kv = keyValue(nested ? line.trimStart() : line);
    if (!kv) throw new Error(`a line outside its subset: ${line.trim()}`);
    // Only `retry` holds keys; an indented line under any other is a block of
    // settings this reader would otherwise drop.
    if (nested && block !== "retry") throw new Error(`${block ?? "the file"} holds ${kv.key}`);
    const key = nested ? `retry.${kv.key}` : kv.key;
    if (seen.has(key)) throw new Error(`${key} is set twice`);
    block = nested ? block : kv.key;
    seen.set(key, kv.value);
  }
  return seen;
}

/** One entry read in its shape; an unknown key is refused by name. */
function readEntry(key, value, config) {
  if (NOTE_KEYS.has(key)) return;
  if (key === "secrets" || key === "retry") {
    if (value === (key === "secrets" ? "[]" : "")) return;
    throw new Error(`${key} has another shape: ${value}`);
  }
  const retryKey = key.startsWith("retry.") ? key.slice("retry.".length) : null;
  const read = retryKey ? RETRY_KEYS[retryKey] : TOP_KEYS[key];
  if (!read) throw new Error(`${key} is not a setting this reader knows`);
  if (value === "") throw new Error(`${key} has no value`);
  config[key] = read(value, key);
}

/**
 * A function.yaml as the CLI would deploy it: its settings with Orama's defaults
 * applied. Throws `<file>: <why>` for anything outside the repo's subset.
 */
function readFunctionYaml(text, file) {
  try {
    const raw = {};
    for (const [key, value] of rawEntries(text)) readEntry(key, value, raw);
    if (raw.name === undefined) throw new Error("name is required");
    return {
      name: raw.name,
      public: raw.public ?? false,
      internal: raw.internal ?? false,
      memory: raw.memory || DEFAULT_MEMORY_MB,
      timeout: raw.timeout || DEFAULT_TIMEOUT_S,
      retryCount: raw["retry.count"] ?? 0,
      retryDelay: raw["retry.delay"] || DEFAULT_RETRY_DELAY_S,
      wsPersistent: raw.ws_persistent ?? false,
      wsIdleTimeoutSec: raw.ws_idle_timeout_sec ?? 0,
      wsMaxFrameBytes: raw.ws_max_frame_bytes ?? 0,
      wsMaxInflightPerConn: raw.ws_max_inflight_per_conn ?? 0,
      rawHttpResponse: raw.raw_http_response ?? false,
      wsAuth: raw.ws_auth ?? "",
      invocableBy: raw.invocable_by ?? [],
      openToPendingDevices: raw.open_to_pending_devices ?? false,
      invocationLog: raw.invocation_log ?? "",
      invocationLogRetentionDays: raw.invocation_log_retention_days ?? 0,
    };
  } catch (err) {
    throw new Error(`${file}: ${err.message}`);
  }
}

/**
 * `tinygo <args>` in the function's directory. A persistent-WS function is built
 * in reactor mode (`_initialize`, no `_start`): command-mode wasm dies at
 * instantiation in the persistent path. The CLI also does
 * it for `reactor: true`, which this reader refuses: no function uses it.
 */
function tinygoArgs(config) {
  return [
    "build",
    "-o",
    "function.wasm",
    "-target",
    "wasi",
    "-no-debug",
    ...(config.wsPersistent ? ["-buildmode=c-shared"] : []),
    ".",
  ];
}

/**
 * The deploy's `metadata`: what has no form field of its own, each key only when
 * set (deployMetadata), in Go's order (json.Marshal sorts a map's keys), or null.
 * env_vars, rate_limit and cron_expressions never appear: the reader refuses
 * `env`, `rate_limit` and `schedule`.
 */
function metadataOf(c) {
  const meta = {
    ...(c.invocationLog ? { invocation_log: c.invocationLog } : {}),
    ...(c.invocationLogRetentionDays > 0
      ? { invocation_log_retention_days: c.invocationLogRetentionDays }
      : {}),
    ...(c.invocableBy.length > 0 ? { invocable_by: c.invocableBy } : {}),
    ...(c.openToPendingDevices ? { open_to_pending_devices: true } : {}),
    ...(c.rawHttpResponse ? { raw_http_response: true } : {}),
    ...(c.wsAuth !== "" ? { ws_auth: c.wsAuth } : {}),
    ...(c.wsIdleTimeoutSec > 0 ? { ws_idle_timeout_sec: c.wsIdleTimeoutSec } : {}),
    ...(c.wsMaxFrameBytes > 0 ? { ws_max_frame_bytes: c.wsMaxFrameBytes } : {}),
    ...(c.wsMaxInflightPerConn > 0 ? { ws_max_inflight_per_conn: c.wsMaxInflightPerConn } : {}),
    ...(c.wsPersistent ? { ws_persistent: true } : {}),
  };
  const keys = Object.keys(meta).sort();
  return keys.length === 0 ? null : JSON.stringify(meta, keys);
}

/** The form fields of `POST /v1/functions`, in the CLI's order; the `wasm` file
 *  part goes after them. */
function formFields(c) {
  const metadata = metadataOf(c);
  return [
    ["name", c.name],
    ["is_public", String(c.public)],
    ["is_internal", String(c.internal)],
    ["memory_limit_mb", String(c.memory)],
    ["timeout_seconds", String(c.timeout)],
    ["retry_count", String(c.retryCount)],
    ["retry_delay_seconds", String(c.retryDelay)],
    ...(metadata === null ? [] : [["metadata", metadata]]),
  ];
}

/**
 * Why the deploy's answer does not name the build that was sent, or null. The
 * gateway answers `{ function }` with the row it recorded; a row of another name
 * or hash, or no row (it answers a bare message when it cannot read it back), is
 * not proof that this build runs.
 */
function answerProblem(answer, name, sha256) {
  const fn = answer?.function;
  if (shapeOf(fn) !== "object") return `the answer names no function (${shapeOf(fn)})`;
  if (fn.name !== name) return "the answer is about another function";
  if (fn.wasm_sha256 !== sha256) {
    return `the answer names wasm_sha256 ${typeof fn.wasm_sha256 === "string" ? fn.wasm_sha256 : shapeOf(fn.wasm_sha256)}, not the build sent (${sha256})`;
  }
  return null;
}

/** Why `bytes` is not a WASM binary, or null (the CLI's ValidateWASM). */
function wasmProblem(bytes) {
  if (bytes.length < WASM_HEADER_BYTES) return `too small to be WASM (${bytes.length} bytes)`;
  return bytes.subarray(0, WASM_MAGIC.length).equals(WASM_MAGIC) ? null : "not WASM (bad magic)";
}

/** An unsigned LEB128 at `at`: [value, next offset]. */
function leb(bytes, at) {
  let value = 0;
  let shift = 0;
  for (let i = at; i < bytes.length; i++) {
    value += (bytes[i] & 0x7f) * 2 ** shift;
    shift += 7;
    if ((bytes[i] & 0x80) === 0) return [value, i + 1];
  }
  throw new Error("a truncated LEB128 in the WASM");
}

/** The names a WASM module exports, read from its export section — not from any
 *  string in the file, which the `name` section also holds. */
function wasmExports(bytes) {
  const names = [];
  let at = WASM_HEADER_BYTES;
  while (at < bytes.length) {
    const id = bytes[at];
    const [size, body] = leb(bytes, at + 1);
    if (id === WASM_EXPORT_SECTION) {
      let [count, p] = leb(bytes, body);
      for (; count > 0; count--) {
        const [len, start] = leb(bytes, p);
        names.push(bytes.subarray(start, start + len).toString("utf8"));
        p = leb(bytes, start + len + 1)[1];
      }
    }
    at = body + size;
  }
  return names;
}

/** Why a persistent-WS build is not in reactor mode, or null. */
function reactorProblem(bytes) {
  const exports = wasmExports(bytes);
  if (exports.includes("_initialize") && !exports.includes("_start")) return null;
  const entry = exports.filter(n => n === "_start" || n === "_initialize");
  return `wasm export check failed — expected _initialize only, got: [${entry.join(" ")}]`;
}

/**
 * The deploy in two waves: first every function another of `names` names in
 * `invocable_by` (the router), then the rest — Orama refuses a handler whose
 * parent is not a deployed function yet (deploy-guard-lib deployOrder's rule).
 */
function deployWaves(names, configs) {
  const parents = new Set(names.flatMap(n => configs[n].invocableBy));
  return [names.filter(n => parents.has(n)), names.filter(n => !parents.has(n))];
}

module.exports = {
  readFunctionYaml,
  tinygoArgs,
  formFields,
  answerProblem,
  wasmProblem,
  wasmExports,
  reactorProblem,
  deployWaves,
};
