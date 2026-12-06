/**
 * Nothing reads the account's infra from a render or an effect
 * without a way to say "there is none".
 *
 * The removed device's open chat re-rendered after its stack was torn down, and
 * `useMessageSenders` (since replaced by `useSenderTiers`) called
 * `getLocalFirstInfra()` from its render body. That
 * throws `infra not initialized`, and a throw out of a render is a red error on
 * the screen. The infra is gone from the moment `infraLifecycle` clears it, and
 * a screen can outlive that moment by a frame or a navigation.
 *
 * Two halves, both here:
 *
 *   1. RENDER PHASE, EXECUTED. `useInfra()` and the hooks fixed for this
 *      ticket are rendered with no infra (react-dom/server runs the real render
 *      pass, hooks included) and must not throw.
 *   2. THE REST, SCANNED. In a render body, an initializer handed to
 *      useMemo/useState/useSyncExternalStore, or the synchronous body of an
 *      effect, the infra is read with `useInfra()`. `getLocalFirstInfra()` there
 *      is a finding, with one exception: a `try` around it in an effect, whose
 *      catch returns or rethrows, in a file of LEGACY_GUARDED_EFFECT_READS. That
 *      list is frozen: files leave it as they migrate, nothing joins it.
 *      `tryGetLocalFirstInfra()` there is accepted where the file subscribes
 *      (`useInfra` / `useInfraTick`) and in NON_SUBSCRIBING_READS. Event
 *      handlers and async work already running keep the infra they were handed
 *      and are not in scope.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as ts from "typescript";
import * as React from "react";
import { setLocalFirstInfra } from "@/infrastructure/infraSingleton";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";
import { useSenderTiers } from "@/features/chats/hooks/useSenderTiers";

// The real singleton and its listeners, without the native graph the rest of
// CompositionRoot drags in (infraSingleton.ts says why they live apart).
jest.mock("@/infrastructure/CompositionRoot", () =>
  jest.requireActual("@/infrastructure/infraSingleton"),
);
jest.mock("@/features/subscription/services/SubscriptionService", () => ({
  subscriptionService: { resolveTiersForUsers: async () => new Map() },
}));

// react-dom ships no types in this repo, and only its server renderer is wanted:
// it runs the real render pass, hooks included, without a DOM.
const { renderToString } = jest.requireActual("react-dom/server") as {
  renderToString(element: React.ReactElement): string;
};

const SRC = path.join(__dirname, "..", "..", "src");

/**
 * FROZEN. Effects that read the infra in a `try { getLocalFirstInfra() } catch
 * { return }`, from before `useInfra()`. They do not throw, so they are not the
 * bug; they are the older of two ways to do one thing. Migrate a file to
 * `useInfra()` and delete it from this list (a stale entry fails below). Never
 * add one: a new reader uses `useInfra()`.
 */
const LEGACY_GUARDED_EFFECT_READS: readonly string[] = [
  "features/chats/hooks/useChatSubscriptions.ts",
  "features/profile/hooks/useProfileData.ts",
  "infrastructure/sync/connection/useConnectionStatusLabel.ts",
  "presentation/hooks/useBlockedUsers.ts",
  "presentation/hooks/useChatPresence.ts",
  "presentation/hooks/useConversation.ts",
  "presentation/hooks/useConversationMute.ts",
  "presentation/hooks/useConversations.ts",
  "presentation/hooks/useFriends.ts",
  "presentation/hooks/useGroupMembers.ts",
  "presentation/hooks/useMessageRequests.ts",
  "presentation/hooks/useMessages.ts",
  "presentation/hooks/useOutboxFailureHandler.ts",
  "presentation/hooks/usePinnedMessages.ts",
  "presentation/hooks/useProfile.ts",
  "presentation/hooks/useReactions.ts",
  "presentation/hooks/useSummaries.ts",
  "presentation/hooks/useUnreadMentions.ts",
  "providers/useDeviceAccountTierSync.ts",
];
const LEGACY_FROZEN_COUNT = 19;

/**
 * Reads with `tryGetLocalFirstInfra()` in an effect that do not subscribe to the
 * infra changing, on purpose. MessageBubble is one per message of a list: a
 * `useInfra()` there is one store subscription per bubble, for a read that only
 * runs when the "Seen by" modal opens. It reads once, at that moment.
 */
const NON_SUBSCRIBING_READS: readonly string[] = ["ui/MessageBubble/MessageBubble.tsx"];

