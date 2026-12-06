/**
 * A contact's wallet addresses: asked of the contact
 * with `wallets.want`, answered by the contact's device with what it shows this
 * account (nothing on the free plan; nothing under Wallet Cloak unless exempt),
 * and kept as the contact's rows of `wallets` — the send picker's source. The
 * Wallet Cloak exception is the contact record's, never the server's.
 */
import { DEPOSIT_KIND } from "@/data/crypto/v2/deposit";
import { requestDm } from "@/core/use-cases/dm/requestDm";
import { acceptDm } from "@/core/use-cases/dm/acceptDm";
import {
  announceWallets,
  askContactsForWallets,
  setWalletCloakExempt,
} from "@/core/use-cases/wallets/contactWallets";
import { recordOwnAddresses } from "@/core/use-cases/wallets/ownAddresses";
import { ConversationPrivacyExceptionRepository } from "@/data/repositories/ConversationPrivacyExceptionRepository";
import type { HandedDoor } from "@/infrastructure/delivery/doorKeeper";
import { deliver, goLive, makeParty, type Party } from "../helpers/w1Party";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const SOL = "So1anaAddre55So1anaAddre55So1anaAddre55";
const ETH = "0x00000000000000000000000000000000000000aa";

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
  // Alice's own addresses, as signup left them.
  const ins = A.db.raw.prepare(
    `INSERT INTO wallets (wallet_id, user_id, chain_type, wallet_address, is_primary, created_at) VALUES (?, ?, ?, ?, ?, 't')`,
  );
  ins.run("w1", A.userId, "SOL", SOL, 1);
  ins.run("w2", A.userId, "ETH", ETH, 0);
  A.db.raw
    .prepare(`INSERT INTO user_settings (user_id, wallet_cloak_enabled) VALUES (?, 0)`)
    .run(A.userId);
  return { A, B, conversationId };
}

/** Bob asks; Alice answers; Bob keeps the answer. */
async function ask(A: Party, B: Party): Promise<void> {
  // An answered contact is not asked again (its owner announces); this spec asks
  // afresh each time, so the record of the earlier ask and answer is forgotten.
  B.db.raw.prepare(`DELETE FROM wallet_asks`).run();
  await askContactsForWallets({ db: B.db as never, outbox: B.deps.outbox, doors: B.doors });
  await deliver(B, A);
  await deliver(A, B);
}

const held = (p: Party, of: string) =>
  p.db.raw
    .prepare(`SELECT chain_type, wallet_address FROM wallets WHERE user_id = ? ORDER BY chain_type`)
    .all(of) as Array<{ chain_type: string; wallet_address: string }>;

const cloak = (A: Party, on: boolean) =>
  A.db.raw
    .prepare(`UPDATE user_settings SET wallet_cloak_enabled = ? WHERE user_id = ?`)
    .run(on ? 1 : 0, A.userId);

