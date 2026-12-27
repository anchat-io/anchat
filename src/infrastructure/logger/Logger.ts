/**
 * Logger — privacy-first structured logging for the local-first refactor.
 *
 * Three layers:
 *   1. Local debug logs (device-only): verbose, includes OWN ids; rolling buffer.
 *   2. Anonymized telemetry (external, opt-in): counts + percentiles only.
 *   3. Server logs (Orama function logs): handled separately by serverless code.
 *
 * This module is the SINGLE point through which every log line passes. It
 * scrubs known sensitive field names BEFORE persisting or forwarding to any
 * external sink. Add to SENSITIVE_FIELD_NAMES below when you discover a new
 * field that must never leave the device.
 *
 * Sinks:
 *   - console.* (always; visible in dev / via debug bundle)
 *   - in-memory ring buffer (for a planned "Export Debug Bundle" — no exporter
 *     reads it today. When one ships, it reads a buffer the duress path never
 *     writes to outside a development build: see teardownLog.ts)
 *   - external sink (Sentry / metrics endpoint) — wired by setExternalSink;
 *     called only when the user opted in to telemetry
 *
 * Tests: src/__tests__/unit/infrastructure/logger/Logger.test.ts
 */

import { AccountEndedError } from "@/infrastructure/account/accountEnded";
import { isInterruption } from "@/infrastructure/sync/suspension";

import { callTag, isCallIdFieldName } from "./callTag";

type LogLevel = "debug" | "info" | "warn" | "error";

interface LogEntry {
  level: LogLevel;
  msg: string;
  fields?: Record<string, unknown>;
  err?: SerializedError;
  ts: string;
}

interface SerializedError {
  name: string;
  message: string;
  stack?: string;
  /** Present when the thrown Error subclass carries them (e.g. the SDK's SDKError). */
  code?: string;
  httpStatus?: number;
  details?: unknown;
}

type ExternalSink = (entry: LogEntry) => void;

/**
 * Field names whose values are SCRUBBED before logging.
 *
 * Match is case-insensitive on the field name. The value is replaced with the
 * literal string "[REDACTED]" so log readers can see the field existed without
 * leaking content.
 *
 * Add to this set when you introduce a new sensitive field. Code review must
 * flag any new field name that could carry secrets / PII / E2EE plaintext.
 */
const SENSITIVE_FIELD_NAMES: ReadonlySet<string> = new Set(
  [
    // Message content (encrypted or otherwise)
    "encryptedContent",
    "encrypted_content",
    "plaintext",
    "decrypted_content",
    "decryptedContent",
    "content",
    "text",
    "body",

    // Encryption key material
    "encryptionKey",
    "encryption_key",
    "privateKey",
    "private_key",
    "identityPrivateKey",
    "identity_private_key",
    "wrappedKey",
    "wrapped_key",
    "groupKey",
    "group_key",
    "keyShare",
    "key_share",
    "encryptedShare",
    "encrypted_share",

    // Wallet secrets
    "mnemonic",
    "seed",
    "walletSeed",
    "wallet_seed",
    "secret",

    // Auth / push tokens
    "jwt",
    "authorization",
    "token",
    "pushToken",
    "push_token",
    "expoPushToken",
    "expo_push_token",
    "apnsKey",
    "apns_key",
    "fcmToken",
    "fcm_token",

    // Stealth / privacy
    "stealthCode",
    "invite_code",
    "inviteCode",
    "pairCode",
    "pair_code",

    // A person's profile. The server holds none of
    // it in the clear any more, and a log is a copy of the same fact: a name, a
    // bio or an avatar key in a log line defeats the encryption of the profile.
    // The prefix and suffix rules in `isSensitiveFieldName` catch the variants
    // (`requester_username`, `avatarUrl`, `sender_display_name`, ...); these are
    // the names that need spelling out. The profile's BOOKKEEPING — `profile_state`,
    // `profile_version`, `profile_epoch`, `profile_tier` — is deliberately NOT
    // here: it names a state, not a person, and a log that cannot say "profile-
    // key-stale" cannot be diagnosed (two facts, two representations).
    "username",
    "display_name",
    "displayName",
    "bio",
    // The username the handle check (verifyHandle) confirmed: a username by another name.
    "handle_verified_for",
    "handleVerifiedFor",
    "profile_picture_url",
    "profilePictureUrl",
    "profile_key",
    "profileKey",
    "profile_keys",
    "profile_root",
    "profile_blob",
    "full_blob",
    "card_blob",
    "fullBlob",
    "cardBlob",

    // Generic catch-alls
    "password",
    "credentials",
    // SINGULAR too. The WebRTC RTCConfiguration field is literally `credential`
    // — a live TURN secret valid for its full ttl — and the plural entry above
    // does not match it. Nothing routes that object through the logger today,
    // which is the only reason it never leaked; the scrub list is what makes
    // that true by construction rather than by nobody having tried.
    "credential",
    "turnCredential",
    "turn_credential",
  ].map(s => s.toLowerCase()),
);

