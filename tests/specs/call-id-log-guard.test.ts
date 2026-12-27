/**
 * A call id never reaches a log line raw: the guard.
 *
 * The structured logger tags a field by its name (logger-call-tag.test.ts). What it cannot see is
 * held here, by scanning the sources:
 *
 *   (a) a `console.*` call carrying an identifier or property named like a call id, anywhere
 *       but inside `callTag(…)`;
 *   (b) a `logger.*` / `teardownLog.*` field whose value carries such a name while the field's
 *       own name is not one the logger tags (it would pass raw);
 *   (c) a log message that is a template substituting such a name;
 *   (d) in the call code, an error whose message is a template substituting such a name (the
 *       message is logged by whoever catches it);
 *   (e) an Android `Log.*` line printing a call, ring or ring deposit id, except through
 *       `LogTag.of(…)`;
 *   (f) an iPhone log line interpolating a call id, a CallKit UUID or a ring id.
 *
 * Every scanner runs on planted sources first, so a scan that finds nothing has been shown able
 * to find something. The scan is static: an id passed through a variable of an unrelated name is
 * not seen, which is one more reason new code logs through `logger`.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as ts from "typescript";
import { isCallIdFieldName } from "@/infrastructure/logger/callTag";

const ROOT = path.join(__dirname, "..", "..");

/** The files whose `roomId` is a Space's id (the SFU room is the Space). */
const ROOM_IS_SPACE = /(?:^|\/)(?:SFUClient|GroupCallHandler)\.ts$/;
/** The call code, where an error's text is held too. */
const CALL_CODE = /^src\/(?:calling\/|core\/use-cases\/(?:calls|spaces)\/)/;

const COMPARISONS = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
  ts.SyntaxKind.LessThanToken,
  ts.SyntaxKind.GreaterThanToken,
  ts.SyntaxKind.LessThanEqualsToken,
  ts.SyntaxKind.GreaterThanEqualsToken,
  ts.SyntaxKind.InstanceOfKeyword,
  ts.SyntaxKind.InKeyword,
]);

