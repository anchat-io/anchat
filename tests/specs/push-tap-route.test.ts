/**
 * Push-tap routing.
 *
 * `resolvePushTapRoute` is the single place that decides where a notification
 * tap leads, for BOTH the iOS/APNs response handlers and the Android/ntfy tap
 * consumers. It used to be four inlined destinations per platform, which is how
 * Android once opened /chat for an invitation while iOS opened the requests
 * inbox — so the value of one resolver is precisely that it can be pinned down
 * here.
 *
 * The load-bearing case is the empty-string room. The server sends
 * `roomConversationId: ""` for a non-room message rather than omitting the
 * field, and the chat screen reads the param's ABSENCE as "General". Emit
 * `?roomConversationId=` for an empty room and a General push leaves whatever
 * room was open selected, showing a conversation the target message is not in —
 * which is the bug this ticket fixed.
 */
import { isRequestTapType, isSpaceTapType, resolvePushTapRoute } from "@/shared/pushTapRoute";

describe("resolvePushTapRoute", () => {
  describe("the empty-string room", () => {
    it("does not become a param", () => {
      // The exact payload shape the server sends for a General message:
      // present, empty. Absence of the param is what selects General.
      const url = resolvePushTapRoute({
        type: "message.new",
        conversationId: "group-1",
        messageId: "msg-1",
        roomConversationId: "",
      });
      expect(url).toBe("/chat/group-1?messageId=msg-1");
      expect(url).not.toContain("roomConversationId");
    });

    it("is indistinguishable from the field being absent", () => {
      // Both forms occur in the wild — the Android ntfy payload omits it.
      // They MUST route identically or the two tap paths drift again.
      expect(
        resolvePushTapRoute({ conversationId: "g", messageId: "m", roomConversationId: "" }),
      ).toBe(resolvePushTapRoute({ conversationId: "g", messageId: "m" }));
    });
  });

  describe("a room message", () => {
    it("opens the PARENT group with the room as a param", () => {
      // Not /chat/<room>: the header only resolves DIRECT/GROUP, so opening the
      // bare channel id renders a headerless chat. The screen selects the room
      // from the param instead.
      expect(
        resolvePushTapRoute({
          type: "message.new",
          conversationId: "group-1",
          messageId: "msg-1",
          roomConversationId: "room-1",
        }),
      ).toBe("/chat/group-1?messageId=msg-1&roomConversationId=room-1");
    });

    it("carries the room even with no message to jump to", () => {
      expect(resolvePushTapRoute({ conversationId: "group-1", roomConversationId: "room-1" })).toBe(
        "/chat/group-1?roomConversationId=room-1",
      );
    });
  });

  describe("non-chat destinations", () => {
    it("sends a subscription tap to Settings", () => {
      expect(resolvePushTapRoute({ type: "subscription" })).toBe("/settings");
    });

    it("sends a missed call to the call log EVEN THOUGH it carries a conversationId", () => {
      // The payload has a conversationId, so a naive fall-through
      // would open the chat. This ordering is the whole point of the branch.
      expect(resolvePushTapRoute({ type: "call.missed", conversationId: "dm-1" })).toBe("/calls");
    });

    it.each(["message_request", "group_invitation"])("sends %s to the requests inbox", type => {
      // Both also carry a conversationId; both must NOT open the chat.
      expect(resolvePushTapRoute({ type, conversationId: "conv-1" })).toBe("/message-requests");
    });
  });

  describe("nothing actionable", () => {
    it("returns null with no conversation and no known type", () => {
      expect(resolvePushTapRoute({})).toBeNull();
      expect(resolvePushTapRoute({ type: "message.new" })).toBeNull();
    });

    it("returns null for an unknown type carrying no conversation", () => {
      // Unknown types fall through to the chat branch, which needs a
      // conversationId. Without one there is nowhere to go — and a caller that
      // navigated anyway would land the user somewhere arbitrary.
      expect(resolvePushTapRoute({ type: "something.new.we.added.later" })).toBeNull();
    });
  });

  describe("isRequestTapType", () => {
    it("matches only the request types", () => {
      expect(isRequestTapType("message_request")).toBe(true);
      expect(isRequestTapType("group_invitation")).toBe(true);
      // The wake names a join request by its own type.
      expect(isRequestTapType("join_request")).toBe(true);
      expect(isRequestTapType("message.new")).toBe(false);
      expect(isRequestTapType(undefined)).toBe(false);
    });
  });
});

describe("the types a content-free wake names", () => {
  it("opens the requests inbox for a join request, not the group's chat", () => {
    expect(resolvePushTapRoute({ type: "join_request", conversationId: "g1" })).toBe(
      "/message-requests",
    );
  });

  it("keeps the other wake types on their routes", () => {
    expect(resolvePushTapRoute({ type: "message.new", conversationId: "c1" })).toBe("/chat/c1");
    expect(resolvePushTapRoute({ type: "call.missed", conversationId: "c1" })).toBe("/calls");
    expect(resolvePushTapRoute({ type: "subscription" })).toBe("/settings");
  });

  it("opens the pinned message in its chat", () => {
    expect(
      resolvePushTapRoute({ type: "message.pinned", conversationId: "c1", messageId: "m9" }),
    ).toBe("/chat/c1?messageId=m9");
  });

  it("opens the account's devices for a security alert", () => {
    // The wake names no ids; the alert is about a device (a join, a recovery),
    // reviewed on My devices. MUTATION: dropping the `security_alert` branch
    // leaves the tap with nothing to open (null).
    expect(resolvePushTapRoute({ type: "security_alert" })).toBe("/settings/my-devices");
    expect(resolvePushTapRoute({ type: "security_alert", t: "0123456789abcdef" })).toBe(
      "/settings/my-devices",
    );
    // the route is a real screen
    expect(
      require("fs").existsSync(
        require("path").join(__dirname, "../../src/app/settings/my-devices.tsx"),
      ),
    ).toBe(true);
  });
});

