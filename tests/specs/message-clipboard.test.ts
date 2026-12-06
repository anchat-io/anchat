/**
 * Copying a message puts its text, and only its text, on the
 * clipboard as a SENSITIVE clip (our native `setSensitiveString`, with a 12 h
 * bound as the iPhone's expiry), never through expo-clipboard's plain write.
 * A copied message STAYS: no clear is scheduled, and
 * the clipboard is never read back.
 */
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MESSAGE_CLIPBOARD_EXPIRES_MS, createMessageClipboard } from "@/shared/messageClipboard";

function fakeBoard() {
  const state = { content: "", sensitive: false };
  const sensitiveWrites: Array<[string, number]> = [];
  const deps = {
    setSensitiveString: jest.fn(async (text: string, expiresInMs: number) => {
      sensitiveWrites.push([text, expiresInMs]);
      state.content = text;
      state.sensitive = true;
    }),
  };
  return { state, deps, sensitiveWrites };
}

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

it("the iPhone's bound is 12 hours", () => {
  expect(MESSAGE_CLIPBOARD_EXPIRES_MS).toBe(12 * 60 * 60 * 1000);
});

it("copies the text as a sensitive clip with the 12 h bound, and schedules no clear", async () => {
  const { state, deps, sensitiveWrites } = fakeBoard();
  const clip = createMessageClipboard(deps);
  const setTimeoutSpy = jest.spyOn(global, "setTimeout");
  expect(await clip.copy("the opened text")).toBe("copied");
  // MUTATION: the copy goes back to a plain write, or loses its bound.
  expect(sensitiveWrites).toEqual([["the opened text", MESSAGE_CLIPBOARD_EXPIRES_MS]]);
  expect(state.sensitive).toBe(true);
  // MUTATION: a JS clear comes back for messages.
  expect(setTimeoutSpy).not.toHaveBeenCalled();
  expect(jest.getTimerCount()).toBe(0);
  await jest.advanceTimersByTimeAsync(60_000 * 10);
  expect(state.content).toBe("the opened text");
  setTimeoutSpy.mockRestore();
});

it("a failed native write (an old build) rejects the copy, and nothing else writes the text", async () => {
  const { state, deps } = fakeBoard();
  const missing = Object.assign(new Error("no setSensitiveString"), {
    name: "SensitiveClipboardMissingError",
  });
  deps.setSensitiveString.mockRejectedValueOnce(missing);
  const clip = createMessageClipboard(deps);
  await expect(clip.copy("the opened text")).rejects.toBe(missing);
  expect(state.content).toBe("");
});

it("copies nothing for a message with no text, and says so", async () => {
  const { state, deps } = fakeBoard();
  state.content = "before";
  const clip = createMessageClipboard(deps);
  for (const none of [undefined, null, ""]) {
    expect(await clip.copy(none)).toBe("no-text");
  }
  expect(state.content).toBe("before");
  expect(deps.setSensitiveString).not.toHaveBeenCalled();
});

const read = (rel: string) => readFileSync(join(__dirname, "../..", rel), "utf8");

it("the context menu never copies a row's ciphertext, and never writes message text through expo-clipboard", () => {
  const hook = read("src/features/chats/hooks/useMessageContextMenu.ts");
  // MUTATION: the old fallback `decrypted_content || encrypted_content` comes back.
  expect(hook).not.toMatch(/encrypted_content/);
  expect(hook).toContain("messageClipboard.copy(");
  // MUTATION: the JS clear (an expo-clipboard read or empty) comes back.
  expect(hook).not.toMatch(/expo-clipboard/);
  expect(hook).not.toMatch(/clearInJs/);
  expect(hook).toMatch(/import \{ setSensitiveString \} from "anchat-private-keyboard"/);

  const shared = read("src/shared/messageClipboard.ts");
  expect(shared).not.toMatch(/expo-clipboard"/);
  expect(shared).not.toMatch(/\.setStringAsync\(/);
  expect(shared).not.toMatch(/secretClipboard"/);
  expect(shared).toContain("deps.setSensitiveString(text, MESSAGE_CLIPBOARD_EXPIRES_MS)");
  expect(shared).not.toMatch(/setTimeout|getStringAsync|clearClipboard|clearInJs/);
});

it("the native method exists on both platforms and refuses, by name, a build without it", () => {
  const index = read("modules/anchat-private-keyboard/src/index.ts");
  expect(index).toMatch(/typeof mod\.setSensitiveString !== "function"/);
  expect(index).toMatch(/throw new SensitiveClipboardMissingError\(\)/);

  const kotlin = read(
    "modules/anchat-private-keyboard/android/src/main/java/expo/modules/anchatprivatekeyboard/SensitiveClipboard.kt",
  );
  expect(kotlin).toContain('"android.content.extra.IS_SENSITIVE"');
  expect(kotlin).toContain("putBoolean(EXTRA_IS_SENSITIVE, true)");
  expect(kotlin).toContain("clipboard.setPrimaryClip(clip)");
  const kotlinModule = read(
    "modules/anchat-private-keyboard/android/src/main/java/expo/modules/anchatprivatekeyboard/AnchatPrivateKeyboardModule.kt",
  );
  expect(kotlinModule).toMatch(
    /AsyncFunction\("setSensitiveString"\)[\s\S]*runOnQueue\(Queues\.MAIN\)/,
  );

  const swift = read("modules/anchat-private-keyboard/ios/AnchatPrivateKeyboardModule.swift");
  expect(swift).toMatch(/AsyncFunction\("setSensitiveString"\)/);
  expect(swift).toContain("UTType.utf8PlainText.identifier: text");
  expect(swift).toContain(".localOnly: true");
  expect(swift).toContain(".expirationDate: Date(timeIntervalSinceNow: expiresInMs / 1000)");
  expect(swift).toContain(".runOnQueue(.main)");
});
