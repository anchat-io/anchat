/**
 * The tag a deposit's wake carries, held to vectors computed with Node's own
 * crypto (`tests/vectors/push-tag.json`), and the topic id Orama files a secret under.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { canonicalBytes } from "@/data/crypto/v2/canonical";
import {
  LABEL_PUSH_TAG,
  PUSH_TAG_PATTERN,
  pushTagOf,
  pushTopicIdOf,
} from "@/data/crypto/v2/pushTag";
import { toHex } from "@/data/crypto/utils/encoding";

interface Case {
  name: string;
  secret_hex: string;
  mailbox_id: string;
  message_hex: string;
  tag: string;
  topic_id: string;
}

const vectors = JSON.parse(
  readFileSync(join(__dirname, "..", "vectors", "push-tag.json"), "utf8"),
) as { cases: Case[] };

describe("push tag (vectors)", () => {
  it.each(vectors.cases.map(c => [c.name, c] as const))("%s", (_name, c) => {
    expect(toHex(canonicalBytes([LABEL_PUSH_TAG, c.mailbox_id]))).toBe(c.message_hex);
    expect(pushTagOf(c.secret_hex, c.mailbox_id)).toBe(c.tag);
    expect(pushTopicIdOf(c.secret_hex)).toBe(c.topic_id);
    expect(c.tag).toMatch(PUSH_TAG_PATTERN);
  });

  it("two accounts on one topic get different tags", () => {
    const [a, b] = vectors.cases;
    expect(a.secret_hex).toBe(b.secret_hex);
    expect(pushTagOf(a.secret_hex, a.mailbox_id)).not.toBe(pushTagOf(b.secret_hex, b.mailbox_id));
  });

  it("refuses a secret that is not 32 bytes of lowercase hex, and an empty mailbox", () => {
    const { secret_hex: s, mailbox_id: m } = vectors.cases[0];
    expect(() => pushTagOf(s.toUpperCase(), m)).toThrow(/lowercase hex/);
    expect(() => pushTagOf(s.slice(0, 32), m)).toThrow(/32 bytes/);
    expect(() => pushTagOf(s, "")).toThrow(/mailbox id/);
  });
});