/** The first name in `node` that carries a call id into what it builds, or null. */
function carrier(node: ts.Node, file: string): string | null {
  const named = (n: string) => isCallIdFieldName(n) || (ROOM_IS_SPACE.test(file) && n === "roomId");
  let hit: string | null = null;
  const visit = (n: ts.Node): void => {
    if (hit) return;
    if (
      ts.isCallExpression(n) &&
      ts.isIdentifier(n.expression) &&
      n.expression.text === "callTag"
    ) {
      return;
    }
    // A count, a comparison, a negation, a type test or a condition's test carries no id.
    if (ts.isPropertyAccessExpression(n) && (n.name.text === "length" || n.name.text === "size")) {
      return;
    }
    if (ts.isBinaryExpression(n) && COMPARISONS.has(n.operatorToken.kind)) return;
    if (ts.isPrefixUnaryExpression(n) && n.operator === ts.SyntaxKind.ExclamationToken) return;
    if (ts.isTypeOfExpression(n)) return;
    if (ts.isConditionalExpression(n)) {
      visit(n.whenTrue);
      visit(n.whenFalse);
      return;
    }
    if (ts.isIdentifier(n) && named(n.text)) {
      hit = n.text;
      return;
    }
    if (ts.isPropertyAccessExpression(n) && named(n.name.text)) {
      hit = n.name.text;
      return;
    }
    if (ts.isShorthandPropertyAssignment(n) && named(n.name.text)) {
      hit = n.name.text;
      return;
    }
    if (ts.isPropertyAssignment(n)) {
      visit(n.initializer);
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return hit;
}

function extendsError(cls: ts.ClassLikeDeclaration): boolean {
  return (cls.heritageClauses ?? []).some(h =>
    h.types.some(t => /Error$/.test(t.expression.getText())),
  );
}

/** Every place a TypeScript source logs a call id raw (a)-(d). */
function rawCallIdsInSource(source: string, file: string): string[] {
  const sf = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith("x") || file.endsWith(".js") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const out: string[] = [];
  const where = (n: ts.Node) =>
    `${file}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1}`;
  const fieldsOf = (o: ts.ObjectLiteralExpression): void => {
    for (const p of o.properties) {
      if (!ts.isPropertyAssignment(p)) continue;
      const name = p.name.getText(sf).replace(/^["']|["']$/g, "");
      if (isCallIdFieldName(name)) continue;
      if (ts.isObjectLiteralExpression(p.initializer)) {
        fieldsOf(p.initializer);
        continue;
      }
      const hit = carrier(p.initializer, file);
      if (hit) out.push(`${where(p)} (b) field "${name}" carries ${hit}`);
    }
  };
  const errorText = (arg: ts.Expression | undefined, n: ts.Node): void => {
    if (!arg || !CALL_CODE.test(file) || !ts.isTemplateExpression(arg)) return;
    const hit = carrier(arg, file);
    if (hit) out.push(`${where(n)} (d) error text carries ${hit}`);
  };
  const visit = (n: ts.Node): void => {
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      ts.isIdentifier(n.expression.expression)
    ) {
      const target = n.expression.expression.text;
      const method = n.expression.name.text;
      if (target === "console") {
        for (const arg of n.arguments) {
          const hit = carrier(arg, file);
          if (hit) {
            out.push(`${where(n)} (a) console carries ${hit}`);
            break;
          }
        }
      }
      if (
        (target === "logger" || target === "teardownLog") &&
        ["debug", "info", "warn", "error"].includes(method)
      ) {
        const [message, ...rest] = n.arguments;
        if (message && ts.isTemplateExpression(message)) {
          const hit = carrier(message, file);
          if (hit) out.push(`${where(n)} (c) message carries ${hit}`);
        }
        for (const arg of rest) if (ts.isObjectLiteralExpression(arg)) fieldsOf(arg);
      }
    }
    if (
      ts.isNewExpression(n) &&
      ts.isIdentifier(n.expression) &&
      /Error$/.test(n.expression.text)
    ) {
      errorText(n.arguments?.[0], n);
    }
    if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.SuperKeyword) {
      let cls: ts.Node | undefined = n.parent;
      while (cls && !ts.isClassLike(cls)) cls = cls.parent;
      if (cls && ts.isClassLike(cls) && extendsError(cls)) errorText(n.arguments[0], n);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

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

/** `text` with every `LogTag.of(…)` call taken out: what is left is printed as it is. */
function withoutLogTags(text: string): string {
  let out = text;
  for (let at = out.indexOf("LogTag.of("); at >= 0; at = out.indexOf("LogTag.of(")) {
    const call = callText(out, at + "LogTag.of".length);
    out = out.slice(0, at) + "TAG" + out.slice(at + "LogTag.of".length + call.length);
  }
  return out;
}

const KOTLIN_ID = String.raw`[\w.?]*(?:callId|CallId|ringId|RingId|DepositId)\b`;
const KOTLIN_RAW = [
  new RegExp(String.raw`\$\{[^}]*?` + KOTLIN_ID),
  new RegExp(String.raw`\$` + KOTLIN_ID),
  new RegExp(String.raw`[,(]\s*` + KOTLIN_ID + String.raw`\s*[,)]`),
  /optString\("(?:callId|ringDepositId)"\)/,
  /lockedCallId/,
];

/** Every Android `Log.*` statement that prints a call, ring or deposit id raw (e). */
function rawCallIdsInKotlin(text: string, file: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/\bLog\.[dwiev]\(/g)) {
    const open = m.index! + m[0].length - 1;
    const call = withoutLogTags(callText(text, open));
    if (KOTLIN_RAW.some(re => re.test(call))) {
      out.push(`${file}:${text.slice(0, m.index).split("\n").length} (e) ${call.slice(0, 80)}`);
    }
  }
  return out;
}

const SWIFT_LOG =
  /\b(?:\w*[lL]og\.(?:debug|info|notice|error|fault|warning|trace|critical|log)|NSLog|os_log|print)\s*\(/g;
const SWIFT_RAW = /\\+\(\s*[\w.?]*(?:callId|callUUID|CallUUID|lockedUUID|ringId)\b/;

/** Every iPhone log statement that interpolates a call id, a CallKit UUID or a ring id (f). */
function rawCallIdsInSwift(text: string, file: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(SWIFT_LOG)) {
    const call = callText(text, m.index! + m[0].length - 1);
    if (SWIFT_RAW.test(call)) {
      out.push(`${file}:${text.slice(0, m.index).split("\n").length} (f) ${call.slice(0, 80)}`);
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
  it("(a)-(d) in TypeScript", () => {
    const planted: Array<[string, string, number]> = [
      ['console.log("x", callId);', "src/calling/a.ts", 1],
      ["console.log(`ended ${call.callId}`);", "src/calling/a.ts", 1],
      ['console.log("x", { ended: endedCallId });', "src/calling/a.ts", 1],
      ['console.log("x", { callId });', "src/calling/a.ts", 1],
      ['console.log("x", callUUID, spaceId, ringId);', "src/calling/a.ts", 1],
      ['console.log("x", roomId);', "src/calling/managers/SFUClient.ts", 1],
      ['logger.info("x", { incoming: payload.callId });', "src/calling/a.ts", 1],
      ['logger.info("x", { nested: { asked: call.callId } });', "src/calling/a.ts", 1],
      ["logger.info(`x ${callId}`);", "src/calling/a.ts", 1],
      ['teardownLog.info("x", { held: this.currentCall?.callId ?? null });', "src/a.ts", 1],
      ["throw new Error(`call ${callId} is gone`);", "src/calling/a.ts", 1],
      [
        "class E extends Error { constructor(callId: string) { super(`for ${callId}`); } }",
        "src/calling/a.ts",
        1,
      ],
      // Not carriers: the tag, a field the logger tags, a count, a comparison, a test.
      ['console.log("x", callTag(callId));', "src/calling/a.ts", 0],
      ['logger.info("x", { callId: call.callId, heldCallId: held });', "src/calling/a.ts", 0],
      ['console.log("x", callIds.length, a.callId === b, !callId);', "src/calling/a.ts", 0],
      ['console.log("x", callId ? "yes" : "no");', "src/calling/a.ts", 0],
      ['console.log("x", roomId);', "src/calling/other.ts", 0],
      ["throw new Error(`call ${callId} is gone`);", "src/features/a.ts", 0],
    ];
    for (const [source, file, expected] of planted) {
      expect([source, rawCallIdsInSource(source, file).length]).toEqual([source, expected]);
    }
  });

  it("(e) in Kotlin", () => {
    const planted: Array<[string, number]> = [
      ['Log.i(TAG, "handled callId=$callId")', 1],
      ['Log.i(TAG, "handled ${opened.callId}")', 1],
      ['Log.w(TAG, "ring ${opened.ringId} ended")', 1],
      ['Log.i(TAG, "deposit=$ringDepositId")', 1],
      ['Log.i(TAG, "posted ${RingSeal.lockedCallId(r)}")', 1],
      ['Log.i(TAG, "x=${envelope.optString("callId")}")', 1],
      ["Log.i(TAG, callId)", 1],
      ['Log.i(TAG, "handled call=${LogTag.of(ctx, callId)}")', 0],
      ['Log.i(TAG, "posted call=${LogTag.of(ctx, opened.callId)} video=$hasVideo")', 0],
      ['Log.i(TAG, "ring opened: type=$type kind=${opened.callKind}")', 0],
    ];
    for (const [source, expected] of planted) {
      expect([source, rawCallIdsInKotlin(source, "x.kt").length]).toEqual([source, expected]);
    }
  });

  it("(f) in Swift", () => {
    const planted: Array<[string, number]> = [
      ['log.info("ring \\(callId, privacy: .public)")', 1],
      ['pushKitLog.error("ring \\(payload.callUUID)")', 1],
      ['NSLog("locked \\(lockedUUID)")', 1],
      ['print("ring \\(ringId)")', 1],
      // As the config plugin writes Swift inside a JavaScript string.
      ['pushKitLog.info("ring \\\\(callId, privacy: .public)")', 1],
      ['log.info("ring.selftest_ok")', 0],
      ['log.fault("ring.selftest_failed step=\\(step, privacy: .public)")', 0],
    ];
    for (const [source, expected] of planted) {
      expect([source, rawCallIdsInSwift(source, "x.swift").length]).toEqual([source, expected]);
    }
  });
});

describe("no call id is logged raw", () => {
  it("in the app's TypeScript (a)-(d)", () => {
    const files = [
      ...walk(path.join(ROOT, "src"), n => /\.tsx?$/.test(n) && !n.endsWith(".d.ts")),
      path.join(ROOT, "index.js"),
      ...fs
        .readdirSync(path.join(ROOT, "modules"))
        .flatMap(m => walk(path.join(ROOT, "modules", m, "src"), n => /\.tsx?$/.test(n))),
    ];
    expect(files.length).toBeGreaterThan(100);
    const found = files.flatMap(f => rawCallIdsInSource(read(f), rel(f)));
    // MUTATION: one `callTag(` removed from a console line — named here.
    // MUTATION: a field renamed back to `incoming` — named here.
    // MUTATION: an id put back in an error text — named here.
    expect(found).toEqual([]);
  });

  it("in Android's native code (e)", () => {
    const files = [
      ...walk(path.join(ROOT, "modules"), n => /\.(kt|java)$/.test(n)),
      ...walk(path.join(ROOT, "modules-play"), n => /\.(kt|java)$/.test(n)),
    ].filter(f => f.includes(`${path.sep}android${path.sep}`));
    expect(files.length).toBeGreaterThan(20);
    // MUTATION: a Kotlin line put back to `callId=$callId` — named here.
    expect(files.flatMap(f => rawCallIdsInKotlin(read(f), rel(f)))).toEqual([]);
  });

  it("in the iPhone's native code (f)", () => {
    const files = [
      ...fs
        .readdirSync(path.join(ROOT, "modules"))
        .flatMap(m => walk(path.join(ROOT, "modules", m, "ios"), n => n.endsWith(".swift"))),
      ...walk(path.join(ROOT, "native", "ios-nse"), n => n.endsWith(".swift")),
      path.join(ROOT, "plugins", "withPushKitAppDelegate.js"),
    ];
    expect(files.length).toBeGreaterThan(5);
    expect(files.flatMap(f => rawCallIdsInSwift(read(f), rel(f)))).toEqual([]);
  });
});
