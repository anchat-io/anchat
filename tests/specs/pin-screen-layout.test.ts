/**
 * The PIN screens do not move while a PIN is entered and checked (
 * "the PIN moves a little down for a moment").
 *
 * Two causes, both held here:
 *
 *  1. The lock screen took its insets from the native SafeAreaView, which applies
 *     them only once it is attached to a window (Fabric: a state update after
 *     mount). Every time the lock appeared, its centred column was drawn a frame
 *     without the insets and then moved down. The insets now come from the
 *     provider (`useSafeAreaInsets`), known at the first render.
 *  2. Every PIN screen centres its column, and rows came and went inside it: the
 *     busy spinner (20 pt) replaced the dots (14 pt) on every check, the settings
 *     prompt removed Cancel on the last digit, the wrong-PIN line, the lockout
 *     countdown and Try Again appeared and disappeared. Each moved the pad. Now a
 *     row whose content comes and goes is always rendered, in a `PinSlot` of a
 *     fixed height: a JSX conditional in a PIN screen is allowed only as the
 *     direct child of a `PinSlot`.
 *
 * Static, over the TypeScript AST of the screens (this suite renders no React
 * Native). PIN_LAYOUT_ROOT points it at a mutated copy (tests/.mut-tmp).
 */
import { readFileSync } from "fs";
import { join } from "path";
import ts from "typescript";

import {
  PIN_INDICATOR_HEIGHT,
  PIN_STATUS_LINE_HEIGHT,
  pinSlotStyles,
  pinStatusHeight,
} from "@/features/auth/appLock/pinSlotLayout";

const ROOT = process.env.PIN_LAYOUT_ROOT ?? join(__dirname, "..", "..");
const parse = (path: string) =>
  ts.createSourceFile(
    path,
    readFileSync(join(ROOT, path), "utf8"),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );

/** The PIN screens, and the components in each whose column holds the pad. */
const SCREENS: Array<[string, string[]]> = [
  ["src/features/auth/appLock/PinPad.tsx", ["PinPad"]],
  ["src/providers/BiometricLockScreen.tsx", ["PinLockBody"]],
  ["src/features/settings/screens/AppLockScreen.tsx", ["PinGate", "PinPromptOverlay"]],
  ["src/features/auth/stepUp/StepUpHost.tsx", ["PinStep"]],
];

function findFunction(file: ts.SourceFile, name: string): ts.FunctionDeclaration | undefined {
  let found: ts.FunctionDeclaration | undefined;
  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) found = node;
    else ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

const strip = (e: ts.Expression): ts.Expression =>
  ts.isParenthesizedExpression(e) ? strip(e.expression) : e;

function holdsJsx(node: ts.Node): boolean {
  if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node)) {
    return true;
  }
  return ts.forEachChild(node, holdsJsx) ?? false;
}

function isConditional(e: ts.Expression): boolean {
  const x = strip(e);
  if (ts.isConditionalExpression(x)) return true;
  return (
    ts.isBinaryExpression(x) &&
    [
      ts.SyntaxKind.AmpersandAmpersandToken,
      ts.SyntaxKind.BarBarToken,
      ts.SyntaxKind.QuestionQuestionToken,
    ].includes(x.operatorToken.kind)
  );
}

const tagOf = (el: ts.JsxElement) => el.openingElement.tagName.getText();

/** Every JSX child that is drawn or not by a condition, outside a PinSlot. */
function unslottedConditionals(fn: ts.Node): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isJsxExpression(node) &&
      node.expression &&
      !ts.isJsxAttribute(node.parent) &&
      isConditional(node.expression) &&
      holdsJsx(node.expression)
    ) {
      const parent = node.parent;
      if (!(ts.isJsxElement(parent) && tagOf(parent) === "PinSlot")) {
        const where = ts.isJsxElement(parent) ? `<${tagOf(parent)}>` : "a fragment";
        found.push(`${node.getText().slice(0, 60)}… in ${where}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(fn);
  return found;
}

describe("a PIN screen draws every row, the transient ones in fixed slots", () => {
  for (const [path, names] of SCREENS) {
    for (const name of names) {
      it(`${name} (${path}) has no JSX conditional outside a PinSlot`, () => {
        const fn = findFunction(parse(path), name);
        expect(fn).toBeDefined();
        expect(unslottedConditionals(fn!)).toEqual([]);
      });
    }
  }

  it("the check is not vacuous: it finds the shape that moved the pad", () => {
    const sample = ts.createSourceFile(
      "sample.tsx",
      `function PinStep() {
         return (<View>
           {lockout ? <Text>x</Text> : null}
           {busy && <Spinner />}
           <PinSlot height={20}>{busy ? <Spinner /> : <Dots />}</PinSlot>
           <Text style={busy ? a : b}>{busy ? "Checking" : "Enter"}</Text>
         </View>);
       }`,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX,
    );
    expect(unslottedConditionals(findFunction(sample, "PinStep")!)).toHaveLength(2);
  });
});

describe("the slots have fixed heights", () => {
  it("a status line is a whole number of its own line height", () => {
    expect(pinSlotStyles.status.lineHeight).toBe(PIN_STATUS_LINE_HEIGHT);
    expect(pinStatusHeight(1)).toBe(PIN_STATUS_LINE_HEIGHT);
    expect(pinStatusHeight(2)).toBe(2 * PIN_STATUS_LINE_HEIGHT);
  });

  it("a slot's own height is applied last, so a margin style cannot change it", () => {
    const src = readFileSync(join(ROOT, "src/features/auth/appLock/PinSlot.tsx"), "utf8");
    expect(src).toContain("style={[pinSlotStyles.slot, style, { height }]}");
    // The status text never wraps past its slot.
    expect(src).toContain("numberOfLines={lines}");
  });

  it("the dots / spinner row is at least the small spinner's 20 pt, and is that slot", () => {
    expect(PIN_INDICATOR_HEIGHT).toBeGreaterThanOrEqual(20);
    expect(parse("src/features/auth/appLock/PinPad.tsx").getText()).toContain(
      "<PinSlot height={PIN_INDICATOR_HEIGHT}",
    );
  });
});

describe("the lock screen's insets are known at its first frame", () => {
  const src = () => readFileSync(join(ROOT, "src/providers/BiometricLockScreen.tsx"), "utf8");

  it("does not use the native SafeAreaView", () => {
    expect(src()).not.toMatch(/<SafeAreaView\b/);
    expect(src()).not.toMatch(
      /import\s*\{[^}]*\bSafeAreaView\b[^}]*\}\s*from\s*"react-native-safe-area-context"/,
    );
  });

  it("takes the insets from the provider and pads its shell with them", () => {
    const fn = findFunction(parse("src/providers/BiometricLockScreen.tsx"), "BiometricLockScreen");
    const body = fn!.getText();
    expect(body).toContain("useSafeAreaInsets()");
    for (const side of ["Top", "Bottom", "Left", "Right"]) {
      expect(body).toContain(`padding${side}: insets.${side.toLowerCase()}`);
    }
  });
});
