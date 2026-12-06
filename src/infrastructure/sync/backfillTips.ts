/**
 * Where a snapshot lets each sync cursor start.
 *
 * A cursor seeded from the snapshot says "the snapshot holds every event of
 * this topic up to here": sync.deltas then pulls only what follows. It used to
 * come from one leader read of every topic on page 0, while the state was read
 * from followers, partly on later pages: a follower behind the leader served
 * rows from before events the cursor had already passed, and they were never
 * pulled.
 *
 * Now every read of the snapshot that carries a topic's state reads the topic's
 * tip first, in its own batch, and each page reports the LOWEST tip each topic
 * was read at (`topic_tips`), and the topics a failed read covered
 * (`topic_tips_unread`). A topic is seeded once, after the LAST page, at the
 * lowest tip any page reported for it; never when any page could not read it;
 * never when no page reported it (sync.deltas pulls it from 0).
 *
 * Pure: the spec drives it directly; `backfillSnapshot` holds it across the
 * pages of a run (and across sessions, for a run that resumes).
 */

/** What the pages of one snapshot run have reported so far. */
export interface BackfillTips {
  /** The lowest tip any page reported, per topic. */
  lowest: Record<string, number>;
  /** Topics a failed read covered on some page: seeded nowhere. */
  unread: string[];
}

export function emptyBackfillTips(): BackfillTips {
  return { lowest: {}, unread: [] };
}

/** `acc` with one page's report folded in. */
export function addPageTips(
  acc: BackfillTips,
  page: { topic_tips?: Record<string, unknown>; topic_tips_unread?: unknown[] },
): BackfillTips {
  const lowest = { ...acc.lowest };
  for (const [topic, raw] of Object.entries(page.topic_tips ?? {})) {
    const seq = typeof raw === "number" ? raw : Number(raw);
    if (!topic || !Number.isSafeInteger(seq) || seq < 0) {
      throw new Error(`sync.backfill reported a tip that is not a seq: ${topic}=${String(raw)}`);
    }
    const held = lowest[topic];
    if (held === undefined || seq < held) lowest[topic] = seq;
  }
  const unread = new Set(acc.unread);
  for (const t of page.topic_tips_unread ?? []) {
    if (typeof t === "string" && t) unread.add(t);
  }
  return { lowest, unread: [...unread].sort() };
}

/** Each topic to seed and where: reported by some page, unread by none. */
export function seedsOf(acc: BackfillTips): Array<{ topic: string; seq: number }> {
  const unread = new Set(acc.unread);
  return Object.entries(acc.lowest)
    .filter(([topic]) => !unread.has(topic))
    .map(([topic, seq]) => ({ topic, seq }))
    .sort((a, b) => a.topic.localeCompare(b.topic));
}
