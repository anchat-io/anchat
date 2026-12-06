/**
 * "locked" is its own state in the render path.
 *
 * The history opens only while the device is unlocked (`historyVault.ts`). A render that runs
 * before the vault opens gets `HistoryLockedError`, and the chat drew it "Unable to decrypt"
 * (decrypt_error) and never read again. Two facts, two representations: a locked row is
 * `decrypt_locked`, drawn as waiting, logged at debug; and every render hook that opens history
 * reads its window again on the vault's unlock (`history_unlocked` on the infra emitter, the
 * drift safety net's full read).
 *
 * The quote reader is driven for real (`reply-quote.test.ts` drives it to the text after the
 * unlock); the hooks — whose effects no renderer in this suite runs — are held to the contract
 * by reading their source.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { HistoryLockedError } from "@/data/crypto/v2/historyVault";
import { HISTORY_UNLOCKED_TOPIC, isHistoryLocked } from "@/presentation/hooks/historyLocked";

const SRC = join(__dirname, "..", "..", "src");
const read = (p: string) => readFileSync(join(SRC, p), "utf8");

describe("locked is named, never read as a failure", () => {
  it("isHistoryLocked answers the vault's error and nothing else", () => {
    expect(isHistoryLocked(new HistoryLockedError("own copy"))).toBe(true);
    // MUTATION: matched by message — any error naming the lock reads as locked.
    expect(isHistoryLocked(new Error("HISTORY_LOCKED: own copy waits"))).toBe(false);
    expect(isHistoryLocked(new Error("OwnCopyUnreadableError"))).toBe(false);
  });

  it("the topic is the one the composition root forwards the vault's unlock on", () => {
    expect(HISTORY_UNLOCKED_TOPIC).toBe("history_unlocked");
  });
});

describe("the chat window (useMessages)", () => {
  const src = read("presentation/hooks/useMessages.ts");
  const decode = src.slice(src.indexOf("const decodeRow = async"), src.indexOf("let readRanges"));

  it("a locked row is decrypt_locked, said at debug, before any other verdict", () => {
    const locked = decode.indexOf("if (isHistoryLocked(err))");
    expect(locked).toBeGreaterThan(-1);
    const branch = decode.slice(locked, decode.indexOf("return failed;", locked));
    expect(branch).toContain("failed.decrypt_locked = true");
    expect(branch).toContain('logger.debug("messages.decrypt_locked"');
    // MUTATION: the lock checked after the verdicts — it falls into decrypt_error first.
    expect(locked).toBeLessThan(decode.indexOf("failed.decrypt_error = true"));
    // Never cached: the unlock's read decrypts it again.
    expect(branch).not.toContain("rememberDecrypted");
  });

  it("a locked preview is not cached as none", () => {
    const preview = src.slice(
      src.indexOf("const resolvePreview = async"),
      src.indexOf("let decryptCacheHits"),
    );
    const locked = preview.indexOf("if (isHistoryLocked(err)) return undefined;");
    expect(locked).toBeGreaterThan(-1);
    expect(locked).toBeLessThan(preview.indexOf("previewCache.set(row.message_id, null)"));
  });

  it("the vault's unlock reads the whole window again, and the listener is removed", () => {
    // MUTATION: no listener — a locked row stays a skeleton until the chat is left.
    expect(src).toMatch(
      /infra\.emitter\.on\(HISTORY_UNLOCKED_TOPIC, \(\) => \{\s*void scheduleFetch\("history-unlocked"\);/,
    );
    expect(src).toContain("offUnlocked();");
  });

  it("the bubble draws a locked row as waiting, never 'Unable to decrypt'", () => {
    const bubble = read("ui/MessageBubble/MessageBubble.tsx");
    expect(bubble).toMatch(
      /const isDecryptPending =\s*\(message as any\)\.decrypt_pending \|\| \(message as any\)\.decrypt_locked === true;/,
    );
  });
});

describe("every other render hook that opens history", () => {
  it.each([
    ["presentation/hooks/useSummaries.ts", "debouncedReload"],
    ["presentation/hooks/usePinnedMessages.ts", "triggerRefetch()"],
    ["presentation/hooks/useQuotedMessages.ts", "reader.changed()"],
  ])("%s names the lock and reads again on the unlock", (file, reread) => {
    const src = read(file);
    expect(src).toContain("isHistoryLocked");
    const on = src.indexOf("infra.emitter.on(HISTORY_UNLOCKED_TOPIC");
    expect(on).toBeGreaterThan(-1);
    expect(src.slice(on, on + 120)).toContain(reread);
  });

  it("the chat list says the preview waits for the unlock, not 'Message unavailable'", () => {
    const item = read("shared/hooks/useChatListItemData.ts");
    const locked = item.indexOf("if (item.previewLocked)");
    expect(locked).toBeGreaterThan(-1);
    expect(locked).toBeLessThan(item.indexOf("if (item.decryptionFailed)"));
    const summaries = read("presentation/hooks/useSummaries.ts");
    // A locked preview is never cached and never counted as failed.
    expect(summaries).toMatch(/s\.decryptionFailed = false;\s*s\.previewLocked = true;\s*return;/);
  });
});
