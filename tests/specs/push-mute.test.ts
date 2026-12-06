/**
 * A push for a muted chat is silent while the iOS app runs (the
 * server pushes every member; the device decides, by `main`'s rule).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { MuteRow } from "@/data/repositories/ConversationMutePinRepositories";
import { pushIsMuted } from "@/services/pushMute";

const NOW = Date.parse("2026-11-11T12:00:00Z");
const ME = "me";

const mutes = (rows: Record<string, string | null>) => ({
  findByConvAndUser: async (c: string, u: string): Promise<MuteRow | null> =>
    u === ME && c in rows
      ? { mute_id: `m-${c}`, conversation_id: c, user_id: u, muted_until: rows[c], muted_at: "t" }
      : null,
});
const msg = (conversationId: string, roomConversationId?: string, type = "message.new") => ({
  type,
  conversationId,
  roomConversationId,
});

describe("a push for a muted chat", () => {
  it("is muted for ever with no end", async () => {
    expect(await pushIsMuted(mutes({ g: null }), ME, msg("g"), NOW)).toBe(true);
  });

  it("is muted until its end, and not after", async () => {
    // MUTATION: the end ignored — a mute that ended keeps the chat silent.
    expect(await pushIsMuted(mutes({ g: "2026-11-11T13:00:00Z" }), ME, msg("g"), NOW)).toBe(true);
    expect(await pushIsMuted(mutes({ g: "2026-11-11T11:00:00Z" }), ME, msg("g"), NOW)).toBe(false);
  });

  it("a room is muted when its group is", async () => {
    // MUTATION: only the push's own conversation read — the room rings.
    expect(await pushIsMuted(mutes({ g: null }), ME, msg("g", "room"), NOW)).toBe(true);
    expect(await pushIsMuted(mutes({ room: null }), ME, msg("g", "room"), NOW)).toBe(true);
  });

  it("a pin of a message is silenced too; other pushes are not the mute's", async () => {
    expect(
      await pushIsMuted(mutes({ g: null }), ME, msg("g", undefined, "message.pinned"), NOW),
    ).toBe(true);
    // MUTATION: every type muted — a call or an invitation in a muted group is lost.
    expect(
      await pushIsMuted(mutes({ g: null }), ME, msg("g", undefined, "call.incoming"), NOW),
    ).toBe(false);
  });

  it("another account's mute is not this one's", async () => {
    expect(await pushIsMuted(mutes({ g: null }), "other", msg("g"), NOW)).toBe(false);
  });
});

describe("the iOS foreground handler asks", () => {
  const src = readFileSync(
    join(__dirname, "..", "..", "src/services/PushNotificationService.ts"),
    "utf8",
  );
  it("suppresses a muted chat's push", () => {
    // MUTATION: `muted` computed and left out of `suppress`.
    expect(src).toMatch(/const suppress =[^;]*\|\| muted\b[^;]*;/);
    expect(src).toContain("await pushIsMuted(infra.muteRepo, activeUserId, data)");
  });
});
