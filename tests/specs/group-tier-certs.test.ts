/**
 * Tier certificates on the device: the own certificate's
 * fetch and renewal, the pinned key that fails closed, `certsFor`, and the
 * author's gates held EQUAL to the chain's T-CAP / T-ADMIN / T-OWNER / T-FEATURE
 * case by case (`judgeLink` is the judge; the gate must never be looser or
 * stricter than it). Real SQLite for `tier_certs`.
 */
jest.mock("@react-native-async-storage/async-storage", () => ({}));

import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import {
  OTHER_TIER_KEY,
  T0,
  TIER_KEY,
  cert,
  iso,
  member,
  next,
  world,
  type World,
} from "../helpers/groupFixtures";
import { groupStateOf, judgeLink } from "@/data/crypto/v2/groupRules";
import {
  TIER_CERT_LIFETIME_MS,
  encodeTierCertB64,
  verifyTierCert,
  type TierCert,
} from "@/data/crypto/v2/tierCert";
import { TierKeyError, pinnedTierKey, readTierKeyPins } from "@/data/crypto/v2/tierKeyPin";
import tierKeysFile from "@deployment/tierKeys";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { TierCertRepository } from "@/data/repositories/TierCertRepository";
import {
  TIER_CERT_CLOCK_SKEW_MS,
  TIER_CERT_ISSUE_OP,
  TierCertError,
  TierCertService,
  notBeforeOf,
} from "@/infrastructure/tierCerts/TierCertService";
import {
  assertPrivateAcceptWithinCap,
  assertPrivateAdminAllowed,
  assertPrivateFeatureAllowed,
  assertPrivateGroupHasRoomFor,
  assertPrivateOwnerAllowed,
  PrivateGroupTierGateError,
  TIER_GATE_MEMBER_CAP,
} from "@/core/use-cases/groups/memberCap";
import { canManagePrivateGroup, type ProvenTier } from "@/features/subscription/gates";
import type { GroupStateLinkV4Fields } from "@/data/crypto/v2/groupStateV4";

const DAY = 24 * 3600 * 1000;
const SELF = "own";

let f: LocalDbFixture;
let repo: TierCertRepository;
beforeEach(async () => {
  f = await makeLocalDb();
  repo = new TierCertRepository(f.db as never);
});
afterEach(() => f.close());

/** A service whose clock, issuer and key the test holds. */
function rig(opts: { key?: Uint8Array | null; tier?: "FREE" | "PREMIUM" | "VIP" } = {}) {
  const state = { now: T0, tier: opts.tier ?? "PREMIUM", issuerKey: TIER_KEY, user: SELF };
  const handlers: Array<(p: unknown) => void> = [];
  const invoke = jest.fn(async (op: string, payload: unknown) => {
    expect(op).toBe(TIER_CERT_ISSUE_OP);
    expect(payload).toEqual({});
    const c = cert(state.user, state.tier, { fromMs: state.now, key: state.issuerKey });
    return { cert: encodeTierCertB64(c), valid_until: c.validUntil };
  });
  const key = opts.key === undefined ? TIER_KEY.publicKey : opts.key;
  const svc = new TierCertService({
    rpc: { invoke } as never,
    repo,
    selfUserId: () => SELF,
    tierKey: () => {
      if (!key) throw new TierKeyError("TIER_KEY_NOT_PINNED", "test");
      return key;
    },
    now: () => state.now,
    jobs: { run: (_label, work, onFailure) => void work().catch(onFailure) },
    emitter: {
      on: (_t: string, h: (p: never) => void) => {
        handlers.push(h as (p: unknown) => void);
        return () => undefined;
      },
    } as never,
  });
  return { svc, state, invoke, handlers };
}

const settle = () => new Promise(r => setImmediate(r));

