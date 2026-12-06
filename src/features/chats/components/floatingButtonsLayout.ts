/**
 * Shared layout constants for the floating round buttons stacked above the
 * ChatInput (MentionNotification, ReactionNotification, ChatScrollDownButton).
 *
 * Single source of truth so all three share identical spacing — a design tweak
 * (gap, button size) updates every consumer.
 *
 * ── WHY THIS USED TO BE A CALCULATION ───────────────────────────────────────
 *
 * The floating buttons live inside `messagesContainer`. That container USED to
 * run all the way to the screen bottom, because ChatInput's `wrapperContainer`
 * had zero layout height — every one of its children was absolutely positioned.
 * `bottom: N` therefore measured from the SCREEN bottom, and landing 12px above
 * the send button meant re-deriving where the send button was: the safe-area
 * inset, plus ChatInput's own bottom padding, plus the button's height. A
 * formula in this file mirroring a formula in ChatInput, which is a drift
 * waiting to happen and was documented here as a warning.
 *
 * The composer is a real column, so `messagesContainer` now ends
 * exactly at the TOP OF THE COMPOSER — which is the top of the send button.
 * The whole derivation collapses into the gap we actually wanted, and there is
 * nothing left to keep in sync. This is what it means for a layout bug to have
 * been structural: fixing it deleted the arithmetic that existed to work
 * around it.
 */

/** Diameter / height of each round floating button. */
export const FLOATING_BUTTON_SIZE = 48;

/** Visible vertical gap between adjacent stacked buttons. */
export const FLOATING_BUTTON_GAP = 12;

/**
 * Center-to-center vertical distance between adjacent floating buttons.
 * `size + gap` — keeps the stack math consistent if either changes.
 */
export const FLOATING_BUTTON_STACK_OFFSET = FLOATING_BUTTON_SIZE + FLOATING_BUTTON_GAP;

/**
 * How far the message list reaches DOWN behind the composer.
 *
 * The composer's bar is translucent and the chat is meant to scroll through it,
 * so the list's box is pulled below its flow position by this much
 * (`marginBottom: -COMPOSER_OVERLAP` on messagesContainer).
 *
 * A CONSTANT, and that is the important part. It only has to be at least as
 * tall as the composer can get — mention list, reply bar and a full multi-line
 * field together — and reaching further costs nothing, because what sits in the
 * extra strip is composer, or off-screen.
 *
 * ── WHY NOT THE COMPOSER'S MEASURED HEIGHT ──────────────────────────────────
 *
 * It was, and it made the newest message bounce every time the composer changed
 * size: opening the mention list, deleting, pasting. The composer is IN FLOW, so
 * `messagesContainer` is already `flex: 1` against it — the bottom of the list's
 * box IS the top of the composer, tracked by layout, for free. Feeding a
 * measured height back in applied that same height a SECOND time, a frame later,
 * while `maintainVisibleContentPosition` tried to hold the content still between
 * the two. Hence the bounce.
 *
 * The measurement was a leftover from when the composer was absolute and the
 * list genuinely could not see it. Once the composer went back into flow it
 * stopped being needed, and everything below is a fixed distance from an edge
 * the layout already puts in the right place.
 */
export const COMPOSER_OVERLAP = 500;

/**
 * `bottom` for the lowest floating button — the one closest to the send button.
 *
 * Measured from the list box's bottom, which sits COMPOSER_OVERLAP below the top
 * of the composer; add it back to land one gap above that top.
 */
export const FLOATING_BUTTON_BASE_BOTTOM = COMPOSER_OVERLAP + FLOATING_BUTTON_GAP;

/**
 * Bottom padding for the inverted message list — the newest message's gap above
 * the composer, plus the same overlap.
 *
 * The 40 was recovered from what the old arrangement produced in practice: the
 * list reserved `100 + insets.bottom` and the composer stood `48 +
 * inputBottomPadding + 8` tall, leaving 32 on Android and 40 on iOS. The insets
 * cancelled, so the gap never actually depended on the safe area.
 */
export const MESSAGE_LIST_BOTTOM_PADDING = COMPOSER_OVERLAP + 40;
