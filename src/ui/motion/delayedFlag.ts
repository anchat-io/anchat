/**
 * "A state shown only if it lasts".
 *
 * A busy state that ends within `showAfter` is never shown, so a fast answer
 * draws no spinner at all; once shown, it stays at least `holdFor`, so a
 * spinner never flickers for a frame. `useDelayedFlag` is the React face of it.
 */

export interface DelayedFlagOptions {
  showAfter: number;
  holdFor: number;
  onChange: (shown: boolean) => void;
}

export class DelayedFlag {
  private shown = false;
  private shownAt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly options: DelayedFlagOptions) {}

  /** The underlying state changed. */
  set(flag: boolean): void {
    if (flag) {
      if (this.shown) {
        // Back on before the hold ran out: stay shown, cancel the pending hide.
        this.clear();
        return;
      }
      if (this.timer === null) {
        this.timer = setTimeout(() => this.change(true), this.options.showAfter);
      }
      return;
    }
    if (!this.shown) {
      // Over before it was worth showing.
      this.clear();
      return;
    }
    const remaining = this.options.holdFor - (Date.now() - this.shownAt);
    this.clear();
    if (remaining <= 0) this.change(false);
    else this.timer = setTimeout(() => this.change(false), remaining);
  }

  /** Drops any pending change. */
  dispose(): void {
    this.clear();
  }

  private change(shown: boolean): void {
    this.timer = null;
    this.shown = shown;
    if (shown) this.shownAt = Date.now();
    this.options.onChange(shown);
  }

  private clear(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }
}
