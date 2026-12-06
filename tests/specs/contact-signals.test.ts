/**
 * Two signals a contact sends about itself on the delivery plane:
 * `privacy.exempt` (the exceptions it lifted for this account, kept as its
 * exception row) and `tier.changed` (its tier moved: what this device holds of
 * it is dropped, its door is asked again). And the two catalogue types nothing
 * sends or reads are gone, not stubbed.
 */
import { requestDm } from "@/core/use-cases/dm/requestDm";
import { acceptDm } from "@/core/use-cases/dm/acceptDm";
import {
  announceTierChanged,
  exceptionIsAccountRecord,
  setGhostTrailExempt,
  setVoiceMaskExempt,
} from "@/core/use-cases/dm/contactSignals";
import { setWalletCloakExempt } from "@/core/use-cases/wallets/contactWallets";
import type { HandedDoor } from "@/infrastructure/delivery/doorKeeper";
import { deliver, goLive, makeParty, type Party } from "../helpers/w1Party";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const introOf = (p: Party): HandedDoor =>
  JSON.parse(
    (
      p.db.raw.prepare(`SELECT body FROM account_records_local WHERE kind = 'intro'`).get() as {
        body: string;
      }
    ).body,
  );

async function friends(): Promise<{ A: Party; B: Party; conversationId: string }> {
  const A = makeParty("alice");
  const B = makeParty("bob");
  await goLive(A);
  await goLive(B);
  const { conversationId } = await requestDm(
    { peerUserId: B.userId, door: { via: "intro", door: introOf(B), peerTier: "FREE" } },
    A.deps,
  );
  await deliver(A, B);
  await acceptDm({ conversationId }, B.deps);
  await deliver(B, A);
  return { A, B, conversationId };
}

const exceptionOf = (p: Party, conversationId: string, userId: string) =>
  p.db.raw
    .prepare(
      `SELECT ghost_trail_exempt, wallet_cloak_exempt FROM conversation_privacy_exceptions
        WHERE conversation_id = ? AND user_id = ?`,
    )
    .get(conversationId, userId) as
    | { ghost_trail_exempt: number; wallet_cloak_exempt: number }
    | undefined;

const voiceMaskOf = (p: Party, conversationId: string, userId: string) =>
  (
    p.db.raw
      .prepare(
        `SELECT voice_mask_exempt FROM conversation_privacy_exceptions
          WHERE conversation_id = ? AND user_id = ?`,
      )
      .get(conversationId, userId) as { voice_mask_exempt: number } | undefined
  )?.voice_mask_exempt;

const ghostDeps = (p: Party) => ({
  db: p.db as never,
  records: p.records,
  outbox: p.deps.outbox,
  doors: p.doors,
  selfUserId: p.userId,
  privacyExceptions: p.privacyExceptions,
  now: () => p.clock.now,
});

