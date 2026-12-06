/**
 * An OPEN history vault over a given 32-byte history key, for a spec that seals or opens
 * own copies (`historyVault.ts`). `sealMessageContent(text, key)` makes
 * exactly what this vault opens under the history form.
 */
import { HistoryVault, mintInboxKey, type HistoryKeySource } from "@/data/crypto/v2/historyVault";

export async function openHistoryVault(
  historyKey: Uint8Array,
  rootId = "0000000000000000",
): Promise<HistoryVault> {
  const source: HistoryKeySource = {
    read: async () => historyKey,
    store: async () => undefined,
    delete: async () => undefined,
  };
  const inbox = mintInboxKey(historyKey);
  const vault = new HistoryVault(rootId, inbox.publicKey, inbox.secretSealed, source);
  await vault.unlock();
  return vault;
}
