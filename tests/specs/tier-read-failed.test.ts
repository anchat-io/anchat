/**
 * A tier gate that could not read the tier answers TIER_READ_FAILED, retryable
 * (oramahost `ResolveTier` / `AckTierReadFailed`): the tier is unknown, never
 * FREE. The client holds it as a code it retries, never a refusal for good.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isTransientRpcCode, RpcError } from "@/infrastructure/sync/types";

const ROOT = join(__dirname, "..", "..");

describe("TIER_READ_FAILED", () => {
  it("is the server's code, and the client retries it", () => {
    const rpc = readFileSync(join(ROOT, "serverless/oramahost/rpc.go"), "utf8");
    expect(rpc).toMatch(/const TierReadFailed = "TIER_READ_FAILED"/);
    // MUTATION: the code left out of the transient list — a paid account's write refused for good.
    expect(isTransientRpcCode("TIER_READ_FAILED")).toBe(true);
    expect(new RpcError({ code: "TIER_READ_FAILED", message: "unread" }).retryable).toBe(true);
  });

  it("no function resolves a tier that reads a failed read as FREE", () => {
    const rpc = readFileSync(join(ROOT, "serverless/oramahost/rpc.go"), "utf8");
    // MUTATION: the lenient form back — a failed read is FREE, and a gate refuses TIER_GATE.
    expect(rpc).toMatch(/func ResolveTier\(userID string\) \(string, error\)/);
  });
});