describe("privacy.exempt", () => {
  it("a DM's Ghost Trail exception: the record and the contact's devices told, no door's presence flag", async () => {
    const { A, B, conversationId } = await friends();
    A.ghostTrail.on = true;
    const flagsBefore = A.ops("door.presence-flags").length;
    await setGhostTrailExempt({ conversationId, value: true }, ghostDeps(A));
    // No server op: the server holds no DM to store it on.
    expect(A.ops("conversation.privacy-exception-set")).toHaveLength(0);
    const sent = A.ops("dm.control").filter(
      q => (q.payload as { type: string }).type === "privacy.exempt",
    );
    // MUTATION: the deposit not queued — the contact never learns the exception.
    expect(sent).toHaveLength(1);
    // Online status and last seen stay hidden under Ghost Trail, the excepted contact included.
    // MUTATION: the contact's doors flagged shown — it sees this account online and its last seen.
    expect(A.ops("door.presence-flags")).toHaveLength(flagsBefore);
    await deliver(A, B);
    // MUTATION: no applier — the deposit throws NotWiredError at the pipeline.
    expect(exceptionOf(B, conversationId, A.userId)).toEqual({
      ghost_trail_exempt: 1,
      wallet_cloak_exempt: 0,
    });
    // Taken back: the contact is told, and still no flag moves.
    A.clock.now += 1000;
    await setGhostTrailExempt({ conversationId, value: false }, ghostDeps(A));
    expect(A.ops("door.presence-flags")).toHaveLength(flagsBefore);
    await deliver(A, B);
    expect(exceptionOf(B, conversationId, A.userId)?.ghost_trail_exempt ?? 0).toBe(0);
  });

  it("the Wallet Cloak exception travels the same way, and an older one does not undo a newer", async () => {
    const { A, B, conversationId } = await friends();
    const walletDeps = {
      ...ghostDeps(A),
      own: { tier: async () => "PREMIUM" as const },
    };
    await setWalletCloakExempt({ conversationId, value: true }, walletDeps);
    await deliver(A, B);
    expect(exceptionOf(B, conversationId, A.userId)).toEqual({
      ghost_trail_exempt: 0,
      wallet_cloak_exempt: 1,
    });
    // A deposit set before the one held is stale: the row stays.
    const applier = B.appliers.get("privacy.exempt")!;
    await B.db.runInTransaction(tx =>
      applier.apply(
        {
          type: "privacy.exempt",
          eventId: "e-old",
          body: {
            fields: {
              conversation_id: conversationId,
              ghost_trail: false,
              wallet_cloak: false,
              set_at: 1,
            },
          },
          sender: { userId: A.userId, deviceId: A.deviceId },
          depositedMin: 1,
          mailboxSeq: 9,
          depositKind: 1,
        } as never,
        tx,
      ),
    );
    // MUTATION: no LWW on set_at — a late deposit takes back a newer exception.
    expect(exceptionOf(B, conversationId, A.userId)?.wallet_cloak_exempt).toBe(1);
  });

  it("a DM's Voice Mask exception: the record and the local row, and the contact never told", async () => {
    const { A, B, conversationId } = await friends();
    await setVoiceMaskExempt({ conversationId, value: true }, ghostDeps(A));
    // No server op: the server holds no DM to store it on.
    expect(A.ops("conversation.privacy-exception-set")).toHaveLength(0);
    // MUTATION: a `privacy.exempt` queued for it — the contact learns an exception exists.
    expect(
      A.ops("dm.control").filter(q => (q.payload as { type: string }).type === "privacy.exempt"),
    ).toHaveLength(0);
    // MUTATION: the local row not written — the recorder keeps masking this chat.
    expect(voiceMaskOf(A, conversationId, A.userId)).toBe(1);
    // MUTATION: the record not put — the account's other devices never learn it.
    const held = (await A.doors.listContacts(["active"])).find(
      h => h.contact.conversation_id === conversationId,
    );
    expect(held?.contact.exempt.voice_mask).toBe(true);
    await deliver(A, B);
    expect(exceptionOf(B, conversationId, A.userId)).toBeUndefined();

    // Taken back: the row goes (every flag off), the record says so.
    A.clock.now += 1000;
    await setVoiceMaskExempt({ conversationId, value: false }, ghostDeps(A));
    expect(voiceMaskOf(A, conversationId, A.userId)).toBeUndefined();
    const after = (await A.doors.listContacts(["active"])).find(
      h => h.contact.conversation_id === conversationId,
    );
    expect(after?.contact.exempt.voice_mask).toBe(false);
  });

  it("every exception of a DM is the account's record; a group's stays the server's", () => {
    // MUTATION: Voice Mask left out of the DM route — usePrivacyExceptions sends a
    // DM's exception to `conversation.privacy-exception-set`, which the server refuses.
    expect(exceptionIsAccountRecord("voiceMaskExempt", "DIRECT")).toBe(true);
    expect(exceptionIsAccountRecord("ghostTrailExempt", "DIRECT")).toBe(true);
    expect(exceptionIsAccountRecord("walletCloakExempt", "DIRECT")).toBe(true);
    expect(exceptionIsAccountRecord("voiceMaskExempt", "GROUP")).toBe(false);
    expect(exceptionIsAccountRecord("ghostTrailExempt", "GROUP")).toBe(false);
  });

  it("a Ghost Trail deposit never carries the Voice Mask exception, and keeps it on the row", async () => {
    const { A, B, conversationId } = await friends();
    await setVoiceMaskExempt({ conversationId, value: true }, ghostDeps(A));
    A.clock.now += 1000;
    await setGhostTrailExempt({ conversationId, value: true }, ghostDeps(A));
    const [sent] = A.ops("dm.control").filter(
      q => (q.payload as { type: string }).type === "privacy.exempt",
    );
    // MUTATION: the deposit built from the whole `exempt` — the contact reads voice_mask.
    expect(Object.keys((sent.payload as { body: Record<string, unknown> }).body).sort()).toEqual([
      "conversation_id",
      "ghost_trail",
      "set_at",
      "wallet_cloak",
    ]);
    // MUTATION: the Ghost Trail write restating voice_mask as 0 — the mask comes back.
    expect(voiceMaskOf(A, conversationId, A.userId)).toBe(1);
    await deliver(A, B);
    expect(voiceMaskOf(B, conversationId, A.userId)).toBe(0);
  });

  it("is refused for a conversation that is not the sender's relation", async () => {
    const { A, B } = await friends();
    const applier = B.appliers.get("privacy.exempt")!;
    await B.db.runInTransaction(tx =>
      applier.apply(
        {
          type: "privacy.exempt",
          eventId: "e-x",
          body: {
            fields: { conversation_id: "other", ghost_trail: true, wallet_cloak: true, set_at: 5 },
          },
          sender: { userId: A.userId, deviceId: A.deviceId },
          depositedMin: 1,
          mailboxSeq: 10,
          depositKind: 1,
        } as never,
        tx,
      ),
    );
    expect(exceptionOf(B, "other", A.userId)).toBeUndefined();
  });
});

describe("tier.changed", () => {
  it("is announced to every active contact, and drops the contact's tier on its devices", async () => {
    const { A, B } = await friends();
    const told = await announceTierChanged({
      db: A.db as never,
      outbox: A.deps.outbox,
      doors: A.doors,
    });
    expect(told).toBe(1);
    await deliver(A, B);
    // MUTATION: no applier, or the cache kept — B shows A's old tier.
    expect(B.forgotTiers).toEqual([A.userId]);
  });
});
