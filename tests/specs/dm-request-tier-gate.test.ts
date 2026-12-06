/**
 * The contact tier rule, judged by the asking phone before anything is queued.
 *
 * No server judges who may ask whom (it never learns either), and the search row was the
 * only gate: a profile or the compose screen reached `requestDm` without it. `requestDm` now
 * judges every new ask through an intro door on the tier the lookup's intro door stated, against
 * this account's own (`contactRequestTiers.json`: FREE → FREE; PREMIUM → FREE, PREMIUM; VIP →
 * all). An unknown tier on either side refuses by name, retryable — never a request queued on a
 * guess. A friend QR crosses the rule on purpose, and answering a request that
 * waits here is no new ask.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  DM_REQUEST_TIER_GATE,
  DM_REQUEST_TIER_UNKNOWN,
  requestDm,
} from "@/core/use-cases/dm/requestDm";
import { tierWithin } from "@/features/subscription/tierWithin";
import type { Tier } from "@/features/subscription/types";
import type { HandedDoor } from "@/infrastructure/delivery/doorKeeper";
import {
  forgetFoundIntroDoor,
  foundIntroDoorOf,
  foundIntroTierOf,
  rememberFoundIntroDoor,
} from "@/infrastructure/delivery/foundDoors";
import { contactTierUnknown } from "@/shared/errorMessages";
import { makeTestDb } from "../helpers/sqlite";
import { contactState, deliver, goLive, makeParty, type Party } from "../helpers/w1Party";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const ROOT = join(__dirname, "..", "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

const introOf = (p: Party): HandedDoor =>
  JSON.parse(
    (
      p.db.raw.prepare(`SELECT body FROM account_records_local WHERE kind = 'intro'`).get() as {
        body: string;
      }
    ).body,
  );

/** A door's three fields alone, as a scanned code hands them. */
const doorOf = (p: Party): HandedDoor => {
  const { door_id, token, expires_min } = introOf(p);
  return { door_id, token, expires_min };
};

let A: Party;
let B: Party;
beforeEach(async () => {
  A = makeParty("alice");
  B = makeParty("bob");
  await goLive(A);
  await goLive(B);
});

const askByIntro = (peerTier: Tier | null) =>
  requestDm({ peerUserId: B.userId, door: { via: "intro", door: introOf(B), peerTier } }, A.deps);

const codeOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (err) {
    return (err as { code?: string }).code ?? String(err);
  }
  return "queued";
};

describe("a new ask through an intro door is judged before anything is queued", () => {
  it("Free → Premium is refused by name, and nothing is queued or recorded", async () => {
    A.contactTier.own = "FREE";
    // MUTATION: no judgement in requestDm — the request is queued, and only the search row
    //   (never reached from a profile or the compose screen) would have refused it.
    expect(await codeOf(askByIntro("PREMIUM"))).toBe(DM_REQUEST_TIER_GATE);
    expect(await codeOf(askByIntro("VIP"))).toBe(DM_REQUEST_TIER_GATE);
    expect(A.ops("dm.request")).toEqual([]);
    expect(contactState(A, B.userId)).toBeUndefined();
  });

  it("Premium → Free and Premium → Premium are queued; Premium → VIP is refused", async () => {
    A.contactTier.own = "PREMIUM";
    expect(await codeOf(askByIntro("VIP"))).toBe(DM_REQUEST_TIER_GATE);
    expect((await askByIntro("FREE")).outcome).toBe("requested");
    expect(A.ops("dm.request")).toHaveLength(1);
  });

  it("VIP asks anyone, Free asks Free", async () => {
    A.contactTier.own = "VIP";
    expect((await askByIntro("VIP")).outcome).toBe("requested");
    const C = makeParty("carol");
    await goLive(C);
    C.contactTier.own = "FREE";
    const res = await requestDm(
      { peerUserId: B.userId, door: { via: "intro", door: introOf(B), peerTier: "FREE" } },
      C.deps,
    );
    expect(res.outcome).toBe("requested");
  });

  it("an unknown tier on either side refuses by name, retryable, and queues nothing", async () => {
    A.contactTier.own = "VIP";
    // MUTATION: an unknown peer tier read as allowed (or as FREE) — a request queued that a
    //   paid recipient's rule may refuse with nobody told.
    expect(await codeOf(askByIntro(null))).toBe(DM_REQUEST_TIER_UNKNOWN);
    A.contactTier.own = null;
    // MUTATION: an unknown own tier read as FREE — a paid account refused its own ask.
    expect(await codeOf(askByIntro("FREE"))).toBe(DM_REQUEST_TIER_UNKNOWN);
    expect(A.ops("dm.request")).toEqual([]);
    expect(contactTierUnknown).toEqual({
      message: "Couldn't check this person's plan. Try again.",
      code: "FRD-017",
      retryable: true,
    });
  });
});

