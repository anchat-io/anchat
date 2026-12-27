/**
 * No account, conversation, message, mailbox or device id reaches a native log line.
 *
 * A bug report and a capture of the system log carry what the native code logs, in release builds
 * too. A line may say that something was dropped or posted; it never says for whom. (Call ids have
 * their own guard, which allows the phone's tag: call-id-log-guard.test.ts.)
 *
 * The scan is static and runs on planted sources first, so a scan that finds nothing has been shown
 * able to find something. A test of an id (blank, null, a length) prints no id and passes.
 */
import * as fs from "node:fs";
import * as path from "node:path";

const ROOT = path.join(__dirname, "..", "..");

/** The text of the call that starts with the `(` at `open`, its parentheses matched. */
function callText(text: string, open: number): string {
  let depth = 0;
  let quote: string | null = null;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"') quote = c;
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return text.slice(open, i + 1);
  }
  return text.slice(open);
}

const ID_NAME = String.raw`[\w.?]*(?:userId|UserId|recipient|Recipient|accountId|AccountId|conversationId|ConversationId|messageId|MessageId|mailboxId|MailboxId|deviceId|DeviceId|topic|Topic|url|Url|rootId|RootId)\b`;
/** A test of an id: it prints whether there is one, never the id. */
const ID_TEST = /\.(?:isNotBlank|isBlank|isEmpty|isNotEmpty)\(\)|[!=]= null|\.length\b|\.size\b/;

/** Every Android `Log.*` statement that prints an id. */
function idsInKotlin(text: string, file: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/\bLog\.[dwiev]\(/g)) {
    const call = callText(text, m.index! + m[0].length - 1);
    const braced = [...call.matchAll(/\$\{([^}]*)\}/g)].some(
      b => new RegExp(ID_NAME).test(b[1]) && !ID_TEST.test(b[1]),
    );
    const bare = new RegExp(String.raw`\$` + ID_NAME).test(call);
    const argument = new RegExp(String.raw`[,(]\s*` + ID_NAME + String.raw`\s*[,)]`).test(call);
    if (braced || bare || argument) {
      out.push(`${file}:${text.slice(0, m.index).split("\n").length} ${call.slice(0, 90)}`);
    }
  }
  return out;
}

const SWIFT_LOG =
  /\b(?:\w*[lL]og(?:ger)?\.(?:debug|info|notice|error|fault|warning|trace|critical|log)|NSLog|os_log|print)\s*\(/g;
const SWIFT_ID =
  /\\+\(\s*[\w.?]*(?:account|Account|mailbox|Mailbox|conversation|Conversation|userId|UserId|recipient|Recipient)/;

/** Every iPhone log statement that interpolates an account, mailbox or conversation id. */
function idsInSwift(text: string, file: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(SWIFT_LOG)) {
    const call = callText(text, m.index! + m[0].length - 1);
    if (SWIFT_ID.test(call)) {
      out.push(`${file}:${text.slice(0, m.index).split("\n").length} ${call.slice(0, 90)}`);
    }
  }
  return out;
}

/**
 * Every Android `Log.*` statement that prints an exception's message. A message is the library's
 * text: a URL with its topic, a JSON parser's excerpt of the body, a path. A line names the
 * exception's class (`e.javaClass.simpleName`), never its message.
 */
function messagesInKotlin(text: string, file: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/\bLog\.[dwiev]\(/g)) {
    const call = callText(text, m.index! + m[0].length - 1);
    if (/\b\w+\??\.message\b/.test(call)) {
      out.push(`${file}:${text.slice(0, m.index).split("\n").length} ${call.slice(0, 90)}`);
    }
  }
  return out;
}

function walk(dir: string, keep: (name: string) => boolean): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return ["node_modules", "build", ".gradle", ".cxx"].includes(entry.name)
        ? []
        : walk(full, keep);
    }
    return keep(entry.name) ? [full] : [];
  });
}

const rel = (full: string) => path.relative(ROOT, full).split(path.sep).join("/");
const read = (full: string) => fs.readFileSync(full, "utf8");

