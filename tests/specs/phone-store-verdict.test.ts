/**
 * The phone store's verdict for the process (`phoneStoreVerdict.ts`), as the app's tree and the
 * headless tasks read it.
 *
 *   1. `opening` → `open` on the open; `refused` for every code no retry passes, never opened again;
 *      `open` for the rest of the process;
 *   2. `waits` for any other failure: opened again with the restore's backoff, the foreground
 *      ending each wait; a recheck that settles it stops the retries;
 *   3. the recheck after a reset: open, refused again with its new code, or waiting;
 *   4. `usable`: open only; a verdict still opening is waited for at most its bound; one that
 *      waits starts an open now (or joins the one under way) and waits for it within the bound;
 *   5. the app's own: started by `warm.ts` from the store's one open; one list of codes, shared
 *      with the session's restore; its waits end at the foreground and at the phone's unlock;
 *   6. what runs at the open (`onPhoneStoreOpen`, `afterPhoneStoreOpen`): at once when open, in the
 *      order asked at the open, never on a refusal or a wait, never once removed.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { NEVER_PASSES } from "@/infrastructure/phoneStore/phoneStoreEngine";
import {
  createPhoneStoreVerdict,
  PHONE_STORE_USABLE_BOUND_MS,
} from "@/infrastructure/phoneStore/phoneStoreVerdict";
import { logger } from "@/infrastructure/logger";

const ROOT = join(__dirname, "..", "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

const failure = (code: string) => Object.assign(new Error(`${code}: refused`), { code });

/** A verdict over a scripted open: each `ready` takes the next answer (undefined: it opens). */
function harness(answers: Array<Error | undefined | Promise<void>>) {
  const naps: number[] = [];
  /** Each wait, to be ended: true as the foreground, false as its time passing. */
  const wakes: Array<(foreground: boolean) => void> = [];
  let opens = 0;
  const source = createPhoneStoreVerdict({
    ready: async () => {
      const answer = answers[Math.min(opens, answers.length - 1)];
      opens += 1;
      if (answer instanceof Promise) return answer;
      if (answer) throw answer;
    },
    nap: ms => {
      naps.push(ms);
      return new Promise(resolve => wakes.push(resolve));
    },
  });
  const changes: string[] = [];
  source.subscribe(() => void changes.push(source.get().kind));
  return { source, naps, wakes, changes, opens: () => opens };
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

beforeEach(() => {
  jest.spyOn(logger, "info").mockImplementation(() => undefined);
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe("1. opening, open, refused", () => {
  it("is opening until the open settles, then open, told once", async () => {
    const h = harness([undefined]);
    expect(h.source.get()).toEqual({ kind: "opening" });
    h.source.start();
    h.source.start();
    await flush();
    expect(h.source.get()).toEqual({ kind: "open" });
    // MUTATION: started twice — a second open beside the first.
    expect(h.opens()).toBe(1);
    expect(h.changes).toEqual(["open"]);
    expect(logger.info).toHaveBeenCalledWith("phone_store.verdict", { kind: "open", code: null });
  });

  it.each([...NEVER_PASSES])("%s: refused, and never opened again", async code => {
    const h = harness([failure(code), undefined]);
    h.source.start();
    await flush();
    expect(h.source.get()).toEqual({ kind: "refused", code });
    // MUTATION: a refusal retried — an open against a lost key, for ever.
    expect(h.naps).toEqual([]);
    expect(h.opens()).toBe(1);
  });

  it("stays open for the life of the process", async () => {
    const h = harness([undefined, failure("phone_store.key_lost")]);
    h.source.start();
    await flush();
    // MUTATION: an open store turned back — the tree unmounted over a store that is open.
    expect(await h.source.recheck()).toEqual({ kind: "open" });
    expect(h.changes).toEqual(["open"]);
  });
});

describe("2. a store that waits", () => {
  it("opens again with the restore's backoff, and the foreground ends a wait at once", async () => {
    const locked = failure("errSecInteractionNotAllowed");
    const h = harness([locked, locked, locked, locked, undefined]);
    h.source.start();
    await flush();
    expect(h.source.get()).toEqual({
      kind: "waits",
      code: "errSecInteractionNotAllowed",
      forUnlock: true,
    });
    h.wakes[0](false);
    await flush();
    h.wakes[1](false);
    await flush();
    // The person unlocks the phone and opens the app: the backoff starts over.
    h.wakes[2](true);
    await flush();
    expect(h.naps).toEqual([500, 1_000, 2_000, 500]);
    h.wakes[3](false);
    await flush();
    expect(h.source.get()).toEqual({ kind: "open" });
    expect(h.opens()).toBe(5);
    // Told when it changed, not at each open.
    expect(h.changes).toEqual(["waits", "open"]);
  });

  it("doubles up to 30 s", async () => {
    const stall = failure("phone_store.open_stalled");
    const h = harness([stall]);
    h.source.start();
    await flush();
    for (let i = 0; i < 9; i++) {
      h.wakes[i](false);
      await flush();
    }
    expect(h.naps.slice(-3)).toEqual([30_000, 30_000, 30_000]);
  });

  it("turned into a refusal by a later open: the retries stop", async () => {
    const h = harness([failure("phone_store.open_stalled"), failure("phone_store.key_lost")]);
    h.source.start();
    await flush();
    h.wakes[0](false);
    await flush();
    expect(h.source.get()).toEqual({ kind: "refused", code: "phone_store.key_lost" });
    expect(h.naps).toHaveLength(1);
  });
});

describe("3. the recheck after a reset", () => {
  it("open once the store was made new", async () => {
    const h = harness([failure("phone_store.key_lost"), undefined]);
    h.source.start();
    await flush();
    expect(await h.source.recheck()).toEqual({ kind: "open" });
    expect(h.changes).toEqual(["refused", "open"]);
  });

  it("refused again, with its new code", async () => {
    const h = harness([failure("phone_store.key_lost"), failure("db.plaintext_refused")]);
    h.source.start();
    await flush();
    expect(await h.source.recheck()).toEqual({ kind: "refused", code: "db.plaintext_refused" });
    expect(h.changes).toEqual(["refused", "refused"]);
  });

  it("waiting: retried as any wait is", async () => {
    const h = harness([
      failure("phone_store.key_lost"),
      failure("errSecInteractionNotAllowed"),
      undefined,
    ]);
    h.source.start();
    await flush();
    expect((await h.source.recheck()).kind).toBe("waits");
    expect(h.naps).toEqual([500]);
    h.wakes[0](true);
    await flush();
    expect(h.source.get()).toEqual({ kind: "open" });
  });
});

describe("4. usable", () => {
  it("only an open store is usable; a refused one answers at once, a waiting one after an open", async () => {
    expect(await harness([undefined]).source.usable(1_000)).toBe(true);
    const refused = harness([failure("phone_store.key_lost")]);
    expect(await refused.source.usable(1_000)).toBe(false);
    expect(refused.opens()).toBe(1);
    const locked = harness([failure("errSecInteractionNotAllowed")]);
    expect(await locked.source.usable(1_000)).toBe(false);
    expect(locked.opens()).toBe(1);
  });

  it("a store that waits is opened now, not answered from the last failure", async () => {
    const locked = failure("errSecInteractionNotAllowed");
    const h = harness([locked, undefined]);
    h.source.start();
    await flush();
    expect(h.source.get().kind).toBe("waits");
    // The phone was unlocked meanwhile; the retry's nap has not ended yet.
    // MUTATION: answered at once — a task woken just after the unlock gives up on a store that
    //   opens now.
    expect(await h.source.usable(1_000)).toBe(true);
    expect(h.opens()).toBe(2);
    expect(h.source.get()).toEqual({ kind: "open" });
  });

  it("an open under way is joined, not doubled", async () => {
    let opened!: () => void;
    const h = harness([
      failure("phone_store.open_stalled"),
      new Promise<void>(r => (opened = r)),
      undefined,
    ]);
    h.source.start();
    await flush();
    // The retry opens again after its nap.
    h.wakes[0](false);
    await flush();
    expect(h.opens()).toBe(2);
    const answer = h.source.usable(1_000);
    opened();
    expect(await answer).toBe(true);
    expect(h.opens()).toBe(2);
  });

  it("an open started for a store that waits is waited for at most the bound", async () => {
    jest.useFakeTimers();
    const h = harness([failure("phone_store.open_stalled"), new Promise<void>(() => undefined)]);
    h.source.start();
    await flush();
    let settled: boolean | null = null;
    void h.source.usable(5_000).then(v => (settled = v));
    await jest.advanceTimersByTimeAsync(4_999);
    expect(settled).toBeNull();
    await jest.advanceTimersByTimeAsync(1);
    expect(settled).toBe(false);
  });

  it("waits for a verdict still opening, at most its bound", async () => {
    jest.useFakeTimers();
    let opened!: () => void;
    const h = harness([new Promise<void>(r => (opened = r))]);
    const answer = h.source.usable(PHONE_STORE_USABLE_BOUND_MS);
    let settled: boolean | null = null;
    void answer.then(v => (settled = v));
    await jest.advanceTimersByTimeAsync(PHONE_STORE_USABLE_BOUND_MS - 1);
    expect(settled).toBeNull();
    await jest.advanceTimersByTimeAsync(1);
    // MUTATION: no bound — the task's budget spent on an open that never settles.
    expect(settled).toBe(false);
    opened();
    await flush();
    expect(await h.source.usable(PHONE_STORE_USABLE_BOUND_MS)).toBe(true);
  });

  it("an open that settles within the bound is usable, without waiting the bound out", async () => {
    jest.useFakeTimers();
    let opened!: () => void;
    const h = harness([new Promise<void>(r => (opened = r))]);
    const answer = h.source.usable(PHONE_STORE_USABLE_BOUND_MS);
    await jest.advanceTimersByTimeAsync(100);
    opened();
    await flush();
    expect(await answer).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
  });

  it("the bound is past a slow healthy open and inside every task's budget", () => {
    // MUTATION: 3 s — a healthy cold open (key ~1.8-2.9 s + open ~1.3 s) turns named wakes generic.
    expect(PHONE_STORE_USABLE_BOUND_MS).toBe(15_000);
  });
});

describe("5. the app's verdict", () => {
  it("is started by warm.ts, from the store's one open", () => {
    const warm = read("src/infrastructure/phoneStore/warm.ts");
    expect(warm).toMatch(/startPhoneStoreVerdict\(\);/);
    // MUTATION: a second open of its own — the key read twice at every launch.
    expect(warm).not.toMatch(/phoneStorage\.ready\(\)/);
    const verdict = read("src/infrastructure/phoneStore/phoneStoreVerdict.ts");
    expect(verdict).toMatch(
      /createPhoneStoreVerdict\(\{\s*ready: \(\) => phoneStorage\.ready\(\),/,
    );
  });

  it("warm.ts is the entry's second import, before the headless tasks and the router", () => {
    const entry = read("index.js");
    const at = (s: string) => entry.indexOf(`import "${s}"`);
    expect(at("./src/data/crypto/core/boot")).toBeLessThan(
      at("./src/infrastructure/phoneStore/warm"),
    );
    expect(at("./src/infrastructure/phoneStore/warm")).toBeLessThan(
      at("./src/headless/registerHeadlessTasks"),
    );
    expect(at("./src/infrastructure/phoneStore/warm")).toBeLessThan(at("expo-router/entry"));
  });

  it("opens over the app's store as the bundle loads", async () => {
    let verdict!: typeof import("@/infrastructure/phoneStore/phoneStoreVerdict");
    jest.isolateModules(() => {
      /* eslint-disable @typescript-eslint/no-require-imports */
      require("@/infrastructure/phoneStore/warm");
      verdict = require("@/infrastructure/phoneStore/phoneStoreVerdict");
      /* eslint-enable @typescript-eslint/no-require-imports */
    });
    await flush();
    expect(verdict.getPhoneStoreVerdict()).toEqual({ kind: "open" });
  });

  it("its waits end at the foreground and at the phone's unlock", () => {
    const verdict = read("src/infrastructure/phoneStore/phoneStoreVerdict.ts");
    // MUTATION: the foreground alone — a phone unlocked with the app behind waits up to 30 s.
    expect(verdict).toContain("nap: ms => foregroundNap(ms, [onPhoneUnlock]),");
  });

  describe("the phone's unlock ends a wait (onPhoneUnlock)", () => {
    /* eslint-disable @typescript-eslint/no-require-imports */
    const quickLook = require("anchat-quick-look") as {
      __lock(): void;
      __unlock(): void;
      __reset(): void;
    };
    const { foregroundNap } =
      require("@/shared/foregroundNap") as typeof import("@/shared/foregroundNap");
    const { onPhoneUnlock } =
      require("@/shared/phoneUnlock") as typeof import("@/shared/phoneUnlock");
    const { emitHistoryVaultUnlocked, historyVaultUnlockListenerCount } =
      require("@/data/crypto/v2/historyUnlockSignal") as typeof import("@/data/crypto/v2/historyUnlockSignal");
    /* eslint-enable @typescript-eslint/no-require-imports */
    afterEach(() => quickLook.__reset());

    it("the iPhone's unlock ends it, and it says so", async () => {
      jest.useFakeTimers();
      quickLook.__lock();
      let woken: boolean | null = null;
      void foregroundNap(30_000, [onPhoneUnlock]).then(v => (woken = v));
      await jest.advanceTimersByTimeAsync(1_000);
      expect(woken).toBeNull();
      quickLook.__unlock();
      await jest.advanceTimersByTimeAsync(0);
      expect(woken).toBe(true);
      expect(jest.getTimerCount()).toBe(0);
    });

    it("a history vault opening ends it, and nothing is left listening", async () => {
      jest.useFakeTimers();
      const before = historyVaultUnlockListenerCount();
      let woken: boolean | null = null;
      void foregroundNap(30_000, [onPhoneUnlock]).then(v => (woken = v));
      await jest.advanceTimersByTimeAsync(0);
      emitHistoryVaultUnlocked("root-a");
      await jest.advanceTimersByTimeAsync(0);
      expect(woken).toBe(true);
      expect(historyVaultUnlockListenerCount()).toBe(before);
    });

    it("an unlocked phone does not end it at once: its time passes", async () => {
      jest.useFakeTimers();
      let woken: boolean | null = null;
      void foregroundNap(500, [onPhoneUnlock]).then(v => (woken = v));
      await jest.advanceTimersByTimeAsync(0);
      // MUTATION: listened for while available — it resolves at once, and the retries spin.
      expect(woken).toBeNull();
      await jest.advanceTimersByTimeAsync(500);
      expect(woken).toBe(false);
    });
  });

  it("one list of codes for the verdict and the session's restore", () => {
    for (const file of [
      "src/infrastructure/phoneStore/phoneStoreVerdict.ts",
      "src/state/stores/authStore.ts",
    ]) {
      // MUTATION: a list of its own — the gate and the restore disagree on a code.
      expect(read(file)).not.toMatch(/new Set\(\[\s*"phone_store\.key_lost"/);
      expect(read(file)).toMatch(/\bNEVER_PASSES\b/);
    }
    expect([...NEVER_PASSES].sort()).toEqual(
      [
        "phone_store.key_lost",
        "phone_store.key_wrong",
        "phone_store.key_malformed",
        "db.plaintext_refused",
        "db.cipher_missing",
        "db.key_refused",
      ].sort(),
    );
  });
});

describe("6. what runs at the open", () => {
  it("runs at once over an open store, with no microtask between", async () => {
    const h = harness([undefined]);
    h.source.start();
    await flush();
    const ran: string[] = [];
    h.source.onOpen(() => ran.push("now"));
    expect(ran).toEqual(["now"]);
  });

  it("runs at the open, in the order asked, before the verdict's listeners", async () => {
    let opened!: () => void;
    const h = harness([new Promise<void>(r => (opened = r))]);
    const ran: string[] = [];
    h.source.subscribe(() => ran.push(`listener:${h.source.get().kind}`));
    h.source.onOpen(() => ran.push("a"));
    h.source.onOpen(() => ran.push("b"));
    h.source.start();
    await flush();
    expect(ran).toEqual([]);
    opened();
    await flush();
    expect(ran).toEqual(["a", "b", "listener:open"]);
  });

  it.each([
    ["refused", failure("phone_store.key_lost")],
    ["waits", failure("errSecInteractionNotAllowed")],
  ])("never on %s; after a reset that opens, the ones still asked run", async (_k, f) => {
    const h = harness([f, undefined]);
    const ran: string[] = [];
    h.source.onOpen(() => ran.push("kept"));
    const removed = h.source.onOpen(() => ran.push("removed"));
    h.source.start();
    await flush();
    // MUTATION: run at once whatever the verdict — the launch's reads meet the open's failure.
    expect(ran).toEqual([]);
    removed();
    await h.source.recheck();
    expect(ran).toEqual(["kept"]);
  });

  it("a run that throws is said, and the others and the listeners still run", async () => {
    let opened!: () => void;
    const warn = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    const h = harness([new Promise<void>(r => (opened = r))]);
    const ran: string[] = [];
    h.source.onOpen(() => {
      throw new TypeError("a bug");
    });
    h.source.onOpen(() => ran.push("next"));
    h.source.subscribe(() => ran.push("listener"));
    h.source.start();
    opened();
    await flush();
    expect(ran).toEqual(["next", "listener"]);
    expect(warn).toHaveBeenCalledWith("phone_store.at_open_failed", { error: "TypeError" });
  });

  it("afterPhoneStoreOpen passes the answer and the rejection through, once the store is open", async () => {
    let opened!: () => void;
    let mod!: typeof import("@/infrastructure/phoneStore/phoneStoreVerdict");
    jest.isolateModules(() => {
      jest.doMock("@/infrastructure/phoneStore/phoneStorage", () => ({
        __esModule: true,
        default: { ready: () => new Promise<void>(r => (opened = r)) },
      }));
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      mod = require("@/infrastructure/phoneStore/phoneStoreVerdict");
    });
    mod.startPhoneStoreVerdict();
    const calls: string[] = [];
    const answer = mod.afterPhoneStoreOpen(async () => (calls.push("read"), "value"));
    const refusal = mod.afterPhoneStoreOpen(async () => {
      calls.push("write");
      throw new Error("disk full");
    });
    await flush();
    // Nothing reaches the store before it is open.
    expect(calls).toEqual([]);
    opened();
    expect(await answer).toBe("value");
    await expect(refusal).rejects.toThrow("disk full");
    // In the order asked.
    expect(calls).toEqual(["read", "write"]);
    // Open: straight through.
    const direct = mod.afterPhoneStoreOpen(async () => (calls.push("direct"), 1));
    expect(calls.at(-1)).toBe("direct");
    expect(await direct).toBe(1);
  });
});
