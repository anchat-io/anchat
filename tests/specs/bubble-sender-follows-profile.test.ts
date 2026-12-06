/**
 * A message bubble's sender name and avatar follow the profile when it lands.
 *
 * The bug (device): in a PRIVATE group, a member who is not a friend drew
 * no name and no avatar on their messages; leaving the chat and opening it
 * again showed them. A public group showed them at once. The profile reached
 * the local database (`applyPeerProfile` emits `users_changed`) and
 * `useMessages` re-queried; what the bubble drew came from a SECOND source, the
 * `senders` map of `useMessageSenders`, whose own `users_changed` listener only
 * replaced a user the map already held. A member with no `users` row when the
 * chat opened was never in the map, so the listener dropped the arrival.
 *
 * The end state this spec holds: a bubble's sender is the row the enriched read
 * bundles with its message (`message.sender`), so the one re-query that
 * `users_changed` already drives is the only thing that has to be right.
 *
 * The REAL `useMessages` (react-dom/client with a stub container, as
 * messages-history-unsettled-creation.test.ts) over REAL SQLite, the real
 * `MessageRepository` / `UserRepository`, the real emitter, and the profile
 * landed through `applyPeerProfile`, the one writer ProfileSync uses. The screen cannot be rendered in
 * this suite, so the line that hands `message.sender` to the bubble is pinned on
 * its source.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as React from "react";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { applyPeerProfile } from "@/infrastructure/profile/profileRows";

const mockInfra: { current: any } = { current: null };
jest.mock("@/infrastructure/CompositionRoot", () => ({
  getLocalFirstInfra: () => {
    if (!mockInfra.current) throw new Error("no infra");
    return mockInfra.current;
  },
}));
jest.mock("@/features/chats/hooks/useGroupRooms", () => ({
  clearGroupRoomsCache: () => undefined,
}));
jest.mock("@/shared/attachmentCache", () => ({}));
jest.mock("@/data/crypto/v2/deviceInstallId", () => ({
  historyDeviceId: async () => "device-1",
}));

import { useMessages, clearMessageCaches } from "@/presentation/hooks/useMessages";
import { MessageRangeRepository, claimHeldPosition } from "@/data/repositories/messageRanges";

const { createRoot } = jest.requireActual("react-dom/client") as {
  createRoot(container: unknown): { render(el: React.ReactElement): void; unmount(): void };
};
const act = (React as unknown as { act(fn: () => Promise<void>): Promise<void> }).act;

function fakeContainer(): unknown {
  const doc: Record<string, unknown> = {
    nodeType: 9,
    activeElement: null,
    body: null,
    addEventListener() {},
    removeEventListener() {},
  };
  doc.ownerDocument = doc;
  return {
    nodeType: 1,
    nodeName: "DIV",
    tagName: "DIV",
    namespaceURI: "http://www.w3.org/1999/xhtml",
    childNodes: [],
    ownerDocument: doc,
    addEventListener() {},
    removeEventListener() {},
  };
}

const CONV = "private-group-1";
const ME = "me";
const STRANGER = "member-not-a-friend";

let f: LocalDbFixture;
let root: { render(el: React.ReactElement): void; unmount(): void };
let view: ReturnType<typeof useMessages>;
let mounts = 0;

function Probe(props: { conversationId: string }): null {
  React.useEffect(() => {
    mounts++;
  }, []);
  view = useMessages({ conversationId: props.conversationId, userId: ME });
  return null;
}

async function settle(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 60; i++) await new Promise(r => setImmediate(r));
  });
}

async function insertMessage(id: string, sender: string, sentAt: string): Promise<void> {
  const seq = Number(id.replace(/\D/g, "")) || 1;
  await f.db.runInTransaction(async tx => {
    await tx.execute(
      `INSERT INTO messages
         (message_id, conversation_id, sender_id, encrypted_content, encryption_version,
          sent_at, client_status, created_seq)
       VALUES (?, ?, ?, ?, 1, ?, 'SENT', ?)`,
      [id, CONV, sender, `text of ${id}`, sentAt, seq],
    );
    // Held at its position, as every writer of a row records it.
    await claimHeldPosition(tx as never, CONV, seq);
  });
}

/** A peer's opened profile, as ProfileSync hands it to its one writer. */
const profileOf = (userId: string, displayName: string, avatar: string | null, version = 7) => ({
  userId,
  displayName,
  avatar,
  version,
});