// Callbacks React runs DURING render: what they call is a render-time call.
const RENDER_CALLBACKS = new Set([
  "useMemo",
  "useState",
  "useReducer",
  "useSyncExternalStore",
  "useRef",
  "useDeferredValue",
]);
// Callbacks React runs AFTER render, once, on mount or on a dependency change:
// their synchronous body throws into React just the same.
const EFFECT_CALLBACKS = new Set([
  "useEffect",
  "useLayoutEffect",
  "useInsertionEffect",
  "useFocusEffect",
]);
// Callbacks that run only when something calls them.
const DEFERRED_CALLBACKS = new Set(["useCallback", "useImperativeHandle"]);

const isHookOrComponent = (name: string | null) => /^(use[A-Z0-9]|[A-Z])/.test(name ?? "");

function functionName(fn: ts.Node): string | null {
  const named = fn as ts.FunctionLikeDeclaration;
  if (named.name && ts.isIdentifier(named.name)) return named.name.text;
  const parent = fn.parent;
  if (parent && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
    return parent.name.text;
  }
  if (parent && ts.isCallExpression(parent)) {
    // React.memo(() => …) / forwardRef(…) assigned to a name.
    const owner = parent.parent;
    if (owner && ts.isVariableDeclaration(owner) && ts.isIdentifier(owner.name)) {
      return owner.name.text;
    }
  }
  return null;
}

/** The `try` statement whose try block holds `node` (within the same function), or null. */
function enclosingTry(node: ts.Node): ts.TryStatement | null {
  for (let n: ts.Node | undefined = node.parent; n && !ts.isFunctionLike(n); n = n.parent) {
    const owner: ts.Node | undefined = n.parent;
    if (owner && ts.isTryStatement(owner) && owner.tryBlock === n) return owner;
  }
  return null;
}

/** Does this block `return` or `throw`, outside any nested function? */
function leavesTheFunction(block: ts.Node): boolean {
  let leaves = false;
  const visit = (node: ts.Node) => {
    if (ts.isFunctionLike(node)) return;
    if (ts.isReturnStatement(node) || ts.isThrowStatement(node)) leaves = true;
    ts.forEachChild(node, visit);
  };
  visit(block);
  return leaves;
}

/** Does the file call or define one of these functions (comments and strings do not count)? */
function callsAnyOf(sf: ts.SourceFile, names: string[]): boolean {
  let found = false;
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      names.includes(node.expression.text)
    ) {
      found = true;
    }
    if (ts.isFunctionDeclaration(node) && node.name && names.includes(node.name.text)) found = true;
    if (!found) ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

interface Finding {
  file: string;
  line: number;
  where: string;
  /** The accepted legacy form: reported so the allowlist can be held to its word. */
  legacy?: true;
}

/**
 * The reads of the infra that run during a render or in the synchronous body of
 * an effect. `source` is one file's text. A finding with `legacy` is the older
 * accepted form; every other finding is a failure.
 */
