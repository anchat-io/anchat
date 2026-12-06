/**
 * An optimistic send that could not be written is not a sent message.
 *
 * `useMessages.sendMessage` swallowed a failed local write and still returned a
 * message, so the attachments hook went on to spend the picked copies of one
 * that never persisted. `persistOptimisticSend` makes the outcome a value: the
 * placeholder is marked FAILED, what the send sealed is removed, and the caller
 * is told.
 */
import { persistOptimisticSend } from "@/presentation/hooks/optimisticPersist";

jest.mock("@/infrastructure/logger", () => ({
  logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

const attachments = [
  { attachment_id: "a1", local_uri: "file:///own/a1.jpg" },
  { attachment_id: "a2", local_uri: "file:///own/a2.jpg" },
];

function args(over: Partial<Parameters<typeof persistOptimisticSend>[0]> = {}) {
  const calls = { failed: 0, discarded: [] as unknown[] };
  return {
    calls,
    args: {
      write: async () => {},
      markFailed: () => void (calls.failed += 1),
      attachments,
      accountId: "me",
      discardUnsent: async (a: unknown[], account: string) =>
        void calls.discarded.push([a, account]),
      ...over,
    },
  };
}

it("says true and removes nothing when the message was written", async () => {
  const { args: a, calls } = args();
  expect(await persistOptimisticSend(a)).toBe(true);
  expect(calls.failed).toBe(0);
  expect(calls.discarded).toEqual([]);
});

it("says false, marks the placeholder FAILED and removes what was sealed when the write fails", async () => {
  const { args: a, calls } = args({
    write: async () => {
      throw new Error("This conversation is no longer on this device");
    },
  });
  // MUTATION: the failure swallowed into a "written" — the caller spends the
  // picked copies of a message that never persisted.
  expect(await persistOptimisticSend(a)).toBe(false);
  expect(calls.failed).toBe(1);
  expect(calls.discarded).toEqual([[attachments, "me"]]);
});

it("a text with no attachments removes nothing", async () => {
  const { args: a, calls } = args({
    attachments: [],
    write: async () => {
      throw new Error("x");
    },
  });
  expect(await persistOptimisticSend(a)).toBe(false);
  expect(calls.failed).toBe(1);
  expect(calls.discarded).toEqual([]);
});

it("a cleanup that fails is said and does not turn the answer into a throw", async () => {
  const { args: a } = args({
    write: async () => {
      throw new Error("x");
    },
    discardUnsent: async () => {
      throw new Error("disk");
    },
  });
  await expect(persistOptimisticSend(a)).resolves.toBe(false);
});
