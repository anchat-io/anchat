/**
 * An account's addresses: its Solana address is the account; its EVM
 * and Bitcoin addresses are receive addresses for transfers.
 *
 * `user.create` writes them all in one commit and `user.created` carries them
 * — they used to follow in separate `wallet.link` calls, each sent as the
 * account's PRIMARY wallet. On the device, the own rows of `wallets` are the
 * wallet's derivation from the seed (`recordOwnAddresses`), on every device,
 * never the event's.
 * The schema says which address means what (0109): a Solana address is one
 * account on the server (on the device, local 0265, the rows are claims and
 * the own derivation decides), an account has one address per chain, and a receive address is
 * unique to no one — one account listing an address must not shut out the
 * account that holds it.
 *
 * Real SQLite with the real local migrations (tests/helpers/sqlite.ts).
 */
import { applyUserCreated } from "@/infrastructure/sync/applyHandlers/account";
import { recordOwnAddresses } from "@/core/use-cases/wallets/ownAddresses";
import { userCreateRequest, userFromCreateAnswer } from "@/shared/userCreateRequest";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

const SOL = "7sQnFj3o9Z2nTqUu4bJ8kLmN1pXcYvW6dR5eHaG2tKfB";
const EVM = "0xAbCdEf0123456789aBcDeF0123456789AbCdEf01";
const BTC = "bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh";

let db: TestDb;
beforeEach(() => {
  db = makeTestDb();
});
afterEach(() => db.close());

function created(over: Record<string, unknown> = {}) {
  return {
    user_id: "user-1",
    username: "alice",
    display_name: "Alice",
    created_at: "2026-10-18T10:00:00.000Z",
    updated_at: "2026-10-18T10:00:00.000Z",
    is_active: 0,
    wallet_id: "w-sol",
    wallet_address: SOL,
    chain_type: "SOL",
    is_primary: 1,
    verified_at: "2026-10-18T10:00:00.000Z",
    receive_addresses: [
      {
        wallet_id: "w-evm",
        chain_type: "ETH",
        wallet_address: EVM,
        created_at: "2026-10-18T10:00:00.000Z",
      },
      {
        wallet_id: "w-btc",
        chain_type: "BTC",
        wallet_address: BTC,
        created_at: "2026-10-18T10:00:00.000Z",
      },
    ],
    ...over,
  };
}

async function apply(data: Record<string, unknown>) {
  const tx = db.tx();
  await applyUserCreated({} as never)(
    data as never,
    tx as never,
    { seq: 1, type: "user.created" } as never,
  );
}

type WalletRow = {
  wallet_id: string;
  chain_type: string;
  wallet_address: string;
  is_primary: number;
};

function wallets(): WalletRow[] {
  return db.raw
    .prepare(
      `SELECT wallet_id, chain_type, wallet_address, is_primary FROM wallets WHERE user_id = 'user-1' ORDER BY wallet_id`,
    )
    .all() as unknown as WalletRow[];
}

describe("the own rows of `wallets`: one writer, the wallet's derivation (note 21)", () => {
  const derived = { solana: SOL, evm: EVM, bitcoin: BTC };

  it("user.created writes no wallet row: its addresses reach only the signing-in device", async () => {
    await apply(created());
    // MUTATION: the event's addresses written again — a second writer of the own
    // rows, whose wallet ids collide with the derivation's on (user_id, chain_type).
    expect(wallets()).toEqual([]);
  });

  it("the derivation records every chain, the Solana identity primary, and says so once", async () => {
    expect(
      await recordOwnAddresses({ userId: "user-1", identity: SOL, derived }, { db: db as never }),
    ).toBe("recorded");
    expect(wallets()).toEqual([
      { wallet_id: "user-1:BTC", chain_type: "BTC", wallet_address: BTC, is_primary: 0 },
      { wallet_id: "user-1:ETH", chain_type: "ETH", wallet_address: EVM, is_primary: 0 },
      { wallet_id: "user-1:SOL", chain_type: "SOL", wallet_address: SOL, is_primary: 1 },
    ]);
    expect(db.emitted.filter(e => e.topic === "wallets_changed")).toHaveLength(1);
    // The same derivation at the next unlock changes nothing and announces nothing.
    // MUTATION: rewritten on every unlock — every boot announces to every contact.
    expect(
      await recordOwnAddresses({ userId: "user-1", identity: SOL, derived }, { db: db as never }),
    ).toBe("unchanged");
    expect(db.emitted.filter(e => e.topic === "wallets_changed")).toHaveLength(1);
    // The user.created that arrives after it leaves the rows as they are.
    await apply(created());
    expect(wallets()).toHaveLength(3);
  });

  it("an unlocked wallet whose active account is not the identity records nothing", async () => {
    // MUTATION: no identity check — another seed index's addresses become ours.
    expect(
      await recordOwnAddresses(
        {
          userId: "user-1",
          identity: SOL,
          derived: { ...derived, solana: "Other" + SOL.slice(5) },
        },
        { db: db as never },
      ),
    ).toBe("another-account");
    expect(wallets()).toEqual([]);
  });
});

