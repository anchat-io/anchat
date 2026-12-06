/**
 * After a friend QR is used, "Open chat" / "View profile" leave the add-friend
 * screens (the choice, the QR screen with its camera, the confirm screen) instead of swapping
 * the one on top, so back from the chat is the tabs and never a camera.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { openFromFriendResult } from "@/features/friends/openFromFriendResult";

const src = readFileSync(
  join(__dirname, "../../src/features/friends/components/FriendAddedResult.tsx"),
  "utf8",
);

function router(canGoBack: boolean) {
  const calls: string[] = [];
  return {
    calls,
    r: {
      canGoBack: () => canGoBack,
      dismissTo: (h: string) => calls.push(`dismissTo ${h}`),
      replace: (h: string) => calls.push(`replace ${h}`),
      push: (h: string) => calls.push(`push ${h}`),
    },
  };
}

describe("openFromFriendResult", () => {
  it("pops the add-friend screens to the tabs, then opens the destination on them", () => {
    // MUTATION: a lone `replace` (the old code) leaves the Add friend choice, or a camera, under the chat.
    const { calls, r } = router(true);
    openFromFriendResult(r as never, "/chat/c1");
    expect(calls).toEqual(["dismissTo /(tabs)", "push /chat/c1"]);
  });

  it("a flow that is the only route replaces it with the tabs first", () => {
    const { calls, r } = router(false);
    openFromFriendResult(r as never, "/profile/u1");
    expect(calls).toEqual(["replace /(tabs)", "push /profile/u1"]);
  });
});

describe("the result's buttons", () => {
  it("both go through it and none replaces the screen on top", () => {
    // MUTATION: router.replace back on either button.
    expect(src).toContain("openFromFriendResult(router, `/chat/${conversationId}`)");
    expect(src).toContain("openFromFriendResult(router, `/profile/${friendUserId}`)");
    expect(src).not.toMatch(/router\.replace\(`\/(chat|profile)/);
  });
});
