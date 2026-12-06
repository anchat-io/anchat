/**
 * A copied recovery phrase leaves the clipboard after 60 s and when the screen
 * goes, but only while the clipboard still holds it.
 */

import {
  createSecretClipboard,
  SECRET_CLIPBOARD_CLEAR_MS,
  type ClipboardLike,
} from "@/shared/secretClipboard";

function fakeClipboard(): ClipboardLike & { value: string; writes: string[] } {
  const c = {
    value: "",
    writes: [] as string[],
    async getStringAsync() {
      return c.value;
    },
    async setStringAsync(text: string) {
      c.value = text;
      c.writes.push(text);
    },
  };
  return c;
}

const PHRASE =
  "abandon ability able about above absent absorb abstract absurd abuse access accident";

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

describe("secret clipboard", () => {
  it("clears the phrase 60 s after the copy", async () => {
    const cb = fakeClipboard();
    const secret = createSecretClipboard(cb);
    await secret.copy(PHRASE);
    expect(cb.value).toBe(PHRASE);
    await jest.advanceTimersByTimeAsync(SECRET_CLIPBOARD_CLEAR_MS - 1);
    expect(cb.value).toBe(PHRASE);
    // MUTATION (no timer): the phrase stays for good.
    await jest.advanceTimersByTimeAsync(1);
    expect(cb.value).toBe("");
  });

  it("leaves something copied since alone", async () => {
    const cb = fakeClipboard();
    const secret = createSecretClipboard(cb);
    await secret.copy(PHRASE);
    cb.value = "a shopping list";
    await jest.advanceTimersByTimeAsync(SECRET_CLIPBOARD_CLEAR_MS);
    // MUTATION (clear without comparing): wipes the person's own copy.
    expect(cb.value).toBe("a shopping list");
  });

  it("clears at once when the screen goes, once", async () => {
    const cb = fakeClipboard();
    const secret = createSecretClipboard(cb);
    await secret.copy(PHRASE);
    await secret.clearNow();
    expect(cb.value).toBe("");
    cb.value = "later copy";
    await jest.advanceTimersByTimeAsync(SECRET_CLIPBOARD_CLEAR_MS);
    expect(cb.value).toBe("later copy");
    await secret.clearNow();
    expect(cb.value).toBe("later copy");
  });

  it("does nothing when nothing was copied", async () => {
    const cb = fakeClipboard();
    cb.value = "mine";
    await createSecretClipboard(cb).clearNow();
    expect(cb.value).toBe("mine");
    expect(cb.writes).toEqual([]);
  });

  it("a second copy restarts the 60 s", async () => {
    const cb = fakeClipboard();
    const secret = createSecretClipboard(cb);
    await secret.copy(PHRASE);
    await jest.advanceTimersByTimeAsync(40_000);
    await secret.copy(PHRASE);
    await jest.advanceTimersByTimeAsync(40_000);
    expect(cb.value).toBe(PHRASE);
    await jest.advanceTimersByTimeAsync(20_000);
    expect(cb.value).toBe("");
  });
});