describe("what the rule does not judge", () => {
  it("a friend QR crosses it, whatever either tier", async () => {
    A.contactTier.own = null;
    const res = await requestDm(
      {
        peerUserId: B.userId,
        door: { via: "qr", door: doorOf(B), issuerDevice: B.deviceId, friendSecret: "s" },
      },
      A.deps,
    );
    expect(res.outcome).toBe("requested");
  });

  it("answering a request that waits here is no new ask", async () => {
    B.contactTier.own = "VIP";
    await requestDm(
      { peerUserId: A.userId, door: { via: "intro", door: introOf(A), peerTier: "FREE" } },
      B.deps,
    );
    await deliver(B, A);
    A.contactTier.own = "FREE";
    // MUTATION: judged before the requested_in accept — a Free account cannot answer the VIP
    //   who asked it.
    expect((await askByIntro("VIP")).outcome).toBe("accepted");
  });
});

describe("the tier the request is judged on is the lookup's", () => {
  const USER = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";
  const DOOR = { door_id: "b".repeat(32), token: "cap.v1.b", expires_min: 1_000 };
  afterEach(() => forgetFoundIntroDoor(USER));

  it("is held with the found door while it lives, and is unknown after", () => {
    rememberFoundIntroDoor(USER, DOOR, "VIP");
    expect(foundIntroTierOf(USER, 999 * 60_000)).toBe("VIP");
    rememberFoundIntroDoor(USER, DOOR, null);
    expect(foundIntroTierOf(USER, 999 * 60_000)).toBeNull();
    rememberFoundIntroDoor(USER, DOOR, "FREE");
    expect(foundIntroDoorOf(USER, 1_000 * 60_000)).toBeNull();
    expect(foundIntroTierOf(USER, 1_000 * 60_000)).toBeNull();
  });

  it("is written by the search and sent by the compose screen", () => {
    // MUTATION: the compose screen asks without the lookup's tier — every request refused unknown.
    expect(read("src/presentation/hooks/useUsers.ts")).toMatch(
      /rememberFoundIntroDoor\(\s*outcome\.userId,[\s\S]*?outcome\.tier,\s*\)/,
    );
    const screen = read("src/features/chats/screens/ComposeScreen.tsx");
    expect(screen).toContain("peerTier: foundIntroTierOf(targetUserId)");
    expect(screen).toContain("code === DM_REQUEST_TIER_GATE");
    expect(screen).toContain("code === DM_REQUEST_TIER_UNKNOWN");
  });
});

describe("this account's tier, read through the transaction (tierWithin)", () => {
  const SELF = "u-self";
  const now = "2026-11-22 12:00:00";
  const user = (db: ReturnType<typeof makeTestDb>) =>
    db.raw
      .prepare(`INSERT INTO users (user_id, created_at, updated_at) VALUES (?, ?, ?)`)
      .run(SELF, now, now);
  const line = (db: ReturnType<typeof makeTestDb>, tier: Tier, accessUntil: string | null) =>
    db.raw
      .prepare(
        `INSERT INTO subscriptions (subscription_id, user_id, tier, source, starts_at, access_until,
           created_at, updated_at) VALUES (?, ?, ?, 'CRYPTO', ?, ?, ?, ?)`,
      )
      .run(`s-${tier}-${accessUntil}`, SELF, tier, now, accessUntil, now, now);
  const tierOf = (db: ReturnType<typeof makeTestDb>) =>
    db.runInTransaction(tx => tierWithin(tx as never, SELF));

  it("is unknown with no users row, never FREE", async () => {
    const db = makeTestDb();
    // MUTATION: FREE for no row (resolveTier's answer) — a paid account refused its own asks.
    expect(await tierOf(db)).toBeNull();
  });

  it("is the highest granting line, and FREE when none grants", async () => {
    const db = makeTestDb();
    user(db);
    expect(await tierOf(db)).toBe("FREE");
    line(db, "VIP", "2000-01-01 00:00:00");
    expect(await tierOf(db)).toBe("FREE");
    line(db, "PREMIUM", null);
    expect(await tierOf(db)).toBe("PREMIUM");
  });
});
