/**
 * Reanimated's hooks take no dependency list on native.
 *
 * On iOS and Android a Reanimated hook builds its own dependencies from the
 * worklet's closure; a list passed as the trailing argument is read by nothing
 * but a dev warning ("Dependencies should only be used on the web"), said once
 * per call site. The app ships no web target, so the list is never needed.
 *
 * This spec parses every `.ts` / `.tsx` file under `src/` and `modules/` and
 * fails on a call of one of these hooks that carries the dependency argument.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as ts from "typescript";

const ROOT = path.join(__dirname, "..", "..");
const DIRS = ["src", "modules"];

/** Hook name -> the index of its dependency argument. */
const DEPENDENCY_ARGUMENT: Readonly<Record<string, number>> = {
  useAnimatedStyle: 1,
  useDerivedValue: 1,
  useAnimatedProps: 1,
  useAnimatedReaction: 2,
  useAnimatedScrollHandler: 1,
  useAnimatedGestureHandler: 1,
  useHandler: 1,
};

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of fs.readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const full = path.join(dir, name);
    const stat = fs.statSync(full);
    if (stat.isDirectory()) sourceFiles(full, out);
    else if (/\.(ts|tsx)$/.test(name) && !name.endsWith(".d.ts")) out.push(full);
  }
  return out;
}

/** Every call of a listed hook in `text` that passes its dependency argument. */
function hookCallsWithDependencies(fileName: string, text: string): string[] {
  const file = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee)
          ? callee.name.text
          : undefined;
      const index = name === undefined ? undefined : DEPENDENCY_ARGUMENT[name];
      if (index !== undefined && node.arguments.length > index) {
        const { line } = file.getLineAndCharacterOfPosition(node.getStart(file));
        found.push(`${fileName}:${line + 1} ${name}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

describe("Reanimated hooks carry no dependency list", () => {
  it("the scan sees a dependency list where one is written", () => {
    const text = [
      "const a = useAnimatedStyle(() => ({ opacity: 1 }), [x]);",
      "const b = useAnimatedStyle(() => ({ opacity: 1 }));",
      "useAnimatedReaction(() => 1, () => {}, [m]);",
      "useAnimatedReaction(() => 1, () => {});",
      "const h = Reanimated.useAnimatedScrollHandler({ onScroll: () => {} }, [y]);",
      "const d = useDerivedValue(() => 1, [z]);",
    ].join("\n");
    expect(hookCallsWithDependencies("sample.tsx", text)).toEqual([
      "sample.tsx:1 useAnimatedStyle",
      "sample.tsx:3 useAnimatedReaction",
      "sample.tsx:5 useAnimatedScrollHandler",
      "sample.tsx:6 useDerivedValue",
    ]);
  });

  it("no call in src/ or modules/ passes one", () => {
    const offenders: string[] = [];
    for (const dir of DIRS) {
      for (const full of sourceFiles(path.join(ROOT, dir))) {
        const text = fs.readFileSync(full, "utf8");
        if (!text.includes("reanimated")) continue;
        offenders.push(...hookCallsWithDependencies(path.relative(ROOT, full), text));
      }
    }
    expect(offenders).toEqual([]);
  });
});