function infraReads(file: string, source: string): Finding[] {
  const sf = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const subscribes = callsAnyOf(sf, ["useInfra", "useInfraTick"]);
  const found: Finding[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const name = node.expression.text;
      if (name === "getLocalFirstInfra" || name === "tryGetLocalFirstInfra") {
        const read = classify(node, name === "tryGetLocalFirstInfra", subscribes);
        if (read) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart()).line + 1;
          found.push({ file, line, ...read });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

/**
 * The hook a callback is handed to. `useFocusEffect(useCallback(() => …))` runs
 * the callback on focus, as an effect, so a `useCallback` whose own parent is a
 * `useFocusEffect` call is that effect, not a deferred callback.
 */
function effectiveCallee(call: ts.CallExpression): string {
  const callee = (call.expression as ts.Identifier).text;
  const outer = call.parent;
  if (
    callee === "useCallback" &&
    outer &&
    ts.isCallExpression(outer) &&
    ts.isIdentifier(outer.expression) &&
    outer.expression.text === "useFocusEffect" &&
    outer.arguments.includes(call)
  ) {
    return "useFocusEffect";
  }
  return callee;
}

/** What is wrong with (or legacy about) this read, or null when it is fine. */
function classify(
  call: ts.CallExpression,
  nonThrowing: boolean,
  subscribes: boolean,
): { where: string; legacy?: true } | null {
  let initializer: string | null = null;
  for (let cur: ts.Node | undefined = call.parent; cur; cur = cur.parent) {
    if (!ts.isFunctionLike(cur)) continue;
    const parent = cur.parent;
    let context: string | null = null;
    if (
      parent &&
      ts.isCallExpression(parent) &&
      parent.arguments.includes(cur as ts.Expression) &&
      ts.isIdentifier(parent.expression)
    ) {
      const callee = effectiveCallee(parent);
      if (DEFERRED_CALLBACKS.has(callee)) return null;
      if (RENDER_CALLBACKS.has(callee)) {
        initializer = callee;
        continue; // the initializer runs inside whatever renders it
      }
      if (EFFECT_CALLBACKS.has(callee)) {
        if (nonThrowing) return subscribes ? null : notSubscribing(`the body of ${callee}`);
        const guard = enclosingTry(call);
        if (!guard) return { where: `the synchronous body of ${callee}` };
        if (!guard.catchClause || !leavesTheFunction(guard.catchClause)) {
          return { where: `a try in ${callee} whose catch neither returns nor rethrows` };
        }
        return { where: `a try-guarded read in the body of ${callee}`, legacy: true };
      }
    }
    // Any other function: a render body only when it is a hook or a component.
    const owner = functionName(cur);
    if (isHookOrComponent(owner)) {
      context = initializer ? `${initializer} initializer in ${owner}` : `the render of ${owner}`;
      if (nonThrowing) return subscribes ? null : notSubscribing(context);
      return { where: context };
    }
    return null; // a handler, a helper, an async job: runs when something calls it
  }
  return null;
}

const notSubscribing = (context: string) => ({
  where: `a tryGetLocalFirstInfra read in ${context} in a file that does not subscribe (useInfra / useInfraTick)`,
});

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.(ts|tsx)$/.test(entry.name) ? [full] : [];
  });
}

