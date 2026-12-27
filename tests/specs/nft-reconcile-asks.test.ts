/**
 * When this device asks the server to reconcile its NFT tier.
 *
 * - A SETTLED LIVE read of the SIGN-IN wallet's Solana NFTs whose set (the raw DAS
 *   item ids) differs from the one recorded asks ONE reconcile and records the set
 *   in the same transaction: a new asset → one; the same set → none; a loss → one.
 * - A burst coalesces into the reconcile still PENDING; an INFLIGHT one gets ONE
 *   more behind it; a parked one is replaced.
 * - A read of a wallet other than the sign-in one asks nothing.
 * - The boot asks unless the server ACKED a reconcile of this device within 12 h,
 *   stamped at the ACK (never a device-global key, never at the enqueue).
 * - Settings no longer asks on its mount; no `force`, no AsyncStorage throttle.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import {
  NFT_RECONCILE_BOOT_EVERY_MS,
  NftReconcileAccountMismatchError,
  nftSetDigest,
  noteNftHoldings,
  reconcileNftTier,
  reconcileNftTierAtBoot,
  stampNftReconcileAcked,
} from "@/core/use-cases/settings/nftReconcile";
import {
  bootNftTier,
  noteSolanaNftRead,
  type NftHoldingsWatchDeps,
} from "@/features/wallet/nftHoldingsWatch";
import { SOLANA_NFTS_PAGE_LIMIT, solanaNftsReadOf } from "@/features/wallet/rpc/walletRpc";
import {
  servesWithNoRestoreOpen,
  type ThisDeviceStanding,
} from "@/infrastructure/crypto/deviceStanding";

jest.mock("@/infrastructure/CompositionRoot", () =>
  jest.requireActual("@/infrastructure/infraSingleton"),
);

const ROOT = path.join(__dirname, "..", "..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const USER = "user-1";
const SIGN_IN = "SignInWa11et1111111111111111111111111111111";
const OTHER = "OtherWa11et11111111111111111111111111111111";

let f: LocalDbFixture;
let outbox: OutboxRepository;
let deps: { db: LocalDbFixture["db"]; outbox: OutboxRepository; now: () => number };
let now = 1_800_000_000_000;

beforeEach(async () => {
  f = await makeLocalDb();
  outbox = new OutboxRepository(f.db as never, USER);
  deps = { db: f.db, outbox, now: () => now };
});
afterEach(async () => {
  await f.close();
});

function reconciles(): { outbox_id: string; status: string; payload: string }[] {
  return f.raw
    .prepare(
      `SELECT outbox_id, status, payload FROM outbox WHERE op = 'nft.reconcile' ORDER BY rowid`,
    )
    .all() as never;
}

function settle(outboxId: string, status: string, terminal = 0) {
  f.raw
    .prepare(`UPDATE outbox SET status = ?, terminal = ? WHERE outbox_id = ?`)
    .run(status, terminal, outboxId);
}

const note = (rawIds: string[], address = SIGN_IN) =>
  noteNftHoldings({ userId: USER, address, rawIds }, deps as never);

describe("the sign-in wallet's NFT set asks a reconcile when it changes", () => {
  it("a new asset id → one reconcile, named holdings-changed", async () => {
    await note(["asset-a"]);
    settle(reconciles()[0].outbox_id, "SYNCED");
    await expect(note(["asset-a", "asset-b"])).resolves.toBe("queued");
    const rows = reconciles();
    expect(rows).toHaveLength(2);
    expect(JSON.parse(rows[1].payload)).toMatchObject({ user_id: USER, cause: "holdings-changed" });
  });

  it("the same set → none (order and repeats do not make a new set)", async () => {
    await note(["asset-a", "asset-b"]);
    settle(reconciles()[0].outbox_id, "SYNCED");
    // MUTATION: the digest not compared — every read asks the server again.
    await expect(note(["asset-b", "asset-a", "asset-a"])).resolves.toBe("unchanged");
    expect(reconciles()).toHaveLength(1);
  });

  it("a loss → one reconcile", async () => {
    await note(["asset-a", "asset-b"]);
    settle(reconciles()[0].outbox_id, "SYNCED");
    // MUTATION: only gains counted — a sold tier NFT keeps its tier until the sweep.
    await expect(note(["asset-a"])).resolves.toBe("queued");
    expect(reconciles()).toHaveLength(2);
  });

  it("the set is recorded in the transaction that asks", async () => {
    await note(["asset-a"]);
    const row = f.raw
      .prepare(
        `SELECT holdings_address, holdings_digest FROM nft_reconcile_state WHERE user_id = ?`,
      )
      .get(USER) as { holdings_address: string; holdings_digest: string };
    expect(row).toEqual({ holdings_address: SIGN_IN, holdings_digest: nftSetDigest(["asset-a"]) });
  });

  it("a set of another address is a new set", async () => {
    await note(["asset-a"]);
    settle(reconciles()[0].outbox_id, "SYNCED");
    await expect(note(["asset-a"], OTHER)).resolves.toBe("queued");
  });
});

describe("a burst coalesces by the outbox's state", () => {
  it("a burst → one (coalesced into the PENDING row)", async () => {
    await note(["a"]);
    await note(["a", "b"]);
    await note(["a", "b", "c"]);
    // MUTATION: no coalescing — an airdrop of ten spam NFTs is ten Helius scans.
    expect(reconciles()).toHaveLength(1);
  });

  it("an INFLIGHT row → one more behind it, then the next ask coalesces into that one", async () => {
    await note(["a"]);
    settle(reconciles()[0].outbox_id, "INFLIGHT");
    // MUTATION: coalesced into the INFLIGHT row — its read may predate the change.
    await expect(note(["a", "b"])).resolves.toBe("queued-behind-inflight");
    await expect(note(["a", "b", "c"])).resolves.toBe("coalesced");
    const rows = reconciles();
    expect(rows.map(r => r.status)).toEqual(["INFLIGHT", "PENDING"]);
  });

  it("a parked row is replaced by one due now", async () => {
    await note(["a"]);
    const parked = reconciles()[0].outbox_id;
    settle(parked, "FAILED", 0);
    // MUTATION: a parked row read as covering the ask — nothing goes until the next boot.
    await expect(note(["a", "b"])).resolves.toBe("replaced-parked");
    const rows = reconciles();
    expect(rows).toHaveLength(1);
    expect(rows[0].outbox_id).not.toBe(parked);
    expect(rows[0].status).toBe("PENDING");
  });

  it("a refused row covers nothing: a new one is queued", async () => {
    await note(["a"]);
    settle(reconciles()[0].outbox_id, "FAILED", 1);
    await expect(note(["a", "b"])).resolves.toBe("queued");
    expect(reconciles()).toHaveLength(2);
  });

  it("the own send coalesces the same way, and names its cause", async () => {
    await expect(
      reconcileNftTier({ userId: USER, cause: "own-send" }, deps as never),
    ).resolves.toBe("queued");
    await expect(
      reconcileNftTier({ userId: USER, cause: "own-send" }, deps as never),
    ).resolves.toBe("coalesced");
    expect(JSON.parse(reconciles()[0].payload).cause).toBe("own-send");
  });

  it("another account's outbox refuses the ask by name", async () => {
    const theirs = new OutboxRepository(f.db as never, "user-2");
    await expect(
      reconcileNftTier({ userId: USER, cause: "own-send" }, { db: f.db, outbox: theirs } as never),
    ).rejects.toBeInstanceOf(NftReconcileAccountMismatchError);
    expect(reconciles()).toHaveLength(0);
  });
});

describe("only the sign-in wallet's read counts", () => {
  function watchDeps(over: Partial<ReturnType<NftHoldingsWatchDeps["auth"]>> = {}) {
    return {
      auth: () => ({
        status: "authenticated",
        userId: USER,
        walletAddress: SIGN_IN,
        chainType: "solana",
        ...over,
      }),
      infra: () => deps as never,
    } satisfies NftHoldingsWatchDeps;
  }

  it("a read of the sign-in wallet asks", async () => {
    await expect(noteSolanaNftRead(SIGN_IN, ["a"], watchDeps())).resolves.toBe("queued");
    expect(reconciles()).toHaveLength(1);
  });

  it("a wallet other than the sign-in one → none", async () => {
    // MUTATION: any Solana address taken — an imported key's NFTs ask about a tier
    // the server reads from another wallet.
    await expect(noteSolanaNftRead(OTHER, ["a"], watchDeps())).resolves.toBe("not-sign-in-wallet");
    expect(reconciles()).toHaveLength(0);
  });

  it("no Solana sign-in, or no signed-in account → none", async () => {
    await expect(
      noteSolanaNftRead(SIGN_IN, ["a"], watchDeps({ chainType: "ethereum" })),
    ).resolves.toBe("not-sign-in-wallet");
    await expect(
      noteSolanaNftRead(SIGN_IN, ["a"], watchDeps({ status: "pending_encryption" })),
    ).resolves.toBe("not-signed-in");
    expect(reconciles()).toHaveLength(0);
  });
});

describe("the boot asks unless the server acked one within 12 hours", () => {
  it("never acked → one, named boot", async () => {
    await expect(reconcileNftTierAtBoot({ userId: USER }, deps as never)).resolves.toBe("queued");
    expect(JSON.parse(reconciles()[0].payload).cause).toBe("boot");
  });

  it("acked inside 12 h → none; at 12 h → one", async () => {
    await f.db.runInTransaction(tx => stampNftReconcileAcked(tx, USER, now - 1000));
    // MUTATION: the stamp not read — every boot spends a Helius scan.
    await expect(reconcileNftTierAtBoot({ userId: USER }, deps as never)).resolves.toBe("fresh");
    now += NFT_RECONCILE_BOOT_EVERY_MS;
    await expect(reconcileNftTierAtBoot({ userId: USER }, deps as never)).resolves.toBe("queued");
  });

  it("an enqueue alone stamps nothing: the boot after an unanswered ask asks again (coalesced)", async () => {
    await reconcileNftTierAtBoot({ userId: USER }, deps as never);
    await expect(reconcileNftTierAtBoot({ userId: USER }, deps as never)).resolves.toBe(
      "coalesced",
    );
  });

  it("the stamp keeps the recorded set, and the set keeps the stamp", async () => {
    await note(["a"]);
    await f.db.runInTransaction(tx => stampNftReconcileAcked(tx, USER, now));
    await expect(note(["a"])).resolves.toBe("unchanged");
    await note(["a", "b"]);
    await expect(reconcileNftTierAtBoot({ userId: USER }, deps as never)).resolves.toBe("fresh");
  });
});

describe("the NFT checks wait for an arrival on this device to end", () => {
  const member = (phase: "none" | "open" | "beginning"): ThisDeviceStanding =>
    phase === "none"
      ? { kind: "member", restore: { phase: "none" } }
      : { kind: "member", restore: { phase, path: "join" } };

  it("neither asks while a restore is open; one ask is made when it ends", () => {
    // The hook asks once each time its `ready` turns true (below): a restore that opens and
    // ends turns it true once, at the end.
    const spell = [member("beginning"), member("open"), member("open"), member("none")];
    const ready = spell.map(s => servesWithNoRestoreOpen(true, s));
    // MUTATION: serving alone — the reconcile is asked the moment the device serves, while
    // the arrival still needs the socket.
    expect(ready).toEqual([false, false, false, true]);
    const asks = ready.filter((r, i) => r && !(i > 0 && ready[i - 1])).length;
    expect(asks).toBe(1);
    expect(servesWithNoRestoreOpen(false, member("none"))).toBe(false);
    expect(servesWithNoRestoreOpen(true, null)).toBe(false);
  });

  it("both hooks take that one fact", () => {
    const src = read("src/providers/AuthProvider.tsx");
    expect(src).toMatch(
      /const nftChecksReady = servesWithNoRestoreOpen\(deviceServing, deviceStanding\);/,
    );
    // MUTATION: either hook on serving alone — its read is asked during the arrival.
    expect(src).toContain("useNftTierReconciliation({ userId, ready: nftChecksReady });");
    expect(src).toContain("useNftLiveReread({ ready: nftChecksReady });");
  });
});

describe("the wiring, read from the source", () => {
  it("the flusher stamps the ack in the transaction that marks the row SYNCED", () => {
    const src = read("src/infrastructure/sync/OutboxFlusher.ts");
    const branch = src.slice(src.indexOf("row.op === NFT_RECONCILE_OP"));
    expect(branch.slice(0, 600)).toMatch(
      /markSynced\(row\.outbox_id, tx\);\s*await stampNftReconcileAcked\(tx, userId/,
    );
  });

  it("Settings asks nothing on its mount, and there is no throttle key or force", () => {
    expect(read("src/features/settings/screens/SettingsScreen.tsx")).not.toMatch(/refreshNftTier/);
    expect(read("src/features/settings/hooks/useSettingsFlow.ts")).not.toMatch(/refreshNftTier/);
    const usecase = read("src/core/use-cases/settings/nftReconcile.ts");
    expect(usecase).not.toMatch(/AsyncStorage|phoneStorage|force/);
    expect(read("src/core/use-cases/settings/index.ts")).not.toMatch(/nft_tier_reconcile_at/);
  });

  it("the one Solana NFT read notes the set where it settles; the boot reads it once", () => {
    expect(read("src/features/wallet/hooks/useCachedNFTs.ts")).toMatch(
      /if \(chain === "solana"\) return readSolanaNfts\(address, mode\);/,
    );
    expect(read("src/providers/useNftTierReconciliation.ts")).toMatch(/bootNftTierNow\(userId\)/);
  });

  it("each time serving starts the boot asks again; a thrown boot ask is asked at the next", () => {
    const hook = read("src/providers/useNftTierReconciliation.ts");
    // MUTATION: the mark never cleared — serving false→true for the same account asks nothing.
    expect(hook).toMatch(/if \(!userId \|\| !ready\) \{\s*ranForRef\.current = null;/);
    // MUTATION: a failed boot ask kept as done — it is never asked again in this session.
    expect(hook).toMatch(
      /\.catch\([\s\S]*?if \(ranForRef\.current === userId\) ranForRef\.current = null;/,
    );
  });
});

describe("a full page is never judged as the set", () => {
  const items = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ id: `asset-${i}`, interface: "V1_NFT" }));

  it("a short page carries its ids; a full page carries none", () => {
    expect(solanaNftsReadOf({ result: { items: items(3) as never } }).rawIds).toEqual([
      "asset-0",
      "asset-1",
      "asset-2",
    ]);
    // MUTATION: a full page's ids kept — a wallet of 1001 NFTs digests whichever 1000
    // the provider answered, in its order of the moment.
    expect(
      solanaNftsReadOf({ result: { items: items(SOLANA_NFTS_PAGE_LIMIT) as never } }).rawIds,
    ).toBeNull();
  });

  it("a truncated read of the sign-in wallet asks nothing and records nothing", async () => {
    const deps = {
      auth: () => ({
        status: "authenticated",
        userId: USER,
        walletAddress: SIGN_IN,
        chainType: "solana",
      }),
      infra: () => ({ db: f.db, outbox }) as never,
    };
    await expect(noteSolanaNftRead(SIGN_IN, null, deps)).resolves.toBe("truncated");
    expect(reconciles()).toHaveLength(0);
    expect(f.raw.prepare(`SELECT COUNT(*) AS n FROM nft_reconcile_state`).get()).toEqual({ n: 0 });
  });
});

describe("the boot: the holdings read first, one row on a first boot", () => {
  function bootDeps(readHoldings: (address: string) => Promise<{ read: never; note: never }>) {
    const watch: NftHoldingsWatchDeps = {
      auth: () => ({
        status: "authenticated",
        userId: USER,
        walletAddress: SIGN_IN,
        chainType: "solana",
      }),
      infra: () => deps as never,
    };
    return { ...watch, readHoldings };
  }

  it("a first boot with no recorded digest enqueues ONE row, even if the flusher claims it at once", async () => {
    const out = await bootNftTier(
      USER,
      bootDeps(async address => {
        const note = await noteSolanaNftRead(address, ["asset-a"], {
          auth: () => ({
            status: "authenticated",
            userId: USER,
            walletAddress: SIGN_IN,
            chainType: "solana",
          }),
          infra: () => deps as never,
        });
        // The flusher takes the row before the boot's own ask would run.
        settle(reconciles()[0].outbox_id, "INFLIGHT");
        return { read: {} as never, note: note as never };
      }),
    );
    // MUTATION: the boot asks regardless — a first boot queues a second row behind the
    // in-flight one: two Helius scans.
    expect(out).toEqual({ holdings: "queued", boot: "covered" });
    expect(reconciles()).toHaveLength(1);
  });

  it("an unchanged set leaves the boot to its 12 hours", async () => {
    await note(["asset-a"]);
    settle(reconciles()[0].outbox_id, "SYNCED");
    await f.db.runInTransaction(tx => stampNftReconcileAcked(tx, USER, now - 1000));
    const out = await bootNftTier(
      USER,
      bootDeps(async () => ({ read: {} as never, note: "unchanged" as never })),
    );
    expect(out).toEqual({ holdings: "unchanged", boot: "fresh" });
    expect(reconciles()).toHaveLength(1);
  });

  it("a failed holdings read is said, and the boot still asks", async () => {
    const out = await bootNftTier(
      USER,
      bootDeps(async () => {
        throw new Error("helius down");
      }),
    );
    expect(out).toEqual({ holdings: "read-failed", boot: "queued" });
    expect(JSON.parse(reconciles()[0].payload).cause).toBe("boot");
  });
});
