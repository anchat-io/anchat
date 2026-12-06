/**
 * anchat-private-keyboard. The native side holds the
 * keyboard settings; this file only reaches them.
 *
 * Android: every text field in the app is a PrivateEditText, which asks the
 * keyboard not to learn (IME_FLAG_NO_PERSONALIZED_LEARNING) unless "Keyboard
 * suggestions" is on, and, unless dictation is allowed, not to show its
 * microphone. Both choices are read at every keyboard connection, which can come
 * before any JavaScript has run.
 *
 * iOS: only the "Keyboard suggestions" choice lives here (UserDefaults). iOS has
 * no public API that stops the keyboard learning or hides its microphone for a
 * field (see src/ui/PrivateTextInput/PrivateTextInput.tsx), so the choice only
 * sets the field's autocorrect props in JS.
 *
 * A call into a build made before this module throws, by name
 * (PrivateKeyboardModuleMissingError), at the first text field.
 *
 * The sensitive clipboard lives here too: copying a message's
 * text marked sensitive (Android 13+ EXTRA_IS_SENSITIVE) and, on iPhone, local
 * to the device with an expiry. A build that has the module but predates this
 * method throws SensitiveClipboardMissingError at the copy: it never falls back
 * to a plain copy.
 */

interface NativeAnchatPrivateKeyboard {
  /** Android only. */
  isDictationAllowed(): boolean;
  /** Android only. */
  setDictationAllowed(allowed: boolean): void;
  /** Both platforms. */
  areSuggestionsAllowed(): boolean;
  /** Both platforms. */
  setSuggestionsAllowed(allowed: boolean): void;
  /** Android only. */
  privateInputCreated(): boolean;
  /** Both platforms. Absent in older builds. */
  setSensitiveString?(text: string, expiresInMs: number): Promise<void>;
}

/** A build made before this module: the keyboard may be learning what is typed. */
export class PrivateKeyboardModuleMissingError extends Error {
  constructor(cause: unknown) {
    super(
      "This build has no AnchatPrivateKeyboard native module: the keyboard settings cannot be read. " +
        "Rebuild the app (prebuild, then a native build). " +
        `Cause: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
    this.name = "PrivateKeyboardModuleMissingError";
  }
}

/** A build made before the sensitive clipboard: a copy would be a plain, unbounded clip. */
export class SensitiveClipboardMissingError extends Error {
  constructor() {
    super(
      "This build's AnchatPrivateKeyboard native module has no setSensitiveString: " +
        "a message cannot be copied as a sensitive clip. Rebuild the app (prebuild, then a native build).",
    );
    this.name = "SensitiveClipboardMissingError";
  }
}

let nativeModule: NativeAnchatPrivateKeyboard | undefined;

function native(): NativeAnchatPrivateKeyboard {
  if (!nativeModule) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { requireNativeModule } = require("expo");
    try {
      nativeModule = requireNativeModule("AnchatPrivateKeyboard") as NativeAnchatPrivateKeyboard;
    } catch (err) {
      throw new PrivateKeyboardModuleMissingError(err);
    }
  }
  return nativeModule;
}

/** Whether the keyboard may show its microphone in AnChat. False until the owner allows it. */
export function isDictationAllowed(): boolean {
  return native().isDictationAllowed();
}

/** Stored before it returns; applies from the next keyboard connection on. */
export function setDictationAllowed(allowed: boolean): void {
  native().setDictationAllowed(allowed);
}

/**
 * Whether the keyboard may learn from, and suggest for, what is typed in AnChat
 * (the "Keyboard suggestions" setting). False until the owner turns it on.
 */
export function areSuggestionsAllowed(): boolean {
  return native().areSuggestionsAllowed();
}

/** Stored before it returns; applies from the next keyboard connection on (Android). */
export function setSuggestionsAllowed(allowed: boolean): void {
  native().setSuggestionsAllowed(allowed);
}

/**
 * Whether this process has made a PrivateEditText. Asked when a field is
 * focused: false then means the field is React Native's own EditText, because
 * the build lacks the MainApplication registration (plugins/withPrivateKeyboard.js).
 */
export function privateInputCreated(): boolean {
  return native().privateInputCreated();
}

/**
 * Put `text` on the system clipboard as a sensitive clip.
 * Android: ClipDescription EXTRA_IS_SENSITIVE (honoured from API 33), no expiry
 * (the caller bounds it). iPhone: `.localOnly` (never Universal Clipboard) and
 * `.expirationDate` = now + `expiresInMs`, applied by iOS even while suspended.
 * Resolves once the clip is set; rejects on a bad bound or a native failure.
 */
export function setSensitiveString(text: string, expiresInMs: number): Promise<void> {
  if (!Number.isFinite(expiresInMs) || expiresInMs <= 0) {
    throw new RangeError(
      `setSensitiveString: expiresInMs must be a positive number, got ${expiresInMs}`,
    );
  }
  const mod = native();
  if (typeof mod.setSensitiveString !== "function") {
    throw new SensitiveClipboardMissingError();
  }
  return mod.setSensitiveString(text, expiresInMs);
}
