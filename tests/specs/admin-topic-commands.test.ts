/**
 * The admins' topic lifecycle is driven by commands whose
 * handlers act on their payload; a sync batch coalesces render invalidations and
 * drops their payloads, which handed the "follow this topic" handler `undefined`. And an owner's device must follow the admins' topic of
 * every group it owns or administers, whatever registered it or not: before this,
 * an owner of a group it created received no join request.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ChangeEmitter } from "@/infrastructure/db/changeEmitter";

const ROOT = join(__dirname, "../..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const flush = () => new Promise<void>(r => setTimeout(r, 0));

describe("a command is never coalesced by a sync batch", () => {
  it("a declared command reaches its handler with its payload inside a batch", async () => {
    const e = new ChangeEmitter();
    e.declareCommand("group_admin_topic_started");
    const got: unknown[] = [];
    e.on("group_admin_topic_started", p => got.push(p));
    await e.runCoalesced(async () => {
      e.emitMany([
        { topic: "group_admin_topic_started", payload: { topic: "group/g1/admins" } },
        { topic: "messages_changed" },
      ]);
      e.emit("group_admin_topic_started", { topic: "group/g2/admins" });
      await flush();
    });
    await flush();
    // MUTATION: commands buffered like any topic — one payload-less flush.
    expect(got).toEqual([{ topic: "group/g1/admins" }, { topic: "group/g2/admins" }]);
  });

  it("an undeclared topic still coalesces to one payload-less flush", async () => {
    const e = new ChangeEmitter();
    const got: unknown[] = [];
    e.on("messages_changed", p => got.push(p));
    await e.runCoalesced(async () => {
      e.emitMany([{ topic: "messages_changed", payload: { messageId: "m1" } }]);
      e.emit("messages_changed", { messageId: "m2" });
    });
    await flush();
    expect(got).toEqual([undefined]);
  });

  it("the composition root declares the three admins'-topic commands", () => {
    const root = read("src/infrastructure/CompositionRoot.ts");
    const block = root.slice(root.indexOf("const emitter = new ChangeEmitter();"));
    for (const name of [
      "GROUP_ADMIN_TOPIC_STARTED",
      "GROUP_ADMIN_TOPIC_ENDED",
      "GROUP_JOIN_REQUESTS_WANTED",
    ]) {
      expect(block.slice(0, 600)).toContain(name);
    }
    expect(block.slice(0, 600)).toContain("emitter.declareCommand(topic)");
  });
});

describe("an owner's device follows every admins' topic it holds a role for", () => {
  it("a group this device creates follows its admins' topic in the creation's transaction", () => {
    const src = read("src/core/use-cases/groups/index.ts");
    const at = src.indexOf('role: "OWNER"');
    const enqueue = src.indexOf('op: "conversation.create-group"');
    const start = src.indexOf("await startAdminTopic(tx, conversationId);");
    // MUTATION: the creator's group registered no admins' topic.
    expect(start).toBeGreaterThan(at);
    expect(start).toBeLessThan(enqueue);
  });

  it("boot registers every held role's topic, then asks for their open requests", () => {
    const repo = read("src/data/repositories/GroupBanRepository.ts");
    const fn = repo.slice(repo.indexOf("export async function followHeldAdminTopics"));
    expect(fn).toContain("p.role IN ('OWNER','ADMIN')");
    expect(fn).toContain("p.left_at IS NULL");
    expect(fn).toContain('acceptedMemberOfSql("p")');
    expect(fn).toContain("c.conversation_type = 'GROUP'");
    const root = read("src/infrastructure/CompositionRoot.ts");
    const boot = root.slice(root.indexOf('"group_admin_topics.follow_held"'));
    expect(boot).toContain("followHeldAdminTopics(tx, uid)");
    expect(boot).toContain("emitter.emit(GROUP_JOIN_REQUESTS_WANTED, { conversationId })");
    // After the listeners, so the topics it registers are subscribed.
    expect(root.indexOf('"group_admin_topics.follow_held"')).toBeGreaterThan(
      root.indexOf("emitter.on(GROUP_JOIN_REQUESTS_WANTED"),
    );
  });

  it("boot also drops a topic held for a room or a group it no longer administers", () => {
    const repo = read("src/data/repositories/GroupBanRepository.ts");
    const fn = repo.slice(repo.indexOf("export async function followHeldAdminTopics"));
    // MUTATION: rooms counted — a room's admins' topic is refused by the server.
    expect(fn).toContain(
      "NOT EXISTS (SELECT 1 FROM group_rooms gr WHERE gr.conversation_id = p.conversation_id)",
    );
    // MUTATION: one-way — a lost role's topic asked for, and refused, for good.
    expect(fn).toMatch(/if \(!admin\.has\(id\)\) await endAdminTopic\(tx, id, selfUserId\);/);
  });

  it("a wiped conversation's admins' topic is dropped from the engine at once", () => {
    const wipe = read("src/core/use-cases/conversations/wipeConversation.ts");
    expect(wipe).toContain("DELETE FROM local_sync_state WHERE topic = 'group/' || ? || '/admins'");
    // MUTATION: the cursor deleted with no ENDED — the engine keeps asking until a restart.
    expect(wipe).toContain(
      "tx.emit(GROUP_ADMIN_TOPIC_ENDED, { conversationId, topic: groupAdminsTopic(conversationId) });",
    );
  });

  it("a creation that lands takes its refused admins' topic again", () => {
    const root = read("src/infrastructure/CompositionRoot.ts");
    const at = root.indexOf("noteConversationAuthorized: (conversationId: string) =>");
    const body = root.slice(at, at + 300);
    // MUTATION: only the conversation topic re-taken — the creator's admins' topic stays refused.
    expect(body).toContain("syncEngine.noteAuthorized(`conversation/${conversationId}`);");
    expect(body).toContain("syncEngine.noteAuthorized(groupAdminsTopic(conversationId));");
  });
});
