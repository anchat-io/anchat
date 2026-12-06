/**
 * Whether a person is blocked is read through the write connection.
 *
 * Every caller decides on the answer (a call may ring, the composer is shut),
 * and the chat asks right after `blocked_changed` — when the read connection
 * can still hold the row the unblock just deleted. The chat kept
 * "You blocked this user" after an unblock from the profile opened over it.
 */
import { BlockRepository } from "@/data/repositories/BlockRepository";

/** A read connection still behind the unblock, and a write connection past it. */
function lagging() {
  return {
    get: async () => ({ c: 1 }),
    getFresh: async () => null,
    getAll: async () => [],
  };
}

describe("BlockRepository.isUserBlocked", () => {
  it("answers from the write connection, not one still behind the unblock", async () => {
    // MUTATION: reading with `get` answers true — the stale composer.
    const repo = new BlockRepository(lagging() as never);
    await expect(repo.isUserBlocked("me", "them")).resolves.toBe(false);
  });
});
