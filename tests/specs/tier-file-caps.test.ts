/**
 * The per-file caps of the tiers are ONE fact in two places: the server's tier constants (`serverless/oramahost/rpc.go`,
 * which enforces them at `attachment-reserve`, on the padded
 * sealed size of a file at the cap, `MaxSealedBytes`) and the client's
 * `MAX_FILE_BYTES` (`src/features/subscription/constants.ts`, checked at the
 * tap). TinyGo wasm cannot import TS, so the two are held equal here, and the
 * storage quotas beside them with them.
 *
 * And the refusal is ONE message: a TIER_GATE `file_too_large` of the storage is
 * final (`refusalOfUpload`), and its words name the cap of the tier.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { refusalOfUpload } from "@/core/use-cases/attachments/queuedUploadJob";
import { MAX_FILE_BYTES, STORAGE_QUOTA_BYTES } from "@/features/subscription/constants";
import { maxFileBytes } from "@/features/subscription/gates";
import { fileTooLargeForTier, messageFailureNote } from "@/shared/errorMessages";
import { fileTooLargeLimitOf } from "@/shared/sendFailure";

const RPC_GO = readFileSync(resolve(__dirname, "../../serverless/oramahost/rpc.go"), "utf8");

/** The value of a Go constant written as a product of integer literals. */
function goConstant(name: string): number {
  const m = RPC_GO.match(new RegExp(`^\\s*${name}\\s*=\\s*([0-9 *]+?)\\s*(?://.*)?$`, "m"));
  if (!m) throw new Error(`rpc.go has no constant ${name}`);
  return m[1]
    .split("*")
    .map(x => Number(x.trim()))
    .reduce((a, b) => a * b, 1);
}

const MB = 1024 * 1024;

describe("the per-file caps are one fact", () => {
  it("are the owner's: FREE 50 MB, PREMIUM 100 MB, VIP 500 MB, for every type", () => {
    expect(MAX_FILE_BYTES).toEqual({ FREE: 50 * MB, PREMIUM: 100 * MB, VIP: 500 * MB });
    expect(maxFileBytes("VIP")).toBe(500 * MB);
  });

  it("the server's constants are the client's", () => {
    // MUTATION: one side changed alone — the tap passes what the server refuses,
    // or refuses what it would store.
    expect(goConstant("freeFileBytes")).toBe(MAX_FILE_BYTES.FREE);
    expect(goConstant("premiumFileBytes")).toBe(MAX_FILE_BYTES.PREMIUM);
    expect(goConstant("vipFileBytes")).toBe(MAX_FILE_BYTES.VIP);
  });

  it("the server judges the sealed size of a file at the cap, so the cap itself passes", () => {
    // MUTATION: the plaintext cap compared with a padded sealed size — every
    // file near the cap refused for its own padding and tags.
    expect(RPC_GO).toMatch(
      /func MaxSealedBytes\(tier string\) int64 \{\s*return SealedFileBytes\(Padme\(MaxFileBytes\(tier\)\+sealedFileTrailerBytes\) - sealedFileTrailerBytes\)/,
    );
    expect(RPC_GO).toMatch(/if sealedBytes > MaxSealedBytes\(tier\) \{/);
  });

  it("the storage quotas beside them stay as they are, on both sides", () => {
    expect(goConstant("freeStorageBytes")).toBe(STORAGE_QUOTA_BYTES.FREE);
    expect(goConstant("premiumStorageBytes")).toBe(STORAGE_QUOTA_BYTES.PREMIUM);
    expect(goConstant("vipStorageBytes")).toBe(STORAGE_QUOTA_BYTES.VIP);
  });
});

describe("a file over its tier's cap is refused for good, in one message", () => {
  const refusal = (status: number, details: Record<string, unknown>) =>
    Object.assign(new Error("refused"), { httpStatus: status, code: "TIER_GATE", details });

  it("refusalOfUpload treats it as final, whatever status carried it, and keeps the cap", () => {
    for (const status of [400, 403, 413]) {
      const reason = refusalOfUpload(
        refusal(status, { reason: "file_too_large", limit_bytes: MAX_FILE_BYTES.FREE }),
      );
      expect(reason).toBe(`file-too-large:${MAX_FILE_BYTES.FREE}`);
      expect(fileTooLargeLimitOf(reason)).toBe(MAX_FILE_BYTES.FREE);
    }
    // The quota's own refusal keeps its own reason.
    expect(refusalOfUpload(refusal(403, { reason: "storage_quota_exceeded" }))).toBe(
      "rejected:TIER_GATE",
    );
  });

  it("names the tier and its cap", () => {
    expect(messageFailureNote(`file-too-large:${MAX_FILE_BYTES.PREMIUM}`)).toBe(
      "That file is too large. On Premium, a file can be up to 100 MB. (UPL-005)",
    );
    expect(fileTooLargeForTier(MAX_FILE_BYTES.FREE).message).toBe(
      "That file is too large. On Free, a file can be up to 50 MB.",
    );
    // A cap that is no tier's is still named, without a tier.
    expect(fileTooLargeForTier(7 * MB).message).toBe(
      "That file is too large. A file can be up to 7 MB.",
    );
  });
});
