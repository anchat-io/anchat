/**
 * A download of an attachment carries a fetch cap and NO credential: Orama
 * refuses a cap beside a credential (`FETCH_CAP_NOT_ALONE`,
 * `relayed_download.go`), and a credential would tell the gateway which account
 * reads which file — the thing the relayed route exists to hide. A source scan of
 * the one module that downloads: every request that names `X-Orama-Fetch-Cap`
 * names nothing else, and the session's read route is gone from attachments.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const SRC = resolve(__dirname, "../../src");
const read = (p: string) => readFileSync(resolve(SRC, p), "utf8");

/** Each source line that sends the cap header. */
function capHeaderLines(src: string): string[] {
  return src.split("\n").filter(l => l.includes("[FETCH_CAP_HEADER]"));
}

describe("the relayed download is the cap alone", () => {
  const transfer = read("data/attachments/relayedDownload.ts");

  it("sends the cap header and nothing else beside it", () => {
    const lines = capHeaderLines(transfer);
    // MUTATION: `...bearer()` beside the cap — every download refused 400.
    expect(lines.length).toBe(2);
    for (const line of lines) {
      expect(line).not.toMatch(/bearer|Authorization|api[_-]?key|jwt|\.\.\./i);
      // The cap, and for a file the range it asks: nothing else.
      expect(line.trim()).toMatch(
        /^(\{ )?headers: \{ \[FETCH_CAP_HEADER\]: cap(, Range: `bytes=\$\{range\.start\}-\$\{range\.end\}`)? \}( \})?,?$/,
      );
    }
    expect(transfer).not.toMatch(/bearer\(|getJwt|ensureStorageReadSession/);
    expect(transfer).toContain('export const FETCH_CAP_HEADER = "X-Orama-Fetch-Cap";');
    // MUTATION: the content-id route — a stored file is read by its file id.
    expect(transfer).toContain('export const RELAYED_FILES_PATH = "/v1/storage/relayed/files/";');
    expect(transfer).not.toMatch(/RELAYED_PATH\b|toStorageCid/);
  });

  it("no attachment read goes to the session's route any more", () => {
    for (const file of [
      "data/attachments/storageTransfer.ts",
      "data/attachments/relayedDownload.ts",
      "ui/AttachmentBubble/AttachmentBubble.tsx",
      "ui/DocumentBubble/DocumentBubble.tsx",
      "ui/AttachmentGrid/loadTileUri.ts",
    ]) {
      // MUTATION: the thumbnail read back on /v1/storage/get with the bearer.
      expect([file, /\/v1\/storage\/get\//.test(read(file))]).toEqual([file, false]);
    }
  });
});
