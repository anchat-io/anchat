/**
 * Which crypto model a conversation is under, and the two ways of not knowing
 * (`groupCrypto.model_unknown` logged for two groups).
 *
 * `cryptoModelFor` answered "unknown" for a conversation with NO row on the
 * device as well as for a row that does not say, and a room whose conversation
 * row had not landed (a room copy writes `group_rooms` alone) was refused
 * although its parent group could answer: the parent was only consulted when the
 * row itself said CHANNEL.
 */
import { CRYPTO_MODEL_NOT_STORED, cryptoModelOf } from "@/infrastructure/crypto/cryptoModelOf";
import { GroupMessageCryptoAdapter } from "@/infrastructure/crypto/GroupMessageCryptoAdapter";
import { logger } from "@/infrastructure/logger";

function sources(rows: Record<string, string | null>, parents: Record<string, string> = {}) {
  return {
    findConversation: async (id: string) => (id in rows ? { crypto_model: rows[id] } : null),
    parentGroupOf: async (id: string) => parents[id] ?? null,
  };
}

describe("cryptoModelOf", () => {
  it("returns the row's own model", async () => {
    expect(await cryptoModelOf(sources({ g: "archive" }), "g")).toBe("archive");
  });

  it("a row that does not say is unknown; no row at all is not-stored: two facts", async () => {
    expect(await cryptoModelOf(sources({ g: "unknown" }), "g")).toBe("unknown");
    // MUTATION: collapsing both to "unknown" fails this line.
    expect(await cryptoModelOf(sources({}), "g")).toBe(CRYPTO_MODEL_NOT_STORED);
  });

  it("a room with no conversation row yet takes its parent group's model", async () => {
    // MUTATION: consulting the parent only when the row says CHANNEL (the old rule) yields not-stored.
    expect(await cryptoModelOf(sources({ grp: "archive" }, { room: "grp" }), "room")).toBe(
      "archive",
    );
  });

  it("a room whose row does not say is told by its parent", async () => {
    expect(
      await cryptoModelOf(
        sources({ room: "unknown", grp: "sender-keys" }, { room: "grp" }),
        "room",
      ),
    ).toBe("sender-keys");
  });

  it("a room whose parent is not stored either is not-stored", async () => {
    expect(await cryptoModelOf(sources({}, { room: "grp" }), "room")).toBe(CRYPTO_MODEL_NOT_STORED);
  });
});

describe("the reconcile of a conversation that is not on this device", () => {
  const adapterWith = (model: string) =>
    new GroupMessageCryptoAdapter(
      async () =>
        ({
          ownDeviceRegistration: async () => "registered",
          noteKeysPulled: async () => {},
          cryptoModelFor: async () => model,
        }) as never,
    );

  it("is info `conversation_not_stored`, not the model_unknown WARN", async () => {
    const warn = jest.spyOn(logger, "warn").mockImplementation(() => {});
    const info = jest.spyOn(logger, "info").mockImplementation(() => {});
    try {
      expect(await adapterWith(CRYPTO_MODEL_NOT_STORED).reconcile("g-1")).toBe(0);
      expect(info).toHaveBeenCalledWith("groupCrypto.conversation_not_stored", {
        conversationId: "g-1",
      });
      expect(warn).not.toHaveBeenCalledWith("groupCrypto.model_unknown", expect.anything());
    } finally {
      warn.mockRestore();
      info.mockRestore();
    }
  });

  it("a row that does not say its model stays the WARN", async () => {
    const warn = jest.spyOn(logger, "warn").mockImplementation(() => {});
    try {
      expect(await adapterWith("unknown").reconcile("g-1")).toBe(0);
      expect(warn).toHaveBeenCalledWith("groupCrypto.model_unknown", expect.anything());
    } finally {
      warn.mockRestore();
    }
  });
});
