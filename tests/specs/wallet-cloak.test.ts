/**
 * Wallet Cloak on the device.
 *
 * The server enforces Wallet Cloak; the device only has to store the choice and
 * the exceptions correctly — and never lose one. The ways it could: a write that
 * drops the third flag, a row deleted while a Wallet Cloak exception is still in
 * it, or a settings event from a server that predates the flag switching it off.
 *
 * RULE FOR THIS FILE: every assertion traces to an invariant stated in the
 * change or in the source it builds on.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setConversationPrivacyException } from "@/core/use-cases/conversations";
import { setStealthMode } from "@/core/use-cases/settings";
import { ConversationPrivacyExceptionRepository } from "@/data/repositories/ConversationPrivacyExceptionRepository";
import { rollbackRefusedPrivacyException } from "@/core/use-cases/conversations/rollbackRefusedPrivacyException";
import { recipientsToOffer } from "@/features/walletCloak/shareOffer";
import { UserSettingsRepository, type UserSettingsRow } from "@/data/repositories/UserRepositories";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { applyConversationPrivacyExceptionSet } from "@/infrastructure/sync/applyHandlers/conversations";
import { loadFriendRows, shareAudience } from "@/features/wallet/hooks/friendRows";
import { lapseStealthReset } from "@/features/subscription/lapseReset";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const USER = "user-1";
const CONV = "conv-1";

let f: LocalDbFixture;
let clock = 0;

// Turning Invite Only on draws a pair code on this device from the CSPRNG.
beforeAll(() => runRngHealthCheck());

beforeEach(async () => {
  f = await makeLocalDb();
  clock = 0;
});
afterEach(async () => {
  await f.close();
});

const now = () => new Date(Date.UTC(2026, 8, 15, 12, 0, clock++));

describe("privacy exceptions with Wallet Cloak", () => {
  const deps = () => ({
    db: f.db,
    privacyExceptionRepo: new ConversationPrivacyExceptionRepository(f.db as never),
    outbox: new OutboxRepository(f.db as never, USER),
    now,
  });
  const row = () =>
    f.raw
      .prepare(
        `SELECT ghost_trail_exempt, voice_mask_exempt, wallet_cloak_exempt
           FROM conversation_privacy_exceptions WHERE conversation_id = ? AND user_id = ?`,
      )
      .get(CONV, USER) as
      | { ghost_trail_exempt: number; voice_mask_exempt: number; wallet_cloak_exempt: number }
      | undefined;
  const payloads = () =>
    (f.raw.prepare(`SELECT payload FROM outbox ORDER BY rowid`).all() as { payload: string }[]).map(
      r => JSON.parse(r.payload) as Record<string, unknown>,
    );
  const set = (
    flag: "ghostTrailExempt" | "voiceMaskExempt" | "walletCloakExempt",
    value: boolean,
  ) => setConversationPrivacyException({ conversationId: CONV, userId: USER, flag, value }, deps());

  it("keeps a row that holds only a Wallet Cloak exception", async () => {
    await set("walletCloakExempt", true);

    expect(row()).toEqual({ ghost_trail_exempt: 0, voice_mask_exempt: 0, wallet_cloak_exempt: 1 });
  });

  it("deletes the row once every flag is off", async () => {
    await set("ghostTrailExempt", true);
    await set("walletCloakExempt", true);
    await set("ghostTrailExempt", false);
    await set("walletCloakExempt", false);

    expect(row()).toBeUndefined();
  });

  it("keeps the other flags of the row when one changes", async () => {
    await set("ghostTrailExempt", true);
    await set("voiceMaskExempt", true);
    await set("walletCloakExempt", true);

    expect(row()).toEqual({ ghost_trail_exempt: 1, voice_mask_exempt: 1, wallet_cloak_exempt: 1 });
  });

  it("sends the server only the flag that changed", async () => {
    // The server merges it over what it holds, so a device that has not seen
    // another device's change cannot restate — and undo — it.
    await set("walletCloakExempt", true);

    const payload = payloads()[0];
    expect(payload).toHaveProperty("wallet_cloak_exempt", 1);
    expect(payload).not.toHaveProperty("ghost_trail_exempt");
    expect(payload).not.toHaveProperty("voice_mask_exempt");
  });

  it("stores the Wallet Cloak flag a synced exception carries", async () => {
    const apply = applyConversationPrivacyExceptionSet({
      privacyExceptionRepo: new ConversationPrivacyExceptionRepository(f.db as never),
    } as never);

    await f.db.runInTransaction(tx =>
      apply(
        {
          conversation_id: CONV,
          user_id: USER,
          ghost_trail_exempt: 0,
          voice_mask_exempt: 0,
          wallet_cloak_exempt: 1,
          updated_at: "t",
          server_seq: 3,
          member_seq: 2,
        },
        tx,
        {} as never,
      ),
    );

    expect(row()).toEqual({ ghost_trail_exempt: 0, voice_mask_exempt: 0, wallet_cloak_exempt: 1 });
  });

  it("refuses a synced exception that names no membership", async () => {
    const apply = applyConversationPrivacyExceptionSet({
      privacyExceptionRepo: new ConversationPrivacyExceptionRepository(f.db as never),
    } as never);

    // MUTATION: an absent member_seq taken as membership 0 — the exception
    // ends with any leave of the member, a membership since included.
    await expect(
      f.db.runInTransaction(tx =>
        apply(
          {
            conversation_id: CONV,
            user_id: USER,
            ghost_trail_exempt: 0,
            voice_mask_exempt: 0,
            wallet_cloak_exempt: 1,
            updated_at: "t",
            server_seq: 3,
          },
          tx,
          {} as never,
        ),
      ),
    ).rejects.toThrow("without member_seq");
    expect(row()).toBeUndefined();
  });
});

describe("settings sync and Wallet Cloak", () => {
  const repo = () => new UserSettingsRepository(f.db as never);
  const stored = () =>
    (
      f.raw
        .prepare(`SELECT wallet_cloak_enabled FROM user_settings WHERE user_id = ?`)
        .get(USER) as { wallet_cloak_enabled: number } | undefined
    )?.wallet_cloak_enabled;

  const event = (seq: number, wallet: number | undefined): UserSettingsRow => ({
    user_id: USER,
    notifications_enabled: 1,
    invite_only_enabled: 0,
    invite_code: null,
    screenshot_block_enabled: 0,
    touch_reveal_enabled: 0,
    voice_mask_enabled: 0,
    message_preview: 1,
    typing_indicators_enabled: 1,
    privacy_level: "CONTACTS_ONLY",
    allow_group_invites: 1,
    theme: "AUTO",
    dm_background_id: null,
    ...(wallet === undefined ? {} : { wallet_cloak_enabled: wallet }),
    updated_at: `t${seq}`,
    server_seq: seq,
  });
  const apply = (row: UserSettingsRow) =>
    f.db.runInTransaction(tx => repo().upsertFromSync(row, tx));

  it("stores Wallet Cloak from a settings event", async () => {
    await apply(event(1, 1));

    expect(stored()).toBe(1);
  });

  it("keeps Wallet Cloak on when a newer event does not carry the field", async () => {
    // An event from a server that predates Wallet Cloak.
    await apply(event(1, 1));
    await apply(event(2, undefined));

    expect(stored()).toBe(1);
  });

  it("turns Wallet Cloak off when an event says 0", async () => {
    await apply(event(1, 1));
    await apply(event(2, 0));

    expect(stored()).toBe(0);
  });

  it("creates the row switched off when the first event does not carry the field", async () => {
    await apply(event(1, undefined));

    expect(stored()).toBe(0);
  });
});

describe("Stealth Mode master and Wallet Cloak", () => {
  it("leaves Wallet Cloak on through a tier lapse", async () => {
    const deps = {
      db: f.db,
      userSettingsRepo: new UserSettingsRepository(f.db as never),
      outbox: new OutboxRepository(f.db as never, USER),
      now,
    };
    await setStealthMode({ userId: USER, enabled: true }, deps);
    const on = {
      ghostTrail: false,
      touchReveal: false,
      voiceMask: true,
      inviteOnly: false,
      screenshotBlock: false,
      dmBackgrounds: false,
    };

    await setStealthMode(lapseStealthReset(USER, on)!, deps);

    const local = f.raw
      .prepare(
        `SELECT wallet_cloak_enabled, voice_mask_enabled FROM user_settings WHERE user_id = ?`,
      )
      .get(USER);
    expect(local).toEqual({ wallet_cloak_enabled: 1, voice_mask_enabled: 0 });
    const last = (
      f.raw
        .prepare(
          // The switch's row, not the code's clear queued after it.
          `SELECT payload FROM outbox WHERE op = 'user-settings.update'
             AND json_type(payload, '$.changes.invite_code') IS NULL
           ORDER BY rowid DESC LIMIT 1`,
        )
        .get() as { payload: string }
    ).payload;
    expect(JSON.parse(last).changes).not.toHaveProperty("wallet_cloak_enabled");
  });

  it("makes no Stealth Mode write on a lapse when only Wallet Cloak is on", () => {
    const on = {
      ghostTrail: false,
      touchReveal: false,
      voiceMask: false,
      inviteOnly: false,
      screenshotBlock: false,
      dmBackgrounds: false,
    };

    expect(lapseStealthReset(USER, on)).toBeNull();
  });

  it("turns Wallet Cloak on with the other protections, locally and on the server", async () => {
    await setStealthMode(
      { userId: USER, enabled: true },
      {
        db: f.db,
        userSettingsRepo: new UserSettingsRepository(f.db as never),
        outbox: new OutboxRepository(f.db as never, USER),
        now,
      },
    );

    const local = f.raw
      .prepare(`SELECT wallet_cloak_enabled FROM user_settings WHERE user_id = ?`)
      .get(USER) as { wallet_cloak_enabled: number };
    expect(local.wallet_cloak_enabled).toBe(1);
    const update = (
      f.raw.prepare(`SELECT payload FROM outbox WHERE op = 'user-settings.update'`).get() as {
        payload: string;
      }
    ).payload;
    expect(JSON.parse(update).changes).toHaveProperty("wallet_cloak_enabled", 1);
  });
});

describe("Share to friend lists friends without their addresses", () => {
  const seedUser = (id: string, name: string) =>
    f.raw
      .prepare(
        `INSERT INTO users (user_id, username, display_name, is_active, created_at, updated_at) VALUES (?, ?, ?, 1, 't', 't')`,
      )
      .run(id, name, name);
  const seedConversation = (id: string, type: string) =>
    f.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at) VALUES (?, ?, ?, 't', 't')`,
      )
      .run(id, type, USER);
  const seedMember = (conv: string, user: string, over: { left?: boolean; status?: string } = {}) =>
    f.raw
      .prepare(
        `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, joined_at, left_at, acceptance_status) VALUES (?, ?, ?, 't', ?, ?)`,
      )
      .run(`${conv}:${user}`, conv, user, over.left ? "t" : null, over.status ?? "ACCEPTED");

  beforeEach(() => {
    seedUser(USER, "me");
    seedUser("alice", "alice");
    seedUser("bob", "bob");
    seedUser("carol", "carol");
    seedUser("dave", "dave");
  });

  const direct = (conv: string, friend: string, over?: { left?: boolean; status?: string }) => {
    seedConversation(conv, "DIRECT");
    seedMember(conv, USER);
    seedMember(conv, friend, over);
  };

  it("lists an accepted DIRECT friend with the chat to send the address into", async () => {
    direct("dm-alice", "alice");

    const rows = await loadFriendRows(f.db, USER);

    expect(rows.map(r => [r.user_id, r.conversation_id])).toEqual([["alice", "dm-alice"]]);
  });

  it("leaves out a friend who has not accepted, and one who left", async () => {
    direct("dm-bob", "bob", { status: "PENDING" });
    direct("dm-carol", "carol", { left: true });

    expect(await loadFriendRows(f.db, USER)).toEqual([]);
  });

  it("leaves out someone you only share a group with", async () => {
    seedConversation("group-1", "GROUP");
    seedMember("group-1", USER);
    seedMember("group-1", "dave");

    expect(await loadFriendRows(f.db, USER)).toEqual([]);
  });

  it("does not depend on the friend having a wallet at all", async () => {
    // No wallets row exists for anyone here — the list must not need one.
    direct("dm-alice", "alice");

    expect((await loadFriendRows(f.db, USER)).length).toBe(1);
  });

  it("lists a friend once when you share two DIRECT chats", async () => {
    direct("dm-alice-1", "alice");
    direct("dm-alice-2", "alice");

    const rows = await loadFriendRows(f.db, USER);

    expect(rows.map(r => r.user_id)).toEqual(["alice"]);
  });
});

describe("an exception grant the server refused", () => {
  const deps = () => ({
    db: f.db,
    privacyExceptionRepo: new ConversationPrivacyExceptionRepository(f.db as never),
    outbox: new OutboxRepository(f.db as never, USER),
    now,
  });
  const row = () =>
    f.raw
      .prepare(
        `SELECT ghost_trail_exempt, voice_mask_exempt, wallet_cloak_exempt
           FROM conversation_privacy_exceptions WHERE conversation_id = ? AND user_id = ?`,
      )
      .get(CONV, USER);
  const lastOutboxId = () =>
    (
      f.raw.prepare(`SELECT outbox_id FROM outbox ORDER BY rowid DESC LIMIT 1`).get() as {
        outbox_id: string;
      }
    ).outbox_id;
  const refuse = (outboxId: string, terminal = 1) =>
    f.raw
      .prepare(`UPDATE outbox SET status = 'FAILED', terminal = ? WHERE outbox_id = ?`)
      .run(terminal, outboxId);
  const rollback = (outboxId: string) =>
    rollbackRefusedPrivacyException(outboxId, {
      db: f.db,
      privacyExceptionRepo: new ConversationPrivacyExceptionRepository(f.db as never),
    });
  const set = (flag: "ghostTrailExempt" | "walletCloakExempt", value: boolean) =>
    setConversationPrivacyException({ conversationId: CONV, userId: USER, flag, value }, deps());

  it("clears a refused Wallet Cloak grant and keeps the chat's other exception", async () => {
    await set("ghostTrailExempt", true);
    await set("walletCloakExempt", true);
    refuse(lastOutboxId());

    expect(await rollback(lastOutboxId())).toBe(true);
    expect(row()).toEqual({ ghost_trail_exempt: 1, voice_mask_exempt: 0, wallet_cloak_exempt: 0 });
  });

  it("leaves a grant that only ran out of retries, which boot revives", async () => {
    await set("walletCloakExempt", true);
    refuse(lastOutboxId(), 0);

    expect(await rollback(lastOutboxId())).toBe(false);
    expect(row()).toEqual({ ghost_trail_exempt: 0, voice_mask_exempt: 0, wallet_cloak_exempt: 1 });
  });

  it("restores nothing for a refused revoke", async () => {
    await set("walletCloakExempt", true);
    await set("walletCloakExempt", false);
    refuse(lastOutboxId());

    expect(await rollback(lastOutboxId())).toBe(false);
  });
});

describe("who is offered a Wallet Cloak exception after a share", () => {
  const alice = { conversationId: "dm-alice", displayName: "Alice" };
  const bob = { conversationId: "dm-bob", displayName: "Bob" };

  it("offers nothing while Wallet Cloak is off", () => {
    expect(recipientsToOffer([alice, bob], false, new Set())).toEqual([]);
  });

  it("offers only the recipients without an exception yet", () => {
    expect(recipientsToOffer([alice, bob], true, new Set(["dm-alice"]))).toEqual([bob]);
  });
});

describe("the share list holds the friends whose tier can use the address's chain", () => {
  const rows = [
    { user_id: "vip" },
    { user_id: "premium" },
    { user_id: "free" },
    { user_id: "unknown" },
  ];
  const tiers = new Map([
    ["vip", "VIP" as const],
    ["premium", "PREMIUM" as const],
    ["free", "FREE" as const],
  ]);

  it("a Solana address goes to every friend, Free and unresolved included", () => {
    // MUTATION: the old paid-only filter — a Free friend vanishes from the Solana share.
    expect(shareAudience(rows, tiers, "solana")).toEqual(rows);
  });

  it("an Ethereum, Base or Bitcoin address goes to paid friends only; unresolved counts as FREE", () => {
    for (const chain of ["ethereum", "base", "bitcoin"] as const) {
      expect(shareAudience(rows, tiers, chain)).toEqual([
        { user_id: "vip" },
        { user_id: "premium" },
      ]);
    }
  });

  it("every Receive sheet asks for the list of its own chain", () => {
    const read = (f: string) => readFileSync(join(__dirname, "../..", f), "utf8");
    // MUTATION: a sheet handed one list for every chain — the Solana share loses its Free friends.
    expect(read("src/app/wallet/chain.tsx")).toContain(
      "friends={flow.shareFriendsFor(walletChainOfBalance(chainKey))}",
    );
    expect(read("src/app/wallet/token.tsx")).toContain(
      "friends={flow.shareFriendsFor(walletChainOfBalance(selectedChain))}",
    );
    expect(read("src/features/wallet/screens/WalletScreen.tsx")).toContain(
      "friends={shareFriendsFor(walletChainOfBalance(selectedChain))}",
    );
    expect(read("src/features/wallet/hooks/useWalletShareFriends.ts")).toContain(
      "shareAudience(held.rows, held.tiers, chain)",
    );
  });
});
