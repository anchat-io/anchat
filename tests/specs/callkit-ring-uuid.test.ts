/**
 * Each ring of a group call has a CallKit UUID of its own.
 *
 * A group call keeps its id across re-invitations and CallKit remembers a UUID
 * the user declined: under the call id, iOS refused every later ring of the
 * same call. The UUID is derived from the call id and the
 * invitation (the server's invited_at, the push's `startedAt`), the same way in
 * JS (callKitRing.ts) and in the AppDelegate (written by
 * plugins/withPushKitAppDelegate.js), held to tests/vectors/callkit-mesh-ring-uuid.json,
 * which was computed with Python (an implementation independent of both). A 1:1
 * call's UUID stays its call id.
 *
 * MUTATIONS (each fails the named case, on a Jest-mapped copy):
 *   - the call id not lower-cased before hashing          → "derives every vector, and agrees with node's own SHA-256"
 *   - the version or variant bits not set                 → "derives every vector, and agrees with node's own SHA-256"
 *   - a 1:1 call given a derived UUID                     → "a 1:1 call's UUID is its call id, byte for byte"
 *   - a mesh push without its invitation read as 1:1      → "a group push names its ring, and one without its invitation is refused"
 *   - the AppDelegate reports under the call id           → "the AppDelegate derives the same UUID from the same fields, and reports under it"
 *   - the plugin keeps an older delegate without a word   → "the plugin refuses to keep an older delegate"
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  MESH_RING_UUID_LABEL,
  callKitUuidOf,
  meshRingUuid,
  reportedUuidOfPush,
  ringOfPush,
} from "@/calling/native/callKitRing";

const ROOT = join(__dirname, "..", "..");
const vectors = JSON.parse(
  readFileSync(join(ROOT, "tests/vectors/callkit-mesh-ring-uuid.json"), "utf8"),
) as {
  label: string;
  cases: { name: string; call_id: string; ring_id: string; uuid: string }[];
};

// eslint-disable-next-line @typescript-eslint/no-require-imports
const pushKit = require(join(ROOT, "plugins/withPushKitAppDelegate.js")) as {
  modifyAppDelegate(contents: string): string;
};

/** The same derivation over node's SHA-256: the spec's own reading of RFC 9562 §5.8. */
function nodeDerive(callId: string, ringId: string): string {
  const input = Buffer.concat([
    Buffer.from(MESH_RING_UUID_LABEL),
    Buffer.from([0]),
    Buffer.from(callId.toLowerCase()),
    Buffer.from([0]),
    Buffer.from(ringId),
  ]);
  const b = createHash("sha256").update(input).digest().subarray(0, 16);
  b[6] = (b[6]! & 0x0f) | 0x80;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

it("derives every vector, and agrees with node's own SHA-256", () => {
  expect(vectors.label).toBe(MESH_RING_UUID_LABEL);
  expect(vectors.cases.length).toBeGreaterThanOrEqual(4);
  for (const c of vectors.cases) {
    expect([c.name, meshRingUuid(c.call_id, c.ring_id)]).toEqual([c.name, c.uuid]);
    expect(nodeDerive(c.call_id, c.ring_id)).toBe(c.uuid);
    // Version 8, RFC 9562 variant: never equal to a call id (version 4).
    expect(c.uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  }
  // Two invitations of one call are two rings; one invitation is one ring.
  const [first, again, upper] = vectors.cases;
  expect(first!.uuid).not.toBe(again!.uuid);
  expect(first!.uuid).toBe(upper!.uuid);
});

it("a 1:1 call's UUID is its call id, byte for byte", () => {
  const id = "7C1D4E5A-1111-4222-8333-444455556666";
  expect(callKitUuidOf(id, { kind: "direct" })).toBe(id);
  expect(reportedUuidOfPush({ callId: id, callKind: "p2p", startedAt: "x" }, id)).toBe(id);
});

it("a group push names its ring, and one without its invitation is refused", () => {
  const c = vectors.cases[0]!;
  const push = { callKind: "mesh", callId: c.call_id, startedAt: c.ring_id };
  expect(ringOfPush(push)).toEqual({ kind: "mesh", ringId: c.ring_id });
  expect(reportedUuidOfPush(push, c.call_id)).toBe(c.uuid);
  expect(ringOfPush({ callId: c.call_id, startedAt: c.ring_id })).toEqual({ kind: "direct" });
  expect(() => ringOfPush({ callKind: "mesh", callId: c.call_id })).toThrow(/startedAt/);
  // The AppDelegate must report every push: one without its invitation is
  // reported under the call id, and the app ends it under the same.
  expect(reportedUuidOfPush({ callKind: "mesh" }, c.call_id)).toBe(c.call_id);
});

describe("the AppDelegate the plugin writes", () => {
  const rendered = pushKit.modifyAppDelegate(
    [
      "import Expo",
      "import React",
      "",
      "@UIApplicationMain",
      "public class AppDelegate: ExpoAppDelegate {",
      "  var window: UIWindow?",
      "  public override func application(_ a: UIApplication, didFinishLaunchingWithOptions o: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {",
      "    return super.application(application, didFinishLaunchingWithOptions: launchOptions)",
      "  }",
      "}",
      "",
      "class ReactNativeDelegate: ExpoReactNativeFactoryDelegate {",
      "}",
      "",
    ].join("\n"),
  );

  it("the AppDelegate derives the same UUID from the same fields, and reports under it", () => {
    expect(rendered).toContain("import CryptoKit\n");
    const fn = rendered.slice(
      rendered.indexOf("static func meshRingCallUUID"),
      rendered.indexOf("private static let pushKitLog"),
    );
    // The label, the separators and the order of the fields: the vector's.
    expect(fn).toContain(`var input = Data("${MESH_RING_UUID_LABEL}".utf8)`);
    expect(fn).toMatch(
      /input\.append\(0\)\s*input\.append\(Data\(callId\.lowercased\(\)\.utf8\)\)\s*input\.append\(0\)\s*input\.append\(Data\(ringId\.utf8\)\)/,
    );
    expect(fn).toContain("Array(SHA256.hash(data: input).prefix(16))");
    expect(fn).toContain("b[6] = (b[6] & 0x0f) | 0x80");
    expect(fn).toContain("b[8] = (b[8] & 0x3f) | 0x80");
    expect(fn).toContain("return uuid.uuidString.lowercased()");
    // Its comment points to the vectors it is held to.
    expect(rendered).toContain("tests/vectors/callkit-mesh-ring-uuid.json");

    // An opened group ring gets its ring's UUID (the seal's ring_id); a 1:1 ring the call id.
    expect(rendered).toContain('let ringId = mesh ? opened.ringId : ""');
    expect(rendered).toContain(
      "let callUUID = ringId.isEmpty ? callId : AppDelegate.meshRingCallUUID(callId: callId, ringId: ringId)",
    );
    expect(rendered).toMatch(/RNCallKeep\.reportNewIncomingCall\(\s*callUUID,/);
    // The handle stays the caller (CallKit's recents), never the ring; under the
    // "Nothing" notification setting it is the call's own id.
    expect(rendered).toContain("handle: (callerUserId.isEmpty || !namesShown) ? callId : callerUserId,");
  });

  it("opens the ring push natively and reports every outcome, never the payload's own ids", () => {
    // The push names no call and no caller: everything CallKit is told comes from the opened seal.
    expect(rendered).not.toContain('dict["callId"]');
    expect(rendered).not.toContain('dict["callerUserId"]');
    expect(rendered).toContain('let tag = (dict["t"] as? String) ?? ""');
    expect(rendered).toContain("try PushTagStore.account(forTag: tag)");
    expect(rendered).toContain("try NotificationDirectory.load(accountId: account)");
    expect(rendered).toContain("try RingSeal.open(r: r, mailboxId: mailboxId, keys: keys)");
    // Locked is told apart from a failure by whether protected data is available.
    expect(rendered).toContain("let lockedNow = !UIApplication.shared.isProtectedDataAvailable");
    expect(rendered).toContain("let lockedUUID = RingSeal.lockedCallUUID(r: r)");
    expect(rendered).toContain('"ring.unopened_locked: ');
    // Every other outcome is still reported (iOS kills an app that does not) and ended at once.
    expect(rendered.match(/reportUnringable\(reason: 1, completion: completion\)/g)).toHaveLength(
      2,
    );
    expect(rendered).toMatch(
      /withCompletionHandler: \{\s*\/\/ 1 = CXCallEndedReason\.failed[^\n]*\n\s*RNCallKeep\.endCall\(withUUID: uuid, reason: reason\)\s*completion\(\)/,
    );
    // A stale ring is reported and ended unanswered, never rung.
    expect(rendered).toContain("RNCallKeep.endCall(withUUID: callUUID, reason: 3)");
    // No id or name in the log: only the outcome's text.
    expect(rendered).not.toMatch(
      /pushKitLog\.[a-z]+\([^\n]*\\\((callId|callerUserId|account|callerName|tag)\b/,
    );
  });

  it("the plugin refuses to keep an older delegate", () => {
    expect(pushKit.modifyAppDelegate(rendered)).toBe(rendered);
    const older = rendered.replace(/RNCallKeep\.reportNewIncomingCall\(\s*callUUID,/, m =>
      m.replace("callUUID", "callId"),
    );
    expect(() => pushKit.modifyAppDelegate(older)).toThrow(/expo prebuild --clean/);
  });
});
