/**
 * What the invocation records keep, and what the anonymous plane writes in its
 * own log lines.
 *
 * Orama keeps a row per invocation (`function_invocations`) and the function's
 * own log lines beside it. Every function states, in its function.yaml, what the
 * row keeps (`invocation_log`) and for how long
 * (`invocation_log_retention_days`):
 *
 *   - the ANONYMOUS PLANE — the router, the mailboxes, the doors and the group
 *     calls' seats (`rpc-router`, `mailbox-*`, `door-*`, `group-call-*`) —
 *     `minimal` for ONE day, on every namespace: a row of theirs says only that
 *     the function ran in a minute, and a day is what a test on a phone reads;
 *   - every other function `minimal` for seven days;
 *   - none `full` (the caller's wallet and the exact millisecond), none `off`
 *     (it would take the function's own log lines with it).
 *
 * And the anonymous plane's own log lines (`oh.LogError` / `oh.LogInfo`) carry
 * no mailbox id, door id, capability, topic, tag, token, seat or account: a
 * line naming one beside its time is a timeline of who is written to. Every
 * argument of a log call is read with its string literals taken out, and no
 * identifier it names may be one of those.
 *
 * The deploy reads the same two keys (scripts/function-deploy-lib.cjs, held by
 * function-deploy-lib.test.ts) and the guard holds the namespace to them
 * (deploy-guard.test.ts).
 */
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const SERVERLESS = join(__dirname, "..", "..", "serverless");

/** The anonymous plane, by name. */
const ANONYMOUS = /^(rpc-router|mailbox-.+|door-.+|group-call-.+)$/;

const functionDirs = (): string[] =>
  readdirSync(SERVERLESS, { withFileTypes: true })
    .filter(d => d.isDirectory() && existsSync(join(SERVERLESS, d.name, "function.yaml")))
    .map(d => d.name)
    .sort();

const top = (yaml: string, key: string): string | undefined =>
  new RegExp(`^${key}:[ \\t]*(\\S+)[ \\t]*$`, "m").exec(yaml)?.[1];

/** What a function.yaml states of its invocation records. */
export function invocationLogOf(yaml: string): { mode?: string; days?: number } {
  const days = top(yaml, "invocation_log_retention_days");
  return { mode: top(yaml, "invocation_log"), days: days === undefined ? undefined : Number(days) };
}

/** The policy's verdict on one function: null when it holds, else why not. */
export function policyProblem(name: string, yaml: string): string | null {
  const { mode, days } = invocationLogOf(yaml);
  if (mode === undefined) return `${name}: states no invocation_log`;
  if (mode !== "minimal") return `${name}: invocation_log ${mode}, not minimal`;
  const want = ANONYMOUS.test(name) ? 1 : 7;
  if (days !== want) return `${name}: invocation_log_retention_days ${days}, not ${want}`;
  return null;
}