describe("wallets.want → wallets", () => {
  it("a paid contact's device answers with its addresses, kept as its rows of `wallets`", async () => {
    const { A, B } = await friends();
    await ask(A, B);
    // MUTATION: no applier for wallets.want or wallets → the send picker is empty.
    expect(held(B, A.userId)).toEqual([
      { chain_type: "ETH", wallet_address: ETH },
      { chain_type: "SOL", wallet_address: SOL },
    ]);
  });

  it("cloaked and not exempt, the answer is empty; on the free plan, Solana only — each replaces what was held", async () => {
    const { A, B } = await friends();
    await ask(A, B);
    cloak(A, true);
    await ask(A, B);
    // MUTATION: Wallet Cloak not read by the answer → a cloaked account's addresses go out.
    expect(held(B, A.userId)).toEqual([]);
    cloak(A, false);
    A.paid.on = false;
    await ask(A, B);
    // Free has the Solana wallet: its SOL address, no other chain.
    // MUTATION: the tier not read → a free account's ETH address is shown.
    expect(held(B, A.userId)).toEqual([{ chain_type: "SOL", wallet_address: SOL }]);
  });

  it("the exemption is the contact record's, and the contact is answered at once", async () => {
    const { A, B, conversationId } = await friends();
    cloak(A, true);
    await setWalletCloakExempt(
      { conversationId, value: true },
      {
        db: A.db as never,
        records: A.records,
        outbox: A.deps.outbox,
        doors: A.doors,
        selfUserId: A.userId,
        own: { tier: async () => "PREMIUM" },
        privacyExceptions: new ConversationPrivacyExceptionRepository(A.db as never),
      },
    );
    // No server op: the server refuses a DM's Wallet Cloak exception now.
    expect(A.ops("conversation.privacy-exception-set")).toHaveLength(0);
    const put = A.records.of("contact", B.userId).pop()!.body as {
      exempt: { wallet_cloak: boolean };
    };
    expect(put.exempt.wallet_cloak).toBe(true);
    await deliver(A, B);
    // MUTATION: the exemption not read by the answer → an exempt contact sees nothing.
    expect(held(B, A.userId).map(r => r.chain_type)).toEqual(["ETH", "SOL"]);
  });

  it("someone who is not a contact is answered nothing, and its answer is not kept", async () => {
    const { A } = await friends();
    const C = makeParty("carol");
    await goLive(C);
    // Carol has no relation with Alice: her own ask names no contact at all.
    expect(
      await askContactsForWallets({ db: C.db as never, outbox: C.deps.outbox, doors: C.doors }),
    ).toEqual({ asked: 0, held: 0, recent: 0 });
    // A want that reached Alice anyway (a forged route) is not answered.
    await A.db.runInTransaction(tx =>
      A.appliers.get("wallets.want")!.apply(
        {
          type: "wallets.want",
          eventId: "e".repeat(32),
          body: {
            type: "wallets.want",
            eventId: null,
            conversationId: null,
            fields: {},
            inner: null,
            plaintext: new Uint8Array(),
            suite: 1,
          },
          sender: { userId: C.userId, deviceId: C.deviceId },
          depositedMin: 1,
          mailboxSeq: 1,
          depositKind: DEPOSIT_KIND.RATCHET,
        },
        tx as never,
      ),
    );
    // MUTATION: answering anyone who asks → a stranger reads the addresses.
    expect(A.ops("dm.control").filter(q => q.payload.type === "wallets")).toHaveLength(0);
  });
});

describe("the addresses answered are the wallet's derivation", () => {
  /** Alice as a device that never applied `user.created`: no own row of `wallets`. */
  async function friendsWithoutOwnRows() {
    const f = await friends();
    f.A.db.raw.prepare(`DELETE FROM wallets WHERE user_id = ?`).run(f.A.userId);
    return f;
  }
  const derive = (A: Party) =>
    recordOwnAddresses(
      { userId: A.userId, identity: SOL, derived: { solana: SOL, evm: ETH, bitcoin: null } },
      { db: A.db as never },
    );
  const announce = (A: Party) =>
    announceWallets({
      db: A.db as never,
      outbox: A.deps.outbox,
      doors: A.doors,
      selfUserId: A.userId,
      own: { tier: async () => (A.paid.on ? "PREMIUM" : "FREE") },
    });

  it("an account whose `wallets` holds no own row answers what its wallet derives", async () => {
    const { A, B } = await friendsWithoutOwnRows();
    await ask(A, B);
    // As the picker once found it: nothing recorded, nothing answered.
    expect(held(B, A.userId)).toEqual([]);
    expect(await derive(A)).toBe("recorded");
    await ask(A, B);
    // MUTATION: the answer reads anything but the recorded derivation (the user.created
    // rows a later device never applies) → a contact is answered nothing for good.
    expect(held(B, A.userId)).toEqual([
      { chain_type: "ETH", wallet_address: ETH },
      { chain_type: "SOL", wallet_address: SOL },
    ]);
  });

  it("nothing is answered before the own rows are recorded; the record is announced once", async () => {
    const { A, B } = await friendsWithoutOwnRows();
    // Asked before the wallet derived: unanswered — not an EMPTY answer.
    // MUTATION (answered as "none-held"): Bob is told Alice has no addresses, then the real ones.
    expect(await announce(A)).toEqual({ told: 0, unchanged: 0 });
    await ask(A, B);
    expect(held(B, A.userId)).toEqual([]);
    const before = B.db.raw
      .prepare(`SELECT answer_version FROM wallet_asks WHERE peer_user_id = ?`)
      .get(A.userId) as { answer_version: number | null };
    expect(before.answer_version).toBeNull();
    expect(A.ops("dm.control").filter(q => q.payload.type === "wallets")).toHaveLength(0);
    await derive(A);
    // MUTATION: announce compares nothing — the contact is told again and again.
    expect(await announce(A)).toEqual({ told: 1, unchanged: 0 });
    await deliver(A, B);
    expect(held(B, A.userId).map(r => r.chain_type)).toEqual(["ETH", "SOL"]);
    // Told once: the next announce has nothing new to say.
    expect(await announce(A)).toEqual({ told: 0, unchanged: 1 });
  });

  it("a Free account answers its derived Solana address only", async () => {
    const { A, B } = await friendsWithoutOwnRows();
    A.paid.on = false;
    await derive(A);
    await ask(A, B);
    // MUTATION: the tier not read on the derived rows → a free account's ETH address is shown.
    expect(held(B, A.userId)).toEqual([{ chain_type: "SOL", wallet_address: SOL }]);
  });
});

