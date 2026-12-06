/**
 * The reactions' pop and burst.
 * Pure: the component reads it, the spec holds it.
 *
 * A pill pops when its count goes up while the bubble is on screen; it also
 * bursts when the rise is this account's own pick landing (the reaction became
 * its own). Nothing moves on the bubble's first render — opening a chat, a row
 * scrolled into the list — and nothing moves when a count goes down.
 */

export interface ReactionTally {
  emoji: string;
  count: number;
  hasReacted: boolean;
}

/** What the pills held at the render before, by emoji. */
export type SeenReactions = ReadonlyMap<string, { count: number; mine: boolean }>;

export interface ReactionChange {
  /** The count rose (a new emoji included): the pill pops. */
  pop: boolean;
  /** This account's own reaction landed: the pill bursts. */
  burst: boolean;
}

const STILL: ReactionChange = Object.freeze({ pop: false, burst: false });

/** The pills' tallies, to hold for the next render. */
export function seenReactionsOf(reactions: readonly ReactionTally[]): SeenReactions {
  return new Map(reactions.map(r => [r.emoji, { count: r.count, mine: r.hasReacted }]));
}

/**
 * The change of one pill since the render before. `previous` is null on the
 * first render: nothing moves.
 */
export function reactionChangeOf(
  previous: SeenReactions | null,
  reaction: ReactionTally,
): ReactionChange {
  if (previous === null) return STILL;
  const before = previous.get(reaction.emoji);
  const rose = reaction.count > (before?.count ?? 0);
  if (!rose) return STILL;
  return { pop: true, burst: reaction.hasReacted && !(before?.mine ?? false) };
}
