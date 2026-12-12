/**
 * The way out of a history held back on Android (bug: the Keystore stays locked on a phone the
 * OS already calls unlocked): Android's own credential sheet, a confirmed credential as a trigger
 * whose read is the fact, "relock" when it does not open the Keystore, and when the app opens the
 * sheet by itself. `historyCredentialUnlock.ts`, `historyKeySettle.ts`.
 */
import * as deviceKey from "anchat-device-key";
import {
  CREDENTIAL_SUBTITLE,
  CREDENTIAL_TITLE,
  CREDENTIAL_TRIGGER,
  askDeviceCredentialForHistory,
  shouldAutoAsk,
  type CredentialUnlockDeps,
} from "@/features/auth/historyUnlock/historyCredentialUnlock";
import {
  HELD_BACK_BUTTON,
  HELD_BACK_TEXT,
  RELOCK_TEXT,
} from "@/features/auth/historyUnlock/historyHeldBackText";
import {
  UNLOCK_SETTLE_WAITS_MS,
  historyKeyHeldBackState,
  noteHistoryKeyPending,
  stopHistoryKeySettle,
} from "@/infrastructure/keychain/historyKeySettle";

const stub = deviceKey as unknown as {
  __keystoreLocked: (on: boolean) => void;
  __credential: (over?: Record<string, unknown>) => { calls: number };
  __resetHistory: () => void;
};

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

function fakeDeps(over: Partial<CredentialUnlockDeps> = {}) {
  const calls = { confirm: 0, unlock: [] as string[], refused: 0 };
  const deps: CredentialUnlockDeps = {
    confirm: async (title, subtitle) => {
      calls.confirm += 1;
      expect([title, subtitle]).toEqual([CREDENTIAL_TITLE, CREDENTIAL_SUBTITLE]);
      return "confirmed";
    },
    unlock: trigger => void calls.unlock.push(trigger),
    nextAnswer: async () => "opened",
    refused: () => {
      calls.refused += 1;
    },
    ...over,
  };
  return { deps, calls };
}

beforeEach(() => {
  stub.__resetHistory();
  stopHistoryKeySettle();
});

describe("a confirmed credential is a trigger; the read is the fact", () => {
  it("confirmed and the Keystore opens: the vaults are asked with its trigger, nothing refused", async () => {
    const { deps, calls } = fakeDeps();
    expect(await askDeviceCredentialForHistory(deps)).toBe("confirmed");
    // MUTATION (no trigger after the confirm): the history waits for the 30 s ask.
    expect(calls.unlock).toEqual([CREDENTIAL_TRIGGER]);
    expect(calls.refused).toBe(0);
  });

  it('confirmed but the Keystore still held back: "relock", said once', async () => {
    const { deps, calls } = fakeDeps({ nextAnswer: async () => "held" });
    await askDeviceCredentialForHistory(deps);
    // MUTATION (the refusal not said): the sheet opens again by itself, a loop of PIN prompts.
    expect(calls.refused).toBe(1);
  });

  it("one held answer right after the PIN is not a refusal: the next answer decides", async () => {
    const answers: Array<"held" | "opened"> = ["held", "opened"];
    const { deps, calls } = fakeDeps({ nextAnswer: async () => answers.shift() ?? "opened" });
    await askDeviceCredentialForHistory(deps);
    // MUTATION (refused at the first held answer): "relock" flashes after a PIN that opened it.
    expect(calls.refused).toBe(0);
  });

  it("cancelled or locked out: nothing asked, nothing refused", async () => {
    for (const answer of ["cancelled", "locked_out"] as const) {
      const { deps, calls } = fakeDeps({ confirm: async () => answer });
      expect(await askDeviceCredentialForHistory(deps)).toBe(answer);
      expect(calls.unlock).toEqual([]);
      expect(calls.refused).toBe(0);
    }
  });

  it("a sheet that fails is said by name, never thrown", async () => {
    const { deps } = fakeDeps({
      confirm: async () => {
        throw Object.assign(new Error("no"), { code: "CREDENTIAL_NO_ACTIVITY" });
      },
    });
    expect(await askDeviceCredentialForHistory(deps)).toBe("failed");
  });

  it("two asks at once open one sheet", async () => {
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    const { deps, calls } = fakeDeps({
      confirm: async () => {
        calls.confirm += 1;
        await gate;
        return "confirmed";
      },
    });
    const a = askDeviceCredentialForHistory(deps);
    const b = askDeviceCredentialForHistory(deps);
    release();
    await Promise.all([a, b]);
    // MUTATION (no single flight): two sheets for one tap.
    expect(calls.confirm).toBe(1);
  });
});