describe("the pinned key fails closed", () => {
  it("the committed pin list parses, and a namespace it does not hold is a NAMED error", () => {
    expect(() => readTierKeyPins(tierKeysFile)).not.toThrow();
    // MUTATION: returning an empty key (or null) for an unpinned namespace lets a certificate "verify" under nothing.
    expect(() => pinnedTierKey("devnet/no-such-namespace-xyz")).toThrow(TierKeyError);
    expect(() => pinnedTierKey("devnet/example-ns", {})).toThrow(/TIER_KEY_NOT_PINNED/);
  });

  it("reads the shape `pnpm tier-keys` writes and refuses any other", () => {
    const pub = toBase64(TIER_KEY.publicKey);
    expect(
      pinnedTierKey("devnet/example-ns", { "devnet/example-ns": { public_key: pub } }),
    ).toEqual(TIER_KEY.publicKey);
    for (const bad of [
      [],
      { "devnet/example-ns": "x" },
      { "devnet/example-ns": { public_key: "AAAA" } },
      { "devnet/example-ns": { public_key: pub, extra: 1 } },
      { "Bad Name": { public_key: pub } },
    ]) {
      expect(() => readTierKeyPins(bad)).toThrow(/TIER_KEY_LIST_MALFORMED/);
    }
  });

  it("with no key pinned the service asks nobody and stores nothing", async () => {
    const { svc, invoke } = rig({ key: null });
    await expect(svc.ensureOwnCert()).rejects.toThrow(/TIER_KEY_NOT_PINNED/);
    await expect(svc.certsFor(["a"], T0)).rejects.toThrow(/TIER_KEY_NOT_PINNED/);
    await expect(svc.remember(cert("a", "VIP"))).rejects.toThrow(/TIER_KEY_NOT_PINNED/);
    // MUTATION: fetching before the key check spends a call on an answer the build could never accept.
    expect(invoke).not.toHaveBeenCalled();
    expect(await repo.get(SELF)).toBeNull();
  });
});

