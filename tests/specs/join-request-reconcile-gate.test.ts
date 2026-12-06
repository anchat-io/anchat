/**
 * The join-request reconcile waits for the device to act for its
 * account.
 *
 * Right after the iPhone was admitted (`sync.device_admitted`) the alert called
 * `device.join-list` before `device_session.bound` and got DEVICE_UNBOUND
 * (`joinRequestAlert.reconcile_failed`, seen on phones). Listed
 * and not bound, the router refuses everything but a few calls; `serving` is
 * `useDeviceServing` — account live AND member AND session bound.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { startJoinRequestReconcile } from "@/presentation/hooks/joinRequestReconcileGate";

function harness(serving: boolean) {
  const reconcile = jest.fn().mockResolvedValue(undefined);
  const onFailure = jest.fn();
  const foreground: Array<() => void> = [];
  const unsubscribe = jest.fn();
  const stop = startJoinRequestReconcile({
    serving,
    reconcile,
    onFailure,
    onForeground: listener => {
      foreground.push(listener);
      return unsubscribe;
    },
  });
  return { reconcile, onFailure, foreground, unsubscribe, stop };
}

describe("the join-request reconcile", () => {
  it("does not run, and does not listen, before the device acts for its account", () => {
    const h = harness(false);

    // MUTATION: dropping the `serving` guard asks the server while unbound.
    expect(h.reconcile).not.toHaveBeenCalled();
    expect(h.foreground).toHaveLength(0);
    expect(() => h.stop()).not.toThrow();
  });

  it("runs once the device acts, and again on every return to the foreground", () => {
    const h = harness(true);

    expect(h.reconcile).toHaveBeenCalledTimes(1);
    h.foreground[0]();
    expect(h.reconcile).toHaveBeenCalledTimes(2);
  });

  it("runs when the binding lands: not at first, then once serving turns true", () => {
    // `useDeviceServing` flips false -> true when the session is bound, and the
    // component's effect starts the reconcile again with the new value.
    const before = harness(false);
    expect(before.reconcile).not.toHaveBeenCalled();
    before.stop();

    const after = harness(true);
    expect(after.reconcile).toHaveBeenCalledTimes(1);
  });

  it("stops listening when stopped", () => {
    const h = harness(true);
    h.stop();
    expect(h.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("reports a failed reconcile by name instead of swallowing it", async () => {
    const reconcile = jest.fn().mockRejectedValue(new Error("boom"));
    const onFailure = jest.fn();
    startJoinRequestReconcile({
      serving: true,
      reconcile,
      onFailure,
      onForeground: () => () => {},
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(onFailure).toHaveBeenCalledWith(expect.objectContaining({ message: "boom" }));
  });
});

describe("the alert is fed the serving gate, never the roster alone", () => {
  const alert = readFileSync(
    join(__dirname, "..", "..", "src/features/settings/components/JoinRequestAlert.tsx"),
    "utf8",
  );

  it("takes `serving` from useDeviceServing and gives it to the list and the reconcile", () => {
    // MUTATION: `standing?.kind === "member"` — a member whose session is not
    // bound yet starts the reconcile and is refused (DEVICE_UNBOUND).
    expect(alert).toContain("const serving = useDeviceServing(userId || undefined);");
    expect(alert).toContain("useJoinRequests(serving)");
    expect(alert).toContain("serving,\n        reconcile,");
    expect(alert).toContain("if (!serving) return null;");
    expect(alert).not.toContain("useThisDeviceStanding");
  });
});
