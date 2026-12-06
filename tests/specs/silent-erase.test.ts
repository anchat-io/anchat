/**
 * The silent erase after a verified vanish takes the seed with it, so it runs
 * only for the account whose vanish is recorded, never while another teardown
 * owns the screen, and one attempt at a time.
 */
import { makeSilentEraser, type SilentEraseDeps } from "@/features/settings/services/silentErase";

function harness(over: Partial<SilentEraseDeps> = {}) {
  const erased: Array<[string, string]> = [];
  const errors: string[] = [];
  const deps: SilentEraseDeps = {
    fact: "vanish",
    account: () => ({ rootId: "root-a", userId: "user-a" }),
    tearingDown: () => false,
    recorded: async userId => userId === "user-a",
    erase: async (rootId, userId) => {
      erased.push([rootId, userId]);
    },
    logger: { warn: () => undefined, error: msg => void errors.push(msg) },
    ...over,
  };
  return { run: makeSilentEraser(deps).run, erased, errors };
}

it("erases the signed-in account when its vanish is recorded", async () => {
  const h = harness();
  expect(await h.run()).toBe("erased");
  expect(h.erased).toEqual([["root-a", "user-a"]]);
});

it("never erases an account for another account's vanish", async () => {
  // Switched to B under the cover: A's record says vanished, B's does not.
  const h = harness({ account: () => ({ rootId: "root-b", userId: "user-b" }) });
  expect(await h.run()).toBe("not-this-account");
  expect(h.erased).toEqual([]);
});

it("stands down while another teardown owns the screen", async () => {
  const h = harness({ tearingDown: () => true });
  expect(await h.run()).toBe("busy");
  expect(h.erased).toEqual([]);
});

it("does nothing with no account signed in", async () => {
  const h = harness({ account: () => null });
  expect(await h.run()).toBe("not-this-account");
});

it("runs one attempt at a time", async () => {
  let release: () => void = () => undefined;
  let calls = 0;
  const h = harness({
    erase: () => {
      calls++;
      return new Promise<void>(r => {
        release = r;
      });
    },
  });
  const first = h.run();
  const second = h.run();
  await new Promise(r => setTimeout(r, 0));
  release();
  expect(await first).toBe("erased");
  expect(await second).toBe("erased");
  expect(calls).toBe(1);
});

it("reports a failed erase and can be run again", async () => {
  let fail = true;
  const h = harness({
    erase: async () => {
      if (fail) throw new Error("keychain locked");
    },
  });
  expect(await h.run()).toBe("failed");
  expect(h.errors).toEqual(["vanish.silent_erase_failed"]);
  fail = false;
  expect(await h.run()).toBe("erased");
});

it("reports a failed check as failed, never as an unhandled rejection", async () => {
  const h = harness({
    recorded: async () => {
      throw new Error("db closed");
    },
  });
  expect(await h.run()).toBe("failed");
  expect(h.errors).toEqual(["vanish.silent_erase_check_failed"]);
  expect(h.erased).toEqual([]);
});

it("does not erase when the account or a teardown moved while it was checking", async () => {
  let who = { rootId: "root-a", userId: "user-a" };
  let busy = false;
  const switched = harness({
    account: () => who,
    recorded: async () => {
      who = { rootId: "root-b", userId: "user-b" };
      return true;
    },
  });
  expect(await switched.run()).toBe("not-this-account");
  expect(switched.erased).toEqual([]);

  const tornDown = harness({
    tearingDown: () => busy,
    recorded: async () => {
      busy = true;
      return true;
    },
  });
  expect(await tornDown.run()).toBe("busy");
  expect(tornDown.erased).toEqual([]);
});

describe("the removal eraser", () => {
  it("names its log lines for the removal, not for a vanish", async () => {
    const errors: string[] = [];
    const warns: string[] = [];
    const eraser = makeSilentEraser({
      fact: "removal",
      account: () => ({ rootId: "root-a", userId: "user-a" }),
      tearingDown: () => false,
      recorded: async userId => userId !== "user-a",
      erase: async () => {
        throw new Error("keychain locked");
      },
      logger: { warn: m => void warns.push(m), error: m => void errors.push(m) },
    });

    expect(await eraser.run()).toBe("not-this-account");
    expect(warns).toEqual(["removal.silent_erase_not_this_account"]);

    const failing = makeSilentEraser({
      fact: "removal",
      account: () => ({ rootId: "root-a", userId: "user-a" }),
      tearingDown: () => false,
      recorded: async () => true,
      erase: async () => {
        throw new Error("keychain locked");
      },
      logger: { warn: () => undefined, error: m => void errors.push(m) },
    });
    expect(await failing.run()).toBe("failed");
    expect(errors).toEqual(["removal.silent_erase_failed"]);
  });
});