describe("a Solana address is one account's: a peer's claim never stops a page", () => {
  const ownOf = (p: Party) =>
    recordOwnAddresses(
      { userId: p.userId, identity: SOL, derived: { solana: SOL, evm: null, bitcoin: null } },
      { db: p.db as never },
    );

  it("an answer naming this account's own address is refused by name; the page goes on", async () => {
    const { A, B } = await friends();
    // Bob's own derivation is the same Solana address Alice is about to answer with.
    expect(await ownOf(B)).toBe("recorded");
    // MUTATION (no check): the INSERT throws in the deposit's transaction and Bob's mailbox
    // page stops at Alice's answer on every pull.
    await ask(A, B);
    expect(held(B, A.userId)).toEqual([]);
    expect(held(B, B.userId)).toEqual([{ chain_type: "SOL", wallet_address: SOL }]);
    // The page went on past it: Alice's next answer, with an address of her own, is kept.
    A.db.raw
      .prepare(`UPDATE wallets SET wallet_address = ? WHERE user_id = ? AND chain_type = 'SOL'`)
      .run("AnotherSo1anaAddre55AnotherSo1anaAddr", A.userId);
    await ask(A, B);
    expect(held(B, A.userId).map(r => r.chain_type)).toEqual(["ETH", "SOL"]);
  });

  it("the own derivation wins over a peer's row that claimed the same address first", async () => {
    const { A, B } = await friends();
    await ask(A, B);
    expect(held(B, A.userId).map(r => r.chain_type)).toEqual(["ETH", "SOL"]);
    // Bob's wallet derives the address Alice's answer claimed: the derivation is the truth.
    // MUTATION (peer row kept): the unique index refuses Bob's own row at every unlock, and
    // Bob answers every contact "none-held" for good.
    expect(await ownOf(B)).toBe("recorded");
    expect(held(B, B.userId)).toEqual([{ chain_type: "SOL", wallet_address: SOL }]);
    expect(held(B, A.userId)).toEqual([{ chain_type: "ETH", wallet_address: ETH }]);
  });

  it("an address two contacts name is kept for both: the first claimant denies the other nothing", async () => {
    const { A, B } = await friends();
    // Another contact's answer already named Alice's address on Bob's device.
    B.db.raw
      .prepare(
        `INSERT INTO wallets (wallet_id, user_id, chain_type, wallet_address, is_primary, created_at)
         VALUES ('c:SOL', 'user-carol', 'SOL', ?, 0, 't')`,
      )
      .run(SOL);
    // MUTATION (refused when another contact holds it): Alice is drawn with no wallet, for good.
    // MUTATION (the unique index kept): the INSERT throws in the deposit's transaction.
    await ask(A, B);
    expect(held(B, A.userId).map(r => r.chain_type)).toEqual(["ETH", "SOL"]);
    expect(held(B, "user-carol")).toEqual([{ chain_type: "SOL", wallet_address: SOL }]);
  });
});