describe('the real settle: from "ask" to open, or to "relock"', () => {
  beforeAll(() => {
    jest.useFakeTimers({ doNotFake: ["nextTick", "queueMicrotask", "setImmediate"] });
  });
  afterAll(() => jest.useRealTimers());

  async function heldBack(): Promise<void> {
    stub.__keystoreLocked(true);
    // The read's answer, then the next ask's: held back.
    noteHistoryKeyPending("root-h", { keystoreLocked: true });
    await flush();
    jest.advanceTimersByTime(UNLOCK_SETTLE_WAITS_MS[0]);
    await flush();
    expect(historyKeyHeldBackState()).toBe("ask");
  }

  it('the credential opens the Keystore: the next ask answers and the state is "no"', async () => {
    await heldBack();
    stub.__credential({ answer: "confirmed", opens: true });
    const asked = askDeviceCredentialForHistory();
    await flush();
    jest.advanceTimersByTime(UNLOCK_SETTLE_WAITS_MS[0]);
    await flush();
    expect(await asked).toBe("confirmed");
    expect(historyKeyHeldBackState()).toBe("no");
  });

  it('the credential does not open it: "relock", and the app asks no more by itself', async () => {
    await heldBack();
    stub.__credential({ answer: "confirmed", opens: false });
    const asked = askDeviceCredentialForHistory();
    await flush();
    // Two answers after the PIN, both held: refused.
    jest.advanceTimersByTime(UNLOCK_SETTLE_WAITS_MS[0]);
    await flush();
    jest.advanceTimersByTime(UNLOCK_SETTLE_WAITS_MS[1]);
    await flush();
    expect(await asked).toBe("confirmed");
    expect(historyKeyHeldBackState()).toBe("relock");
    expect(
      shouldAutoAsk({
        state: historyKeyHeldBackState(),
        appActive: true,
        lockCovers: false,
        callCovers: false,
        askedThisEpisode: false,
      }),
    ).toBe(false);
    // The lock ends the episode.
    stopHistoryKeySettle();
    expect(historyKeyHeldBackState()).toBe("no");
  });
});

describe("when the app opens the sheet by itself", () => {
  const free = {
    state: "ask" as const,
    appActive: true,
    lockCovers: false,
    callCovers: false,
    askedThisEpisode: false,
  };
  it('only for "ask", in front, past App Lock, with no call over it, once an episode', () => {
    expect(shouldAutoAsk(free)).toBe(true);
    // MUTATION (each guard removed): a sheet behind, over App Lock, over a call, or twice.
    expect(shouldAutoAsk({ ...free, appActive: false })).toBe(false);
    expect(shouldAutoAsk({ ...free, lockCovers: true })).toBe(false);
    expect(shouldAutoAsk({ ...free, callCovers: true })).toBe(false);
    expect(shouldAutoAsk({ ...free, askedThisEpisode: true })).toBe(false);
    expect(shouldAutoAsk({ ...free, state: "no" })).toBe(false);
    expect(shouldAutoAsk({ ...free, state: "relock" })).toBe(false);
  });

  it("the sheet's and the bar's words", () => {
    expect(CREDENTIAL_TITLE).toBe("Unlock your history");
    expect(CREDENTIAL_SUBTITLE).toBe(
      "Enter your phone's PIN, pattern or password to open your messages.",
    );
    expect(HELD_BACK_TEXT).toBe("Your messages are locked by your phone.");
    expect(HELD_BACK_BUTTON).toBe("Unlock");
    expect(RELOCK_TEXT).toBe("Lock your phone and unlock it again to open your messages.");
  });
});
