/**
 * The ring part of the notification directory is derived only when what it derives from changed
 * (cleanup 7): the active contacts (peer, generation, the previous generation
 * still kept) and the mailbox. A pass with the same inputs reads no seed, derives nothing and
 * answers the same bytes, so the writer writes nothing.
 */
import { RING_KEY_PREVIOUS_KEEP_MS, type RingKeyContact } from "@/data/crypto/v2/ringKey";
import { ringDirectoryReader } from "@/infrastructure/notify/ringDirectory";

const ME = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const AL = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CY = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const MAILBOX = "9f1c2b8e6a3d4e1f9b2a1c0d3e5f7a90";

function harness() {
  let contacts: RingKeyContact[] = [{ peerUserId: AL, generation: 1, state: "active", stateAt: 0 }];
  let mailbox: string | null = MAILBOX;
  let now = RING_KEY_PREVIOUS_KEEP_MS - 1000;
  let roots = 0;
  const reader = ringDirectoryReader({
    selfUserId: ME,
    contacts: async () => contacts,
    mailboxId: async () => mailbox,
    withRoot: async work => {
      roots++;
      return work(new Uint8Array(32).fill(7));
    },
    now: () => now,
  });
  return {
    reader,
    roots: () => roots,
    set: (c: RingKeyContact[]) => (contacts = c),
    setMailbox: (m: string | null) => (mailbox = m),
    advance: (ms: number) => (now += ms),
  };
}

describe("ringDirectoryReader", () => {
  it("derives once for the same inputs, and again when the contacts or the mailbox change", async () => {
    const h = harness();
    const first = await h.reader.read();
    // The own key, AL's generation 1, and AL's generation 0 (still within its 7 days).
    expect(first.keys.map(k => `${k.peer_user_id}:${k.generation}`).sort()).toEqual(
      [`${AL}:0`, `${AL}:1`, `${ME}:0`].sort(),
    );
    expect(first.mailboxId).toBe(MAILBOX);
    // MUTATION: no memo — every directory pass reads the seed and derives every key again.
    expect(await h.reader.read()).toBe(first);
    expect(h.roots()).toBe(1);

    h.set([
      { peerUserId: AL, generation: 1, state: "active", stateAt: 0 },
      { peerUserId: CY, generation: 0, state: "active", stateAt: 0 },
    ]);
    expect((await h.reader.read()).keys).toHaveLength(4);
    expect(h.roots()).toBe(2);
    h.setMailbox("0".repeat(32));
    expect((await h.reader.read()).mailboxId).toBe("0".repeat(32));
    expect(h.roots()).toBe(3);
  });

  it("derives again when a previous generation's 7 days end (the inputs moved, not the records)", async () => {
    const h = harness();
    await h.reader.read();
    h.advance(2000);
    const after = await h.reader.read();
    expect(after.keys.some(k => k.peer_user_id === AL && k.generation === 0)).toBe(false);
    expect(h.roots()).toBe(2);
  });
});
