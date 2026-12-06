/**
 * The topics a socket holds because the gateway's token for this device is
 * still the RESTRICTED one (`DEVICE_PENDING_APPROVAL`).
 *
 * They end with the token, not with an admission: once the in-place
 * `auth.refresh` the session manager triggers is acknowledged, the client asks
 * for them again, itself, so the retake never depends on which listener of
 * `refresh_succeeded` ran first. A retake the gateway refuses again with the
 * standing unmoved is said once and its topics stay held: another swap would
 * only be refused the same way. They wait for the standing to change
 * (`forget`, from `retakeHeldSubscriptions`) or for a reconnect, whose batch
 * asks for every topic anyway.
 */

export class RestrictedHolds {
  private held = new Set<string>();
  private retaking = new Set<string>();
  private refusedAgain = false;

  /** Topics held for the restricted token. Returns those that were a retake refused again. */
  hold(topics: string[]): string[] {
    const refused = topics.filter(topic => this.retaking.delete(topic));
    for (const topic of topics) this.held.add(topic);
    if (refused.length > 0) this.refusedAgain = true;
    return refused;
  }

  /**
   * The token swap was acknowledged: the held topics to ask for again, among
   * `stillHeld`. Empty after a retake that was refused again.
   */
  take(stillHeld: (topic: string) => boolean): string[] {
    if (this.refusedAgain) return [];
    const again = [...this.held].filter(stillHeld);
    this.held.clear();
    for (const topic of again) this.retaking.add(topic);
    return again;
  }

  /** A topic answered, or let go: no longer held or being retaken. */
  settled(topic: string): void {
    this.held.delete(topic);
    this.retaking.delete(topic);
  }

  /** The standing moved, or the socket is new: start from nothing. */
  forget(): void {
    this.held.clear();
    this.retaking.clear();
    this.refusedAgain = false;
  }
}
