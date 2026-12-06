/**
 * The conversation reconcile runs only on a device of the account, and runs the
 * moment it becomes one — the twin of the presence seed's rule
 * (presence-seed-membership.test.ts).
 */
import { wireConversationReconcile } from "@/infrastructure/sync/reconcileConversations";
import { inlineJobs } from "../helpers/jobs";

function harness(state: string) {
  const asked: string[] = [];
  let member = false;
  const admitted = new Set<() => void>();
  const stateHandlers = new Set<(s: string) => void>();
  const rpc = {
    getConnectionState: () => state,
    onStateChange: (h: (s: string) => void) => {
      stateHandlers.add(h);
      return () => stateHandlers.delete(h);
    },
  };
  const infra = {
    rpc: {
      invoke: async (op: string) => {
        asked.push(op);
        return { conversations: [] };
      },
    },
  };
  const dispose = wireConversationReconcile(
    rpc as never,
    () => infra as never,
    () => member,
    listener => {
      admitted.add(listener);
      return () => admitted.delete(listener);
    },
    inlineJobs,
  );
  return {
    asked,
    dispose,
    admit: () => {
      member = true;
      for (const l of admitted) l();
    },
    setState: (s: string) => {
      state = s;
      for (const h of stateHandlers) h(s);
    },
    listeners: () => admitted.size,
  };
}

const flush = () => new Promise(r => setTimeout(r, 0));

it("does not reconcile while this device is not a member", async () => {
  const h = harness("connected");
  h.setState("reconnecting");
  h.setState("connected");
  await flush();
  expect(h.asked).toEqual([]);
});

it("reconciles the moment this device is admitted while connected", async () => {
  const h = harness("connected");
  h.admit();
  await flush();
  expect(h.asked).toEqual(["conversation.sync-summary"]);
});

it("waits for the connect when admitted while disconnected", async () => {
  const h = harness("reconnecting");
  h.admit();
  await flush();
  expect(h.asked).toEqual([]);
  h.setState("connected");
  await flush();
  expect(h.asked).toEqual(["conversation.sync-summary"]);
});

it("stops listening for admission when disposed", () => {
  const h = harness("connected");
  expect(h.listeners()).toBe(1);
  h.dispose();
  expect(h.listeners()).toBe(0);
});