describe("the account's own certificate", () => {
  it("is fetched once, cached, and unknown is null, never FREE", async () => {
    const { svc, invoke } = rig({ tier: "VIP" });
    // MUTATION: `?? "FREE"` in ownTier makes an unknown plan read as Free.
    expect(await svc.ownTier()).toBeNull();
    expect((await svc.ensureOwnCert()).tier).toBe("VIP");
    expect(await svc.ownTier()).toBe("VIP");
    await svc.ensureOwnCert();
    await svc.renewIfDue();
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("is renewed when under two days remain, and not before", async () => {
    const { svc, state, invoke } = rig();
    await svc.ensureOwnCert();
    state.now = T0 + 5 * DAY - 1000; // 2 days + 1 s left
    await svc.renewIfDue();
    expect(invoke).toHaveBeenCalledTimes(1);
    state.now = T0 + 5 * DAY + 1000; // just under 2 days left
    await svc.renewIfDue();
    // MUTATION: a 7-day renew threshold refetches on every call; a 0 threshold lets it lapse.
    expect(invoke).toHaveBeenCalledTimes(2);
    expect((await repo.get(SELF))!.valid_until).toBe(iso(state.now + TIER_CERT_LIFETIME_MS));
  });

  it("is asked for again at once when the own tier changes, and a downgrade replaces the paid one", async () => {
    const { svc, state, invoke, handlers } = rig({ tier: "PREMIUM" });
    const off = svc.start();
    await settle();
    expect(await svc.ownTier()).toBe("PREMIUM");
    state.tier = "FREE";
    state.now = T0 + 1000;
    handlers[0]({ userId: SELF });
    await settle();
    await settle();
    // MUTATION: ignoring the tier event leaves the Premium certificate in force for its week.
    expect(await svc.ownTier()).toBe("FREE");
    // another account's change, or none named: only the own and the payload-less ask
    const calls = invoke.mock.calls.length;
    handlers[0]({ userId: "someone-else" });
    await settle();
    expect(invoke.mock.calls.length).toBe(calls);
    handlers[0](undefined);
    await settle();
    await settle();
    expect(invoke.mock.calls.length).toBe(calls + 1);
    off();
  });

  it("refuses an answer that is another account's, another key's, or not a certificate", async () => {
    const a = rig();
    a.state.user = "mallory";
    await expect(a.svc.ensureOwnCert()).rejects.toMatchObject({ code: "TIER_CERT_NOT_OURS" });
    const b = rig();
    b.state.issuerKey = OTHER_TIER_KEY;
    await expect(b.svc.ensureOwnCert()).rejects.toThrow(/TIER_CERT_REFUSED.*bad-signature/);
    const c = rig();
    c.invoke.mockResolvedValueOnce({ cert: "!!", valid_until: "x" } as never);
    await expect(c.svc.ensureOwnCert()).rejects.toBeInstanceOf(TierCertError);
    expect(await repo.get(SELF)).toBeNull();
  });

  it("accepts a certificate that starts a few seconds ahead of a slow phone, not minutes", async () => {
    const ok = rig();
    ok.state.now = T0;
    ok.invoke.mockImplementationOnce((async () => {
      const c = cert(SELF, "VIP", { fromMs: T0 + 30_000 });
      return { cert: encodeTierCertB64(c), valid_until: c.validUntil };
    }) as never);
    await expect(ok.svc.ensureOwnCert()).resolves.toMatchObject({ tier: "VIP" });
    const far = rig();
    far.invoke.mockImplementationOnce((async () => {
      const c = cert(SELF, "VIP", { fromMs: T0 + 3_600_000 });
      return { cert: encodeTierCertB64(c), valid_until: c.validUntil };
    }) as never);
    await expect(far.svc.ensureOwnCert()).rejects.toThrow(/not-yet-valid/);
  });
});

describe("another account's certificate on arrival", () => {
  it("keeps one that starts within the skew of a slow phone, as the own fetch does", async () => {
    const { svc } = rig();
    // MUTATION: judging at `now` refuses a friend's freshly minted certificate on a phone 2 s behind.
    expect(await svc.remember(cert("a", "PREMIUM", { fromMs: T0 + 2000 }))).toBe(true);
    expect((await repo.get("a"))!.tier).toBe("PREMIUM");
    expect(await svc.remember(cert("b", "VIP", { fromMs: T0 + TIER_CERT_CLOCK_SKEW_MS }))).toBe(
      true,
    );
  });

  it("still refuses one beyond the skew, an expired one and a bad signature", async () => {
    const { svc } = rig();
    // MUTATION: a wider allowance on arrival lets a wrong clock vouch for a plan not yet held.
    expect(await svc.remember(cert("a", "VIP", { fromMs: T0 + TIER_CERT_CLOCK_SKEW_MS + 1 }))).toBe(
      false,
    );
    expect(await svc.remember(cert("b", "VIP", { fromMs: T0 - TIER_CERT_LIFETIME_MS }))).toBe(
      false,
    );
    expect(await svc.remember(cert("c", "VIP", { fromMs: T0 + 2000, key: OTHER_TIER_KEY }))).toBe(
      false,
    );
    expect(await repo.get("a")).toBeNull();
    expect(await repo.get("b")).toBeNull();
    expect(await repo.get("c")).toBeNull();
  });

  it("the allowance is for arrival only: a link's time still judges the start strictly", async () => {
    const { svc } = rig();
    const ahead = cert("a", "PREMIUM", { fromMs: T0 + 2000 });
    expect(await svc.remember(ahead)).toBe(true);
    expect((await svc.certsFor(["a"], T0)).absent).toEqual(["a"]);
    expect((await svc.certsFor(["a"], T0 + 2000)).certs).toHaveLength(1);
    expect(verifyTierCert(ahead, TIER_KEY.publicKey, T0)).toEqual({
      ok: false,
      reason: "not-yet-valid",
    });
  });
});

describe("a renewal that has not started yet", () => {
  it("does not replace a certificate valid now; one that has started does", async () => {
    const { svc, state } = rig();
    const held = cert("a", "PREMIUM", { fromMs: T0 - DAY });
    expect(await svc.remember(held)).toBe(true);
    const renewal = cert("a", "VIP", { fromMs: T0 + 2000 });
    // MUTATION: storing a renewal that starts within the skew over the held one (it lives longer)
    // leaves the friend with no certificate valid now until its start: no proven tier.
    expect(await svc.remember(renewal)).toBe(true);
    expect((await svc.certsFor(["a"], T0)).certs).toEqual([held]);
    // With nothing valid held, the not-yet-started one is kept as before.
    expect(await svc.remember(cert("b", "VIP", { fromMs: T0 + 2000 }))).toBe(true);
    expect((await repo.get("b"))!.tier).toBe("VIP");
    // Once it has started, the next delivery replaces the held one.
    state.now = T0 + 2000;
    expect(await svc.remember(renewal)).toBe(true);
    expect((await svc.certsFor(["a"], T0 + 2000)).certs).toEqual([renewal]);
  });
});

describe("certsFor", () => {
  it("returns what verifies at the link's time, names the rest absent, keeps request order", async () => {
    const { svc } = rig();
    expect(await svc.remember(cert("a", "PREMIUM"))).toBe(true);
    expect(await svc.remember(cert("b", "FREE"))).toBe(true);
    const found = await svc.certsFor(["b", "a", "ghost", "a"], T0);
    expect(found.certs.map(c => c.userId)).toEqual(["b", "a"]);
    // MUTATION: filling a missing certificate with a FREE one turns unknown into a plan fact.
    expect(found.absent).toEqual(["ghost"]);
  });

  it("judges at the time asked, never the reader's clock", async () => {
    const { svc } = rig();
    await svc.remember(cert("a", "PREMIUM", { fromMs: T0 - 1000 }));
    expect((await svc.certsFor(["a"], T0 + 6 * DAY)).certs).toHaveLength(1);
    // MUTATION: judging at `now` instead of `atMs` accepts an expired link time.
    expect((await svc.certsFor(["a"], T0 - 1000 + TIER_CERT_LIFETIME_MS)).absent).toEqual(["a"]);
    expect((await svc.certsFor(["a"], T0 - 5000)).absent).toEqual(["a"]);
  });

  it("never believes a stored row by its being stored", async () => {
    const { svc } = rig();
    const forged = cert("a", "VIP", { key: OTHER_TIER_KEY });
    expect(await svc.remember(forged)).toBe(false);
    await repo.put({
      user_id: "a",
      tier: "VIP",
      valid_until: forged.validUntil,
      blob: encodeTierCertB64(forged),
    });
    expect((await svc.certsFor(["a"], T0)).absent).toEqual(["a"]);
  });

  it("an older certificate arriving late never replaces a renewal", async () => {
    const { svc } = rig();
    await svc.remember(cert("a", "PREMIUM", { fromMs: T0 }));
    await svc.remember(cert("a", "FREE", { fromMs: T0 - 2 * DAY }));
    expect((await repo.get("a"))!.tier).toBe("PREMIUM");
  });

  it("notBeforeOf is the latest start, the earliest a link may be dated", () => {
    expect(
      notBeforeOf([cert("a", "VIP", { fromMs: T0 }), cert("b", "VIP", { fromMs: T0 + 5000 })]),
    ).toBe(T0 + 5000);
    expect(notBeforeOf([])).toBe(0);
  });
});

// ── The gates against the chain ───────────────────────────────────────────────

let W: World;
beforeAll(() => {
  W = world();
});

type CertVariant = "none" | "FREE" | "PREMIUM" | "VIP" | "expired" | "other-key";
const VARIANTS: CertVariant[] = ["none", "FREE", "PREMIUM", "VIP", "expired", "other-key"];

/**
 * What an honest author attaches: `certsFor` drops a certificate that does not
 * verify at the link's time, so an expired or foreign one is NEVER attached (the
 * chain refuses a link carrying any bad certificate, even an unneeded one:
 * `group-rules.test.ts`). For those variants the author holds no proof.
 */
function certFor(user: string, v: CertVariant): TierCert[] {
  return v === "none" || v === "expired" || v === "other-key" ? [] : [cert(user, v)];
}

/** What the author's device would hold as proven for `user` at the link's time. */
function proven(certs: TierCert[], user: string, at: string): ProvenTier {
  const c = certs.find(x => x.userId === user);
  if (!c) return null;
  return verifyTierCert(c, TIER_KEY.publicKey, Date.parse(at)).ok ? c.tier : null;
}

const chainSays = (prev: ReturnType<typeof groupStateOf>, link: GroupStateLinkV4Fields) =>
  judgeLink(prev, link, { tierKey: TIER_KEY.publicKey }).ok;

function gateSays(fn: () => void): boolean {
  try {
    fn();
    return true;
  } catch (e) {
    expect(e).toBeInstanceOf(PrivateGroupTierGateError);
    return false;
  }
}

describe("the gates refuse exactly what the chain refuses", () => {
  it("T-CAP on an invitation: five seats need nothing, a sixth the owner's paid certificate", () => {
    const B = W.states.B; // five seats
    const small = groupStateOf(
      next(W.states.G, "invite", "own", d => d.members.push(member("m2", "MEMBER", "INVITED"))),
    );
    for (const v of VARIANTS) {
      for (const [prev, extra] of [
        [B, "x"],
        [small, "y"],
      ] as const) {
        const certs = certFor("own", v);
        const link = next(
          prev,
          "invite",
          "own",
          d => d.members.push(member(extra, "MEMBER", "INVITED")),
          {
            certs,
          },
        );
        // MUTATION: a gate that lets an unproven owner past five seats disagrees with the chain on "none", "expired", "other-key".
        expect({
          v,
          seats: link.members.length,
          gate: gateSays(() =>
            assertPrivateGroupHasRoomFor({
              members: prev.link.members,
              inviteeIds: [extra],
              ownerProven: proven(certs, "own", link.createdAt),
            }),
          ),
        }).toEqual({ v, seats: link.members.length, gate: chainSays(prev, link) });
      }
    }
  });

  it("an id already a member takes no seat; an empty batch asks for nothing", () => {
    expect(() =>
      assertPrivateGroupHasRoomFor({
        members: W.states.B.link.members,
        inviteeIds: ["adm", "mem"],
        ownerProven: null,
      }),
    ).not.toThrow();
  });

  it("T-CAP on an acceptance: the sixth ACCEPTED member needs the owner's paid certificate", () => {
    const s6 = groupStateOf(
      next(W.states.B, "invite", "own", d => d.members.push(member("x", "MEMBER", "INVITED")), {
        certs: [cert("own", "PREMIUM")],
      }),
    );
    const accept = (prev: typeof s6, who: string, certs: TierCert[]) =>
      next(
        prev,
        "accept",
        who,
        d => {
          const m = d.members.find(x => x.userId === who)!;
          m.status = "ACCEPTED";
          m.joinedAtSeq = prev.link.seq + 1;
        },
        { certs },
      );
    // `inv` is the fifth accepted member: fine without a certificate.
    const fifth = accept(s6, "inv", []);
    expect(chainSays(s6, fifth)).toBe(true);
    const s5 = groupStateOf(fifth);
    for (const v of VARIANTS) {
      const certs = certFor("own", v);
      const link = accept(s5, "x", certs);
      expect({
        v,
        gate: gateSays(() =>
          assertPrivateAcceptWithinCap({
            members: s5.link.members,
            ownerProven: proven(certs, "own", link.createdAt),
          }),
        ),
      }).toEqual({ v, gate: chainSays(s5, link) });
    }
    // the fifth itself passes the gate with nothing proven
    expect(() =>
      assertPrivateAcceptWithinCap({ members: s6.link.members, ownerProven: null }),
    ).not.toThrow();
  });

  it("T-ADMIN: a promotion needs the target's paid certificate", () => {
    for (const v of VARIANTS) {
      const certs = certFor("mem", v);
      const link = next(
        W.states.B,
        "role",
        "own",
        d => {
          d.members.find(x => x.userId === "mem")!.role = "ADMIN";
        },
        { certs },
      );
      expect({
        v,
        gate: gateSays(() => assertPrivateAdminAllowed(proven(certs, "mem", link.createdAt))),
      }).toEqual({ v, gate: chainSays(W.states.B, link) });
    }
  });

  it("T-OWNER: a hand-over needs the successor's paid certificate", () => {
    for (const v of VARIANTS) {
      const certs = certFor("adm", v);
      const link = next(
        W.states.B,
        "owner",
        "own",
        d => {
          d.members.find(x => x.userId === "own")!.role = "ADMIN";
          d.members.find(x => x.userId === "adm")!.role = "OWNER";
        },
        { certs },
      );
      expect({
        v,
        gate: gateSays(() => assertPrivateOwnerAllowed(proven(certs, "adm", link.createdAt))),
      }).toEqual({ v, gate: chainSays(W.states.B, link) });
    }
  });

  it("T-FEATURE: screenshot protection and a background need the author's paid certificate; clearing is open", () => {
    const cases: Array<
      [string, (s: GroupStateLinkV4Fields["settings"]) => void, boolean, boolean]
    > = [
      ["screenshot on", s => void (s.screenshotBlock = true), true, false],
      ["background set", s => void (s.backgroundId = "aurora"), false, true],
      ["a rename", s => void (s.name = "Other"), false, false],
    ];
    for (const [name, change, screenshotTurnedOn, backgroundSet] of cases) {
      for (const v of VARIANTS) {
        const certs = certFor("adm", v);
        const link = next(W.states.B, "settings", "adm", d => change(d.settings), { certs });
        expect({
          name,
          v,
          gate: gateSays(() =>
            assertPrivateFeatureAllowed(proven(certs, "adm", link.createdAt), {
              screenshotTurnedOn,
              backgroundSet,
            }),
          ),
        }).toEqual({ name, v, gate: chainSays(W.states.B, link) });
      }
    }
    // clearing back to the default, or turning protection off, asks for nothing
    expect(() =>
      assertPrivateFeatureAllowed(null, { screenshotTurnedOn: false, backgroundSet: false }),
    ).not.toThrow();
  });
});

describe("a certificate the author must never attach", () => {
  it("the chain refuses a link that carries an expired or foreign one, even where none was needed", () => {
    for (const v of ["expired", "other-key"] as const) {
      const bad =
        v === "expired"
          ? cert("own", "PREMIUM", { fromMs: T0 - 8 * DAY })
          : cert("own", "PREMIUM", { key: OTHER_TIER_KEY });
      const link = next(W.states.B, "settings", "adm", d => void (d.settings.name = "Other"), {
        certs: [bad],
      });
      expect(chainSays(W.states.B, link)).toBe(false);
    }
  });
});

describe("what the refusal says", () => {
  it("uses main's words and codes, and tells a Free plan from an unproven one", () => {
    const six = Array.from({ length: 5 }, (_, i) => ({ userId: `u${i}` }));
    const fail = (fn: () => void): PrivateGroupTierGateError => {
      try {
        fn();
      } catch (e) {
        return e as PrivateGroupTierGateError;
      }
      throw new Error("did not refuse");
    };
    const free = fail(() =>
      assertPrivateGroupHasRoomFor({ members: six, inviteeIds: ["n"], ownerProven: "FREE" }),
    );
    expect(free.code).toBe(TIER_GATE_MEMBER_CAP);
    expect(free.message).toBe("This group is full on its owner's plan; nobody was added");
    expect(free.reason).toBe("free");
    // MUTATION: collapsing both into one reason shows a paid owner "Free" while the certificate loads.
    expect(
      fail(() =>
        assertPrivateGroupHasRoomFor({ members: six, inviteeIds: ["n"], ownerProven: null }),
      ).reason,
    ).toBe("unproven");
    expect(fail(() => assertPrivateAdminAllowed("FREE")).message).toBe(
      "Only Premium or VIP members can be made an admin",
    );
    expect(fail(() => assertPrivateOwnerAllowed("FREE")).message).toBe(
      "Only Premium or VIP members can become the owner",
    );
    expect(
      fail(() =>
        assertPrivateFeatureAllowed("FREE", { screenshotTurnedOn: true, backgroundSet: false }),
      ).message,
    ).toBe("Screenshot protection requires Premium or VIP");
    expect(
      fail(() =>
        assertPrivateFeatureAllowed("FREE", { screenshotTurnedOn: false, backgroundSet: true }),
      ).message,
    ).toBe("Chat backgrounds require Premium or VIP");
  });

  it("management lock is main's: a Free owner is locked only over the Free limits, and unproven is its own answer", () => {
    const g = (groupMemberCount: number, ownedPrivateGroupCount: number) => ({
      groupMemberCount,
      ownedPrivateGroupCount,
    });
    const ok = { ok: true };
    const no = (reason: string) => ({ ok: false, reason });
    expect(canManagePrivateGroup("FREE", g(5, 1))).toEqual(ok);
    expect(canManagePrivateGroup(null, g(5, 1))).toEqual(ok);
    expect(canManagePrivateGroup("FREE", g(6, 1))).toEqual(no("free"));
    expect(canManagePrivateGroup("FREE", g(3, 2))).toEqual(no("free"));
    expect(canManagePrivateGroup(null, g(6, 1))).toEqual(no("unproven"));
    expect(canManagePrivateGroup("PREMIUM", g(40, 3))).toEqual(ok);
  });
});