/**
 * Whether a field name carries a person's profile content or an avatar key.
 *
 * The exact names above are the set; these rules widen it to the variants a
 * caller invents (`requester_username`, `avatarUrl`, `sender_display_name`,
 * `peerBio`). Everything starting `avatar` is content or a key to it.
 */
export function isSensitiveFieldName(key: string): boolean {
  const k = key.toLowerCase();
  if (SENSITIVE_FIELD_NAMES.has(k)) return true;
  return (
    k.startsWith("avatar") ||
    k.endsWith("username") ||
    k.endsWith("display_name") ||
    k.endsWith("displayname") ||
    k.endsWith("_bio")
  );
}

const REDACTED = "[REDACTED]";
const DEFAULT_BUFFER_SIZE = 5000; // ~10MB at typical entry size

/**
 * Public Logger interface. Use the singleton `logger` for app code; create
 * fresh instances in tests for isolation.
 */
export class Logger {
  private buffer: LogEntry[] = [];
  private bufferLimit: number;
  private externalSink: ExternalSink | null = null;
  private telemetryEnabled = false;

  constructor(opts: { bufferLimit?: number } = {}) {
    this.bufferLimit = opts.bufferLimit ?? DEFAULT_BUFFER_SIZE;
  }

  // ---------------------------------------------------------------------------
  // Public log API
  // ---------------------------------------------------------------------------

  debug(msg: string, fields?: Record<string, unknown>): void {
    this.write("debug", msg, fields);
  }

  info(msg: string, fields?: Record<string, unknown>): void {
    this.write("info", msg, fields);
  }

  warn(msg: string, fields?: Record<string, unknown>): void {
    this.write("warn", msg, fields);
  }

  error(msg: string, err?: unknown, fields?: Record<string, unknown>): void {
    // A request refused because its account has ENDED on this device (a vanish) is the stack
    // being torn down, not a failure: said at INFO by the error's TYPE, never by its text
    // (a burst of ERROR lines after every vanish).
    // MUTATION: logged as an error — the vanish's last second reads as a dozen failures.
    if (err instanceof AccountEndedError) {
      this.write("info", msg, { ...fields, account_ended: err.reason, op: err.op });
      return;
    }
    // A call the app's suspension cut off (`suspension.ts`): the device's time ran out, not
    // the server's, and the step's next pass sends it again. Said at INFO, only for an error
    // `isInterruption` recognises; a real timeout keeps its ERROR.
    // MUTATION: logged as an error — every return from the background draws a red box.
    if (isInterruption(err)) {
      this.write("info", msg, { ...fields, interrupted: true, error: (err as Error).message });
      return;
    }
    this.write("error", msg, fields, err);
  }

  // ---------------------------------------------------------------------------
  // Sink configuration
  // ---------------------------------------------------------------------------

