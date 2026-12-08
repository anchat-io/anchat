/**
 * The wiring of public group cards, held where a grep can hold it:
 *
 *   1. the service exists, the flusher can send its row, and every event that
 *      can move one of a row's three inputs asks for a reconcile;
 *   2. a missing card key is asked of the group first, an admission hands the
 *      admitting member's card, and a received card is stored by the service
 *      that stores grants;
 *   3. an archive key arriving releases the reads that waited for it;
 *   4. the adapter offers the card on an admission's row of the group and on no
 *      other, and stores a received card in the transaction that stores the key;
 *   5. nothing the service logs carries a sealed card or a key.
 *
 * A removed line in `CompositionRoot` is a trigger that silently never fires;
 * nothing else would notice.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(__dirname, "..", "..", "src");

/** Whole comment lines removed, nothing else: a comment may explain what was deleted. */
function code(text: string): string {
  return text
    .split("\n")
    .filter(line => !/^\s*(\/\/|\/\*|\*)/.test(line))
    .join("\n");
}
const read = (rel: string) => code(readFileSync(join(SRC, rel), "utf8"));

describe("the service is built and its row can be sent", () => {
  const root = read("infrastructure/CompositionRoot.ts");

  it("the service exists over the device's own rows and the archive side", () => {
    expect(root).toMatch(/new GroupCardRepository\(dbHandle\)/);
    const built = root.slice(root.indexOf("new GroupCards({"));
    const deps = built.slice(0, built.indexOf("});"));
    expect(deps).toMatch(/cards:\s*groupCardRepo,/);
    expect(deps).toMatch(/keys:\s*profileKeyRepo,/);
    expect(deps).toMatch(/outbox:\s*outboxRepo,/);
    expect(deps).toMatch(/archive:\s*groupCrypto,/);
    // A stored key reaches the account's other devices through the keyring.
    expect(deps).toMatch(/queueKeyring:\s*tx\s*=>\s*profileKeyring\.queuePublish\(tx\)/);
    // It acts only as a member of its account, and stops with the stack.
    expect(deps).toMatch(/acts:\s*\(\)\s*=>\s*membership\.isMember\(\)/);
    expect(deps).toMatch(/isRunning:\s*\(\)\s*=>\s*!shutdownPromise && !lifetime\.closing/);
    // Its waits are the stack's own: a read that waits for a key ends with the stack.
    expect(deps).toMatch(
      /sleep:\s*ms\s*=>\s*lifetime\.wait\(\(\)\s*=>\s*\(\)\s*=>\s*undefined,\s*ms\)/,
    );
    expect(deps).toMatch(
      /run:\s*\(label, work, onFailure\)\s*=>\s*lifetime\.run\(label, work, onFailure\)/,
    );
  });

  it("a message or a reaction that lands tells the service, which asks a pass only while hidden", () => {
    // MUTATION: a subscription dropped — a hidden member's first message, or its
    // first reaction, writes no card until the next foreground.
    for (const topic of ["messages_changed_global", "reactions_changed_global"]) {
      expect(root).toMatch(
        new RegExp(
          `emitter\\.on\\("${topic}", \\(p\\?: \\{ conversationId\\?: unknown \\}\\) =>\\s*groupCards\\.writesChanged\\(p\\?\\.conversationId\\)`,
        ),
      );
    }
    // A reaction says which conversation it moved in, on each of its writes.
    // MUTATION: the payload dropped — a hidden member's first reaction writes no card.
    const reactions = read("data/repositories/MessageReactionRepository.ts");
    expect(
      reactions.match(/tx\.emit\(`reactions_changed_global`, \{ conversationId \}\)/g),
    ).toHaveLength(4);
    expect(reactions).not.toMatch(/tx\.emit\(`reactions_changed_global`\)/);
  });

  it("the flusher sends a `group-card.publish` row through the service", () => {
    // MUTATION: the dependency dropped — the row goes to the server as a plain
    // call with a payload that names no card, and is refused for good.
    expect(root).toMatch(/publishGroupCard:\s*row\s*=>\s*groupCards\.publish\(row\)/);
    const flusher = read("infrastructure/sync/OutboxFlusher.ts");
    expect(flusher).toMatch(
      /row\.op === GROUP_CARD_PUBLISH_OP\s*\?\s*await this\.deps\.publishGroupCard\(row\)/,
    );
  });
});

