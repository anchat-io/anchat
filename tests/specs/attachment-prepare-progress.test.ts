/**
 * A picked video sat above the input at 0% until it went into the chat.
 * The preparation's percent moved only when a whole item was done; one video is one item, so
 * its compression (~10 s for 107 MB) and its seal were all drawn as 0%.
 */
import * as fs from "node:fs";
import * as path from "node:path";

const src = fs.readFileSync(
  path.join(__dirname, "../../src/features/chats/hooks/useSendWithAttachments.ts"),
  "utf8",
);

describe("the preparation's percent moves while an item is prepared", () => {
  it("the video compressor's own progress is drawn", () => {
    // MUTATION: `compressVideo(item.uri)` — no progress until the item is done.
    expect(src).toMatch(/manager\.compressVideo\(item\.uri, onFraction\)/);
  });

  it("each item draws its share as it goes: compression, then the seal", () => {
    expect(src).toMatch(
      /const at = \(fraction: number\) =>\s*setUploadProgress\(Math\.round\(\(\(i \+ fraction\) \/ items\.length\) \* 100\)\)/,
    );
    expect(src).toMatch(/at\(COMPRESS_SHARE \* Math\.min\(Math\.max\(p, 0\), 1\)\)/);
    expect(src).toMatch(/at\(COMPRESS_SHARE\);/);
    // The item done is still its whole share.
    expect(src).toMatch(
      /setUploadProgress\(Math\.round\(\(\(i \+ 1\) \/ items\.length\) \* 100\)\)/,
    );
  });
});
