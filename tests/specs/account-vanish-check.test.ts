/**
 * The vanish check is asked on suspicion and records only a VERIFIED vanish.
 *
 * Every call a vanished account makes is refused, and each refusal raises the
 * suspicion again — so the check is single-flight and runs at most once a
 * minute, and once a vanish is recorded it is never asked about again. A
 * vanish that does not verify, or an account missing with no vanish, is
 * logged as itself and erases nothing.
 */
import {
  makeAccountVanishCheck,
  VANISH_CHECK_FLOOR_MS,
  type AccountVanishCheckDeps,
} from "@/infrastructure/sync/accountVanishCheck";
import type { VanishCheck } from "@/core/use-cases/deviceIdentity/confirmAccountVanished";

function harness(answer: VanishCheck, over: Partial<AccountVanishCheckDeps> = {}) {
  let clock = 1_000_000;
  const confirmed: unknown[] = [];
  const recorded: Array<[string, string]> = [];
  const infos: string[] = [];
  const warns: string[] = [];
  const errors: string[] = [];
  const deps: AccountVanishCheckDeps = {
    userId: () => "u-1",
    alreadyVanished: async () => false,
    selfVanishing: () => false,
    accountPublicKey: async () => new Uint8Array(32).fill(1),
    confirm: async input => {
      confirmed.push(input);
      return answer;
    },
    record: async (userId, at) => {
      recorded.push([userId, at]);
    },
    logger: {
      info: (msg: string) => void infos.push(msg),
      warn: (msg: string) => void warns.push(msg),
      error: (msg: string) => void errors.push(msg),
    } as never,
    closing: () => false,
    now: () => clock,
    ...over,
  };
  return {
    check: makeAccountVanishCheck(deps).check,
    confirmed,
    recorded,
    infos,
    warns,
    errors,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

const VANISHED: VanishCheck = {
  kind: "vanished",
  vanishedAt: "2026-09-28T10:00:00Z",
  byDeviceId: "d",
};

it("records a verified vanish", async () => {
  const h = harness(VANISHED);
  await h.check("account_not_found");
  expect(h.recorded).toEqual([["u-1", "2026-09-28T10:00:00Z"]]);
  expect(h.warns).toEqual(["account.vanish_verified"]);
});

it("records nothing on a vanish that does not verify, and says which", async () => {
  const h = harness({ kind: "unverifiable", reason: "forged" });
  await h.check("announced");
  expect(h.recorded).toEqual([]);
  expect(h.errors).toEqual(["account.vanish_unverifiable"]);

  const missing = harness({ kind: "not-vanished" });
  await missing.check("account_not_found");
  expect(missing.recorded).toEqual([]);
  expect(missing.errors).toEqual(["account.missing_not_vanished"]);
});

it("asks once while in flight, and at most once a minute", async () => {
  const h = harness({ kind: "not-vanished" });
  const first = h.check("a");
  expect(first).not.toBeNull();
  expect(h.check("b")).toBeNull();
  await first;

  expect(h.check("c")).toBeNull();
  h.advance(VANISH_CHECK_FLOOR_MS);
  await h.check("d");
  expect(h.confirmed).toHaveLength(2);
});

it("never asks again once a vanish is recorded", async () => {
  const h = harness(VANISHED, { alreadyVanished: async () => true });
  await h.check("account_not_found");
  expect(h.confirmed).toEqual([]);
  expect(h.recorded).toEqual([]);
});

it("reports a check that could not run, and asks again after the floor", async () => {
  const h = harness(VANISHED, {
    accountPublicKey: async () => {
      throw new Error("no key");
    },
  });
  await h.check("a");
  expect(h.errors).toEqual(["account.vanish_check_failed"]);
  expect(h.recorded).toEqual([]);

  expect(h.check("b")).toBeNull();
  h.advance(VANISH_CHECK_FLOOR_MS);
  await h.check("c");
  expect(h.errors).toEqual(["account.vanish_check_failed", "account.vanish_check_failed"]);
});

it("a check that fails because its stack is closing is info, not a failed check", async () => {
  // Its RPC was stopped under it ("WsRpcClient stopped"): the check did not
  // fail, the stack it belongs to ended.
  const h = harness(VANISHED, {
    closing: () => true,
    accountPublicKey: async () => {
      throw new Error("WsRpcClient stopped");
    },
  });
  await h.check("a");
  expect(h.errors).toEqual([]);
  expect(h.infos).toEqual(["account.vanish_check_ended_by_shutdown"]);
});

it("does nothing with no signed-in user", async () => {
  const h = harness(VANISHED, { userId: () => null });
  expect(h.check("a")).toBeNull();
});

it("asks nothing while this device is vanishing the account itself", () => {
  // The refusals after a device's own vanish tripped the
  // check over that vanish's erase ("WsRpcClient stopped").
  const h = harness(VANISHED, { selfVanishing: () => true });
  expect(h.check("account_not_found")).toBeNull();
  expect(h.confirmed).toEqual([]);
});
