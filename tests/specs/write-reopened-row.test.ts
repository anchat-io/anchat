/**
 * A message opened AFTER it was stored owes its row what the live apply owes.
 *
 * The scar: a group image that arrived before its sender key was opened later
 * by the reconcile, which wrote the text and nothing else. The file key travels
 * inside the body — the server's descriptor deliberately carries none — so the
 * attachment row never learned it, and the image said "missing key" forever
 * while its key sat in the message right above it.
 */
import { sealReopenedBody, writeReopenedRow } from "@/infrastructure/sync/writeReopenedRow";
import type { Tx } from "@/infrastructure/db";

const DESCRIPTOR = JSON.stringify({
  attachments: [
    {
      attachment_id: "att-1",
      attachment_type: "IMAGE",
      encrypted_file_url: "ipfs://cid-1",
      mime_type: "image/jpeg",
      metadata: { filename: "photo.jpg" },
    },
  ],
});

function harness(holds = "v".repeat(32)) {
  const replaced: Array<{ id: string; content: string }> = [];
  const attachments: Array<Record<string, unknown>> = [];
  const emitted: Array<{ topic: string; payload: unknown }> = [];
  const cleared: string[] = [];
  const tx = {
    emit: (topic: string, payload: unknown) => emitted.push({ topic, payload }),
    // The reopened row is stored: its attachments are written for it.
    get: async () => ({ c: 1 }),
  } as unknown as Tx;
  const deps = {
    messages: {
      // The row holds `holds`: written only on that version.
      replaceContent: async (id: string, versionId: string, content: string) => {
        if (versionId !== holds) return false;
        replaced.push({ id, content });
        return true;
      },
    },
    attachments: {
      upsertFromSync: async (row: Record<string, unknown>) => {
        attachments.push(row);
      },
    },
    openState: {
      clear: async (id: string) => {
        cleared.push(id);
      },
    },
  } as never;
  // The seal is the caller's, done before the write: it refuses to run while the
  // harness' write is open.
  let writing = false;
  const sealDeps = {
    directCrypto: {
      sealForSelf: async (text: string) => {
        if (writing) throw new Error("sealForSelf inside the write");
        return `sealed:${text}`;
      },
      sealAttachmentKey: async (hex: string) => {
        if (writing) throw new Error("sealAttachmentKey inside the write");
        return `sealed-key:${hex}`;
      },
    },
  };
  /** Seal, then write with the writer's deps — plus the crypto, to prove it unused. */
  const write = async (
    r: Parameters<typeof writeReopenedRow>[1],
    body: Parameters<typeof sealReopenedBody>[0],
  ) => {
    const sealed = await sealReopenedBody(body, sealDeps);
    writing = true;
    try {
      return await writeReopenedRow(tx, r, sealed, { ...(deps as object), ...sealDeps } as never);
    } finally {
      writing = false;
    }
  };
  return { tx, deps, write, replaced, attachments, emitted, cleared };
}

const row = {
  message_id: "m-1",
  conversation_id: "g-1",
  metadata: DESCRIPTOR,
  sent_at: "2026-09-24T10:00:00.000Z",
  server_seq: 7,
  version_id: "v".repeat(32),
};

describe("writeReopenedRow", () => {
  it("seals the file keys the body carried into the attachment row", async () => {
    const h = harness();
    await h.write(row, {
      text: "look",
      attachmentKeys: { "att-1": { key: "ab".repeat(32), thumbnailKey: "cd" } },
    });

    expect(h.attachments).toHaveLength(1);
    expect(h.attachments[0]).toMatchObject({
      attachment_id: "att-1",
      message_id: "m-1",
      encryption_key: `sealed-key:${"ab".repeat(32)}`,
    });
    // The thumbnail key rides in the packed metadata, sealed too.
    expect(String(h.attachments[0].metadata)).toContain("sealed-key:cd");
  });

  it("replaces the content and patches the open chat for that one row", async () => {
    const h = harness();
    await h.write(row, { text: "hello" });

    expect(h.replaced).toEqual([{ id: "m-1", content: "sealed:hello" }]);
    // Open now: the verdict that kept it shut must not outlive it.
    expect(h.cleared).toEqual(["m-1"]);
    expect(h.emitted).toEqual([
      { topic: "messages_changed:g-1", payload: { messageId: "m-1" } },
      // MUTATION: the global emit removed — the chat list keeps the locked preview.
      { topic: "messages_changed_global", payload: { conversationId: "g-1" } },
    ]);
  });

  it("the write takes a sealed body and performs no crypto", async () => {
    const h = harness();
    // The harness' seal throws while the write is open.
    // MUTATION: the seal inside the write — it throws, and nothing is written.
    expect(
      await h.write(row, {
        text: "look",
        attachmentKeys: { "att-1": { key: "ab".repeat(32), thumbnailKey: "cd" } },
      }),
    ).toBe(true);
    expect(h.replaced).toEqual([{ id: "m-1", content: "sealed:look" }]);
  });

  it("a file key the seal did not cover is refused, never written unsealed", async () => {
    const h = harness();
    const sealed = await sealReopenedBody(
      { text: "look" },
      {
        directCrypto: {
          sealForSelf: async (t: string) => `sealed:${t}`,
          sealAttachmentKey: async (k: string) => `sealed-key:${k}`,
        },
      },
    );
    // A body changed between the seal and the write: a key the seal never saw.
    await expect(
      writeReopenedRow(
        h.tx,
        row,
        { ...sealed, attachmentKeys: { "att-1": { key: "ef".repeat(32) } } },
        h.deps,
      ),
    ).rejects.toThrow("a file key of the body was not sealed");
    expect(h.attachments).toEqual([]);
  });

  it("writes nothing when the row has moved to another version since it was read", async () => {
    // An edit landed between the read and the write: the opened text belongs to
    // a version this row no longer is.
    const h = harness("e".repeat(32));
    // MUTATION: unconditional replace — the old words land under the new edit,
    // and the edit's own open state is cleared.
    expect(await h.write(row, { text: "old words" })).toBe(false);
    expect(h.replaced).toEqual([]);
    expect(h.cleared).toEqual([]);
    expect(h.emitted).toEqual([]);
  });
});
