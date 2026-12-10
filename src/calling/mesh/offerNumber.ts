/**
 * How a mesh pair numbers its offers, and how the other side reads them.
 *
 * A party may hold more than one connection with the same person under one join: a pair
 * lost and set up again (a repair) is a new connection, while frames of the old one may
 * still be on their way. Each offer's number (`offer_seq`, the wire's one number) carries
 * the connection it belongs to and its place in that connection:
 *
 *   offer_seq = connection × OFFERS_PER_CONNECTION + offer
 *
 * The first connection is 0, so its offers are numbered 1, 2, … as before. The other side
 * keeps the last offer it applied from that join, and judges each new one against it: an
 * offer of a newer connection opens a fresh connection here; one of an older connection,
 * or one already passed in this connection, is dropped. Applied to the newer connection,
 * an older connection's offer was refused ("the order of m-lines in subsequent offer
 * doesn't match") and broke the pair.
 */

/** The offers one connection may number; the connection is the number's upper part. */
export const OFFERS_PER_CONNECTION = 65_536;

/** An offer's place: its connection, and its number in that connection (from 1). */
export interface OfferPlace {
  conn: number;
  n: number;
}

/** The wire number of offer `n` of connection `conn`. */
export function offerWireSeq(conn: number, n: number): number {
  return conn * OFFERS_PER_CONNECTION + n;
}

/** The connection and number a wire `offer_seq` carries. */
export function offerPlace(seq: number): OfferPlace {
  return { conn: Math.floor(seq / OFFERS_PER_CONNECTION), n: seq % OFFERS_PER_CONNECTION };
}

/**
 * An offer judged against the last one applied from the same join:
 *   - "first": none applied yet, the pair's own rules decide;
 *   - "fresh": a newer connection of theirs, a fresh connection here;
 *   - "same": the next offer of the connection applied, a renegotiation;
 *   - "stale": an older connection's, or one this connection already passed: dropped.
 */
export type OfferVerdict = "first" | "fresh" | "same" | "stale";

export function judgeOffer(last: OfferPlace | null, seq: number): OfferVerdict {
  if (last === null) return "first";
  const place = offerPlace(seq);
  if (place.conn > last.conn) return "fresh";
  if (place.conn < last.conn) return "stale";
  return place.n > last.n ? "same" : "stale";
}

/** The m-lines of an SDP, in order: each its media kind and its mid. */
export function mLines(sdp: string): string[] {
  const sections = sdp.split(/\r?\n(?=m=)/).filter(s => s.startsWith("m="));
  return sections.map(s => {
    const kind = s.slice(2).split(" ")[0] ?? "";
    const mid = /^a=mid:(.*)$/m.exec(s)?.[1]?.trim() ?? "";
    return `${kind}:${mid}`;
  });
}

/**
 * Whether `next` may be applied to a connection whose remote description is `prev`: a
 * subsequent offer keeps every m-line in its place and may only add at the end. One that
 * does not belongs to another connection, and the platform refuses it.
 */
export function mLinesFollow(prev: string, next: string): boolean {
  const before = mLines(prev);
  const after = mLines(next);
  if (after.length < before.length) return false;
  return before.every((line, i) => after[i] === line);
}
