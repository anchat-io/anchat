/**
 * The join's admission: `device.join-list` tells the existing device
 * whether a join request made now could be stored, before it hands the phrase over a link.
 * What it says must be what `device-join-request` refuses on — the same limit, over the same
 * log, with the same day window — or the link would grant to a phone the server then turns
 * away (or refuse one it would take).
 *
 * Each function is its own Go module, so the two cannot share a constant without changing
 * every function's build; the source is held equal here instead.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(__dirname, "..", "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

const request = read("serverless/device-join-request/function.go");
const list = read("serverless/device-join-list/function.go");

function constOf(src: string, name: string): string {
  const m = src.match(new RegExp(`^const ${name} = (.+)$`, "m"));
  if (!m) throw new Error(`no const ${name}`);
  return m[1].trim();
}

const COUNT =
  /SELECT COUNT\(\*\)(?: AS n)?(?:, MIN\(requested_at_ms\) AS oldest)? FROM device_join_request_log\s+WHERE user_id = \? AND requested_at_ms > \?/;

describe("device-join-list's admission is device-join-request's quota", () => {
  it("the same limit and the same day", () => {
    // MUTATION: the limit raised in device-join-request alone — the link refuses a join the server takes.
    expect(constOf(list, "maxRequestsPerDay")).toBe(constOf(request, "maxRequestsPerDay"));
    expect(constOf(list, "dayMs")).toBe(constOf(request, "dayMs"));
  });

  it("the same count: the account's log rows inside the day", () => {
    expect(request).toMatch(COUNT);
    expect(list).toMatch(COUNT);
    // Both pass now - dayMs to that predicate.
    expect(request).toMatch(/caller, now-dayMs,?\s*\)/);
    expect(list).toMatch(/caller, now-dayMs,?\s*\)/);
  });

  it("the request refuses an open request before the quota, as the admission orders them", () => {
    const pending = request.indexOf("if st.othersOpen {");
    const quota = request.indexOf("if st.recent >= maxRequestsPerDay {");
    expect(pending).toBeGreaterThan(0);
    expect(quota).toBeGreaterThan(pending);
    expect(list).toContain('"others_open":     othersOpen');
    expect(list).toContain('"request_limit":   maxRequestsPerDay');
  });
});
