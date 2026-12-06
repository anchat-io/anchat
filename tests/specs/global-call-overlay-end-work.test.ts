/**
 * GlobalCallOverlay registers its history write as end work SYNCHRONOUSLY.
 *
 * The call:ended handler is async. The CallManager emits call:ended and then
 * reads its tracked end work in the same tick; a `trackEndWork(` that sat after
 * the handler's first `await` would register a tick too late, and an account
 * teardown would shut the infra down under the outbox `call.end` row still
 * being queued. A component cannot be rendered under Node, so this reads the
 * source: inside the handler's own body (not in functions nested in it),
 * `trackEndWork(` comes before the first `await`.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

const FILE = join(__dirname, "..", "..", "src/calling/components/GlobalCallOverlay.tsx");

/** The handler registered with `wire().on(manager, "call:ended", handler)` (the wiring scope). */
function callEndedHandler(source: ts.SourceFile): ts.FunctionLikeDeclaration {
  let found: ts.FunctionLikeDeclaration | null = null;
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "on" &&
      node.arguments.length === 3 &&
      ts.isIdentifier(node.arguments[0]) &&
      node.arguments[0].text === "manager" &&
      ts.isStringLiteral(node.arguments[1]) &&
      node.arguments[1].text === "call:ended"
    ) {
      const handler = node.arguments[2];
      if (ts.isArrowFunction(handler) || ts.isFunctionExpression(handler)) found = handler;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (!found) throw new Error('no wire().on(manager, "call:ended", handler) in GlobalCallOverlay');
  return found;
}

/** Positions, in the handler's own body, of the first await and the first trackEndWork call. */
function positions(handler: ts.FunctionLikeDeclaration): { await: number; track: number } {
  const out = { await: Number.POSITIVE_INFINITY, track: Number.POSITIVE_INFINITY };
  const visit = (node: ts.Node): void => {
    // Functions nested in the handler run on their own: their awaits do not
    // delay what the handler itself does.
    if (ts.isFunctionLike(node) && node !== handler) {
      // A nested async IIFE is called at once; the call below is visited as part
      // of the handler, only the IIFE's body is skipped.
      return;
    }
    if (ts.isAwaitExpression(node)) out.await = Math.min(out.await, node.getStart());
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "trackEndWork"
    ) {
      out.track = Math.min(out.track, node.getStart());
    }
    ts.forEachChild(node, visit);
  };
  if (handler.body) visit(handler.body);
  return out;
}

describe("GlobalCallOverlay's call:ended handler", () => {
  const source = ts.createSourceFile(
    FILE,
    readFileSync(FILE, "utf8"),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const handler = callEndedHandler(source);
  const at = positions(handler);

  it("registers its history write with trackEndWork", () => {
    expect(at.track).toBeLessThan(Number.POSITIVE_INFINITY);
  });

  it("registers it before the handler's first await, so the teardown sees it", () => {
    // MUTATION: moving trackEndWork after `await historySaved`, or after any
    // other await of the handler.
    expect(at.track).toBeLessThan(at.await);
  });
});
