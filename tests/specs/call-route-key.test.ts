/**
 * The live call's screen is keyed on the CALL: a 1:1 ring over doors names
 * no conversation, so `id: conversationId` made the route "/call" — "Page not found"
 * after an answered call. Every navigation GlobalCallOverlay makes to the call screen keys it on
 * the call id and passes the conversation apart; the screen reads the conversation from that
 * param, never from the key.
 *
 * MUTATION: one navigation back to `id: callInfo.conversationId` → the first case fails.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (file: string) => readFileSync(join(__dirname, "..", "..", file), "utf8");

it("every GlobalCallOverlay navigation to /call/[id] is keyed on the call id", () => {
  // The mini player's expand navigates from its shared function (expandCall.ts).
  const sources = [
    read("src/calling/components/GlobalCallOverlay.tsx"),
    read("src/calling/expandCall.ts"),
  ];
  const navigations = sources.flatMap(src => src.split(/pathname: "\/call\/\[id\]"/).slice(1));
  expect(navigations.length).toBeGreaterThanOrEqual(3);
  for (const nav of navigations) {
    const params = nav.slice(0, nav.indexOf("},"));
    expect(params).toMatch(/\bid: (callInfo|currentCall|call)\.callId,/);
    expect(params).toMatch(/\bconversationId: (callInfo|currentCall|call)\.conversationId,/);
  }
});

it("the call screen reads the conversation from its own param before the route key", () => {
  const screen = read("src/app/call/[id].tsx");
  expect(screen).toMatch(
    /currentCall\?\.conversationId \|\| \(params\.conversationId \?\? params\.id\) \|\| ""/,
  );
});
