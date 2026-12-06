/**
 * React Native's AbortSignal is the
 * `abort-controller` package's — `aborted`, `addEventListener`, and nothing
 * newer. `signal.throwIfAborted()` threw a TypeError on every queued upload on
 * the device while the Jest suite, on Node's signal, passed. App code asks
 * `aborted` itself.
 */
import { readFileSync, readdirSync, statSync } from "fs";
import { join, relative } from "path";
import { reactNativeAbortController } from "../helpers/reactNativeAbort";

const ROOT = join(__dirname, "..", "..");
const SRC = join(ROOT, "src");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

describe("app code uses only the AbortSignal React Native has", () => {
  it("the signal React Native installs has no throwIfAborted and no reason", () => {
    const controller = new (reactNativeAbortController())();
    controller.abort();
    expect(controller.signal.aborted).toBe(true);
    expect("throwIfAborted" in controller.signal).toBe(false);
    expect("reason" in controller.signal).toBe(false);
  });

  it("no file under src/ calls throwIfAborted or reads a signal's reason", () => {
    const offenders = sourceFiles(SRC).filter(path =>
      /\.throwIfAborted\s*\(|signal\??\.reason\b/.test(readFileSync(path, "utf8")),
    );
    expect(offenders.map(p => relative(ROOT, p))).toEqual([]);
  });
});
