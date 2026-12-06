/**
 * What a write puts on the wire is what a function reads.
 *
 * Keys no server function reads rode along on five calls: `intent` on
 * `recovery.start`, `pair_code_attempt` on the pair-code rotation, `mute_id` /
 * `pin_id` on unmute / unpin (gone with those calls: a mute and a chat pin are
 * account records), `participant_id` / `cancelled_invite` on the
 * cancel of an invitation, `timestamp` on a room presence ping. Each was checked
 * against the function's request struct and against every local reader of the
 * outbox row; the one a local reader needs (`pair_code_attempt`, read by
 * `replaceTakenPairCode`) stays on the row and is taken off the wire where the
 * flusher completes a row (`completeDeparture`, as a link's rebase generation is).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { makeDeps, makeOutbox, makeRow } from "../helpers/outbox";

const SRC = join(__dirname, "..", "..", "src");

describe("the pair-code attempt stays on the row and off the wire", () => {
  // MUTATION (the strip removed from completeDeparture): the wire carries it.
  it("the flusher sends the rotation without pair_code_attempt", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const outbox = makeOutbox([
      makeRow({
        op: "user-settings.rotate-stealth-code",
        conversation_id: null,
        user_id: "u1",
        payload: JSON.stringify({ user_id: "u1", invite_code: "ABCDEF", pair_code_attempt: 2 }),
      } as never),
    ]);
    const { deps } = makeDeps(outbox, async (_op, payload) => {
      sent.push(payload);
      return { ok: true };
    });
    const flusher = OutboxFlusher.create(deps as never, { maxAttempts: 8, kickDebounceMs: 1 });
    await flusher.start();
    await new Promise(r => setTimeout(r, 30));
    await flusher.stop();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ user_id: "u1", invite_code: "ABCDEF" });
    expect(sent[0]).not.toHaveProperty("pair_code_attempt");
  });
});

describe("the direct calls carry no key their function ignores", () => {
  const read = (rel: string) => readFileSync(join(SRC, rel), "utf8");

  // A scan, as these calls go straight to the socket: their payload is a
  // literal at one call site each. MUTATION (a key put back): its match fails.
  it("recovery.start has no intent, the own status only its status, an invite cancel no flag", () => {
    const recovery = read("core/use-cases/deviceAdmission/recovery.ts");
    const start = recovery.slice(recovery.indexOf('"recovery.start"'));
    expect(start.slice(0, start.indexOf(");"))).not.toMatch(/\bintent\b/);

    // The own status: `presence.set` reads the status alone; the
    // server writes the minute on its own clock. MUTATION: user_id or
    // last_seen put back (the old presence.update payload).
    const settings = read("core/use-cases/settings/index.ts");
    const at = settings.indexOf('"presence.set"');
    expect(at).toBeGreaterThan(-1);
    const ping = settings.slice(at, settings.indexOf("});", at) + 1);
    expect(ping).toMatch(/\{ status: input\.status \}/);
    expect(ping).not.toMatch(/\b(user_id|last_seen|timestamp)\b/);
    expect(settings).not.toContain('"presence.update"');

    const conversation = read("presentation/hooks/useConversation.ts");
    const cancel = conversation.slice(conversation.indexOf(":cancel-invite:"));
    const payload = cancel.slice(cancel.indexOf("payload: {"), cancel.indexOf("},"));
    expect(payload).not.toMatch(/participant_id|cancelled_invite/);
    expect(payload).toMatch(/target_user_id/);
  });
});
