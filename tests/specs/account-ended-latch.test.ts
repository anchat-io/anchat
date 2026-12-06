/**
 * After a vanish the account's stack ran on for 1-2 s and every request
 * (sync.deltas, account-record.put, the keyring pull, prekeys.count, the mailbox pull) came back
 * "no account exists for this wallet" — each logged as an ERROR, on the vanishing device and on
 * its sibling. One latch per account now (`accountEnded.ts`): set the moment the vanish is known,
 * every request after it fails at the RPC client as `AccountEndedError`, no caller logs it as an
 * error, and the stack stops first.
 */
import {
  AccountEndedError,
  __resetAccountEndedForTests,
  accountEndedReason,
  markAccountEnded,
  onAccountEnded,
} from "@/infrastructure/account/accountEnded";
import { AccountEndedGate } from "@/infrastructure/sync/AccountEndedGate";
import { Logger } from "@/infrastructure/logger/Logger";
import { notActingWhy } from "@/infrastructure/sync/failureLog";
import { makeAccountVanishCheck } from "@/infrastructure/sync/accountVanishCheck";
import { RpcError } from "@/infrastructure/sync/types";

afterEach(() => __resetAccountEndedForTests());

function gate(inner: (op: string) => Promise<unknown>, userId = "u-1") {
  const calls: string[] = [];
  const g = new AccountEndedGate(
    {
      invoke: async (op: string) => {
        calls.push(op);
        return inner(op);
      },
    } as never,
    () => userId,
  );
  return { g, calls };
}

describe("the ended latch", () => {
  it("is set once, and tells its listeners synchronously", () => {
    const heard: string[] = [];
    onAccountEnded((u, r) => heard.push(`${u}:${r}`));
    expect(markAccountEnded("u-1", "vanished")).toBe(true);
    expect(markAccountEnded("u-1", "vanish-verified")).toBe(false);
    expect(heard).toEqual(["u-1:vanished"]);
    expect(accountEndedReason("u-1")).toBe("vanished");
    expect(accountEndedReason("u-2")).toBeNull();
  });

  it("a request after the latch rejects with AccountEndedError and is never sent", async () => {
    const { g, calls } = gate(async () => ({ ok: true }));
    await expect(g.invoke("sync.deltas", {})).resolves.toEqual({ ok: true });
    markAccountEnded("u-1", "vanished");
    // MUTATION: sent all the same — the server answers "no account exists for this wallet".
    await expect(g.invoke("prekeys.count", {})).rejects.toBeInstanceOf(AccountEndedError);
    expect(calls).toEqual(["sync.deltas"]);
  });

  it("a request in flight when the latch is set rejects with AccountEndedError, whatever the server said", async () => {
    let answer!: (e: unknown) => void;
    const { g } = gate(() => new Promise((_ok, no) => (answer = no)));
    const flight = g.invoke("account-record.put", {});
    markAccountEnded("u-1", "vanish-verified");
    answer(
      new RpcError({
        code: "AUTH_REQUIRED",
        message: "no account exists for this wallet",
      } as never),
    );
    await expect(flight).rejects.toBeInstanceOf(AccountEndedError);
  });

  it("another account's requests are untouched", async () => {
    const { g } = gate(async () => ({ ok: true }), "u-2");
    markAccountEnded("u-1", "vanished");
    await expect(g.invoke("sync.deltas", {})).resolves.toEqual({ ok: true });
  });

  it("no ERROR line is written for a request refused after the latch", () => {
    const log = new Logger();
    log.error("sync.deltas_failed", new AccountEndedError("u-1", "vanished", "sync.deltas"));
    // MUTATION: logged as an error — the vanish's last second reads as a dozen failures.
    expect(log.snapshot().map(e => e.level)).toEqual(["info"]);
    // The background steps say it as a state, by its type.
    expect(notActingWhy(new AccountEndedError("u-1", "vanished"))).toBe("account_ended");
    // Anything else is still an error.
    log.error("other", new Error("boom"));
    expect(log.snapshot().map(e => e.level)).toEqual(["info", "error"]);
  });

  it("the sibling records the verified vanish first, then latches — before its erase is scheduled", async () => {
    let endedAtRecord: string | null = "unset";
    const { check } = makeAccountVanishCheck({
      userId: () => "u-1",
      alreadyVanished: async () => false,
      selfVanishing: () => false,
      accountPublicKey: async () => new Uint8Array(32),
      confirm: async () => ({ kind: "vanished", vanishedAt: "t", byDeviceId: "d" }),
      record: async () => {
        endedAtRecord = accountEndedReason("u-1");
      },
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
      closing: () => false,
    });
    await check("account_not_found");
    // The record (and the standing it publishes, what mounts the silent erase)
    // runs with the stack open. MUTATION: latched before the record — nothing ever erases.
    expect(endedAtRecord).toBeNull();
    expect(accountEndedReason("u-1")).toBe("vanish-verified");
  });

  it("the latch stops the writers and never closes the stack's lifetime", () => {
    const fs = jest.requireActual<typeof import("fs")>("fs");
    const path = jest.requireActual<typeof import("path")>("path");
    const src = fs.readFileSync(
      path.join(__dirname, "..", "..", "src/infrastructure/CompositionRoot.ts"),
      "utf8",
    );
    const at = src.indexOf("const unwireAccountEnded = onAccountEnded(");
    const block = src.slice(at, src.indexOf("\n  });", at));
    expect(block).toMatch(/outboxFlusher\.stop\(\)/);
    expect(block).toMatch(/syncEngine\.stop\(\)/);
    expect(block).toMatch(/stopDelivery\(\)/);
    // MUTATION: `quiesce()` in the latch — the lifetime closes, the standing never publishes.
    expect(block).not.toMatch(/quiesce\(/);
  });
});