describe("the schema (0109)", () => {
  const insert = (id: string, user: string, chain: string, address: string) =>
    db.raw
      .prepare(
        `INSERT INTO wallets (wallet_id, user_id, chain_type, wallet_address, is_primary, created_at)
         VALUES (?, ?, ?, ?, 0, '2026-10-18T10:00:00.000Z')`,
      )
      .run(id, user, chain, address);

  it("lets two accounts list the same receive address", () => {
    // MUTATION: the old UNIQUE (chain_type, wallet_address) shut out the holder.
    insert("w-1", "user-1", "ETH", EVM);
    expect(() => insert("w-2", "user-2", "ETH", EVM)).not.toThrow();
  });

  it("on the device, a Solana address two accounts name is kept for both (local 0265)", () => {
    // The server binds a Solana address to the one account that proved it; the device's rows are
    // its own derivation and each contact's unsigned answer, and nothing on the device finds an
    // account by its address. Who names this account's own address is refused by evidence
    // (`applyWallets`, `recordOwnAddresses`), not by an index.
    // MUTATION (the unique index kept): the first contact to name an address denies another its row.
    insert("w-1", "user-1", "SOL", SOL);
    expect(() => insert("w-2", "user-2", "SOL", SOL)).not.toThrow();
  });

  it("holds an account to one address per chain", () => {
    insert("w-1", "user-1", "ETH", EVM);
    expect(() => insert("w-2", "user-1", "ETH", "0x" + "1".repeat(40))).toThrow(/UNIQUE/);
  });
});

describe("the signup payload (useUsers.userCreateRequest)", () => {
  it("names the Solana address as the identity and carries every receive address", () => {
    let n = 0;
    const req = userCreateRequest(
      { username: "alice" },
      {
        solanaAddress: SOL,
        signature: "sig",
        receiveAddresses: [
          { chainType: "ETH", walletAddress: EVM },
          { chainType: "BTC", walletAddress: BTC },
        ],
      },
      () => `id-${++n}`,
    );
    expect(req.chain_type).toBe("SOL");
    expect(req.wallet_address).toBe(SOL);
    // MUTATION: a payload that drops them signs up an account friends cannot pay.
    expect(req.receive_addresses).toEqual([
      { wallet_id: "id-3", chain_type: "ETH", wallet_address: EVM },
      { wallet_id: "id-4", chain_type: "BTC", wallet_address: BTC },
    ]);
    // Every row its own id, none the identity's.
    expect(
      new Set([req.user_id, req.wallet_id, ...req.receive_addresses.map(a => a.wallet_id)]).size,
    ).toBe(4);
  });
});

describe("the account a signup ends in (userFromCreateAnswer)", () => {
  const request = userCreateRequest(
    { username: "alice" },
    { solanaAddress: SOL, receiveAddresses: [] },
    (() => {
      let n = 0;
      return () => `id-${++n}`;
    })(),
  );

  it("is the new account as this request made it, at the server's time", () => {
    const user = userFromCreateAnswer(request, {
      user_id: request.user_id,
      created_at: "2026-10-22T11:00:00.000Z",
    });
    expect(user.user_id).toBe(request.user_id);
    expect(user.username).toBe("alice");
    // MUTATION: this device's clock — the account's time is the server's.
    expect(user.created_at).toBe("2026-10-22T11:00:00.000Z");
    // The request carries no time at all.
    expect("created_at" in request).toBe(false);
    // An answer without it is not a new account the server made.
    expect(() => userFromCreateAnswer(request, { user_id: request.user_id })).toThrow();
  });

  it("is the resumed account's own id and lifecycle — never this attempt's id (no profile from the server)", () => {
    const user = userFromCreateAnswer(request, {
      user_id: "user-0",
      resumed: true,
      user: { user_id: "user-0", is_active: 1, created_at: "2026-10-22T10:00:00.000Z" },
    });
    // MUTATION: the request's id instead of the resumed account's.
    expect(user).toMatchObject({
      user_id: "user-0",
      is_active: true,
      created_at: "2026-10-22T10:00:00.000Z",
    });
    expect(user.user_id).not.toBe(request.user_id);
    // The server holds a tag, not the name: nothing else about a person comes back.
    expect(user.bio).toBeUndefined();
    expect(user.profile_picture_url).toBeUndefined();
  });

  it("carries the username and no other profile field in the request", () => {
    expect(Object.keys(request).sort()).toEqual(
      [
        "chain_type",
        "receive_addresses",
        "user_id",
        "username",
        "wallet_address",
        "wallet_id",
        "wallet_signature",
      ].sort(),
    );
  });

  it("refuses a resume that names no row of its own", () => {
    expect(() => userFromCreateAnswer(request, { user_id: "user-0", resumed: true })).toThrow();
    expect(() =>
      userFromCreateAnswer(request, {
        user_id: "user-0",
        resumed: true,
        user: { user_id: "user-9" },
      }),
    ).toThrow();
  });
});
