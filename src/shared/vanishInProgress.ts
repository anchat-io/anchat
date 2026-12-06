/**
 * Is a vanish from THIS device running right now (`vanishAccountEverywhere`)?
 *
 * While it waits for the server, nothing else owns the screen yet — the
 * Settings vanish shows its own progress, the duress vanish its blank cover —
 * but the same vanish can be verified in the background meanwhile. The silent
 * erase of a verified vanish stands down for as long as this is true: the
 * running vanish erases this device itself.
 */
let running = 0;

export function isVanishInProgress(): boolean {
  return running > 0;
}

export async function whileVanishing<T>(work: () => Promise<T>): Promise<T> {
  running++;
  try {
    return await work();
  } finally {
    running--;
  }
}