  /**
   * Wire an external sink (Sentry, metrics endpoint). Sink is called ONLY
   * if telemetryEnabled === true.
   */
  setExternalSink(sink: ExternalSink | null): void {
    this.externalSink = sink;
  }

  setTelemetryEnabled(enabled: boolean): void {
    this.telemetryEnabled = enabled;
  }

  isTelemetryEnabled(): boolean {
    return this.telemetryEnabled;
  }

  // ---------------------------------------------------------------------------
  // Buffer access (for "Export Debug Bundle")
  // ---------------------------------------------------------------------------

  /** Snapshot of the in-memory ring buffer. Safe to call any time. */
  snapshot(): ReadonlyArray<LogEntry> {
    return [...this.buffer];
  }

  /** Test helper / Settings → Help "clear local logs". */
  clear(): void {
    this.buffer = [];
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  private write(
    level: LogLevel,
    msg: string,
    fields?: Record<string, unknown>,
    err?: unknown,
  ): void {
    const entry: LogEntry = {
      level,
      msg,
      ts: new Date().toISOString(),
      fields: fields ? scrubFields(fields) : undefined,
      err: err ? serializeError(err) : undefined,
    };

    // Sink 1: in-memory ring buffer
    this.buffer.push(entry);
    if (this.buffer.length > this.bufferLimit) {
      this.buffer.splice(0, this.buffer.length - this.bufferLimit);
    }

    // Sink 2: console — DEV ONLY. A shipped release build must never write any
    // log line to device logs (Console.app / logcat), where it could be read by
    // anyone inspecting the device. Belt-and-suspenders alongside the babel
    // transform-remove-console strip (which only removes direct console.* call
    // sites, not this bound-reference sink). The in-memory buffer + opt-in
    // external sink remain available in release for support/telemetry.
    if (__DEV__) {
      consoleSinkFor(level)(formatForConsole(entry));
    }

    // Sink 3: external (only if user opted in)
    if (this.telemetryEnabled && this.externalSink) {
      try {
        this.externalSink(entry);
      } catch {
        // Sinks must not throw upstream; swallow
      }
    }
  }
}

// -----------------------------------------------------------------------------
// Pure helpers (exported for tests)
// -----------------------------------------------------------------------------

/**
 * Recursively scrub known sensitive fields from a plain object.
 *
 * Rules:
 *   - Field name match is case-insensitive
 *   - Values for matched names → "[REDACTED]"
 *   - Values of a field named for a call (`isCallIdFieldName`) → this phone's tag of the id
 *     (`callTag`): a call id never reaches a sink, in release too
 *   - Nested objects scrubbed recursively
 *   - Arrays of primitives left untouched
 *   - Arrays of objects scrubbed element-wise
 *   - Non-plain-object values pass through (numbers, strings, etc.)
 *
 * Performance: this runs on every log line. Keep it cheap.
 */
export function scrubFields(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (isSensitiveFieldName(key)) {
      out[key] = REDACTED;
      continue;
    }
    if (isCallIdFieldName(key)) {
      out[key] = taggedValue(value);
      continue;
    }
    if (value && typeof value === "object" && !Array.isArray(value)) {
      out[key] = scrubFields(value as Record<string, unknown>);
      continue;
    }
    if (Array.isArray(value)) {
      out[key] = value.map(v =>
        v && typeof v === "object" && !Array.isArray(v)
          ? scrubFields(v as Record<string, unknown>)
          : v,
      );
      continue;
    }
    out[key] = value;
  }
  return out;
}

/**
 * A call-named field's value as it is logged: a non-empty string becomes its tag; an absent id
 * (`null`, `undefined`, `""`) stays absent; an array is tagged element by element; anything else
 * is redacted, for a value that is not an id string cannot be tagged and must not pass.
 */
function taggedValue(value: unknown): unknown {
  if (value === null || value === undefined || value === "") return value;
  if (typeof value === "string") return callTag(value);
  if (Array.isArray(value)) return value.map(taggedValue);
  return REDACTED;
}

