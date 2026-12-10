/**
 * A private group's text, sent just before the phone locks, goes out with the vault closed.
 *
 * Traced from the tap to the deposit: the message's own copy (sealed at the tap, opened by the
 * `grp.send` planner) and the planned event the scheduler keeps on the row are the only values
 * of the history the send needs; both are carried by the send (`sendCapsules.ts`). The sender
 * chain is stepped and minted under the wrap key, the sender-key copies too, and the deposits
 * are sealed pairwise: none of it opens the history. (The account's signature, which the group
 * log's own changes need, is not on this path: a message is not a log change. A public group's
 * archive message is signed by the account, whose secret is history: that send waits for the
 * unlock, as before.)
 *
 * MUTATION caught: the planner's own copy or the planned event not carried by the send — the
 * row meets the closed vault and waits for the unlock.
 *
 * The REAL `grp.send` planner, the REAL DM crypto adapter over a REAL vault, the REAL
 * scheduler seal (`plannedEventsKept`); the group's membership and the sender chain are
 * stand-ins that record what they were handed. The last section reads the composition root.
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { HistoryLockedError, HistoryVault, mintInboxKey } from "@/data/crypto/v2/historyVault";
import {
  DirectMessageCryptoAdapter,
  type DirectMessageCryptoConfig,
} from "@/infrastructure/crypto/DirectMessageCryptoAdapter";
import { GRP_SEND_OP, grpSendPayload, grpSendPlanner } from "@/core/use-cases/groups/grpPlanners";
import { plannedEventsKept } from "@/infrastructure/delivery/wireDelivery";
import type { OutboxRow } from "@/infrastructure/sync/types";
import {
  forgetAllSendCapsules,
  releaseTapCapsules,
  sendCapsuleTimeHeld,
} from "@/shared/sendCapsules";

const CONV = "conv-private";
const ME = "alice";

let vault: HistoryVault;
let adapter: DirectMessageCryptoAdapter;
const sealed: string[] = [];

beforeAll(() => runRngHealthCheck());

beforeEach(async () => {
  forgetAllSendCapsules();
  sendCapsuleTimeHeld();
  sealed.length = 0;
  // A source that hands over a copy at each read, as the device-key module does.
  const key = new Uint8Array(randomBytes(32));
  const inbox = mintInboxKey(key);
  vault = new HistoryVault("root-group", inbox.publicKey, inbox.secretSealed, {
    read: async () => key.slice(),
    store: async () => undefined,
    delete: async () => undefined,
  });
  expect(await vault.unlock()).toBe("open");
  adapter = new DirectMessageCryptoAdapter(
    async () => ({ history: vault }) as unknown as DirectMessageCryptoConfig,
  );
});

afterEach(() => forgetAllSendCapsules());

/** The planner over the real adapter; membership and the sender chain stand in. */
function planner() {
  return grpSendPlanner({
    directCrypto: adapter,
    messageRepo: {
      placeAuthorPosition: async () => undefined,
      placeLogRev: async () => undefined,
    },
    outbox: { updatePayload: async () => 1 },
    now: () => Date.now(),
    membership: {
      head: async () => ({
        members: [
          { userId: ME, role: "OWNER", accepted: true, joinedAtSeq: 0 },
          { userId: "bob", role: "MEMBER", accepted: true, joinedAtSeq: 0 },
          { userId: "carol", role: "MEMBER", accepted: true, joinedAtSeq: 0 },
        ],
      }),
      position: async () => ({ rev: 3, entryHash: new Uint8Array(32).fill(7) }),
    },
    // The sender chain: stepped under the wrap key, never the history. Records the plaintext.
    groupSealer: {
      seal: async (_tx: unknown, input: { plaintext: Uint8Array }) => {
        sealed.push(new TextDecoder().decode(input.plaintext));
        return { payload: Uint8Array.from(input.plaintext) };
      },
    },
    ownCardKey: async () => null,
  } as never);
}

/** The tap as `sendTextMessage` makes it for a private group: its own copy, the `grp.send` row. */
async function tap(text: string): Promise<OutboxRow> {
  const selfSealed = await adapter.sealForSelf(text, undefined, undefined, { tap: true });
  releaseTapCapsules([selfSealed], true);
  return {
    outbox_id: "ob-1",
    op: GRP_SEND_OP,
    user_id: ME,
    payload: JSON.stringify({
      ...grpSendPayload({
        message_id: "m-1",
        conversation_id: CONV,
        sender_id: ME,
        version_id: "0123456789abcdef0123456789abcdef",
        sent_at: new Date().toISOString(),
        self_sealed: selfSealed,
      }),
      position: 1,
    }),
  } as unknown as OutboxRow;
}

const tx = {
  get: async () => ({
    deleted_at: null,
    content_type: "TEXT",
    reply_to_message_id: null,
    metadata: null,
  }),
};

describe("a private group's text sent just before the lock", () => {
  it("is planned and its event opened on every pass, the vault closed", async () => {
    const row = await tap("to the group, then the screen off");
    // The screen goes off: every key of the history zeroed.
    vault.lock();
    expect(vault.isOpen()).toBe(false);
    const plan = await planner().plan(row, tx as never);
    expect(sealed).toHaveLength(1);
    expect(sealed[0]).toContain("to the group, then the screen off");
    expect(plan.peers).toEqual(["bob", "carol"]);
    // The scheduler keeps the planned event on the row and opens it at each pass.
    const ownSeal = plannedEventsKept({
      seal: async bytes => vault.seal(bytes),
      open: async s => vault.open(s, "kept delivery"),
    });
    const kept = await ownSeal.seal(plan.event.body);
    expect(Buffer.from(await ownSeal.open(kept)).equals(Buffer.from(plan.event.body))).toBe(true);
    expect(Buffer.from(await ownSeal.open(kept)).equals(Buffer.from(plan.event.body))).toBe(true);
  });

  it("without what the send carries, it would wait for the unlock (the contrast)", async () => {
    const row = await tap("lost to the lock");
    // As a later process would hold it: nothing of the send in memory.
    forgetAllSendCapsules();
    vault.lock();
    await expect(planner().plan(row, tx as never)).rejects.toBeInstanceOf(HistoryLockedError);
  });
});

describe("nothing else on a private group's send opens the history (the composition root)", () => {
  const root = readFileSync(join(__dirname, "../../src/infrastructure/CompositionRoot.ts"), "utf8");
  it("the sender chain and its copies are sealed under the wrap key", () => {
    const deps = root.slice(root.indexOf("const groupBodySealerDeps: GroupBodySealerDeps = {"));
    const body = deps.slice(0, deps.indexOf("\n      };\n"));
    expect(body).toMatch(/sealKeyBytes: key => sealArchiveKeyBytes\(key, groupWrapKey\)/);
    expect(body).toMatch(/sealSenderKeyCopy: copy => sealSenderKeyCopy\(copy, groupWrapKey\)/);
    expect(body).not.toMatch(/historyVaultOf|accountIdentity|accountSigner/);
  });
});
