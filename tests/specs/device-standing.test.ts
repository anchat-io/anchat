/**
 * Where this device stands in its own account — the one
 * answer the admission screens, the removed screen, push registration and the
 * outbox hold all read.
 *
 * The order of the checks is the substance: removal outranks everything,
 * because with the chain rule a removed id can never be listed again, and a
 * stale "member" row must not outvote it.
 */
import {
  outboxHoldOf,
  standingHoldsWrites,
  thisDeviceStanding,
} from "@/infrastructure/crypto/deviceStanding";
import type { OwnRosterSeenRow } from "@/data/repositories/OwnRosterRepository";
import {
  genesis,
  next,
  SERVER_NOW_MS,
  testAccount,
  testDevice,
  wireOf,
} from "../helpers/rosterChain";
import type {
  AdmissionPath,
  OwnDeviceAdmissionRow,
} from "@/data/repositories/OwnDeviceAdmissionRepository";

const alice = testAccount("11111111-1111-4111-8111-111111111111", 0x13);
const USER = alice.userId;
const THIS = "ios-THIS";
const other = testDevice(alice, "android-OTHER", 0x14);
const self = testDevice(alice, THIS, 0x15);
/** The roster our review recorded: the other phone (primary) and this one. */
const recorded = next(alice, genesis(alice, other), { add: [self], by: other });

function seen(over: Partial<OwnRosterSeenRow> = {}): OwnRosterSeenRow {
  return {
    user_id: USER,
    roster_version: 3,
    device_ids: `android-OTHER,${THIS}`,
    seen_at: "2026-09-25T10:00:00.000Z",
    pending_device_ids: "",
    self_revoked_at: null,
    self_displaced_at: null,
    contested_device_ids: "",
    account_vanished_at: null,
    ...wireOf(recorded),
    root_hash: "root",
    ...over,
  };
}

function admission(path: AdmissionPath): OwnDeviceAdmissionRow {
  return {
    user_id: USER,
    device_id: THIS,
    path,
    status: path === "genesis" ? "publishing" : path === "join" ? "requested" : "waiting",
    sealed_nonce_d: null,
    commit_value: null,
    request_payload: null,
    recovery_pub: null,
    expires_at_ms: null,
    execute_after_ms: null,
    created_at: "2026-09-25T10:00:00.000Z",
    updated_at: "2026-09-25T10:00:00.000Z",
  };
}

function standing(
  row: OwnRosterSeenRow | null,
  adm: OwnDeviceAdmissionRow | null,
  deviceId: string | null = THIS,
  nowMs: number = SERVER_NOW_MS,
  restoring: "recovery" | "join" | null = null,
) {
  const vias: unknown[] = [];
  return {
    vias,
    result: thisDeviceStanding(
      {
        ownRoster: {
          find: async (_u: string, via?: unknown) => {
            vias.push(via);
            return row;
          },
        },
        admission: {
          find: async (_u: string, via?: unknown) => {
            vias.push(via);
            return adm;
          },
        },
        openRestorePath: async () => {
          vias.push("restore");
          return restoring;
        },
      },
      USER,
      deviceId,
      nowMs,
    ),
  };
}