describe("the scanners find what they look for", () => {
  it("in Kotlin", () => {
    const planted: Array<[string, number]> = [
      ['Log.i(TAG, "wake dropped: recipient=$userId != active=$activeUserId")', 1],
      ['Log.i(TAG, "dropped recipient=$recipient")', 1],
      ['Log.i(TAG, "posted convId=$conversationId")', 1],
      ['Log.i(TAG, "suppressed ${composed.conversationId}")', 1],
      ['Log.i(TAG, "room $roomConversationId")', 1],
      ['Log.i(TAG, "m=$messageId box=$mailboxId")', 1],
      ['Log.i(TAG, "device $deviceId root $rootId")', 1],
      ['Log.i(TAG, "subscribing to $topic at $url")', 1],
      ["Log.i(TAG, accountId)", 1],
      ['Log.i(TAG, "wake dropped: not the active account\'s (cross-account)")', 0],
      ['Log.i(TAG, "posted deepLink=${conversationId.isNotBlank()} replaced=$shown")', 0],
      ['Log.w(TAG, "nothing (topic=${topic.isNotBlank()} account=${userId != null})")', 0],
      ['Log.i(TAG, "posted type=$notifType silent=$silent")', 0],
    ];
    for (const [source, expected] of planted) {
      expect([source, idsInKotlin(source, "x.kt").length]).toEqual([source, expected]);
    }
  });

  it("an exception's message in Kotlin", () => {
    const planted: Array<[string, number]> = [
      ['Log.w(TAG, "stream error; reconnecting: ${e.message}")', 1],
      ['Log.w(TAG, "failed: $e.message")', 1],
      ['Log.e(TAG, "failed", e.message)', 1],
      ['Log.w(TAG, "failed (${err?.message})")', 1],
      ['Log.w(TAG, "failed: ${e.javaClass.simpleName}")', 0],
      ['Log.i(TAG, "message notification posted type=$notifType")', 0],
      ['Log.w(TAG, "fcm deprioritized: sent=${message.originalPriority}")', 0],
    ];
    for (const [source, expected] of planted) {
      expect([source, messagesInKotlin(source, "x.kt").length]).toEqual([source, expected]);
    }
  });

  it("in Swift", () => {
    const planted: Array<[string, number]> = [
      ['log.info("peek \\(accountId, privacy: .public)")', 1],
      ['logger.error("box \\(share.mailboxId)")', 1],
      ['NSLog("thread \\(conversationId)")', 1],
      ['print("for \\(userId)")', 1],
      // As the config plugin writes Swift inside a JavaScript string.
      ['pushKitLog.info("for \\\\(accountId, privacy: .public)")', 1],
      ['log.info("peek.told kind=\\(kind, privacy: .public)")', 0],
    ];
    for (const [source, expected] of planted) {
      expect([source, idsInSwift(source, "x.swift").length]).toEqual([source, expected]);
    }
  });
});

describe("no id is logged by the native code", () => {
  it("on Android", () => {
    const files = [
      ...walk(path.join(ROOT, "modules"), n => /\.(kt|java)$/.test(n)),
      ...walk(path.join(ROOT, "modules-play"), n => /\.(kt|java)$/.test(n)),
    ].filter(
      f => f.includes(`${path.sep}android${path.sep}`) && !f.includes(`${path.sep}test${path.sep}`),
    );
    expect(files.length).toBeGreaterThan(20);
    // MUTATION: one cross-account line put back to `recipient=$userId` — named here.
    expect(files.flatMap(f => idsInKotlin(read(f), rel(f)))).toEqual([]);
  });

  it("on the iPhone", () => {
    const files = [
      ...fs
        .readdirSync(path.join(ROOT, "modules"))
        .flatMap(m => walk(path.join(ROOT, "modules", m, "ios"), n => n.endsWith(".swift"))),
      ...walk(path.join(ROOT, "native", "ios-nse"), n => n.endsWith(".swift")),
      path.join(ROOT, "plugins", "withPushKitAppDelegate.js"),
    ];
    expect(files.length).toBeGreaterThan(5);
    expect(files.flatMap(f => idsInSwift(read(f), rel(f)))).toEqual([]);
  });
});

describe("no exception's message is logged by the push and call modules", () => {
  it("on Android (anchat-ntfy, anchat-fcm)", () => {
    const files = [
      ...walk(path.join(ROOT, "modules", "anchat-ntfy", "android"), n => /\.(kt|java)$/.test(n)),
      ...walk(path.join(ROOT, "modules-play", "anchat-fcm", "android"), n =>
        /\.(kt|java)$/.test(n),
      ),
    ].filter(f => !f.includes(`${path.sep}test${path.sep}`));
    expect(files.length).toBeGreaterThan(20);
    // MUTATION: `stream error ... ${e.message}` put back — named here.
    expect(files.flatMap(f => messagesInKotlin(read(f), rel(f)))).toEqual([]);
  });
});
