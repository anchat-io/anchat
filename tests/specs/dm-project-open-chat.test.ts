/**
 * An open chat hears its DM's state change (iPhone 13): the chat reads its
 * conversation on `conversation_meta_changed:<id>` and its participants on
 * `participants_changed:<id>`, so `projectDm` emits both beside the list's
 * `conversations_changed`. Without them an accept left "Waiting for … to accept"
 * on screen until the chat was opened again.
 */
import { projectDm } from "@/core/use-cases/dm/dmRelation";

function fakeTx() {
  const emitted: string[] = [];
  const tx = {
    execute: async () => ({ rowsAffected: 0 }),
    get: async () => null,
    getAll: async () => [],
    emit: (name: string) => {
      emitted.push(name);
    },
  };
  return { tx, emitted };
}

it.each(["active", "requested_out", "requested_in"] as const)(
  "a DM projected %s tells the open chat",
  async state => {
    const { tx, emitted } = fakeTx();
    await projectDm(tx as never, {
      selfUserId: "me",
      peerUserId: "peer",
      conversationId: "conv-1",
      state,
      at: "2026-11-26T00:00:00.000Z",
    });
    expect(emitted).toEqual(
      expect.arrayContaining([
        "conversations_changed",
        "conversation_meta_changed:conv-1",
        "participants_changed:conv-1",
      ]),
    );
  },
);