describe("the infra is read through useInfra() in a render or an effect", () => {
  const rel = (f: string) => path.relative(SRC, f);
  const reads = sourceFiles(SRC)
    .filter(file => /getLocalFirstInfra|tryGetLocalFirstInfra/.test(fs.readFileSync(file, "utf8")))
    .flatMap(file => infraReads(file, fs.readFileSync(file, "utf8")));

  it("no file under src/ reads it any other way", () => {
    const failures = reads
      .filter(r => !r.legacy)
      .filter(r => !NON_SUBSCRIBING_READS.includes(rel(r.file)))
      .map(r => `${rel(r.file)}:${r.line} ${r.where}`);
    expect(failures).toEqual([]);
  });

  it("the legacy try-guarded reads are exactly the frozen list", () => {
    const legacyFiles = new Set(reads.filter(r => r.legacy).map(r => rel(r.file)));
    // A file outside the list: a new reader must use useInfra().
    expect([...legacyFiles].filter(f => !LEGACY_GUARDED_EFFECT_READS.includes(f))).toEqual([]);
    // A file in the list that no longer reads that way: delete it from the list.
    expect(LEGACY_GUARDED_EFFECT_READS.filter(f => !legacyFiles.has(f))).toEqual([]);
    // MUTATION: an entry added — the count only goes down.
    expect(LEGACY_GUARDED_EFFECT_READS.length).toBeLessThanOrEqual(LEGACY_FROZEN_COUNT);
  });

  it("the non-subscribing allowlist is as long as it needs to be", () => {
    const flagged = new Set(
      reads.filter(r => r.where.includes("does not subscribe")).map(r => rel(r.file)),
    );
    expect([...flagged].sort()).toEqual([...NON_SUBSCRIBING_READS].sort());
  });

  // The scan itself is held to what it claims: each shape below is a failure the
  // device met or is the same one, and the accepted forms are accepted.
  const scan = (body: string) => infraReads("probe.tsx", body).map(f => f.where);

  it("a render body is caught (the shape useMessageSenders had)", () => {
    expect(
      scan(`function useThing() { const infra = getLocalFirstInfra(); return infra; }`),
    ).toEqual(["the render of useThing"]);
  });

  it("a useMemo initializer in a component is caught", () => {
    expect(
      scan(`function Card() { const db = useMemo(() => getLocalFirstInfra().db, []); return db; }`),
    ).toEqual(["useMemo initializer in Card"]);
  });

  it("the synchronous body of an effect is caught", () => {
    expect(
      scan(`function useThing() { useEffect(() => { const i = getLocalFirstInfra(); }, []); }`),
    ).toEqual(["the synchronous body of useEffect"]);
  });

  it("a try in an effect is the legacy form, only when its catch leaves", () => {
    const legacy = (catchBody: string) =>
      infraReads(
        "probe.tsx",
        `function useThing() { useEffect(() => { try { getLocalFirstInfra(); } catch { ${catchBody} } }, []); }`,
      );
    expect(legacy("return;")).toMatchObject([{ legacy: true }]);
    expect(legacy("throw new Error('x');")).toMatchObject([{ legacy: true }]);
    // The effect would go on with no infra.
    expect(legacy("console.warn('no infra');").map(f => f.where)).toEqual([
      "a try in useEffect whose catch neither returns nor rethrows",
    ]);
    expect(
      scan(
        `function useThing() { useEffect(() => { try { getLocalFirstInfra(); } finally {} }, []); }`,
      ),
    ).toEqual(["a try in useEffect whose catch neither returns nor rethrows"]);
  });

  it("tryGetLocalFirstInfra in an effect needs the file to subscribe", () => {
    const effect = `function useThing() { useEffect(() => { tryGetLocalFirstInfra(); }, []); }`;
    expect(scan(effect)).toHaveLength(1);
    expect(scan(`${effect} const x = useInfra();`)).toEqual([]);
    expect(scan(`${effect} const t = useInfraTick();`)).toEqual([]);
  });

  it("a useFocusEffect callback is an effect, wrapped in useCallback or not", () => {
    const wrapped = `function Screen() { useFocusEffect(useCallback(() => { const i = getLocalFirstInfra(); }, [])); }`;
    const direct = `function Screen() { useFocusEffect(() => { const i = getLocalFirstInfra(); }); }`;
    // MUTATION: useCallback read as deferred — the focus effect is invisible.
    expect(scan(wrapped)).toEqual(["the synchronous body of useFocusEffect"]);
    expect(scan(direct)).toEqual(["the synchronous body of useFocusEffect"]);
    // The old form of the three screens: a try whose catch returns is the
    // legacy form, so it needs the frozen list.
    expect(
      infraReads(
        "probe.tsx",
        `function Screen() { useFocusEffect(useCallback(() => { try { getLocalFirstInfra(); } catch { return; } }, [])); }`,
      ),
    ).toMatchObject([{ legacy: true }]);
    // A plain useCallback stays deferred.
    expect(
      scan(`function Screen() { const go = useCallback(() => getLocalFirstInfra(), []); }`),
    ).toEqual([]);
  });

  it.each([
    [
      "an event handler",
      `function Card() { const go = useCallback(() => getLocalFirstInfra().db, []); return go; }`,
    ],
    [
      "async work started by an effect",
      `function useThing() { useEffect(() => { void (async () => { getLocalFirstInfra(); })(); }, []); }`,
    ],
    ["a plain helper", `async function save() { return getLocalFirstInfra().db; }`],
  ])("%s keeps the infra it is handed and is not flagged", (_name, body) => {
    expect(scan(body)).toEqual([]);
  });
});

describe("a render with no infra", () => {
  /** Runs `hook` inside a component on React's real render pass and returns what it answered. */
  function renderHook<T>(hook: () => T): T {
    let answer: { value: T } | null = null;
    const Probe = () => {
      answer = { value: hook() };
      return null;
    };
    renderToString(React.createElement(Probe));
    if (!answer) throw new Error("the probe never rendered");
    return (answer as { value: T }).value;
  }

  const fakeInfra = { db: {}, emitter: {} } as never;

  afterEach(() => {
    setLocalFirstInfra(null);
  });

  it("useInfra() answers null with no infra, and the infra once there is one", () => {
    expect(renderHook(() => useInfra())).toBeNull();
    setLocalFirstInfra(fakeInfra);
    expect(renderHook(() => useInfra())).toBe(fakeInfra);
    setLocalFirstInfra(null);
    expect(renderHook(() => useInfra())).toBeNull();
  });

  it("useSenderTiers renders with no infra, as the removed device's open chat did", () => {
    // The shape the device met: the stack torn down, the chat still mounted and
    // re-rendering with the messages it already held.
    setLocalFirstInfra(null);
    const messages = [{ sender_id: "someone", sender: { user_id: "someone" } }] as never;
    const answered = renderHook(() => useSenderTiers(messages));
    expect(answered.size).toBe(0);
  });

  it("useSenderTiers renders the same with an infra", () => {
    setLocalFirstInfra(fakeInfra);
    const answered = renderHook(() => useSenderTiers([]));
    expect(answered.size).toBe(0);
  });
});
