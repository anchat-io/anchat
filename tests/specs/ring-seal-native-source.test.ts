/**
 * The ring seal's Swift and Kotlin openers, held at the source (they cannot run
 * under Node; a native build compiles them, and a debug build runs their self-test on each phone).
 *
 *   - the self-tests embed case 0 of tests/vectors/ring-seal.json exactly (`ring-vectors-native.mjs
 *     --check`), and the case they embed is the one ringSeal.ts seals and opens;
 *   - both openers use the protocol's labels and sizes, ChaCha20-Poly1305 with the AAD apart, try every
 *     key, and refuse a seal naming a caller its key was not made for;
 *   - both modules expose the AEAD to JS and run the self-test at start in a debug build only;
 *   - both directories read `ringKeys` and `ringMailboxId`, and a malformed entry is an error.
 *
 * MUTATIONS (each fails the named case):
 *   - a vector value edited in one self-test                → "the self-tests embed case 0 of the vectors"
 *   - the caller check dropped in Swift or Kotlin            → "open every key, and refuse a caller the key was not made for"
 *   - the self-test run in a release build                   → "both modules expose the AEAD and self-test in debug only"
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
  LABEL_RING,
  LOCKED_RING_UUID_LABEL,
  RING_NONCE_BYTES,
  RING_PLAIN_BYTES,
  RING_TAG_BYTES,
} from "@/data/crypto/v2/ringSeal";

const ROOT = join(__dirname, "..", "..");
const read = (...p: string[]) => readFileSync(join(ROOT, ...p), "utf8");
const IOS = ["modules", "anchat-notify", "ios"];
const ANDROID = [
  "modules",
  "anchat-notify",
  "android",
  "src",
  "main",
  "java",
  "expo",
  "modules",
  "anchatnotify",
];
const ANDROID_DEBUG = [
  "modules",
  "anchat-notify",
  "android",
  "src",
  "debug",
  "java",
  "expo",
  "modules",
  "anchatnotify",
];
const ANDROID_RELEASE = [
  "modules",
  "anchat-notify",
  "android",
  "src",
  "release",
  "java",
  "expo",
  "modules",
  "anchatnotify",
];
const NTFY = [
  "modules",
  "anchat-ntfy",
  "android",
  "src",
  "main",
  "java",
  "expo",
  "modules",
  "anchatntfy",
];

const swift = read(...IOS, "RingSeal.swift");
const kotlin = read(...ANDROID, "RingSeal.kt");

describe("the self-tests embed case 0 of the vectors", () => {
  it("ring-vectors-native.mjs --check passes", () => {
    const out = execFileSync(
      "node",
      [join(ROOT, "scripts", "ring-vectors-native.mjs"), "--check"],
      {
        encoding: "utf8",
      },
    );
    expect(out).toContain("the Swift and Kotlin self-tests embed case 0");
  });

  it("embeds the same values in both, and they are case 0's", () => {
    const vectors = JSON.parse(read("tests", "vectors", "ring-seal.json")) as {
      cases: { r_b64: string; key_b64: string; mailbox_id: string; locked_uuid: string }[];
    };
    const c = vectors.cases[0]!;
    for (const [file, line] of [
      [read(...IOS, "RingSealSelfTest.swift"), (k: string, v: string) => `"${k}": "${v}",`],
      [
        read(...ANDROID_DEBUG, "RingSealSelfTest.kt"),
        (k: string, v: string) => `"${k}" to "${v}",`,
      ],
    ] as const) {
      expect(file).toContain(line("r_b64", c.r_b64));
      expect(file).toContain(line("key_b64", c.key_b64));
      expect(file).toContain(line("mailbox_id", c.mailbox_id));
      expect(file).toContain(line("locked_uuid", c.locked_uuid));
    }
  });
});

describe("the openers follow the protocol", () => {
  it("use its labels and sizes", () => {
    expect(swift).toContain(`public static let label = "${LABEL_RING}"`);
    expect(swift).toContain(`static let lockedUUIDLabel = "${LOCKED_RING_UUID_LABEL}"`);
    expect(swift).toContain(`public static let plainBytes = ${RING_PLAIN_BYTES}`);
    expect(swift).toContain(`public static let nonceBytes = ${RING_NONCE_BYTES}`);
    expect(swift).toContain(`public static let tagBytes = ${RING_TAG_BYTES}`);
    expect(kotlin).toContain(`const val LABEL = "${LABEL_RING}"`);
    expect(kotlin).toContain(`private const val LOCKED_UUID_LABEL = "${LOCKED_RING_UUID_LABEL}"`);
    expect(kotlin).toContain(`const val PLAIN_BYTES = ${RING_PLAIN_BYTES}`);
    expect(kotlin).toContain(`const val NONCE_BYTES = ${RING_NONCE_BYTES}`);
    expect(kotlin).toContain(`const val TAG_BYTES = ${RING_TAG_BYTES}`);
  });

  it("seal with ChaCha20-Poly1305, the AAD apart", () => {
    expect(swift).toContain("ChaChaPoly.seal(");
    expect(swift).toContain("authenticating: aad");
    expect(kotlin).toContain('TRANSFORMATION = "ChaCha20/Poly1305/NoPadding"');
    expect(kotlin).toContain("cipher.updateAAD(aad)");
    // A bad tag is "this key does not open it", never a crash or a provider failure read as it.
    expect(kotlin).toContain("catch (_: AEADBadTagException)");
  });

  it("open every key, and refuse a caller the key was not made for", () => {
    expect(swift).toMatch(/for entry in keys \{[\s\S]*?continue \}/);
    expect(swift).toContain(
      "guard opened.callerUserId == entry.peerUserId else { throw Failure.callerMismatch }",
    );
    expect(kotlin).toContain(
      "if (opened.callerUserId != entry.peerUserId) throw Failure.CallerMismatch()",
    );
    // The padding must be zero.
    expect(swift).toContain("allSatisfy({ $0 == 0 })");
    expect(kotlin).toContain('throw Failure.PlainMalformed("the padding is not zero")');
  });

  it("refuse a 1:1 ring whose call id is no canonical lower-case UUID", () => {
    // MUTATION: any id passed on — PushKit reports a call under a UUID iOS cannot read.
    expect(swift).toContain(
      'guard isP2pCallId(callId) else { throw Failure.plainMalformed("p2p call_id") }',
    );
    expect(swift).toContain("guard groups.map(\\.count) == [8, 4, 4, 4, 12] else { return false }");
    expect(swift).toContain('return s != "00000000-0000-0000-0000-000000000000"');
    expect(kotlin).toContain(
      'if (!isP2pCallId(callId)) throw Failure.PlainMalformed("p2p call_id")',
    );
    expect(kotlin).toContain(
      'Regex("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")',
    );
    expect(kotlin).toContain('s != "00000000-0000-0000-0000-000000000000"');
  });

  it("the Swift opener imports no ExpoModulesCore: the AppDelegate calls it", () => {
    expect(swift).not.toContain("import ExpoModulesCore");
    expect(read(...IOS, "RingSealSelfTest.swift")).not.toContain("import ExpoModulesCore");
  });
});

describe("both modules expose the AEAD and self-test in debug only", () => {
  it("iOS", () => {
    const mod = read(...IOS, "AnchatNotifyModule.swift");
    expect(mod).toContain('AsyncFunction("ringAeadSeal")');
    expect(mod).toContain('AsyncFunction("ringAeadOpen")');
    expect(mod).toMatch(
      /OnCreate \{\s*#if DEBUG[\s\S]*RingSealSelfTest\.run\(\)[\s\S]*ring\.selftest_failed[\s\S]*#endif/,
    );
  });

  it("Android", () => {
    const mod = read(...ANDROID, "AnchatNotifyModule.kt");
    expect(mod).toContain('AsyncFunction("ringAeadSeal")');
    expect(mod).toContain('AsyncFunction("ringAeadOpen")');
    // At module start through the debug source set's checks; the release set's are empty, and
    // the self-test is in the debug set alone.
    expect(mod).toMatch(/OnCreate \{ DebugChecks\.atModuleStart\(\) \}/);
    expect(read(...ANDROID_DEBUG, "DebugChecks.kt")).toMatch(
      /when \(val outcome = RingSealSelfTest\.run\(\)\)[\s\S]*ring\.selftest_failed/,
    );
    // MUTATION: the self-test in the main set — a release build carries it.
    expect(read(...ANDROID_RELEASE, "DebugChecks.kt")).not.toMatch(/RingSealSelfTest|selftest/);
    expect(existsSync(join(ROOT, ...ANDROID, "RingSealSelfTest.kt"))).toBe(false);
  });

  it("the JS module names them", () => {
    const index = read("modules", "anchat-notify", "src", "index.ts");
    expect(index).toContain("export function ringAeadSeal(");
    expect(index).toContain("export function ringAeadOpen(");
  });
});

describe("the directories read the ring keys", () => {
  it("iOS: ringKeys and ringMailboxId, a malformed one an error", () => {
    const dir = read(...IOS, "NotificationDirectory.swift");
    expect(dir).toContain('ringKeys: try ringKeyList(root["ringKeys"])');
    expect(dir).toContain('ringMailboxId: try ringMailbox(root["ringMailboxId"])');
    expect(dir).toContain('entry["peer_user_id"] as? String');
    expect(dir).toContain("key.count == 32");
  });

  it("Android: ringKeys and ringMailboxId, a malformed one makes the directory unreadable", () => {
    const dir = read(...NTFY, "WakeDirectory.kt");
    expect(dir).toContain("val ringKeys = ringKeysOf(root) ?: return null");
    expect(dir).toContain('entry?.optString("peer_user_id")');
    expect(dir).toContain('root.has("ringMailboxId")');
  });
});

describe("the Android ring path", () => {
  const calls = read(...NTFY, "CallNotifications.kt");
  const ring = calls.slice(
    calls.indexOf("private fun handleRing("),
    calls.indexOf("private fun handleInvite("),
  );

  it("maps the tag, refuses another account, opens with the directory's keys, and logs no id", () => {
    expect(ring).toContain("PushTagStore.accountFor(ctx, tag)");
    expect(ring).toContain("WakeDirectory.loadForActive(ctx, account, active)");
    expect(ring).toContain("RingSeal.open(r, mailboxId, directory.ringKeys)");
    expect(ring).toContain("ring.unopened_locked");
    expect(ring).toContain("um.isUserUnlocked");
    expect(ring).not.toMatch(
      /Log\.[iwed]\([^\n]*\$\{?(account|tag|o\.callId|opened\.callId|opened\.callerUserId)\b/,
    );
  });

  it("a ring.end ends only the ring of its call from its caller, or the account's own", () => {
    const judge = calls.slice(
      calls.indexOf("private fun endsItsRing("),
      calls.indexOf("/** The call envelope of an opened ring"),
    );
    // MUTATION: the end applied by call id alone — any contact who learns a call id ends it.
    expect(ring).toContain("if (!start && !endsItsRing(ctx, opened, account, logTag)) return");
    expect(judge).toContain("val own = opened.callerUserId == account");
    expect(judge).toContain("if (own) return true");
    expect(judge).toContain(
      // By the ring, a group call's invitation included.
      "val ringing = RingMemory.ringingCaller(ctx, opened.callId, opened.ringId)",
    );
    expect(judge).toContain("if (ringing != opened.callerUserId) {");
    expect(judge).toContain("call.ring_end_caller_mismatch");
    // The ring's caller is kept (persisted for the ring window) when an opened
    // ring is handed in, and dropped when it stops.
    expect(calls).toContain(
      "RingMemory.ringing(ctx, callId, ringIdOfEnvelope(envelope), ringCaller)",
    );
    expect(calls).toContain("RingMemory.forgetRinging(ctx, callId)");
  });

  it("a locked ring is posted with no name under the ring's locked id", () => {
    expect(calls).toContain("val callId = RingSeal.lockedCallId(r)");
    expect(calls).toContain('private const val LOCKED_TITLE = "Incoming call"');
    expect(calls).toContain(
      "val callerName = if (locked) LOCKED_TITLE else callerNameOf(ctx, envelope)",
    );
  });
});
