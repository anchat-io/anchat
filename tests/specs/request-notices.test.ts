/**
 * The notifications of requests, group invitations and join requests leave the tray once the
 * Requests inbox is seen. Their tap opens that inbox, not a chat, so the removers that run when a
 * chat opens never took them down, and on Android the launcher badge (the count of the app's
 * notifications in the tray) stayed until they were cleared by hand.
 *
 * RULE: every assertion traces to a sentence in the header of requestNotices.ts or the Kotlin
 * named below.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  dismissRequestNotices,
  isRequestNoticeData,
  REQUEST_NOTICE_TYPES,
  type DeliveredNotice,
} from "@/services/requestNotices";
import { isRequestTapType } from "@/shared/pushTapRoute";

const root = join(__dirname, "..", "..");
const read = (...p: string[]) => readFileSync(join(root, ...p), "utf8");
const NTFY = "modules/anchat-ntfy/android/src/main/java/expo/modules/anchatntfy";

/** The body of the Kotlin function `name` in `source`, up to its closing brace. */
function fun_(source: string, name: string): string {
  const at = source.indexOf(`fun ${name}(`);
  expect(at).toBeGreaterThan(-1);
  const rest = source.slice(at);
  return rest.slice(0, rest.indexOf("\n  }\n"));
}

const notice = (identifier: string, data: object): DeliveredNotice => ({
  request: { identifier, content: { data } },
});

describe("the request notifications go when the Requests inbox is seen", () => {
  it("the types are exactly the ones whose tap opens the inbox", () => {
    // MUTATION: a type dropped — its notification outlives the inbox it opens.
    expect([...REQUEST_NOTICE_TYPES].sort()).toEqual(
      ["group_invitation", "join_request", "message_request"].sort(),
    );
    for (const t of REQUEST_NOTICE_TYPES) expect(isRequestTapType(t)).toBe(true);
  });

  it("Android hands the types to the native module; iOS takes down only the delivered requests", async () => {
    const android: Array<readonly string[]> = [];
    const ios: string[] = [];
    const deps = (platform: string) => ({
      platform,
      dismissAndroid: async (types: readonly string[]) => {
        android.push(types);
      },
      delivered: async () => [
        notice("inv", { type: "group_invitation", conversationId: "g1" }),
        notice("msg", { type: "message.new", conversationId: "c1" }),
        notice("join", { type: "join_request", conversationId: "g2" }),
        notice("dm-req", { type: "message_request", conversationId: "c2" }),
        notice("deposit-req", { type: "deposit", told: "request" }),
        notice("deposit-chat", { type: "deposit", conversationId: "c3" }),
        notice("missed", { type: "call.missed", callId: "x" }),
      ],
      dismissIos: async (id: string) => {
        ios.push(id);
      },
    });
    await dismissRequestNotices(deps("android"));
    expect(android).toEqual([REQUEST_NOTICE_TYPES]);
    expect(ios).toEqual([]);
    await dismissRequestNotices(deps("ios"));
    // MUTATION: the deposit's `told` not read — the iPhone's private request stays in the tray.
    expect(ios).toEqual(["inv", "join", "dm-req", "deposit-req"]);
    await expect(dismissRequestNotices(deps("web"))).rejects.toThrow("web");
  });

  it("a message, a missed call or a deposit about a chat is never a request's", () => {
    expect(isRequestNoticeData({ type: "message.new" })).toBe(false);
    expect(isRequestNoticeData({ type: "deposit" })).toBe(false);
    expect(isRequestNoticeData({ type: "deposit", told: "something" })).toBe(false);
    expect(isRequestNoticeData({ told: "request" })).toBe(false);
    expect(isRequestNoticeData(undefined)).toBe(false);
    expect(isRequestNoticeData({ type: "deposit", told: "invitation" })).toBe(true);
  });

  it("the Requests inbox calls it when it gains focus, and again as its list changes", () => {
    const screen = read("src", "features", "chats", "screens", "MessageRequestsScreen.tsx");
    // MUTATION: not called on focus — the badge stays after the inbox was seen.
    expect(screen).toMatch(
      /useFocusEffect\(\s*useCallback\(\(\) => \{\s*dismissRequestNotices\(\{\s*platform: Platform\.OS,\s*dismissAndroid: dismissNtfyTypeNotifications,/,
    );
    expect(screen).toMatch(/\}, \[receivedSignature\]\),\s*\);/);
  });
});

describe("Android keeps the type on each notification and removes by it", () => {
  const messages = read(NTFY, "MessageNotifications.kt");
  const composer = read(NTFY, "WakeComposer.kt");
  const module = read(NTFY, "AnchatNtfyModule.kt");

  it("a post keeps its type beside its chat", () => {
    // MUTATION: the type left off — nothing can tell a request's notification from a message's.
    expect(fun_(messages, "post")).toMatch(
      /putString\(EXTRA_CONVERSATION_ID, conversationId\)\s*putString\(EXTRA_ROOM_CONVERSATION_ID, roomConversationId\)\s*putString\(EXTRA_TYPE, notifType\)/,
    );
  });

  it("the remover takes down the given types on both message channels, and says how many", () => {
    const remover = fun_(messages, "dismissTypeNotifications");
    expect(remover).toMatch(
      /WakeDispatch\.MESSAGE_CHANNEL_ID,\s*WakeDispatch\.MESSAGE_QUIET_CHANNEL_ID,/,
    );
    expect(remover).toContain("val type = n.extras.getString(EXTRA_TYPE)");
    expect(remover).toContain("if (type == null || type !in types) continue");
    expect(remover).toContain(
      'Log.i(TAG, "$reason: dismissed $dismissed notification(s) of type ${types.sorted().joinToString(",")}")',
    );
    expect(remover).not.toMatch(/cancelAll\(/);
  });

  it("goes by the kept type alone, never by what a notification says", () => {
    const remover = fun_(messages, "dismissTypeNotifications");
    // MUTATION: matched on the visible text — a change of wording takes down the wrong notice,
    // or none. One posted before the type was kept stays until it is tapped or cleared.
    expect(remover).not.toMatch(/EXTRA_TEXT|EXTRA_TITLE|Wording/);
    expect(composer).not.toContain("typeOfWording");
  });

  it("the module exposes it, and the JS facade throws when the module is absent", () => {
    expect(module).toMatch(
      /AsyncFunction\("dismissTypeNotifications"\) \{ types: List<String> ->\s*MessageNotifications\.dismissTypeNotifications\(context, types\.toSet\(\), "requests inbox seen"\)/,
    );
    const facade = read("modules", "anchat-ntfy", "src", "index.ts");
    expect(facade).toMatch(
      /export async function dismissNtfyTypeNotifications\(types: readonly string\[\]\): Promise<void> \{\s*if \(!nativeModule\)\s*throw new Error/,
    );
  });
});
