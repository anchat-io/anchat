/**
 * The wiring of archive key links, held where a grep can hold it:
 *
 *   1. the send that mints a key queues the link row in its own transaction, and
 *      so does the arrival of keys;
 *   2. the flusher sends that row through the adapter and never as a plain call,
 *      and the composition root gives it the adapter;
 *   3. the adapter walks the links before it asks anyone for a key;
 *   4. what a device knows of a conversation's links is erased with its keys, and
 *      kept where the keys are kept;
 *   5. nothing the link code logs carries a key or a sealed link.
 *
 * A removed line in `CompositionRoot` or `queuedSend` is a trigger that silently
 * never fires; nothing else would notice.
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

describe("the link row is queued where a pair of keys can first exist", () => {
  it("in the transaction of the send that minted a key, beside the key's hand-over", () => {
    const send = read("core/use-cases/messages/queuedSend.ts");
    const minted = send.slice(send.indexOf("if (groupSend.archiveKeyMinted) {"));
    const block = minted.slice(0, minted.indexOf("sealed.push(sealedWire)"));
    // MUTATION: not queued — after a removal a newcomer opens nothing older than
    // the newest key until another member's phone runs.
    expect(block).toMatch(/await queueMintedKeyHandOver\(/);
    expect(block).toMatch(/await queueArchiveKeyLink\(tx, conversationId, deps\.outbox\);/);
    // The same transaction as the payload and the key: `tx`, inside its callback.
    const opened = send.lastIndexOf(
      "await deps.db.runInTransaction(async tx => {",
      send.indexOf(block),
    );
    expect(opened).toBeGreaterThan(-1);
    expect(send.slice(opened, send.indexOf(block))).not.toMatch(/\n {8}\}\);/);
    expect(send.match(/queueArchiveKeyLink\(/g)).toHaveLength(1);
  });

  it("the row is not a child of the message, and names the conversation in its payload alone", () => {
    const links = read("core/use-cases/archive/archiveKeyLinks.ts");
    const queued = links.slice(links.indexOf("await outbox.enqueue(tx, {"));
    const op = queued.slice(0, queued.indexOf("});"));
    expect(op).toMatch(/op: ARCHIVE_KEY_LINK_OP,/);
    expect(op).toMatch(/payload: \{ conversation_id: conversationId \},/);
    // MUTATION: a parent — a message refused for good closes the row, and with it
    // the links owed for keys that arrived while it waited.
    expect(op).not.toMatch(/parent_outbox_id|parent_ids/);
    // On the account's lane: no `conversation_id` beside the payload.
    expect(op.replace(/payload: \{[^}]*\}/, "")).not.toMatch(/conversation_id/);
    // Not made from the clock.
    expect(op).toMatch(
      /idempotency_key: `archive-key-link:\$\{conversationId\}:\$\{generateUUID\(\)\}`/,
    );
  });

  it("when keys were collected for a conversation, in a transaction of its own", () => {
    const root = read("infrastructure/CompositionRoot.ts");
    const at = root.indexOf("queueArchiveKeyLink(tx, conversationId, outboxRepo)");
    expect(at).toBeGreaterThan(-1);
    // Inside the listener of the keys collected, the one place that knows.
    const listener = root.slice(root.lastIndexOf("emitter.on(ARCHIVE_KEYS_COLLECTED", at), at);
    expect(listener.startsWith("emitter.on(ARCHIVE_KEYS_COLLECTED, payload => {")).toBe(true);
    expect(listener.slice(10)).not.toMatch(/emitter\.on\(/);
    // MUTATION: not queued here — a member that RECEIVED the newer key (it did not
    // mint it) never links it to the older one it holds.
    expect(listener).toMatch(/\.runInTransaction\(tx =>\s*$/);
    // A failure to queue is said, and costs the listener nothing else.
    expect(root.slice(at, at + 200)).toMatch(
      /\.catch\(err => logStepFailure\("archive_key_link\.queue_failed", err, \{ conversationId \}\)\)/,
    );
  });

  it("creating a group queues none: its first key has nothing before it", () => {
    // The use case that creates a group and mints its key in that transaction.
    const create = read("core/use-cases/groups/index.ts");
    expect(create).toMatch(/mintArchiveKeyForGroup\(/);
    expect(create).not.toMatch(/queueArchiveKeyLink|ARCHIVE_KEY_LINK_OP/);
  });
});

describe("the row is sent through the adapter", () => {
  it("the flusher hands it to its own dependency, before the plain call", () => {
    const flusher = read("infrastructure/sync/OutboxFlusher.ts");
    // MUTATION: the branch dropped — the row goes to the server as a plain call
    // whose payload names no link, and is refused for good.
    expect(flusher).toMatch(
      /row\.op === ARCHIVE_KEY_LINK_OP\s*\?\s*await this\.deps\.linkArchiveKeys\(row\)/,
    );
    const dispatch = flusher.indexOf("row.op === ARCHIVE_KEY_LINK_OP");
    const plain = flusher.indexOf("await this.deps.rpc.invoke(row.op, payload, {", dispatch);
    expect(plain).toBeGreaterThan(dispatch);
    expect(plain - dispatch).toBeLessThan(400);
  });

  it("the composition root gives the flusher the adapter, with the row's conversation and its request key", () => {
    const root = read("infrastructure/CompositionRoot.ts");
    expect(root).toMatch(
      /linkArchiveKeys:\s*row\s*=>\s*groupCrypto\.linkArchiveKeys\(archiveKeyLinkConversationOf\(row\), row\.idempotency_key\)/,
    );
  });
});

describe("the adapter", () => {
  const adapter = read("infrastructure/crypto/GroupMessageCryptoAdapter.ts");

  it("walks the links before it posts a want, in a reconcile and for a key asked by id", () => {
    const reconcile = adapter.slice(adapter.indexOf("private async reconcileArchive("));
    const walked = reconcile.indexOf("await this.walkArchiveKeys(conversationId, missing)");
    const wanted = reconcile.indexOf('config.rpc.invoke("archivekey.want"');
    expect(walked).toBeGreaterThan(-1);
    // MUTATION: the walk dropped from the reconcile — members' phones are woken
    // for keys the server already holds a link to.
    expect(wanted).toBeGreaterThan(walked);

    const byId = adapter.slice(adapter.indexOf("async wantArchiveKeys("));
    const body = byId.slice(0, byId.indexOf("async linkArchiveKeys("));
    expect(body.indexOf("await this.walkArchiveKeys(conversationId, missing)")).toBeGreaterThan(-1);
    expect(body.indexOf('config.rpc.invoke("archivekey.want"')).toBeGreaterThan(
      body.indexOf("await this.walkArchiveKeys(conversationId, missing)"),
    );
  });

  it("takes the direction of a link from the verified chain, and files nothing on a chain it cannot verify", () => {
    const link = adapter.slice(adapter.indexOf("async linkArchiveKeys("));
    const body = link.slice(0, link.indexOf("async walkArchiveKeys("));
    expect(body).toMatch(
      /if \(chain\.kind !== "verified"\) throw new ArchiveKeyLinkWaitingError\("chain-unverified"\);/,
    );
    expect(body).toMatch(
      /archiveKeyLinkPairs\(\s*held,\s*chain\.hashes\.map\(hash => toBase64\(hash\)\),\s*\)/,
    );
    // The one place pairs come from: no pair is built by hand beside it.
    expect(body.match(/archiveKeyLinkPairs\(/g)).toHaveLength(1);
    // The account key is zeroed after the signatures, as a send's is.
    expect(body).toMatch(/finally\s*\{\s*signingSecretKey\.fill\(0\);\s*\}/);
  });

  it("stores a walked key with no membership state: readable, never one to write with", () => {
    const walk = adapter.slice(adapter.indexOf("async walkArchiveKeys("));
    const body = walk.slice(0, walk.indexOf("private async chainFor("));
    // MUTATION: a state given to a walked key — the word of whoever filed the link
    // decides what this device writes under.
    expect(body).toMatch(/group_state_hash: null,/);
    expect(body.match(/config\.archiveKeys\.save\(/g)).toHaveLength(1);
    // Every key a round reached, with the links that gave them, in one transaction.
    const tx = body.slice(body.indexOf("await config.db.runInTransaction(async tx => {"));
    const turn = tx.slice(0, tx.indexOf("\n        });"));
    expect(turn).toMatch(/config\.archiveKeys\.save\(/);
    expect(turn).toMatch(/config\.archiveKeys\.recordLinkedPairs\(/);
  });
});

describe("what is erased with a conversation", () => {
  it("what was known of its links goes with a full erase and a failed create, and stays where the keys stay", () => {
    const wipe = read("core/use-cases/conversations/wipeConversation.ts");
    // ROW_ERASE only: a membership that ended and began again keeps its keys.
    expect(
      wipe.match(/DELETE FROM archive_key_links_out WHERE conversation_id = \?/g),
    ).toHaveLength(1);
    const pastErase = wipe.slice(wipe.indexOf("const PAST_ERASE"));
    expect(pastErase.slice(0, pastErase.indexOf("\n];"))).not.toMatch(/archive_key/);
    expect(read("core/use-cases/conversations/rollbackFailedGroupConversation.ts")).toMatch(
      /DELETE FROM archive_key_links_out WHERE conversation_id = \?/,
    );
  });
});

describe("nothing of a key or a link is logged", () => {
  it("no log line of the link code carries key bytes or sealed bytes", () => {
    const adapter = read("infrastructure/crypto/GroupMessageCryptoAdapter.ts");
    const from = adapter.indexOf("async linkArchiveKeys(");
    const methods = adapter.slice(from, adapter.indexOf("private async chainFor(", from));
    const calls = methods
      .split("\n")
      .map((line, i, all) =>
        /logger\.(info|warn|error)\(/.test(line) ? all.slice(i, i + 12).join("\n") : "",
      )
      .filter(Boolean)
      .map(block => block.slice(0, block.indexOf("});") + 3));
    expect(calls.length).toBeGreaterThanOrEqual(4);
    for (const call of calls) {
      expect(call).not.toMatch(/\bsealed\b|\bkey\b|keyId|key_id|\.key\b|links:|batch/);
    }
  });
});
