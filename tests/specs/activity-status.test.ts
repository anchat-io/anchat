/**
 * One rule for how every activity row says where a transaction stands (src/features/wallet/activityStatus.ts).
 */
import { activityStatusView } from "@/features/wallet/activityStatus";

it("not seen yet and not sent never look alike", () => {
  const unseen = activityStatusView("unseen");
  const notSent = activityStatusView("not_sent");
  // MUTATION: one label for both — "may still land" and "never will" merge.
  expect(unseen.label).not.toBe(notSent.label);
  expect(unseen.busy).toBe(true);
  expect(notSent.busy).toBe(false);
});

it("a send that did not go out is not shown as one that did", () => {
  // MUTATION: the amount shown like a sent one.
  expect(activityStatusView("not_sent").struck).toBe(true);
  expect(activityStatusView("failed").struck).toBe(true);
  expect(activityStatusView("confirmed").struck).toBe(false);
  expect(activityStatusView("pending").struck).toBe(false);
});

it("only a transaction in flight spins", () => {
  expect(activityStatusView("pending").busy).toBe(true);
  expect(activityStatusView("confirmed").busy).toBe(false);
  expect(activityStatusView("confirmed").color).toBeNull();
});
