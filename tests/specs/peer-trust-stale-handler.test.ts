/**
 * The stale-roster handler of `usePeerTrust` starts a refresh nobody awaits. The gate's
 * refusals (`NoSharedConversationError`, `RelationsNotWiredError`) would be unhandled
 * rejections there, so the call ends in a catch that names the failure.
 */
import { readFileSync } from "fs";
import { join } from "path";

const source = readFileSync(
  join(__dirname, "../../src/presentation/hooks/usePeerTrust.ts"),
  "utf8",
);

describe("usePeerTrust's stale handler", () => {
  it("catches and logs the refresh it does not await", () => {
    const handler = source.slice(source.indexOf("peerTrustStaleTopic(peerUserId), () => {"));
    // MUTATION: `void refreshRef.current()` with no catch — an unhandled rejection per refusal.
    expect(handler).toMatch(/refreshRef\.current\(\)\.catch\(/);
    expect(handler.slice(0, 700)).toContain("peerTrust.stale_refresh_failed");
    expect(handler.slice(0, 700)).not.toContain("void refreshRef.current()");
  });
});
