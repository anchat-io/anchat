/**
 * Which account a signed-in wallet is, EXECUTED.
 *
 * Every lookup of an account from a wallet goes through two statements
 * (serverless/oramahost/identity.go): the account a wallet is, and whether it
 * is a given account. The Go tests hold that the helpers send them
 * (tests/vectors/identity-ops.json); these run them on a real SQLite with
 * db/schema.server.sql. Only the account's Solana row answers, matched exactly
 * — a receive address nobody proved, another account's id, or the address in
 * another case is no account. RequireOwnedUserID, message-create and user-snapshot
 * authorize on the second one: a statement that
 * answered for any of those would hand one account's writes to another.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");
const ops = JSON.parse(
  readFileSync(join(ROOT, "tests", "vectors", "identity-ops.json"), "utf8"),
) as Array<{ name: string; kind: "query"; sql: string }>;
const IDENTITY = ops.find(o => o.name === "identity_user")!.sql;
const OWNS = ops.find(o => o.name === "owns_identity")!.sql;
const FINISHED = ops.find(o => o.name === "finished_identity")!.sql;
const OWNS_FINISHED = ops.find(o => o.name === "owns_finished_identity")!.sql;

const SOL_A = "SolA111111111111111111111111111111111111111";
const EVM = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  const insert = db.prepare(
    `INSERT INTO wallets (wallet_id, user_id, chain_type, wallet_address, is_primary, created_at, deleted_at)
     VALUES (?, ?, ?, ?, ?, 't', ?)`,
  );
  insert.run("w-a-sol", "A", "SOL", SOL_A, 1, null);
  insert.run("w-a-eth", "A", "ETH", EVM, 0, null);
  // B lists A's EVM address as its own — and an address that is A's Solana
  // address written as an "ETH" receive address, which user-create refuses
  // and a row from before it might still hold.
  insert.run("w-b-eth", "B", "ETH", EVM, 0, null);
  insert.run("w-b-btc", "B", "BTC", SOL_A, 0, null);
  insert.run("w-gone-sol", "GONE", "SOL", "SolGone11111111111111111111111111111111111", 1, "t");
});
afterEach(() => db.close());

const accountOf = (wallet: string) =>
  (db.prepare(IDENTITY).all(wallet) as Array<{ user_id: string }>).map(r => r.user_id);
const owns = (user: string, wallet: string) => db.prepare(OWNS).all(user, wallet).length > 0;

it("finds the account by its Solana address", () => {
  expect(accountOf(SOL_A)).toEqual(["A"]);
});

it("finds no account by a receive address — not the lister, not the holder", () => {
  // MUTATION: dropping the chain filter answers B (or A) for an EVM sign-in.
  expect(accountOf(EVM)).toEqual([]);
});

it("matches the Solana address exactly", () => {
  // MUTATION: LOWER() / COLLATE NOCASE match another base58 address.
  expect(accountOf(SOL_A.toLowerCase())).toEqual([]);
  expect(accountOf(SOL_A.toUpperCase())).toEqual([]);
});

it("finds no account by a removed Solana address", () => {
  expect(accountOf("SolGone11111111111111111111111111111111111")).toEqual([]);
});

it("owns only the account whose Solana address it is", () => {
  expect(owns("A", SOL_A)).toBe(true);
  // MUTATION: an ownership check that ignores user_id hands A's wallet every account.
  expect(owns("B", SOL_A)).toBe(false);
  // B's receive rows make neither address B's.
  expect(owns("B", EVM)).toBe(false);
  expect(owns("A", EVM)).toBe(false);
  expect(owns("A", SOL_A.toLowerCase())).toBe(false);
});

describe("a finished account", () => {
  beforeEach(() => {
    const user = db.prepare(
      `INSERT INTO users (user_id, is_active, created_at, updated_at) VALUES (?, ?, 't', 't')`,
    );
    user.run("A", 1);
    user.run("B", 0);
    db.prepare(
      `INSERT INTO wallets (wallet_id, user_id, chain_type, wallet_address, is_primary, created_at)
       VALUES ('w-b-sol', 'B', 'SOL', 'SolB111111111111111111111111111111111111111', 1, 't')`,
    ).run();
  });
  const finished = (wallet: string) =>
    db.prepare(FINISHED).all(wallet) as Array<{ user_id: string; is_active: number }>;
  const ownsFinished = (user: string, wallet: string) =>
    db.prepare(OWNS_FINISHED).all(user, wallet) as Array<{ wallet_id: string; is_active: number }>;

  it("reads the account and whether its signup finished, by its Solana address alone", () => {
    expect(finished(SOL_A)).toEqual([{ user_id: "A", is_active: 1 }]);
    // MUTATION: is_active not read — an unfinished account passes for finished.
    expect(finished("SolB111111111111111111111111111111111111111")).toEqual([
      { user_id: "B", is_active: 0 },
    ]);
    // The identity rules hold here too.
    expect(finished(EVM)).toEqual([]);
    expect(finished(SOL_A.toLowerCase())).toEqual([]);
  });

  it("owns only its own account, and says whether it finished", () => {
    expect(ownsFinished("A", SOL_A)).toEqual([{ wallet_id: "w-a-sol", is_active: 1 }]);
    expect(ownsFinished("B", SOL_A)).toEqual([]);
    expect(ownsFinished("B", "SolB111111111111111111111111111111111111111")).toEqual([
      { wallet_id: "w-b-sol", is_active: 0 },
    ]);
  });
});