describe("every event that can move a row's inputs asks for a reconcile", () => {
  const root = read("infrastructure/CompositionRoot.ts");

  it.each([
    // A membership, or this account's exception for a group.
    [
      "participants",
      /emitter\.on\(PARTICIPANTS_CHANGED,\s*\(\)\s*=>\s*groupCards\.requestReconcile\("participants"\)\)/,
    ],
    // A send that minted an archive key.
    [
      "conversations",
      /emitter\.on\("conversations_changed",\s*\(\)\s*=>\s*groupCards\.requestReconcile\("conversations"\)\)/,
    ],
    // Ghost Trail on or off.
    [
      "incognito-changed",
      /emitter\.on\(PROFILE_INCOGNITO_CHANGED,\s*\(\)\s*=>\s*groupCards\.requestReconcile\("incognito-changed"\)\s*,?\s*\)/,
    ],
    ["admitted", /groupCards\.requestReconcile\("admitted"\)/],
    ["boot", /groupCards\.requestReconcile\("boot"\)/],
    ["foreground", /groupCards\.requestReconcile\("foreground"\)/],
  ])("%s", (_reason, wiring) => {
    expect(root).toMatch(wiring);
  });

  it("the profile root arriving from another device", () => {
    expect(root).toMatch(
      /onRootArrived:\s*\(\)\s*=>\s*\{\s*profileKeyring\.request\("root-arrived"\);\s*groupCards\.requestReconcile\("root-arrived"\);[^}]*\}/,
    );
  });

  it("a profile publish that rotated the key, and only that: an edit writes nothing here", () => {
    // MUTATION: asked on every publish — each rename is a write in every public
    // group, which says to the server which groups one account is in, and when.
    expect(root).toMatch(/if \(e\.rotated\) groupCards\.requestReconcile\("profile-rotated"\)/);
    expect(root.match(/groupCards\.requestReconcile\("profile-rotated"\)/g)).toHaveLength(1);
  });
});

