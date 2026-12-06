/**
 * When the join-request list is reconciled against the server: while this
 * device acts for its account, and not before.
 *
 * `device.join-list` is a call only a member answers, and the router takes it
 * from a listed device only once its session is bound to it. A device approved
 * a moment ago is listed a round trip before its binding lands; the reconcile
 * started on the listing was refused with DEVICE_UNBOUND (seen on
 * phones). `serving` is `useDeviceServing`: account live AND member AND bound,
 * so it turns true exactly once the binding lands, and the reconcile runs then.
 */

interface JoinRequestReconcileGate {
  /** This device acts for its account: live, a member, and its session bound. */
  serving: boolean;
  reconcile: () => Promise<void>;
  /** Subscribe to "the app came to the foreground"; returns the unsubscribe. */
  onForeground: (listener: () => void) => () => void;
  onFailure: (err: unknown) => void;
}

/**
 * Reconcile once now and on every return to the foreground, if `serving`.
 * Returns the stop function. A device that does not serve its account asks
 * the server nothing: the call would only be refused.
 */
export function startJoinRequestReconcile(gate: JoinRequestReconcileGate): () => void {
  if (!gate.serving) return () => {};
  const run = () => void gate.reconcile().catch(gate.onFailure);
  run();
  return gate.onForeground(run);
}
