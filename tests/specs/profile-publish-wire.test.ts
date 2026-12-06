/**
 * The `profile.publish` request the device sends is the request the function
 * reads.
 *
 * The publisher named the signing device `sender_device_id`, as every
 * device-scoped write does, and the function read `device_id`: every publish was
 * refused "user_id, device_id, full_blob and card_blob required", for good, and
 * no contact ever saw the account's name. Each side's own spec passed against
 * its own picture of the other. This one reads both SOURCES: every key the
 * publisher's `wireOf` writes is a JSON field of the function's `request`, and
 * every field the function requires is one the publisher writes.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(__dirname, "..", "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

/** The keys `wireOf` puts on the wire, in `ProfilePublisher.ts`. */
function publisherKeys(): string[] {
  const src = read("src/infrastructure/profile/ProfilePublisher.ts");
  const body = src.slice(src.indexOf("function wireOf("));
  const literal = body.slice(body.indexOf("{", body.indexOf("const wire")), body.indexOf("};"));
  const keys = [...literal.matchAll(/^\s*([a-z_]+):/gm)].map(m => m[1]);
  for (const m of body.slice(0, body.indexOf("return wire")).matchAll(/wire\.([a-z_]+)\s*=/g)) {
    keys.push(m[1]);
  }
  return keys;
}

/** The JSON fields of the function's `request` struct. */
function functionFields(): string[] {
  const src = read("serverless/profile-publish/function.go");
  const struct = src.slice(src.indexOf("type request struct {"));
  const body = struct.slice(0, struct.indexOf("\n}"));
  return [...body.matchAll(/json:"([a-z_]+)"/g)].map(m => m[1]);
}

describe("profile.publish: the device's request is the function's request", () => {
  it("every key the publisher writes is a field the function reads", () => {
    const fields = new Set(functionFields());
    const keys = publisherKeys();
    expect(keys.length).toBeGreaterThan(5);
    // MUTATION: the function reading `device_id` while the outbox writes
    // `sender_device_id` (the refusal seen on a phone).
    expect(keys.filter(k => !fields.has(k))).toEqual([]);
  });

  it("every field the function requires is one the publisher writes", () => {
    const keys = new Set(publisherKeys());
    for (const required of ["user_id", "sender_device_id", "full_blob", "card_blob", "epoch"]) {
      expect(keys.has(required)).toBe(true);
    }
    expect(new Set(functionFields()).has("sender_device_id")).toBe(true);
  });
});