describe("thisDeviceStanding", () => {
  it("is removed when our review recorded a removal — even on a row that still lists us", async () => {
    // MUTATION: moving the member check above the removal check turns this
    // into "member", and a removed device goes back to sealing.
    const { result } = standing(
      seen({ self_revoked_at: "2026-09-25T11:00:00.000Z" }),
      admission("join"),
    );
    expect(await result).toEqual({ kind: "removed", at: "2026-09-25T11:00:00.000Z" });
  });

  it("is displaced when our review found our id under another key — never a member", async () => {
    // The row still lists this id; the review recorded that the key behind it
    // is not ours. A listing by id must not outvote that.
    const { result } = standing(seen({ self_displaced_at: "2026-09-28T10:00:00.000Z" }), null);
    expect(await result).toEqual({ kind: "displaced", at: "2026-09-28T10:00:00.000Z" });
  });

  it("is a member when the recorded roster lists this device, whatever admission row is left", async () => {
    // An approval lands before the admission row is cleared; the verified
    // roster is the fact. The row left says the join is not settled here yet:
    // its restore is beginning, never "nothing to restore".
    const { result } = standing(seen(), admission("join"));
    expect(await result).toEqual({
      kind: "member",
      restore: { phase: "beginning", path: "join" },
    });
    const recovery = standing(seen(), admission("recovery"));
    expect(await recovery.result).toEqual({
      kind: "member",
      restore: { phase: "beginning", path: "recovery" },
    });
  });

  it("is a member with its restore open while one is in progress, and none otherwise", async () => {
    expect(await standing(seen(), null, THIS, SERVER_NOW_MS, "recovery").result).toEqual({
      kind: "member",
      restore: { phase: "open", path: "recovery" },
    });
    expect(await standing(seen(), null).result).toEqual({
      kind: "member",
      restore: { phase: "none" },
    });
    // A genesis restores nothing: its row left over begins no restore.
    expect(await standing(seen(), admission("genesis")).result).toEqual({
      kind: "member",
      restore: { phase: "none" },
    });
  });

  // The admission row is cleared in the commit that begins the restore: read the restore BEFORE
  // the row and a reading between the two commits finds neither — the app shows.
  // MUTATION: the restore read first, or alongside the row — the order below fails.
  it("reads the restore after the admission row, both through the write connection", async () => {
    const s = standing(seen(), null);
    await s.result;
    expect(s.vias).toEqual(["fresh", "fresh", "restore"]);
  });

  it("is inactive — not final — when it is listed and has lapsed by server time", async () => {
    // Minted 2026-09-25 for 90 days: lapsed on 2026-12-24. Listed still, until
    // a valid device's link prunes it, or a revive renews it.
    // MUTATION: answering "member" lets it seal and send into refusals.
    const after = Date.parse("2026-12-25T00:00:00.000Z");
    expect(await standing(seen(), null, THIS, after).result).toEqual({
      kind: "inactive",
      role: "companion",
      since: self.credential.expiresAt,
      othersValid: false,
    });
    const asPrimary = await standing(seen(), null, other.deviceId, after).result;
    expect(asPrimary).toMatchObject({ kind: "inactive", role: "primary" });
  });

  it("says whether another device of the account is still valid", async () => {
    // A primary revives only when no other device is valid, and is pruned by
    // the one that takes its role otherwise — so what the owner is told
    // depends on it. The other phone was renewed on 12-01; this one was not.
    // MUTATION: a constant answer told an owner whose only device this was
    // that "your other device is still active".
    const renewedOther = testDevice(alice, "android-OTHER", 0x14, "2026-12-01T00:00:00.000Z");
    const both = next(alice, genesis(alice, renewedOther), { add: [self], by: renewedOther });
    const after = Date.parse("2026-12-25T00:00:00.000Z");
    expect(await standing(seen(wireOf(both)), null, THIS, after).result).toMatchObject({
      kind: "inactive",
      othersValid: true,
    });
  });

  it("is on its way in when the roster does not list it and an admission row says how", async () => {
    const adm = admission("recovery");
    const { result } = standing(seen({ device_ids: "android-OTHER" }), adm);
    expect(await result).toEqual({ kind: "admission", admission: adm });
  });

  it("is not a member by a device id that merely prefixes a listed one", async () => {
    // The listed ids are compared whole, never as a substring of the column.
    const { result } = standing(seen({ device_ids: `${THIS}-2,android-OTHER` }), null);
    expect(await result).toEqual({ kind: "unknown" });
  });

  it("is unknown with nothing recorded, and before it holds a device id", async () => {
    expect(await standing(null, null).result).toEqual({ kind: "unknown" });
    expect(await standing(seen(), null, null).result).toEqual({ kind: "unknown" });
  });

  it("reads both through the write connection — it is asked right after a write", async () => {
    const s = standing(null, null);
    await s.result;
    expect(s.vias).toEqual(["fresh", "fresh"]);
  });
});

describe("standingHoldsWrites", () => {
  it("holds writes only while a join or a recovery is in progress", () => {
    // The server refuses a pending device everything but its admission calls;
    // a genesis device has no roster to be pending against and is not refused.
    expect(standingHoldsWrites({ kind: "admission", admission: admission("join") })).toBe(true);
    expect(standingHoldsWrites({ kind: "admission", admission: admission("recovery") })).toBe(true);
    expect(standingHoldsWrites({ kind: "admission", admission: admission("genesis") })).toBe(false);
    expect(standingHoldsWrites({ kind: "member", restore: { phase: "none" } })).toBe(false);
    expect(standingHoldsWrites({ kind: "removed", at: "2026-09-25T11:00:00.000Z" })).toBe(false);
    expect(standingHoldsWrites({ kind: "unknown" })).toBe(false);
  });
});

describe("outboxHoldOf", () => {
  const genesisAt = (status: OwnDeviceAdmissionRow["status"]) => ({
    kind: "admission" as const,
    admission: { ...admission("genesis"), status },
  });

  it("holds everything of a genesis before its version 1 is queued", () => {
    // MUTATION: returning "none" for a genesis sends the signup's profile on the
    // 6-words screen, refused DEVICE_NOT_REGISTERED again and again.
    expect(outboxHoldOf(genesisAt("needs-words"))).toBe("all");
    expect(outboxHoldOf(genesisAt("needs-proof"))).toBe("all");
    expect(outboxHoldOf(genesisAt("refused"))).toBe("all");
  });

  it("sends only the version 1 while it is on its way", () => {
    expect(outboxHoldOf(genesisAt("publishing"))).toBe("genesis-only");
  });

  it("a join, a recovery or a standing not known yet holds everything; a member or a stopped device nothing", () => {
    expect(outboxHoldOf({ kind: "admission", admission: admission("join") })).toBe("all");
    expect(outboxHoldOf({ kind: "admission", admission: admission("recovery") })).toBe("all");
    expect(outboxHoldOf({ kind: "member", restore: { phase: "none" } })).toBe("none");
    expect(outboxHoldOf({ kind: "removed", at: "2026-09-25T11:00:00.000Z" })).toBe("none");
    // MUTATION: "none" for unknown sends the signup's profile before the device
    // has an identity (DeviceIdentityPendingError).
    expect(outboxHoldOf({ kind: "unknown" })).toBe("all");
  });
});