/**
 * A message that carries no information, produced when something was handed an
 * OBJECT where a string was expected. `new Error(someObject)` stringifies its
 * argument, so the object's contents are gone by the time we see `.message`.
 */
const OPAQUE_MESSAGE = "[object Object]";

/**
 * Recover a readable message for an error whose own `message` is opaque.
 *
 * The SDK's `SDKError.fromResponse` does `message || body?.error || 'HTTP ' + status`
 * and passes the result to `super()`. Our gateway answers with the canonical
 * envelope, where `error` is an OBJECT (`{code, message, retryable}`) — so the
 * message becomes `[object Object]` and every log of it reads
 * `[SDKError: [object Object]]`. That exact string has been in the device logs
 * for weeks with nobody able to say what failed.
 *
 * The information is not lost, only misplaced: SDKError keeps the whole response
 * body in `details`, so the real code and message are still there. Dig them out
 * rather than reporting a string that says nothing.
 */
function readableMessage(message: string, details: unknown): string {
  if (message && message !== OPAQUE_MESSAGE) return message;
  const d = details as { error?: unknown; message?: unknown } | null | undefined;
  const inner = d?.error;
  if (typeof inner === "string" && inner) return inner;
  const innerObj = inner as { message?: unknown; code?: unknown } | undefined;
  if (typeof innerObj?.message === "string" && innerObj.message) {
    return typeof innerObj.code === "string"
      ? `${innerObj.code}: ${innerObj.message}`
      : innerObj.message;
  }
  if (typeof d?.message === "string" && d.message) return d.message;
  // Still nothing structured — the serialized body beats "[object Object]".
  const dumped = details === undefined ? "" : safeStringify(details);
  return dumped && dumped !== "{}" ? dumped : message || "unknown error";
}

/** Convert any thrown value to a stable structured shape for logs. */
export function serializeError(err: unknown): SerializedError {
  if (err instanceof Error) {
    // Diagnostic fields an Error SUBCLASS may add. Dropping them is what made
    // SDK failures unreadable: `name/message/stack` alone keeps the opaque
    // message and discards the status and body that explain it.
    const extra = err as Error & {
      code?: unknown;
      httpStatus?: unknown;
      details?: unknown;
    };
    // `details` is a raw server body and this field is NOT scrubbed by the
    // caller (only `fields` is), so scrub it here before it reaches a sink.
    const details =
      extra.details && typeof extra.details === "object" && !Array.isArray(extra.details)
        ? scrubFields(extra.details as Record<string, unknown>)
        : extra.details;
    return {
      name: err.name,
      message: readableMessage(err.message, details),
      stack: err.stack,
      code: typeof extra.code === "string" ? extra.code : undefined,
      httpStatus: typeof extra.httpStatus === "number" ? extra.httpStatus : undefined,
      details,
    };
  }
  return {
    name: "NonError",
    message: typeof err === "string" ? err : safeStringify(err),
  };
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function consoleSinkFor(level: LogLevel): (msg: string) => void {
  // eslint-disable-next-line no-console
  switch (level) {
    case "debug":
      // eslint-disable-next-line no-console
      return console.debug?.bind(console) ?? console.log.bind(console);
    case "info":
      // eslint-disable-next-line no-console
      return console.log.bind(console);
    case "warn":
      // eslint-disable-next-line no-console
      return console.warn.bind(console);
    case "error":
      // eslint-disable-next-line no-console
      return console.error.bind(console);
  }
}

function formatForConsole(entry: LogEntry): string {
  const parts: string[] = [`[${entry.level.toUpperCase()}]`, entry.msg];
  if (entry.fields && Object.keys(entry.fields).length > 0) {
    parts.push(safeStringify(entry.fields));
  }
  if (entry.err) {
    parts.push(`err=${entry.err.name}: ${entry.err.message}`);
  }
  return parts.join(" ");
}

/** Module-level singleton for app code. */
export const logger = new Logger();
