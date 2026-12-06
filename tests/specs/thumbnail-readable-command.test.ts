/**
 * "A thumbnail is readable" carries the attachment it names, and its handler prefetches that
 * thumbnail. A sync batch flushes an undeclared topic once with no payload, so a thumbnail made
 * readable inside a snapshot or an applied page reached the handler with no id (Pixel: `TypeError: Cannot read property 'attachmentId' of undefined`), and every id
 * after the first in the batch was lost. The topic is a declared command.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ATTACHMENT_THUMBNAIL_READABLE } from "@/data/repositories/AttachmentRepository";
import { ChangeEmitter } from "@/infrastructure/db/changeEmitter";

const flush = () => new Promise<void>(r => setTimeout(r, 0));

describe("attachment_thumbnail_readable is a command", () => {
  it("the composition root declares it before handling it", () => {
    const src = readFileSync(
      join(__dirname, "../../src/infrastructure/CompositionRoot.ts"),
      "utf8",
    );
    const declared = src.indexOf("emitter.declareCommand(ATTACHMENT_THUMBNAIL_READABLE)");
    const handled = src.indexOf("emitter.on(ATTACHMENT_THUMBNAIL_READABLE");
    // MUTATION: the declaration removed — a batched emit reaches the handler payload-less.
    expect(declared).toBeGreaterThan(-1);
    expect(handled).toBeGreaterThan(declared);
  });

  it("declared, every id in a batch reaches the handler", async () => {
    const e = new ChangeEmitter();
    e.declareCommand(ATTACHMENT_THUMBNAIL_READABLE);
    const got: unknown[] = [];
    e.on(ATTACHMENT_THUMBNAIL_READABLE, p => got.push(p));
    await e.runCoalesced(async () => {
      e.emit(ATTACHMENT_THUMBNAIL_READABLE, { attachmentId: "a1" });
      e.emit(ATTACHMENT_THUMBNAIL_READABLE, { attachmentId: "a2" });
      await flush();
    });
    await flush();
    expect(got).toEqual([{ attachmentId: "a1" }, { attachmentId: "a2" }]);
  });
});
