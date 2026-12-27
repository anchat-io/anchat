/**
 * The press of "Forget this account" on the words prompt (`RestoreMnemonicStep`): the button says
 * it is working from the press until the Forget settles, so the screen never looks frozen, and a
 * second press while it runs is not a second Forget. Its own module, so the rule is held without a
 * rendered tree.
 */
export async function pressForget(
  latch: { current: boolean },
  setForgetting: (on: boolean) => void,
  onForget: () => Promise<void>,
): Promise<void> {
  if (latch.current) return;
  // Set in the same frame as the press: a second tap before the disabled button renders.
  latch.current = true;
  setForgetting(true);
  try {
    await onForget();
  } finally {
    latch.current = false;
    setForgetting(false);
  }
}
