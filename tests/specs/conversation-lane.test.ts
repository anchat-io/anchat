/**
 * One send or edit per conversation at a time.
 *
 * Three edits saved in a row raced for one group's sender chain through the
 * optimistic retry, and the last lost three times: "Error editing message".
 * Queued per conversation, they run one after the other, in order.
 */
import { inConversationLane } from "@/data/repositories/ConcurrentStateWrite";

const tick = () => new Promise<void>(r => setTimeout(r, 0));

it("runs one at a time per conversation, in the order asked", async () => {
  const events: string[] = [];
  let inside = 0;
  let most = 0;
  const write = (name: string) =>
    inConversationLane("g-1", async () => {
      inside++;
      most = Math.max(most, inside);
      events.push(`start ${name}`);
      await tick();
      await tick();
      events.push(`end ${name}`);
      inside--;
      return name;
    });
  const results = await Promise.all([write("e1"), write("e2"), write("e3")]);
  // MUTATION: no lane — all three inside at once, the race the retry lost.
  expect(most).toBe(1);
  expect(events).toEqual(["start e1", "end e1", "start e2", "end e2", "start e3", "end e3"]);
  expect(results).toEqual(["e1", "e2", "e3"]);
});

it("does not hold one conversation behind another", async () => {
  const order: string[] = [];
  let releaseSlow!: () => void;
  const slow = inConversationLane("g-1", async () => {
    await new Promise<void>(r => (releaseSlow = r));
    order.push("g-1");
  });
  await inConversationLane("dm-2", async () => {
    order.push("dm-2");
  });
  // MUTATION: one lane for everything — a send in one chat waits on another.
  expect(order).toEqual(["dm-2"]);
  releaseSlow();
  await slow;
  expect(order).toEqual(["dm-2", "g-1"]);
});

it("a write that fails lets the next one run", async () => {
  const failing = inConversationLane("g-1", async () => {
    throw new Error("encrypt failed");
  });
  const next = inConversationLane("g-1", async () => "ran");
  await expect(failing).rejects.toThrow("encrypt failed");
  // MUTATION: the lane not released on a throw — every later send hangs.
  await expect(next).resolves.toBe("ran");
});
