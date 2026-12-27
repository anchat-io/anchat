/**
 * anchat-notify: the notification directory.
 *
 * A push carries ids only; the device composes the banner. The composers (the
 * Android ntfy service, the iOS Notification Service Extension) run with no JS
 * and no database, so the display names they need are written here, sealed at
 * rest, and read by the composers natively. There is no `read` in JS: the names
 * never travel back. Every failure is thrown; a build without the module says so
 * at the call.
 */

interface NativeAnchatNotify {
  write(accountId: string, json: string): Promise<void>;
  erase(accountId: string): Promise<void>;
  eraseAll(): Promise<void>;
  listAccounts(): Promise<string[]>;
  takeRingOutcomes(): Promise<RingOutcome[]>;
  writePeekShare(accountId: string, publicJson: string, secretsJson: string): Promise<void>;
  advanceToldThrough(accountId: string, mailboxId: string, seq: number): Promise<void>;
  writePushTags(json: string): Promise<void>;
  feedToldThrough(accountId: string): Promise<number | null>;
  advanceFeedToldThrough(accountId: string, seq: number): Promise<void>;
  getStoredNotificationShown(): string | null;
  setNotificationShown(value: string): void;
  ringAeadSeal(keyB64: string, nonceB64: string, aadB64: string, plainB64: string): Promise<string>;
  ringAeadOpen(
    keyB64: string,
    nonceB64: string,
    aadB64: string,
    sealedB64: string,
  ): Promise<string | null>;
  logTag(id: string): string;
}

/** One ring push's outcome as the native ring handler traced it: no id, no name, no tag. */
export interface RingOutcome {
  at_s: number;
  outcome: string;
  reason?: string;
}

let nativeModule: NativeAnchatNotify | undefined;

/** The native module, loaded on first use. */
function native(): NativeAnchatNotify {
  if (!nativeModule) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { requireNativeModule } = require("expo");
    nativeModule = requireNativeModule("AnchatNotify") as NativeAnchatNotify;
  }
  return nativeModule;
}

/** Seals `json` as the account's directory, replacing the previous one. */
export function writeNotificationDirectory(accountId: string, json: string): Promise<void> {
  return native().write(accountId, json);
}

/** Deletes the account's directory and the key that sealed it. Idempotent. */
export function eraseNotificationDirectory(accountId: string): Promise<void> {
  return native().erase(accountId);
}

/** Deletes every account's directory. */
export function eraseAllNotificationDirectories(): Promise<void> {
  return native().eraseAll();
}

/** What the last ring pushes on this phone came to, oldest first; the native trace is emptied. */
export function takeRingOutcomes(): Promise<RingOutcome[]> {
  return native().takeRingOutcomes();
}

/** A real tag: "#" and 10 lower-case hex. The native side's words (`#nokey`, ...) never match. */
const LOG_TAG = /^#[0-9a-f]{10}$/;
const LOG_TAG_CACHE_LIMIT = 64;

/** The last ids asked, and their tags: a repeated log line never crosses to native. */
const logTags = new Map<string, string>();

/**
 * The tag this phone gives `id` in its logs: "#" and 10 hex (the first 5 bytes of HMAC-SHA-256
 * of the id under a key that exists only on this phone while an account is signed in), or a fixed
 * word when there is none (`#locked`, `#nokey`, `#keyfail`). The native side computes it, so
 * JavaScript and native give one call the same tag on one phone. Only real tags are kept here,
 * at most 64, the oldest out first; a native failure is thrown.
 */
export function logTagOf(id: string): string {
  const held = logTags.get(id);
  if (held !== undefined) return held;
  const tag = native().logTag(id);
  if (LOG_TAG.test(tag)) {
    logTags.set(id, tag);
    if (logTags.size > LOG_TAG_CACHE_LIMIT) {
      const eldest = logTags.keys().next().value;
      if (eldest !== undefined) logTags.delete(eldest);
    }
  }
  return tag;
}

/** The accounts that hold a directory on this device. */
export function listNotificationDirectoryAccounts(): Promise<string[]> {
  return native().listAccounts();
}

/**
 * iOS only: shares what the Notification Service Extension needs to say what a
 * `deposit` push carries: the secrets (delivery key ring, peek seed) into the
 * shared keychain group, the mailbox id and the peek URL into the App Group file.
 * Both texts are built by `PeekShareWriter`; the format is FORMAT.md, "The peek share".
 * Erased with the account's directory by `eraseNotificationDirectory`.
 */
