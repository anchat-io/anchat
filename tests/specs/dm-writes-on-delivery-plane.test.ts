/**
 * A DM is written on the delivery plane, and only there.
 *
 * Every use case that writes for a DIRECT conversation enqueues a `dm.*` op —
 * which the flusher never sends as an RPC (`OutboxFlusher.startDelivery`) — and
 * no op that named the pair to the server is enqueued any more. A scan of the
 * source, because the failure it guards against is a single call left behind
 * in a use case nobody reread: a DM sent over the account plane tells the
 * server who wrote to whom, which is the one thing the delivery plane exists to stop.
 *
 * Held green by the content, relations and records packages:
 * this spec is the transport's statement of what they owe.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { DM_OPS } from "@/infrastructure/delivery/interfaces";

const SRC = resolve(__dirname, "../../src");
function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return filesUnder(path);
    return /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}
const sources = filesUnder(SRC).map(path => ({
  file: relative(SRC, path),
  text: readFileSync(path, "utf8"),
}));

/**
 * The account-plane ops that named a DM's pair, or an account's private state,
 * to the server, and are gone. Quoted as an op is enqueued.
 */
const GONE_OPS = [
  "conversation.create-direct",
  "friend.invite-create",
  "friend.invite-accept",
  "block.user",
  "block.user-remove",
  "conversation.mute",
  "conversation.unmute",
  "conversation.pin",
  "conversation.unpin",
  "conversation.folder-set",
  "conversation.folder-delete",
  "conversation.folder-assign",
  "conversation.background-set",
  "conversation.background-clear-all",
  "user.lookup",
  "username.verify",
];

/** The use cases that write for a conversation of either kind. */
const DIRECT_WRITERS = [
  "core/use-cases/messages/sendMessage.ts",
  "core/use-cases/messages/editMessage.ts",
  "core/use-cases/messages/deleteMessage.ts",
  "core/use-cases/messages/markAsRead.ts",
];

describe("a DM is written on the delivery plane only", () => {
  it.each(GONE_OPS)("nothing names %s", op => {
    // Quoted anywhere in the source: enqueued as a literal or through a constant.
    const quoted = new RegExp(`["'\`]${op.replace(/[.-]/g, m => `\\${m}`)}["'\`]`);
    // MUTATION: a use case left enqueueing the old op — the server learns the pair.
    expect(sources.filter(s => quoted.test(s.text)).map(s => s.file)).toEqual([]);
  });

  it.each(DIRECT_WRITERS)("%s routes its DIRECT write to a dm.* op", file => {
    const text = readFileSync(join(SRC, file), "utf8");
    expect(DM_OPS.some(op => text.includes(`"${op}"`) || text.includes("DM_"))).toBe(true);
  });

  it("no DM use case calls the RPC client", () => {
    const dmUseCases = sources.filter(s => s.file.startsWith("core/use-cases/dm/"));
    // MUTATION: a DM use case that invokes an op directly — the write skips the
    // outbox and the door both.
    expect(dmUseCases.filter(s => /\brpc\.invoke\(|\.invoke\(\s*["'`]/.test(s.text))).toEqual([]);
    expect(dmUseCases.length).toBeGreaterThan(0);
  });
});
