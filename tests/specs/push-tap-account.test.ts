/**
 * Whose a tapped notification is. No wake names an account, so every tap
 * path resolves it on this phone — an iPhone's from the wake's tag `t` through the background
 * wake's own mapping (`PushTopicKeeper.accountForTag`), an Android one from the account its tag
 * mapped to when the notification was posted (carried by the tap) — and refuses by name, opening
 * nothing, a tap that is not the signed-in account's. On a phone with several accounts, B's
 * notification tapped while A is signed in used to open A's copy of the chat.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { tapAccountOf, tapVerdict } from "@/shared/pushTapAccount";

const ROOT = join(__dirname, "..", "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const TAG_A = "aaaaaaaaaaaaaaaa";
const TAG_B = "bbbbbbbbbbbbbbbb";
const mapping = {
  accountForTag: async (tag: string) => ({ [TAG_A]: "acct-a", [TAG_B]: "acct-b" })[tag] ?? null,
};

describe("tapAccountOf + tapVerdict", () => {
  it("an iPhone tap: the tag's account, compared with the one signed in", async () => {
    expect(tapVerdict(await tapAccountOf({ t: TAG_A }, mapping), "acct-a")).toBe("open");
    // MUTATION: the account not compared, or the tag not mapped — B's notification opens A's chat.
    expect(tapVerdict(await tapAccountOf({ t: TAG_B }, mapping), "acct-a")).toBe("other_account");
  });

  it("an Android tap: the account its tag mapped to at the post", async () => {
    expect(tapVerdict(await tapAccountOf({ accountId: "acct-a" }, mapping), "acct-a")).toBe("open");
    expect(tapVerdict(await tapAccountOf({ accountId: "acct-b" }, mapping), "acct-a")).toBe(
      "other_account",
    );
  });

  it("a tag this phone does not map, or a table it cannot read, opens nothing, each by its name", async () => {
    // MUTATION: an unknown tag taken for the signed-in account — a notification of an account that
    // left the phone opens the current one's chat.
    expect(tapVerdict(await tapAccountOf({ t: "cccccccccccccccc" }, mapping), "acct-a")).toBe(
      "tag_unknown",
    );
    const unreadable = {
      accountForTag: async () => {
        throw new Error("tag table unreadable");
      },
    };
    expect(tapVerdict(await tapAccountOf({ t: TAG_A }, unreadable), "acct-a")).toBe(
      "tag_store_unreadable",
    );
  });

  it("a notification the app posted itself (no tag, no account) is the signed-in account's", async () => {
    expect(await tapAccountOf({}, mapping)).toEqual({ kind: "unnamed" });
    expect(tapVerdict({ kind: "unnamed" }, "acct-a")).toBe("open");
  });

  it("an empty account from an older Android build falls back to the tag, never to 'open'", async () => {
    expect(await tapAccountOf({ accountId: "", t: TAG_B }, mapping)).toEqual({
      kind: "account",
      accountId: "acct-b",
    });
  });
});

describe("every tap path asks it before it opens or records anything", () => {
  const hook = read("src/shared/hooks/useAppLifecycle.ts");

  it("the check reads the background wake's mapping and refuses by name", () => {
    expect(hook).toContain("return pushTopicKeeper().accountForTag(tag);");
    const check = hook.slice(
      hook.indexOf("async function tapAccountSignedIn"),
      hook.indexOf("async function openTapRoute"),
    );
    expect(check).toContain("tapAccountOf(data, { accountForTag: accountForWakeTag })");
    // MUTATION: the verdict read but not obeyed — refused in the log, opened all the same.
    expect(check).toMatch(
      /if \(verdict !== "open"\) \{\s*logger\.info\("push_tap\.refused", \{ reason: verdict, path \}\);\s*return null;\s*\}\s*return self;/,
    );
    // No tap path reads an account from the payload any more.
    expect(hook).not.toContain("recipientUserId");
  });

  it.each(["cold_start", "response", "android"])(
    "%s: the check, then the Space tap and the route, for that account",
    path => {
      const at = hook.indexOf(`await tapAccountSignedIn(data, "${path}")`);
      expect(at).toBeGreaterThan(-1);
      const after = hook.slice(at);
      // MUTATION: the route opened (or the Space tap recorded) before the check.
      expect(after).toMatch(
        /^await tapAccountSignedIn\(data, "\w+"\);\s*if \(!self\) return;\s*(\/\/[^\n]*\n\s*)*noteSpaceTap\(data, self\);\s*await openTapRoute\(router, url, data\);/,
      );
    },
  );

  it("the deposit tap: the same check, before its hint and its pull", () => {
    const open = hook.slice(hook.indexOf("async function openDepositTap"));
    const check = open.indexOf('const self = await tapAccountSignedIn(data, "deposit");');
    expect(check).toBeGreaterThan(-1);
    expect(open.indexOf("depositTapHintRoute(")).toBeGreaterThan(check);
  });

  it("a Space tap is bound to the account it resolved to", () => {
    const req = read("src/shared/spaceTapRequest.ts");
    expect(req).toContain(
      "pending = { conversationId: data.conversationId, accountId, tappedAtMs: nowMs };",
    );
    expect(req).not.toContain("recipientUserId");
    expect(read("src/infrastructure/sync/spaceTapPriority.ts")).toContain(
      "if (tap.accountId !== userId) {",
    );
  });
});

describe("an Android notification carries the account its tag mapped to", () => {
  const NTFY = "modules/anchat-ntfy/android/src/main/java/expo/modules/anchatntfy";
  const notes = read(`${NTFY}/MessageNotifications.kt`);
  const tap = read(`${NTFY}/MessageTapActivity.kt`);

  it("posted with the mapped account, kept on the tap, the pending tap and the live event", () => {
    // MUTATION: the composer posts without its recipient — every Android tap is 'unnamed'.
    expect(read(`${NTFY}/WakeComposer.kt`)).toMatch(
      /MessageNotifications\.post\(\s*ctx, recipient,/,
    );
    expect(notes).toContain("putExtra(EXTRA_ACCOUNT_ID, accountId)");
    expect(notes).toContain('.put("accountId", accountId)');
    expect(notes).toContain(".put(KEY_PENDING_ACCOUNT, tap.accountId)");
    expect(notes).toMatch(
      /PendingMessageTap\(conversationId, messageId, roomConversationId, type, accountId,/,
    );
    expect(tap).toContain(
      "MessageNotifications.dispatchToJs(conversationId, messageId, roomConversationId, notifType, accountId)",
    );
    expect(tap).toMatch(
      /persistPendingTap\(\s*this, conversationId, messageId, roomConversationId, notifType, accountId,/,
    );
    expect(read(`${NTFY}/AnchatNtfyModule.kt`)).toContain('"accountId" to pending.accountId,');
  });
});