export function writePeekShare(
  accountId: string,
  publicJson: string,
  secretsJson: string,
): Promise<void> {
  return native().writePeekShare(accountId, publicJson, secretsJson);
}

/**
 * iOS only: moves `told_through` of the account's mailbox forward to `seq` (never
 * back); a record of another mailbox is replaced. The extension writes the same fact.
 */
export function advanceToldThrough(
  accountId: string,
  mailboxId: string,
  seq: number,
): Promise<void> {
  return native().advanceToldThrough(accountId, mailboxId, seq);
}

/**
 * Android only: the newest position of the account's own feed this phone told a notification of,
 * null when none was recorded (the position task catches the feed up from
 * here). Erased with the account's directory (`eraseNotificationDirectory`).
 */
export function feedToldThrough(accountId: string): Promise<number | null> {
  return native().feedToldThrough(accountId);
}

/** Android only: moves the account's told feed position forward to `seq`, never back. */
export function advanceFeedToldThrough(accountId: string, seq: number): Promise<void> {
  return native().advanceFeedToldThrough(accountId, seq);
}

/**
 * The phone's push tag table: `{"v":1,"tags":{<t>: <accountId>}}`, sealed at
 * rest beside the directory and replaced whole. The composers (the iPhone's extension, Android's
 * wake dispatch) map a deposit wake's `t` to its account through it; a tag it does not hold is
 * `push.tag_unknown`, never "the active account". Format: FORMAT.md, "The push tag table".
 */
export function writePushTags(json: string): Promise<void> {
  return native().writePushTags(json);
}

/**
 * The ring seal's AEAD: ChaCha20-Poly1305 (RFC 8439) through the SAME native code
 * the push handlers open a ring with (`RingSeal.swift` on CryptoKit, `RingSeal.kt` on javax.crypto).
 * Standard base64 in and out; the answer is ciphertext ‖ 16-byte tag. The framing, the padding and
 * every check are `src/data/crypto/v2/ringSeal.ts`'s.
 */
export function ringAeadSeal(
  keyB64: string,
  nonceB64: string,
  aadB64: string,
  plainB64: string,
): Promise<string> {
  return native().ringAeadSeal(keyB64, nonceB64, aadB64, plainB64);
}

/** Opens what `ringAeadSeal` made; null when the tag does not verify (a wrong key, another mailbox). */
export function ringAeadOpen(
  keyB64: string,
  nonceB64: string,
  aadB64: string,
  sealedB64: string,
): Promise<string | null> {
  return native().ringAeadOpen(keyB64, nonceB64, aadB64, sealedB64);
}

/**
 * "Show in notifications": `name` (the default: who wrote and where in the
 * title, never a message's text) or `nothing` (the app's name and the type's generic line, for
 * every notification and CallKit's caller). The phone's one setting, stored natively (the App
 * Group's defaults on iPhone, SharedPreferences on Android) because the composers read it before
 * any JavaScript runs.
 */
export type NotificationShown = "name" | "nothing";

/** The setting as read: its value, and the stored value this build does not know (else null). */
export interface NotificationShownRead {
  shown: NotificationShown;
  /** A stored value that is neither `name` nor `nothing`: read as `nothing`, the reader says so. */
  unknown: string | null;
}

/**
 * What a stored value means: `name` when none was ever stored (null), the value itself when it is
 * one of the two, and `nothing` for any other, named in `unknown`. The private side: an unknown
 * value never shows a name. The ONE reading of the stored value in JavaScript; the native twins are
 * `NotificationShown.parse` (Kotlin, Swift), held alike by notification-shown.test.ts.
 */
export function parseNotificationShown(raw: string | null): NotificationShownRead {
  if (raw === null || raw === "name") return { shown: "name", unknown: null };
  if (raw === "nothing") return { shown: "nothing", unknown: null };
  return { shown: "nothing", unknown: raw };
}

/**
 * The stored setting, parsed. A value this build does not know is `nothing`, with `unknown` set:
 * the caller logs it by name (`notify.shown_unknown_value`). Storage that cannot be read throws.
 */
export function readNotificationShown(): NotificationShownRead {
  return parseNotificationShown(native().getStoredNotificationShown());
}

/** Stores the setting before it returns; the next notification composed reads it. */
export function setNotificationShown(value: NotificationShown): void {
  native().setNotificationShown(value);
}
