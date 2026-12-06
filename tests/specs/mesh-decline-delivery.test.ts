/**
 * A group ring declined on the lock screen reaches the server now, not when the app next runs.
 *
 * The decline is `group-call.decline` on a call cap, proven by the
 * seat's secret: it waits (`meshDeclines`) for the ring's sealed deposit to open
 * and leaves then (`MeshCalls.onRing`). The delivery is the WAIT, inside the
 * background time the caller holds: until the decline settled, or the time is up.
 *
 * MUTATIONS (each fails the named case, on a Jest-mapped copy):
 *   - the wait answers before the decline settled            → "waits for the decline to reach the server, then says so"
 *   - a refusal for good read as sent                        → "says the server refused it for good"
 *   - the wait never gives the time back                     → "gives the time back when it runs out"
 *   - a decline taken for another account than the infra's   → "sends nothing as another account"
 *   - a noted decline handed to another account              → "a noted decline is taken once, by its own account, while it can still be rung"
 *   - a settle that came before the wait not kept            → "a decline settled before its wait began is read as settled"
 */
jest.mock("@/infrastructure/CompositionRoot", () => ({ tryGetLocalFirstInfra: () => null }));

import { deliverMeshDeclineNow } from "@/calling/managers/declineDelivery";
import {
  MESH_DECLINE_HOLD_MS,
  clearMeshDeclines,
  noteMeshDecline,
  settleMeshDecline,
  takeMeshDecline,
} from "@/calling/mesh/meshDeclines";

const SEAT = "a".repeat(32);
const decline = { callId: "g1", ringId: SEAT, account: "me" };
const deps = { selfUserId: () => "me" };

afterEach(() => {
  clearMeshDeclines();
  jest.useRealTimers();
});

it("waits for the decline to reach the server, then says so", async () => {
  const waiting = deliverMeshDeclineNow(decline, 5_000, deps);
  let settled = false;
  void waiting.then(() => (settled = true));
  await Promise.resolve();
  expect(settled).toBe(false);
  settleMeshDecline("g1", SEAT, "sent");
  expect(await waiting).toBe("sent");
});

it("says the server refused it for good", async () => {
  const waiting = deliverMeshDeclineNow(decline, 5_000, deps);
  settleMeshDecline("g1", SEAT, "refused");
  expect(await waiting).toBe("refused");
});

it("a decline settled before its wait began is read as settled", async () => {
  // The ring opened at the pull the decline asked for, and the decline went,
  // while the call was still being ended here; the wait began after it.
  jest.useFakeTimers();
  settleMeshDecline("g1", SEAT, "sent");
  const waiting = deliverMeshDeclineNow(decline, 5_000, deps);
  let outcome: string | null = null;
  void waiting.then(o => (outcome = o));
  await Promise.resolve();
  await Promise.resolve();
  expect(outcome).toBe("sent");
  // Kept no longer than a decline is held: a ring of long ago says nothing of this one.
  clearMeshDeclines();
  settleMeshDecline("g1", SEAT, "sent", Date.now() - MESH_DECLINE_HOLD_MS - 1);
  const late = deliverMeshDeclineNow(decline, 5_000, deps);
  jest.advanceTimersByTime(5_000);
  expect(await late).toBe("unsent");
});

it("gives the time back when it runs out", async () => {
  jest.useFakeTimers();
  const waiting = deliverMeshDeclineNow(decline, 5_000, deps);
  jest.advanceTimersByTime(5_000);
  expect(await waiting).toBe("unsent");
});

it("sends nothing as another account", async () => {
  expect(await deliverMeshDeclineNow(decline, 5_000, { selfUserId: () => "other" })).toBe(
    "other_account",
  );
});

it("a noted decline is taken once, by its own account, while it can still be rung", () => {
  noteMeshDecline("g1", SEAT, "me", 1_000);
  expect(takeMeshDecline("g1", SEAT, "other", 1_000)).toBe(false);
  noteMeshDecline("g1", SEAT, "me", 1_000);
  expect(takeMeshDecline("g1", SEAT, "me", 1_000)).toBe(true);
  expect(takeMeshDecline("g1", SEAT, "me", 1_000)).toBe(false);
  noteMeshDecline("g1", SEAT, null, 1_000);
  expect(takeMeshDecline("g1", SEAT, "me", 1_000 + MESH_DECLINE_HOLD_MS + 1)).toBe(false);
  noteMeshDecline("g1", SEAT, null, 1_000);
  expect(takeMeshDecline("g1", SEAT, "me", 2_000)).toBe(true);
});