describe("a Space push opens the group's info", () => {
  // serverless/space-push-broadcaster sends "space_started" and nothing else
  // (pinned against the source below); the family is the `space_` prefix.
  it.each(["space_started", "space_future_kind"])("sends %s to /group/<id>, not the chat", type => {
    expect(resolvePushTapRoute({ type, conversationId: "g1" })).toBe("/group/g1");
  });

  it("ignores the chat params a message would carry", () => {
    expect(
      resolvePushTapRoute({
        type: "space_started",
        conversationId: "g1",
        messageId: "m1",
        roomConversationId: "room-1",
      }),
    ).toBe("/group/g1");
  });

  it("returns null when the Space push names no group", () => {
    expect(resolvePushTapRoute({ type: "space_started" })).toBeNull();
    expect(resolvePushTapRoute({ type: "space_started", conversationId: "" })).toBeNull();
  });

  it("leaves a message tap on the chat", () => {
    expect(resolvePushTapRoute({ type: "message.new", conversationId: "g1" })).toBe("/chat/g1");
  });

  it("matches only the space_ family", () => {
    expect(isSpaceTapType("space_started")).toBe(true);
    expect(isSpaceTapType("spaces")).toBe(false);
    expect(isSpaceTapType("message.new")).toBe(false);
    expect(isSpaceTapType("")).toBe(false);
    expect(isSpaceTapType(undefined)).toBe(false);
  });
});

// The server side of the contract: every push is built by oramahost.Wake, which names the types once; the handlers name them by constant.
// Read from the source, so a rename there fails here.
describe("the push types the servers send route as intended", () => {
  const fs = require("fs") as typeof import("fs");
  const path = require("path") as typeof import("path");
  const serverless = path.join(__dirname, "../../serverless");
  const read = (fn: string) => fs.readFileSync(path.join(serverless, fn, "function.go"), "utf8");
  const wakes = fs.readFileSync(path.join(serverless, "oramahost/pushwake.go"), "utf8");
  const typeOf = (constant: string) =>
    new RegExp(`\\b${constant}\\s*=\\s*"([^"]+)"`).exec(wakes)?.[1];

  it("space-push-broadcaster sends space_started and no other type", () => {
    expect(read("space-push-broadcaster")).toContain("oh.WakeSpaceStarted");
    expect(typeOf("WakeSpaceStarted")).toBe("space_started");
    expect(isSpaceTapType("space_started")).toBe(true);
  });

  it.each([
    ["message-push-handler", "WakeMessage", "message.new", "/chat/c1"],
    ["invitation-push-handler", "WakeGroupInvite", "group_invitation", "/message-requests"],
    ["join-request-push-handler", "WakeJoinRequest", "join_request", "/message-requests"],
  ])("%s sends %s", (fn, constant, type, route) => {
    expect(read(fn)).toContain(`oh.${constant}`);
    expect(typeOf(constant)).toBe(type);
    expect(resolvePushTapRoute({ type, conversationId: "c1" })).toBe(route);
  });
});

// Both tap paths must take their destination from the resolver and from nothing
// else. The hook cannot load in a Node test (react-native, expo-notifications and
// the ntfy native module), so this reads its source: a route string written into
// a handler is how iOS and Android drifted apart before.
describe("the tap handlers take their route from resolvePushTapRoute", () => {
  const fs = require("fs") as typeof import("fs");
  const path = require("path") as typeof import("path");
  const src = fs.readFileSync(
    path.join(__dirname, "../../src/shared/hooks/useAppLifecycle.ts"),
    "utf8",
  );
  // Comments may name a route; code may not build one.
  const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

  it("calls it in the iOS cold-start handler, the iOS response listener and the Android ntfy tap", () => {
    // The deposit tap builds its route through the same resolver, for
    // the chat or the requests page the pull found: two calls of its own.
    const depositTap = code.slice(
      code.indexOf("async function openDepositTap"),
      code.indexOf("let coldStartNotificationConsumed"),
    );
    expect(depositTap.match(/resolvePushTapRoute\(/g) ?? []).toHaveLength(2);
    const calls = code.replace(depositTap, "").match(/resolvePushTapRoute\(/g) ?? [];
    expect(calls).toHaveLength(3);
    // the ntfy path: navigateToPushTarget is fed by the live event AND the pending tap
    expect(code).toMatch(/navigateToPushTarget = [\s\S]*?resolvePushTapRoute\(data\)/);
    expect(code).toMatch(/consumePendingNtfyMessageTap\(\)[\s\S]*?navigateToPushTarget\(pending\)/);
    expect(code).toMatch(/addNtfyMessageTapListener[\s\S]*?navigateToPushTarget\(data\)/);
  });

  it("writes no route string of its own", () => {
    expect(code).not.toMatch(/["'`]\/(chat|group|message-requests|settings|calls)\b/);
  });

  it("a tap on a push with no data leads nowhere, and does not throw", () => {
    // The `deposit` wake's placeholder alert on iOS names nothing.
    // MUTATION: `data.type` read on null — "Cannot read property 'type' of null".
    expect(resolvePushTapRoute(null)).toBeNull();
    expect(resolvePushTapRoute(undefined)).toBeNull();
  });
});
