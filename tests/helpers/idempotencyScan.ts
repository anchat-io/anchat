/**
 * A source scan for idempotency keys and nonces built from the clock.
 *
 * It reads a statement, not a line: from a key's `:` (or the shorthand
 * `idempotency_key,` / `nonce,`) to the end of that property, however many lines
 * it is wrapped over, so `+` concatenation and a template split by prettier are
 * seen whole. A value that names a `const` of the same declaration whose
 * initialiser reads the clock is followed to it (three hops). A property read
 * (`b.change_id`) is not followed: the object's other fields are not the key.
 *
 * Approximations, stated: the "same function" is the text from the enclosing
 * top-level declaration (a line at column 0) to the key, and the last `const
 * <name> =` in it wins. String contents are not code and are never judged.
 */

const KEYS = "idempotency_key|idempotencyKey|nonce";
const KEY_AT = new RegExp(`\\b(${KEYS})\\b`, "g");

/** The names that carry a moment, by their spelling in the codebase. */
const CLOCK_NAME =
  /(?<![\w$])(createdAt|sentAt|timestamp|now\w*|ts|initiatedAt|updatedAt|removedAt)(?![\w$])/;
const CLOCK_CALL = /Date\.now\s*\(|toISOString\s*\(|new\s+Date\s*\(/;
/** `${t}`: a lone `t` is a clock only as an interpolation. */
const LONE_T = /\$\{\s*t\s*\}/;

const HOPS = 3;

export interface Finding {
  /** 1-based line of the key. */
  line: number;
  /** The whole `key: value` statement, whitespace collapsed. */
  statement: string;
}

/** Comments become spaces (positions kept); strings are left, for the reader. */
function blankComments(src: string): string {
  let out = "";
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '"' || c === "'" || c === "`") {
      const end = skipQuoted(src, i);
      out += src.slice(i, end);
      i = end - 1;
    } else if (c === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") out += (i++, " ");
      i--;
    } else if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      const stop = end < 0 ? src.length : end + 2;
      out += src.slice(i, stop).replace(/[^\n]/g, " ");
      i = stop - 1;
    } else out += c;
  }
  return out;
}

/** The index after the string or template that opens at `i`. */
function skipQuoted(src: string, i: number): number {
  const quote = src[i];
  for (let j = i + 1; j < src.length; j++) {
    if (src[j] === "\\") j++;
    else if (quote === "`" && src[j] === "$" && src[j + 1] === "{") j = skipBraces(src, j + 1) - 1;
    else if (src[j] === quote) return j + 1;
  }
  return src.length;
}

/** The index after the `{ … }` that opens at `i`. */
function skipBraces(src: string, i: number): number {
  let depth = 0;
  for (let j = i; j < src.length; j++) {
    const c = src[j];
    if (c === '"' || c === "'" || c === "`") j = skipQuoted(src, j) - 1;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return j + 1;
  }
  return src.length;
}

/** The value expression that starts at `from`: raw text, and the code in it. */
function readValue(src: string, from: number): { raw: string; code: string } {
  let depth = 0;
  let raw = "";
  let code = "";
  for (let i = from; i < src.length; i++) {
    const c = src[i];
    if (c === '"' || c === "'" || c === "`") {
      const end = skipQuoted(src, i);
      const quoted = src.slice(i, end);
      raw += quoted;
      code += c === "`" ? interpolations(quoted) : '""';
      i = end - 1;
      continue;
    }
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") {
      if (depth === 0) break;
      depth--;
    } else if ((c === "," || c === ";") && depth === 0) break;
    raw += c;
    code += c;
  }
  return { raw, code };
}

/** What a template's `${…}` hold, joined: its literal text is not code. */
function interpolations(template: string): string {
  let code = "";
  for (let i = 1; i < template.length; i++) {
    if (template[i] === "\\") i++;
    else if (template[i] === "$" && template[i + 1] === "{") {
      const end = skipBraces(template, i + 1);
      code += `\${${template.slice(i + 2, end - 1)}}`;
      i = end - 1;
    }
  }
  return code;
}

function readsClock(code: string): boolean {
  return CLOCK_NAME.test(code) || CLOCK_CALL.test(code) || LONE_T.test(code);
}

/** The text of the declaration (column 0 to here) that holds position `at`. */
function enclosing(src: string, at: number): string {
  const starts = [...src.slice(0, at).matchAll(/^[^\s}/*]/gm)];
  return src.slice(starts.length ? starts[starts.length - 1].index : 0, at);
}

/** Whether `code` reads the clock itself or through a `const` it names. */
function reachesClock(code: string, scope: string, hops: number): boolean {
  if (readsClock(code)) return true;
  if (hops === 0) return false;
  for (const [name] of code.matchAll(/(?<![\w$.])[A-Za-z_$][\w$]*(?![\w$.[])/g)) {
    const decls = [...scope.matchAll(new RegExp(`\\bconst\\s+${name}\\s*(?::[^=]+)?=`, "g"))];
    const last = decls[decls.length - 1];
    if (!last) continue;
    const init = readValue(scope, last.index! + last[0].length);
    if (reachesClock(init.code, scope.slice(0, last.index), hops - 1)) return true;
  }
  return false;
}

/** Every key or nonce of `source` whose value comes from the clock. */
export function clockKeys(source: string): Finding[] {
  const src = blankComments(source);
  const found: Finding[] = [];
  for (const m of src.matchAll(KEY_AT)) {
    const after = src.slice(m.index! + m[0].length).match(/^\s*([:,}])/);
    if (!after) continue;
    const start = m.index! + m[0].length + after[0].length;
    const value = after[1] === ":" ? readValue(src, start) : { raw: m[0], code: m[0] };
    if (!reachesClock(value.code, enclosing(src, m.index!), HOPS)) continue;
    found.push({
      line: src.slice(0, m.index).split("\n").length,
      statement: `${m[0]}${after[1] === ":" ? ":" : ""} ${value.raw}`.replace(/\s+/g, " ").trim(),
    });
  }
  return found;
}
