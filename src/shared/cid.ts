/**
 * toStorageCid — strip an optional `ipfs://` scheme to the bare CID for the
 * gateway storage path.
 *
 * `message_attachments.encrypted_file_url` / `thumbnail_url` hold the
 * `ipfs://<cid>` URI by schema convention (see AttachmentRepository.AttachmentRow),
 * but `/v1/storage/get/<cid>` expects the BARE CID — the gateway treats the
 * scheme as part of the CID literal and returns `access denied: CID not owned
 * by namespace` for `ipfs://Qm…`. `proxyClient` already inlines this strip for
 * avatars; this is the shared, named version for every storage-GET chokepoint.
 *
 * Idempotent: a bare CID passes through unchanged.
 */
export function toStorageCid(urlOrCid: string): string {
  return urlOrCid.replace(/^ipfs:\/\//, "");
}

/**
 * Whether a string has the shape of a content id: letters and digits, bare or as
 * `ipfs://<cid>` (also a content hash). The shape only — it says nothing about
 * whether the content exists. What a storage answer is held to before it is
 * recorded as an attachment's file, and what an erase accepts as a cache key
 * that names a file (`wipeFiles`): one definition, so the two cannot disagree.
 */
export function isContentId(value: string): boolean {
  return /^(ipfs:\/\/)?[A-Za-z0-9]+$/.test(value);
}