describe("every function states what its invocation records keep", () => {
  const dirs = functionDirs();

  it("reads the functions (the read is not blind)", () => {
    expect(dirs.length).toBeGreaterThan(150);
    expect(dirs).toEqual(
      expect.arrayContaining(["rpc-router", "mailbox-deposit", "door-keys", "group-call-join"]),
    );
    expect(dirs.filter(d => ANONYMOUS.test(d)).length).toBeGreaterThan(20);
  });

  it("minimal everywhere; one day on the anonymous plane, seven elsewhere", () => {
    const problems = dirs
      .map(d => policyProblem(d, readFileSync(join(SERVERLESS, d, "function.yaml"), "utf8")))
      .filter(Boolean);
    expect(problems).toEqual([]);
  });

  it("names each way a function.yaml can fall short", () => {
    // MUTATION: the judge passing any of these.
    expect(policyProblem("mailbox-pull", "name: mailbox-pull\n")).toMatch(
      /states no invocation_log/,
    );
    expect(
      policyProblem("message-create", "invocation_log: full\ninvocation_log_retention_days: 7\n"),
    ).toMatch(/full, not minimal/);
    expect(policyProblem("door-keys", "invocation_log: off\n")).toMatch(/off, not minimal/);
    expect(
      policyProblem("rpc-router", "invocation_log: minimal\ninvocation_log_retention_days: 7\n"),
    ).toMatch(/7, not 1/);
    expect(
      policyProblem(
        "message-create",
        "invocation_log: minimal\ninvocation_log_retention_days: 1\n",
      ),
    ).toMatch(/1, not 7/);
    expect(
      policyProblem(
        "group-call-join",
        "invocation_log: minimal\ninvocation_log_retention_days: 1\n",
      ),
    ).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// The anonymous plane's own log lines
// ---------------------------------------------------------------------------

/** What an identifier must not name, in any case, as a whole word or a part. */
const FORBIDDEN =
  /mailbox|door|cap(?!ture)|topic|tag|token|seat|deposit|user|caller|wallet|account|subject|uid/i;
/** Identifiers that name such a word and carry no id: counts and steps. */
const ALLOWED = new Set(["TopicLapsed"]);

/** Every argument text of a log call in `src` (the `(...)` after the call). */
export function logCallArgs(src: string): string[] {
  const out: string[] = [];
  const call = /\b(?:oh\.)?Log(?:Error|Info|Warn)\(/g;
  let m: RegExpExecArray | null;
  while ((m = call.exec(src))) {
    let depth = 1;
    let i = m.index + m[0].length;
    const start = i;
    let quote: string | null = null;
    for (; i < src.length && depth > 0; i++) {
      const c = src[i];
      if (quote) {
        if (c === "\\" && quote !== "`") i++;
        else if (c === quote) quote = null;
      } else if (c === '"' || c === "`" || c === "'") quote = c;
      else if (c === "(") depth++;
      else if (c === ")") depth--;
    }
    out.push(src.slice(start, i - 1));
  }
  return out;
}

/** The identifiers a log call's argument names, its string literals taken out. */
export function namedIdentifiers(arg: string): string[] {
  const code = arg.replace(/"(?:\\.|[^"\\])*"|`[^`]*`|'(?:\\.|[^'\\])*'/g, " ");
  return [...code.matchAll(/[A-Za-z_]\w*/g)].map(x => x[0]);
}

/** The identifiers of a log call's argument that may name a person or a door. */
export function forbiddenIn(arg: string): string[] {
  return namedIdentifiers(arg).filter(id => FORBIDDEN.test(id) && !ALLOWED.has(id));
}

describe("the anonymous plane logs no id of a mailbox, door, cap, topic or account", () => {
  const files = functionDirs()
    .filter(d => ANONYMOUS.test(d))
    .flatMap(d =>
      readdirSync(join(SERVERLESS, d))
        .filter(f => f.endsWith(".go") && !f.endsWith("_test.go"))
        .map(f => [`${d}/${f}`, readFileSync(join(SERVERLESS, d, f), "utf8")] as const),
    );

  it("reads the log calls (the read is not blind)", () => {
    const calls = files.flatMap(([, src]) => logCallArgs(src));
    expect(calls.length).toBeGreaterThan(30);
    expect(calls.some(a => a.includes("clientID"))).toBe(true);
  });

  it("no log call names one", () => {
    const found = files.flatMap(([file, src]) =>
      logCallArgs(src).flatMap(arg =>
        forbiddenIn(arg).map(id => `${file}: ${id} in ${arg.trim()}`),
      ),
    );
    expect(found).toEqual([]);
  });

  it("sees an id however the line is built, and not a word inside a literal", () => {
    // MUTATION: a scan that reads only the first argument, keeps the literals,
    // or matches whole words only — each lets one of these through.
    const src = [
      `oh.LogError("rpc-router: refused mailbox=" + mailboxID)`,
      `oh.LogInfo(fmt.Sprintf("x: door=%s n=%d", req.DoorID, n))`,
      `LogError(fmt.Sprintf("%s: step", capGrant.CapID))`,
      `oh.LogError("ring: " + topicID + " " + strings.Join(ids, ","))`,
      `oh.LogError("who: " + callerUserID)`,
      `oh.LogInfo("a mailbox, a door, a cap and a topic in words only: " + step)`,
      `oh.LogError(fmt.Sprintf("topic_lapsed count=%d", out.TopicLapsed))`,
    ].join("\n");
    const hits = logCallArgs(src).map(forbiddenIn);
    expect(hits).toEqual([
      ["mailboxID"],
      ["DoorID"],
      ["capGrant", "CapID"],
      ["topicID"],
      ["callerUserID"],
      [],
      [],
    ]);
  });
});
