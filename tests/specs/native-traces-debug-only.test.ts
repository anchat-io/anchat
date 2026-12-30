/**
 * The two native trace files are written by development builds only.
 *
 * The ring trace keeps the second each ring push arrived; the iPhone's call-audio trace keeps the
 * time of every call's audio events. A release build's log lines go to memory only, so a file
 * would keep this call history for no reader, past every sign-out and erase. Each writer returns
 * before any file call unless the build is a development one, and a release build removes the
 * file an earlier build left (the ring trace by its unchanged `take`, the audio trace at launch).
 *
 * Native code does not run under Jest: these pins hold its text.
 */
import * as fs from "node:fs";
import * as path from "node:path";

const ROOT = path.join(__dirname, "..", "..");
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), "utf8");

const RING_KT =
  "modules/anchat-notify/android/src/main/java/expo/modules/anchatnotify/RingTrace.kt";
const RING_WRITER_DEBUG_KT =
  "modules/anchat-notify/android/src/debug/java/expo/modules/anchatnotify/RingTraceWriter.kt";
const RING_WRITER_RELEASE_KT =
  "modules/anchat-notify/android/src/release/java/expo/modules/anchatnotify/RingTraceWriter.kt";
const RING_SWIFT = "modules/anchat-notify/ios/RingTrace.swift";
const AUDIO_SWIFT = "modules/anchat-call-audio/ios/CallAudioSession.swift";

/** The body of the function that starts at `signature`, its braces matched. */
function body(source: string, signature: string): string {
  const at = source.indexOf(signature);
  expect(at).toBeGreaterThan(-1);
  const open = source.indexOf("{", at);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}" && --depth === 0) return source.slice(open + 1, i);
  }
  throw new Error(`no end for ${signature}`);
}

/** `text` with every `#if DEBUG … #endif` block taken out: what a release build compiles. */
function releaseOnly(text: string): string {
  return text.replace(/#if DEBUG\b[\s\S]*?#endif/g, "");
}

describe("the ring trace", () => {
  it("Android: append hands to the writer, which only the debug source set fills", () => {
    const ring = read(RING_KT);
    expect(ring).toMatch(/fun append\([^)]*\) =\s*RingTraceWriter\.append\(ctx, outcome, reason\)/);
    // MUTATION: a file write in the main set — a release build keeps the times of its rings.
    expect(ring).not.toMatch(/writeText\(/);
    expect(read(RING_WRITER_DEBUG_KT)).toMatch(/writeText\(/);
    const release = body(read(RING_WRITER_RELEASE_KT), "object RingTraceWriter");
    expect(release).not.toMatch(/writeText|file\(|JSON/);
    expect(release).toMatch(/fun append\([^)]*\) = Unit/);
  });

  it("Android: take still reads and deletes the file in any build", () => {
    const take = body(read(RING_KT), "fun take(");
    expect(take).not.toMatch(/FLAG_DEBUGGABLE/);
    expect(take).toMatch(/f\.delete\(\)/);
  });

  it("iPhone: append's whole body is inside #if DEBUG", () => {
    const append = body(read(RING_SWIFT), "public static func append(");
    expect(append).toMatch(/#if DEBUG/);
    expect(releaseOnly(append)).not.toMatch(/write\(to:|fileURL|lines/);
  });

  it("iPhone: take still reads and deletes the file in any build", () => {
    const take = body(read(RING_SWIFT), "public static func take(");
    expect(take).not.toMatch(/#if/);
    expect(take).toMatch(/removeItem\(at: url\)/);
  });
});

describe("the iPhone's call-audio trace", () => {
  const source = read(AUDIO_SWIFT);

  it("its writer's whole body is inside #if DEBUG", () => {
    const trace = body(source, "private func trace(");
    expect(trace).toMatch(/#if DEBUG/);
    expect(releaseOnly(trace)).not.toMatch(/write|FileHandle|traceFileName|cachesDirectory/);
  });

  it("a release build removes the file an earlier build left, at the first install", () => {
    const remove = body(source, "private func removeTraceFileOfEarlierBuilds(");
    expect(remove).toMatch(/#if !DEBUG[\s\S]*removeItem\(at: url\)[\s\S]*#endif/);
    expect(remove).toMatch(/appendingPathComponent\(Self\.traceFileName\)/);
    expect(source).toMatch(/private static let traceFileName = "call-audio-trace\.log"/);
    const install = body(source, "func install(");
    expect(install).toMatch(/guard first else \{ return \}\s*removeTraceFileOfEarlierBuilds\(\)/);
  });

  it("no other place writes the file", () => {
    const outside = source.replace(body(source, "private func trace("), "");
    expect(outside).not.toMatch(/\.write\(to:|FileHandle\(forUpdating/);
  });
});
