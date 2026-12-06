/**
 * A person added again to the SAME group call after declining it. The device remembered the calls it
 * declined by id and ended every later push of that id at once; a
 * group call keeps its id across re-invitations. Each ring of a group call now
 * has a CallKit UUID of its own (callKitRing.ts), and the memory of declines is
 * keyed by that UUID: the declined ring's own push derives the same UUID and is
 * swallowed, a later invitation derives another and rings, and a 1:1 call (its
 * UUID its id) is as before.
 *
 * The REAL DeclinedRings and derivation; the Android CallNotifications.kt, which
 * keys its cancels by the invitation's timestamp and is native, held by its
 * source.
 *
 * MUTATIONS (each fails the named case, on a Jest-mapped copy):
 *   - the memory keyed by the call id (meshRingUuid not used)      → "a newer invitation of the same group call rings"
 *   - swallows() lets the declined ring's own push through          → "the declined ring's own push is still swallowed"
 *   - a 1:1 push of a declined id rings                             → "a 1:1 call declined never rings again"
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DeclinedRings } from "@/calling/native/declinedRings";
import { callKitUuidOf } from "@/calling/native/callKitRing";

const ROOT = join(__dirname, "..", "..");
const G = "53179d38-91f7-4714-8242-b02ceb97b3e6";
const ringUuid = (ringId: string) => callKitUuidOf(G, { kind: "mesh", ringId });

it("a newer invitation of the same group call rings", () => {
  const d = new DeclinedRings(32);
  d.declined(ringUuid("2026-11-08T14:03:21.517Z"));
  expect(d.swallows(ringUuid("2026-11-08T14:04:02.090Z"))).toBe(false);
  // Declined again, on the new ring: that ring is the one swallowed now.
  d.declined(ringUuid("2026-11-08T14:04:02.090Z"));
  expect(d.swallows(ringUuid("2026-11-08T14:04:02.090Z"))).toBe(true);
});

it("the declined ring's own push is still swallowed, whatever the case of its UUID", () => {
  const d = new DeclinedRings(32);
  const uuid = ringUuid("2026-11-08T14:03:21.517Z");
  d.declined(uuid.toUpperCase());
  expect(d.swallows(uuid)).toBe(true);
  expect(d.swallows(uuid)).toBe(true);
});

it("a 1:1 call declined never rings again", () => {
  const d = new DeclinedRings(32);
  d.declined(callKitUuidOf("c1", { kind: "direct" }));
  expect(d.swallows("c1")).toBe(true);
  expect(d.swallows("other")).toBe(false);
});

it("keeps a bounded memory, oldest out", () => {
  const d = new DeclinedRings(2);
  d.declined("a");
  d.declined("b");
  d.declined("c");
  expect(d.swallows("a")).toBe(false);
  expect(d.swallows("c")).toBe(true);
});

it("both native surfaces judge a group ring by its invitation, not its id alone", () => {
  const ios = readFileSync(join(ROOT, "src/calling/native/CallKeepService.ios.ts"), "utf8");
  // The push is judged by the UUID it was reported under, a group ring's own.
  expect(ios).toMatch(/const callUUID = callKitUuidOf\(payload\.callId, ring\);/);
  expect(ios).toMatch(/this\.declined\.swallows\(callUUID\)/);
  expect(ios).toMatch(/this\.declined\.declined\(callUUID\)/);
  const android = readFileSync(
    join(
      ROOT,
      "modules/anchat-ntfy/android/src/main/java/expo/modules/anchatntfy/CallNotifications.kt",
    ),
    "utf8",
  );
  expect(android).toMatch(
    /if \(!group \|\| ts <= \(cancelledRingTs\[callId\] \?: 0L\)\) return true/,
  );
  expect(android.match(/suppressedAsCancelled\(envelope, callId\)/g)).toHaveLength(2);
  expect(android).toMatch(/cancelledRingTs\[callId\] = groupRingTs\[callId\] \?: 0L/);
});
