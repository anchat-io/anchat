/**
 * "A registered history vault just opened": the phone was unlocked (its history key became
 * readable), whichever account's vault it was. A signal for what waits on the device's unlock
 * and is not an account stack's own (SessionRecoveryController: a cold
 * start over the keyguard parks the session `locked`, and an unlock during the call is not an
 * AppState edge). It is fired by the vault REGISTRY, never by a vault a listener holds: a
 * listener here outlives every vault and every account switch, and a vault that was forgotten or
 * replaced fires nothing (`historyVault.ts`, readKeys).
 *
 * A trigger, never the fact: a listener's own read decides (the session's keychain read).
 * Once per transition to open per registered vault. No imports, so any layer may listen.
 */

const listeners = new Set<(rootId: string) => void>();

/** Hear every registered vault's transition to open. Returns the unsubscribe. */
export function onHistoryVaultUnlocked(cb: (rootId: string) => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

/** Fired by the vault registry after a registered vault opened and its own listeners ran. */
export function emitHistoryVaultUnlocked(rootId: string): void {
  for (const cb of [...listeners]) cb(rootId);
}

/** How many listeners are held: for the specs, which assert none is left behind. */
export function historyVaultUnlockListenerCount(): number {
  return listeners.size;
}
