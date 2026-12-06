/**
 * A sender-key reconcile that threw is said by what it was (`WARN senderKeyReconcile.failed … caller is not a participant`
 * right after `conversation.wipes_drained {wiped:1}`).
 *
 * The drain already gates on the server-confirmed acceptance
 * (`senderKeyReconcileGate`) and on `isConversationClosed` BEFORE asking. What
 * is left is a refusal that arrives afterwards: the conversation erased while
 * the reconcile was in flight (the leave's own consequence: info), or the device
 * holding a confirmed membership the server denies (a real divergence: its own
 * WARN name).
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { senderKeyReconcileFailure } from "@/infrastructure/sync/senderKeyReconcileGate";
import { RpcError } from "@/infrastructure/sync/types";

let f: LocalDbFixture;
beforeEach(async () => {
  f = await makeLocalDb();
});
afterEach(async () => {
  await f.close();
});

// The server's refusal by name: the reason, never the words.
const REFUSAL = new RpcError({
  code: "AUTH_FORBIDDEN",
  message: "caller is not a participant of this conversation",
  details: { reason: "not_a_participant" },
});
const fail = (err: unknown) => senderKeyReconcileFailure(f.db as never, "g-1", err);

describe("senderKeyReconcileFailure", () => {
  it("a refusal after the conversation was erased here is closed_meanwhile", async () => {
    await f.db.execute(
      `INSERT INTO conversation_wipes (conversation_id, user_id, reason, member_seq, armed_at)
       VALUES ('g-1', 'me', 'left', NULL, 't')`,
    );
    // MUTATION: skipping the isConversationClosed read answers not_a_participant.
    expect(await fail(REFUSAL)).toBe("closed_meanwhile");
  });

  it("a refusal for a conversation the device still holds is a divergence, named", async () => {
    expect(await fail(REFUSAL)).toBe("not_a_participant");
  });

  it("any other error is a plain failure, whatever the wipe state", async () => {
    await f.db.execute(
      `INSERT INTO conversation_wipes (conversation_id, user_id, reason, member_seq, armed_at)
       VALUES ('g-1', 'me', 'left', NULL, 't')`,
    );
    expect(await fail(new Error("storage is gone"))).toBe("failed");
  });

  it("the words without the reason are not the fact", async () => {
    // MUTATION: matching /not a participant/ on the message again.
    expect(await fail(new Error("caller is not a participant of this conversation"))).toBe(
      "failed",
    );
  });
});

it("the CompositionRoot drain says each outcome under its own name", () => {
  const src = readFileSync(
    resolve(__dirname, "..", "..", "src/infrastructure/CompositionRoot.ts"),
    "utf8",
  );
  expect(src).toContain('logger.info("senderKeyReconcile.closed_meanwhile"');
  expect(src).toContain('logger.warn("senderKeyReconcile.not_a_participant"');
  expect(src).toContain('logStepFailure("senderKeyReconcile.failed"');
  // The divergence is converged, not only said.
  expect(src).toMatch(
    /senderKeyReconcile\.not_a_participant"[^;]*;\s*convergeRefusedMembership\(conversationId\)/,
  );
});