describe("the card reaches a newcomer by both roads", () => {
  const root = read("infrastructure/CompositionRoot.ts");

  it("a missing card key is asked of the group, through the service", () => {
    expect(root).toMatch(
      /groupCards:\s*\{\s*resolve:\s*\(ownerUserId, heldEpoch\)\s*=>\s*groupCards\.resolve\(ownerUserId, heldEpoch\)\s*\}/,
    );
  });

  it("an admission hands the admitting member's card", () => {
    expect(root).toMatch(
      /cardForAdmission:\s*\(\)\s*=>\s*profileDistribution\.cardForAdmission\(\)/,
    );
  });

  it("a card that rode a share is stored by the service that stores grants, in the caller's transaction", () => {
    expect(root).toMatch(
      /onCardHandover:\s*\(bytes, session, tx\)\s*=>\s*profileDistribution\.receiveCardHandover\(bytes, session, tx\)/,
    );
  });

  it("an archive key arriving releases the reads that waited for it", () => {
    const at = root.indexOf("groupCards.keyArrived(conversationId)");
    expect(at).toBeGreaterThan(-1);
    // Inside the listener of the keys collected, the one place that knows.
    const listener = root.slice(root.lastIndexOf("emitter.on(ARCHIVE_KEYS_COLLECTED", at), at);
    expect(listener.startsWith("emitter.on(ARCHIVE_KEYS_COLLECTED, payload => {")).toBe(true);
    // The same listener: no other one opens between the two.
    expect(listener.slice(10)).not.toMatch(/emitter\.on\(/);
    expect(listener).toMatch(/const conversationId = payload\?\.conversationId;/);
  });
});

describe("the archive adapter", () => {
  const adapter = read("infrastructure/crypto/GroupMessageCryptoAdapter.ts");

  it("offers the card on an admission's row of the group and on no other row", () => {
    // Not a minted key's row, not a device admission's, not a room's.
    expect(adapter).toMatch(
      /const card =\s*!request\.minted_key_id && !request\.key_id && chainOwner === conversationId\s*\?\s*\(\(await config\.cardForAdmission\?\.\(\)\) \?\? null\)\s*:\s*null;/,
    );
    expect(adapter.match(/config\.cardForAdmission/g)).toHaveLength(1);
  });

  it("stores a received card in the transaction that stores the key, and reads the profile only after it", () => {
    const at = adapter.indexOf("await pulled.commit(tx);");
    expect(at).toBeGreaterThan(-1);
    const after = adapter.slice(at, at + 1600);
    const handed = after.indexOf("config.onCardHandover(");
    const raised = after.indexOf("await raise();");
    const told = after.indexOf("stored.after()");
    expect(handed).toBeGreaterThan(0);
    // Inside the transaction the profile would be asked for before the key it
    // needs is committed, and read "no key" again.
    expect(raised).toBeGreaterThan(handed);
    expect(told).toBeGreaterThan(raised);
    // The session that carried it is the share's own: the account it was opened
    // as and the device its session proved.
    expect(after).toMatch(
      /\{\s*userId:\s*card\.senderUserId,\s*deviceId:\s*card\.senderDeviceId\s*\}/,
    );
  });

  it("opens a member's card with the pinned account key, never one that came with the card", () => {
    const open = adapter.slice(adapter.indexOf("async openMemberCard("));
    const body = open.slice(0, open.indexOf("async wantArchiveKeys("));
    expect(body).toMatch(/config\.signerPublicKey\(input\.ownerUserId\)/);
    expect(body).toMatch(/if \(!signer\) return \{ ok: false, reason: "unknown-signer" \}/);
    expect(body).toMatch(/if \(!row\) return \{ ok: false, reason: "awaiting-key" \}/);
  });

  it("seals under a key of an era that may still write, the rule a send follows, and zeroes the account key after the one signature", () => {
    const sealing = adapter.slice(adapter.indexOf("async cardSealingKey("));
    const body = sealing.slice(0, sealing.indexOf("async openMemberCard("));
    expect(body).toMatch(/const eras = writableArchiveEras\(chain\)/);
    expect(body).toMatch(/newestWritable\(held, eras\)/);
    expect(body).toMatch(/finally\s*\{\s*signingSecretKey\.fill\(0\);\s*\}/);
  });
});

describe("what is erased with a conversation", () => {
  it("what was settled for the card goes with a full erase, a past-membership erase and a failed create", () => {
    const wipe = read("core/use-cases/conversations/wipeConversation.ts");
    expect(wipe.match(/DELETE FROM group_cards_out WHERE conversation_id = \?/g)).toHaveLength(2);
    expect(read("core/use-cases/conversations/rollbackFailedGroupConversation.ts")).toMatch(
      /DELETE FROM group_cards_out WHERE conversation_id = \?/,
    );
  });
});

describe("nothing of a card is logged", () => {
  it("no log line of the service carries the sealed bytes or a key", () => {
    const service = read("infrastructure/profile/GroupCards.ts");
    const lines = service
      .split("\n")
      .map((line, i, all) =>
        /logger\.(info|warn|error)\(/.test(line) ? all.slice(i, i + 12).join("\n") : "",
      )
      .filter(Boolean)
      .map(block => block.slice(0, block.indexOf(");") + 2));
    expect(lines.length).toBeGreaterThan(4);
    for (const call of lines) {
      // A sealed card, a card key or a root named in a log line fails here.
      expect(call).not.toMatch(/\bsealed\b|cardKey|\bkey\b|\broot\b|\bcard\b:/);
    }
  });
});