async function landProfile(p: {
  userId: string;
  displayName: string;
  avatar: string | null;
  version: number;
}): Promise<void> {
  await f.db.runInTransaction(tx =>
    applyPeerProfile(tx, p.userId, {
      tier: 1,
      digestHex: `digest-${p.userId}-${p.displayName}`,
      pairDigestHex: "pair",
      plaintext: {
        suite: 1,
        userId: p.userId,
        epoch: 1,
        version: p.version,
        username: `${p.displayName.toLowerCase()}_handle`,
        displayName: p.displayName,
        bio: "",
        avatar: p.avatar
          ? { kind: 1, ref: p.avatar, key: new Uint8Array(32).fill(1) }
          : { kind: 0 },
        ghostTrail: false,
        screenshotBlock: false,
      },
    }),
  );
  await settle();
}

const senderOf = (messageId: string) =>
  view.messages.find(m => m.message_id === messageId)?.sender ?? null;

beforeAll(() => {
  jest.spyOn(console, "warn").mockImplementation(() => {});
});

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as { window?: unknown }).window = { event: undefined, HTMLIFrameElement: class {} };
  mounts = 0;
  f = await makeLocalDb();
  mockInfra.current = {
    db: f.db,
    emitter: f.emitter,
    messageRepo: new MessageRepository(f.db as never),
    messageRangeRepo: new MessageRangeRepository(f.db as never),
    conversationRepo: {
      findById: async () => ({ conversation_type: "GROUP", seq_domain: "server" }),
    },
    outboxRepo: {},
    // The body is stored as plain text: decrypt is not what this spec is about.
    encryption: { decryptMessage: async (content: string) => content },
    rpc: { invoke: async () => ({ messages: [], from_seq: 0, to_seq: 0 }) },
    devicePrekeySecretRepo: {},
  };
  root = createRoot(fakeContainer());
  await insertMessage("m1", STRANGER, "2026-11-01T10:00:00.000Z");
  await insertMessage("m2", ME, "2026-11-01T10:01:00.000Z");
  await act(async () => {
    root.render(React.createElement(Probe, { conversationId: CONV }));
  });
  await settle();
});

afterEach(async () => {
  await act(async () => root.unmount());
  mockInfra.current = null;
  clearMessageCaches();
  await f.close();
});

describe("a member's profile that lands while the chat is open reaches the bubble", () => {
  it("with no users row the message draws no sender; the open list was not re-mounted by the landing", async () => {
    expect(view.messages.map(m => m.message_id).sort()).toEqual(["m1", "m2"]);
    expect(senderOf("m1")).toBeNull();
    const mountsBefore = mounts;

    await landProfile(profileOf(STRANGER, "Marta", "https://cdn.example/marta.png"));

    expect(senderOf("m1")).toMatchObject({
      user_id: STRANGER,
      display_name: "Marta",
      profile_picture_url: "https://cdn.example/marta.png",
      avatar_encryption_key: "01".repeat(32),
    });
    // Without a remount: the same Probe instance saw it.
    expect(mounts).toBe(mountsBefore);
  });

  it("a later change of that profile (a new avatar) follows the same way", async () => {
    await landProfile(profileOf(STRANGER, "Marta", "https://cdn.example/marta.png"));
    expect(senderOf("m1")?.profile_picture_url).toBe("https://cdn.example/marta.png");

    await landProfile(profileOf(STRANGER, "Marta K", "https://cdn.example/marta-2.png", 9));

    expect(senderOf("m1")).toMatchObject({
      display_name: "Marta K",
      profile_picture_url: "https://cdn.example/marta-2.png",
    });
  });

  it("a profile that lands for someone who sent nothing here leaves the list as it was", async () => {
    await landProfile(profileOf("bystander", "Nobody", null));
    expect(senderOf("m1")).toBeNull();
  });
});

describe("the bubble reads the message's own sender and nothing else", () => {
  const screen = readFileSync(
    join(__dirname, "..", "..", "src", "features", "chats", "screens", "ChatScreen.tsx"),
    "utf8",
  );

  it("ChatScreen hands the bundled sender to the bubble", () => {
    expect(screen).toContain("senderUser={(message as DecryptedMessage).sender ?? null}");
  });

  it("there is no second store of senders (the map that dropped the arrival is gone)", () => {
    expect(screen).not.toContain("useMessageSenders");
    expect(screen).not.toMatch(/senders\.get\(/);
  });
});
