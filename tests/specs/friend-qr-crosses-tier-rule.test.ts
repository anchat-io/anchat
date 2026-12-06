/**
 * The friend QR crosses the contact-request tier rule ON PURPOSE.
 *
 * The rule (`contactRequestTiers.json`: Free → Free; Premium → Free, Premium;
 * VIP → all) keeps a higher tier from requests it did not ask for. A friend QR is
 * shown by its owner to someone standing next to them, IN PERSON ONLY: that is
 * consent, the same as the higher tier reaching out first. So a Free account that
 * scans a Premium's code becomes their friend, while the Add-friend search still
 * refuses Free → Premium before anything is queued.
 *
 *   admitted   a FREE scanner of a PREMIUM's code ends `active` on both phones;
 *   no gate    the QR path (scan, confirm, the showing phone's accept) calls no
 *              tier rule — the MUTATION a gate there would be: the scan refused;
 *   search     `searchRowTier` still refuses Free → Premium;
 *   said       the QR screen and the paid tiers' perks say it, "in person".
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { requestByFriendQr } from "@/core/use-cases/friends/friendQr";
import { searchRowTier } from "@/features/friends/searchRowTier";
import { canSendContactRequestTo } from "@/features/subscription/gates";
import { tierPerks } from "@/features/subscription/tierPerks";
import { contactState, deliver, goLive, makeParty, type Party } from "../helpers/w1Party";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const ROOT = join(__dirname, "..", "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
/** The code of a file without its comments: a comment naming the rule is not a gate. */
const code = (p: string) =>
  read(p)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "");

let free: Party;
let premium: Party;

beforeEach(async () => {
  free = makeParty("fran");
  premium = makeParty("pia");
  free.paid.on = false;
  premium.paid.on = true;
  await goLive(free);
  await goLive(premium);
});

describe("a Free account scanning a Premium's code", () => {
  it("is outside the contact rule: Free may not start a chat with Premium", () => {
    expect(canSendContactRequestTo("FREE", "PREMIUM")).toBe(false);
  });

  it("is admitted: both phones end friends", async () => {
    const qr = await premium.doors.mintQrDoor();
    const { conversationId } = await requestByFriendQr(
      {
        userId: premium.userId,
        deviceId: premium.deviceId,
        door: { door_id: qr.door_id, token: qr.token, expires_min: qr.expires_min },
        secret: qr.secret,
        fingerprint: "A".repeat(40),
      },
      free.deps,
      null,
    );
    await deliver(free, premium);
    // MUTATION: the tier gate applied to the QR path — the Premium phone holds
    // the scan as a refused or pending request, never `active`.
    expect(contactState(premium, free.userId)).toEqual({
      state: "active",
      conversation_id: conversationId,
    });
    await deliver(premium, free);
    expect(contactState(free, premium.userId)).toEqual({
      state: "active",
      conversation_id: conversationId,
    });
  });

  it("the QR path asks no tier rule, on either phone", () => {
    for (const file of [
      "src/core/use-cases/friends/friendQr.ts",
      "src/features/friends/hooks/useFriendInviteAccept.ts",
      "src/features/friends/screens/FriendInviteConfirmScreen.tsx",
      "src/features/friends/screens/FriendQrScreen.tsx",
    ]) {
      // MUTATION: a tier gate added to the scan, the confirm or the accept.
      expect(code(file)).not.toMatch(
        /canSendContactRequestTo|searchRowTier|contactTierRefusalText|TIER_GATE/,
      );
    }
    // `requestDm` judges the rule for an ask through an intro door only: its one
    // call is behind `via === "intro"`, so a scan is never judged.
    // MUTATION: the judgement for every door — a Free scanner of a Premium's code is refused.
    const request = code("src/core/use-cases/dm/requestDm.ts");
    expect(request.match(/requireContactTier\(tx/g)).toHaveLength(1);
    expect(request).toMatch(
      /if \(input\.door\.via === "intro"\) await requireContactTier\(tx, deps, input\.door\.peerTier\);/,
    );
    // The decision is written at the commit point, with its reason.
    expect(read("src/core/use-cases/dm/requestDm.ts")).toMatch(/IN PERSON ONLY/);
  });
});

describe("the search path still holds the rule", () => {
  it("a Free searcher finding a Premium is refused before anything is queued", () => {
    // MUTATION: the QR's exception leaking into the search — a stranger's request.
    expect(searchRowTier("FREE", "PREMIUM", true).refusal).toBe(
      "Free accounts can't start a chat with Premium accounts",
    );
    expect(searchRowTier("PREMIUM", "VIP", true).refusal).not.toBeNull();
  });
});

describe("it is said, in person", () => {
  it("the QR screen says it next to the code", () => {
    const src = read("src/features/friends/screens/FriendQrScreen.tsx").replace(/\s+/g, " ");
    expect(src).toContain(
      "Show this code only to someone next to you. Anyone who scans it can add you as a friend, whatever their plan.",
    );
  });

  it("Premium and VIP perks say a lower plan becomes a friend only by the code in person", () => {
    const shield = (t: "FREE" | "PREMIUM" | "VIP") =>
      tierPerks(t).find(p => p.id === "contact-shield")?.line;
    expect(shield("FREE")).toBeUndefined();
    expect(shield("PREMIUM")).toBe(
      "Free accounts can become your friend only by scanning your code in person",
    );
    expect(shield("VIP")).toBe(
      "Free and Premium accounts can become your friend only by scanning your code in person",
    );
  });
});
