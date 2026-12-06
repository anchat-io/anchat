/**
 * This device's peek key, minted once (iPhone notification extension).
 *
 * The key is drawn on the device and its secret never leaves it except into the
 * extension's own keychain item (`PeekShareWriter`). Two callers need it at about
 * the same time at the first serve (the mailbox register sends its public half,
 * the share writer hands its seed to the extension), so the mint is ONE shared
 * promise: two draws would register one key and share another.
 *
 * A failed mint or read is thrown, never answered with "no key": a register that
 * went without one would leave the extension unable to peek, with nothing said.
 */

import { ed25519GenerateSeed } from "@/data/crypto/core";
import type { PeekKeyStore } from "@/data/crypto/v2/secretStore";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { peekPublicKey } from "@/data/crypto/v2/mailboxPeek";

export interface PeekKey {
  /** The 32-byte Ed25519 seed. */
  seed: Uint8Array;
  /** The public half as `mailbox.register` takes it. */
  publicKeyB64: string;
}

export class PeekKeeper {
  private pending: Promise<PeekKey> | null = null;

  constructor(private readonly store: PeekKeyStore) {}

  /** The key, drawn and stored on first use. */
  ensure(): Promise<PeekKey> {
    this.pending ??= this.load().catch(err => {
      this.pending = null;
      throw err;
    });
    return this.pending;
  }

  private async load(): Promise<PeekKey> {
    let seed = await this.store.read();
    if (!seed) {
      seed = ed25519GenerateSeed();
      await this.store.write(seed);
    }
    return { seed, publicKeyB64: toBase64(peekPublicKey(seed)) };
  }
}
