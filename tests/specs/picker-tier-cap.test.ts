/**
 * The attachment picker refuses by the tier's cap, and says the tier.
 *
 * The picker had fixed caps of its own — 10 MB for a photo, 100 MB for a video,
 * 50 MB for a file — and said "File Too Large" with no word of the tier, while
 * the seal and the server held the tier's cap (Free 50 MB, Premium 100 MB,
 * VIP 500 MB). One cap now, the tier's, and the refusal is the send path's own
 * sentence (UPL-005).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileTooLargeForTier } from "@/shared/errorMessages";
import { maxFileBytes } from "@/features/subscription/gates";

const picker = fs.readFileSync(
  path.resolve(__dirname, "../../src/ui/ChatInput/useAttachmentPicker.ts"),
  "utf8",
);
const code = picker.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

describe("the picker's cap is the tier's", () => {
  it("has no size cap of its own", () => {
    // MUTATION: a `10 * 1024 * 1024` or a MAX_FILE_SIZE back in the picker.
    expect(code).not.toMatch(/\d+\s*\*\s*1024\s*\*\s*1024/);
    expect(code).not.toMatch(/MAX_FILE_SIZE/);
    expect(code).toMatch(
      /maxFileBytes\(\(await subscriptionService\.resolveTier\(userId\)\)\.tier\)/,
    );
  });

  it("refuses in the send path's words, naming the tier", () => {
    expect(code).toMatch(/fileTooLargeForTier\(capBytes\)/);
    expect(fileTooLargeForTier(maxFileBytes("FREE")).message).toMatch(/Free.*50 MB/);
    expect(fileTooLargeForTier(maxFileBytes("PREMIUM")).message).toMatch(/100 MB/);
    expect(fileTooLargeForTier(maxFileBytes("VIP")).message).toMatch(/500 MB/);
  });
});

describe("the picked attachments take their own row above the input", () => {
  const read = (rel: string) =>
    fs.readFileSync(path.resolve(__dirname, "../../src/ui/ChatInput", rel), "utf8");

  it("the preview is not an absolute box hung above the input row", () => {
    const styles = read("MultiAttachmentPreview.styles.ts");
    const container = styles.slice(
      styles.indexOf("container: {"),
      styles.indexOf("},", styles.indexOf("container: {")),
    );
    // MUTATION: `position: "absolute", bottom: "100%"` back: over the list, behind the input on Android.
    expect(container).not.toMatch(/position:\s*"absolute"/);
    expect(container).not.toMatch(/bottom:/);
  });

  it("it is a row of the composer's column, before the input row, not inside it", () => {
    const input = read("ChatInput.tsx");
    const preview = input.indexOf("<MultiAttachmentPreview");
    const row = input.indexOf("styles.inputContainer,");
    expect(preview).toBeGreaterThan(input.indexOf("{replyBar}"));
    expect(preview).toBeLessThan(row);
  });

  it("the preview leaves in the render that paints the message, not after its write", () => {
    // The row is in flow, so its leaving moves the list. It left in the send's
    // `finally`, after the write: the list rose with the bubble and fell when
    // the preview went.
    const hook = fs.readFileSync(
      path.resolve(__dirname, "../../src/features/chats/hooks/useSendWithAttachments.ts"),
      "utf8",
    );
    const handOver = hook.indexOf("handedOver?.();");
    const send = hook.indexOf("await sendMessage(", handOver);
    // MUTATION: the call moved after the awaited send, or removed.
    expect(handOver).toBeGreaterThan(0);
    // Nothing awaited between the hand-over and the send's first (synchronous) paint.
    expect(hook.slice(handOver, send)).not.toMatch(/await /);
    const input = read("ChatInput.tsx");
    expect(input).toMatch(
      /onSendMultipleAttachments\(attachmentsToSend, captionToSend, metadata, \(\) =>\s*setPendingAttachments\(\[\]\)/,
    );
  });
});
