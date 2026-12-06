/**
 * Crypto module barrel — the pieces outside protocol (`./v2`) that the rest
 * of the app reaches for: seed and mnemonic storage, the per-account key store
 * sweeps, and encoding helpers.
 *
 * Note: attachments use AES-256-CTR encryption via AttachmentManager and
 * decryption via AttachmentService.
 */

export { keyStore } from "./keys/KeyStore";

// Mnemonic/Seed
export { MnemonicManager } from "./mnemonic/MnemonicManager";
export { SeedStorage } from "./mnemonic/SeedStorage";

export { randomBytes } from "./utils/aesGcm";
