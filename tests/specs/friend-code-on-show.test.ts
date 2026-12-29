/**
 * The friend code on the showing phone: it belongs to the open screen, not to one run of the
 * code that draws it, and ends only when the screen is left, a new code is asked for, or its
 * ten minutes run out; the pool's own word decides whether a held code can still be shown. The
 * screen holds the phone on and bright only while the code is there, for a while after each
 * touch, and draws the code as large as the screen allows.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock("expo-keep-awake", () => ({
  activateKeepAwakeAsync: jest.fn(async () => undefined),
  deactivateKeepAwake: jest.fn(async () => undefined),
}));

import {
  codeLeftOrFailure,
  FriendCodeOnShow,
  lookAtCode,
  mintThroughWaits,
  untilActive,
  QR_MINT_WAIT_MAX_MS,
  QR_RENEW_LEFT_MS,
  QR_RENEW_RETRY_MS,
  QR_SHOW_FLOOR_MS,
  type CodeAccount,
  type ShownCode,
} from "@/core/use-cases/friends/friendCodeOnShow";
import { checkFriendQr, friendQrFingerprint } from "@/core/use-cases/friends/verifyFriendQr";
import type { FriendQr } from "@/core/use-cases/friends/friendQr";
import { RpcError } from "@/infrastructure/sync/types";
import { CODE_LIGHT_IDLE_MS, CodeLight } from "@/shared/hooks/useCodeOnScreen";
import { QR_MAX_DP, qrSizeFor } from "@/features/friends/screens/friendQrSize";
import { codeAccountFor } from "@/features/friends/hooks/friendCodeAccount";
import { setLocalFirstInfra } from "@/infrastructure/infraSingleton";
import { goLive, makeParty } from "../helpers/w1Party";

const ROOT = join(__dirname, "..", "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

/** The server's clock as the fake accounts read it. */
const clock = { ms: 29_000_000 * 60_000 };

/** A pool of codes as the keeper holds them, ten minutes each, with what was minted and withdrawn. */
function fakeAccount(accountId = "me") {
  let n = 0;
  const live = new Map<string, ShownCode>();
  const log: string[] = [];
  const account: CodeAccount<ShownCode> = {
    accountId,
    serverNowMs: () => clock.ms,
    doors: {
      mintQrDoor: async () => {
        const code = { door_id: `q${++n}`, valid_until_min: Math.floor(clock.ms / 60_000) + 10 };
        live.set(code.door_id, code);
        log.push(`mint:${code.door_id}`);
        return code;
      },
      heldQr: async id => {
        const code = live.get(id);
        return code && code.valid_until_min > Math.floor(clock.ms / 60_000) ? code : null;
      },
      withdrawQr: async ids => {
        for (const id of ids) live.delete(id);
        log.push(`withdraw:${[...ids].join(",")}`);
      },
    },
  };
  return { account, live, log };
}

describe("the screen's codes (FriendCodeOnShow)", () => {
  beforeEach(() => {
    clock.ms = 29_000_000 * 60_000;
  });

  it("a re-run shows the same code while it has more than the renewal's margin left", async () => {
    const holder = new FriendCodeOnShow<ShownCode>();
    const { account, log } = fakeAccount();
    const first = await holder.show(account);
    // A reload (a new stack of the same account), or "Scan a code" and back.
    const again = await holder.show({ ...account, doors: { ...account.doors } });
    // MUTATION: withdrawn at every re-run (the effect's cleanup) — a new code, and a scan in
    //   flight meets a closed door.
    expect(again).toEqual({ code: first!.code, reused: true });
    expect(log).toEqual(["mint:q1"]);
    // Four minutes left: never shown again; a new code, the old one left to run out.
    clock.ms += 6 * 60_000;
    // MUTATION: shown again however little it has left — a code a scan cannot reach in time.
    expect(await holder.show(account)).toEqual({
      code: expect.objectContaining({ door_id: "q2" }),
      reused: false,
    });
    expect(log).toEqual(["mint:q1", "mint:q2"]);
    expect(holder.doorIds().sort()).toEqual(["q1", "q2"]);
  });

  it("a renewal mints the next code and leaves the old one to run out, both the screen's", async () => {
    const holder = new FriendCodeOnShow<ShownCode>();
    const { account, live, log } = fakeAccount();
    await holder.show(account);
    clock.ms += 5 * 60_000;
    const next = await holder.renew(account);
    expect(next).toEqual({ code: expect.objectContaining({ door_id: "q2" }), reused: false });
    // MUTATION: the old code withdrawn at the swap — a scan read a second earlier fails.
    expect(log).toEqual(["mint:q1", "mint:q2"]);
    expect([...live.keys()]).toEqual(["q1", "q2"]);
    expect(holder.doorIds().sort()).toEqual(["q1", "q2"]);
  });

  it("leaving the screen withdraws every code of it", async () => {
    const holder = new FriendCodeOnShow<ShownCode>();
    const { account, live, log } = fakeAccount();
    await holder.show(account);
    await holder.renew(account);
    await holder.leave(async () => account);
    // MUTATION: only the code on show withdrawn — the one before stays live after the screen.
    expect(log).toEqual(["mint:q1", "mint:q2", "withdraw:q2,q1"]);
    expect(live.size).toBe(0);
    expect(await holder.show(account)).toBeNull();
  });

  it("a new code withdraws the screen's codes first, then mints", async () => {
    const holder = new FriendCodeOnShow<ShownCode>();
    const { account, live, log } = fakeAccount();
    await holder.show(account);
    await holder.renew(account);
    const next = await holder.newCode(account);
    // MUTATION: only the code on show withdrawn — the one before stays live after a new code.
    expect(log).toEqual(["mint:q1", "mint:q2", "withdraw:q2,q1", "mint:q3"]);
    expect(next).toEqual({ code: expect.objectContaining({ door_id: "q3" }), reused: false });
    expect([...live.keys()]).toEqual(["q3"]);
  });

  it("a use of either code withdraws the other", async () => {
    const holder = new FriendCodeOnShow<ShownCode>();
    const { account, log } = fakeAccount();
    await holder.show(account);
    await holder.renew(account);
    // The code before the one on show was the one scanned.
    await holder.used(account, "q1");
    // MUTATION: only the used code closed — the other stays live after the friend is made.
    expect(log).toEqual(["mint:q1", "mint:q2", "withdraw:q2"]);
    expect(holder.doorIds()).toEqual([]);
  });

  it("a code taken off untouched is left to run out, not withdrawn", async () => {
    const holder = new FriendCodeOnShow<ShownCode>();
    const { account, log } = fakeAccount();
    await holder.show(account);
    await holder.rest();
    expect(log).toEqual(["mint:q1"]);
    // Still the screen's until it runs out: a use of it still turns the screen.
    expect(holder.doorIds()).toEqual(["q1"]);
    expect(await holder.show(account)).toEqual({
      code: expect.objectContaining({ door_id: "q2" }),
      reused: false,
    });
  });

  it("a code the pool no longer holds (used, run out) is never shown again: a new one is minted", async () => {
    const holder = new FriendCodeOnShow<ShownCode>();
    const { account, live, log } = fakeAccount();
    await holder.show(account);
    live.delete("q1");
    // MUTATION: the held code shown without asking the pool — a dead code on screen.
    expect(await holder.show(account)).toEqual({
      code: expect.objectContaining({ door_id: "q2" }),
      reused: false,
    });
    expect(log).toEqual(["mint:q1", "mint:q2"]);
  });

  it("a screen left while its code was being minted withdraws the code as it arrives", async () => {
    const holder = new FriendCodeOnShow<ShownCode>();
    const { account, log } = fakeAccount();
    let minted!: () => void;
    const mint = account.doors.mintQrDoor;
    account.doors.mintQrDoor = async () => {
      await new Promise<void>(r => (minted = r));
      return mint();
    };
    const showing = holder.show(account);
    await new Promise(r => setTimeout(r, 0));
    const leaving = holder.leave(async () => account);
    minted();
    expect(await showing).toBeNull();
    await leaving;
    // MUTATION: the code kept as it arrives — minted for a screen nobody sees.
    expect(log).toEqual(["mint:q1", "withdraw:q1"]);
  });

  it("another account's code is not shown or withdrawn through this one", async () => {
    const holder = new FriendCodeOnShow<ShownCode>();
    const mine = fakeAccount("me");
    const theirs = fakeAccount("them");
    await holder.show(mine.account);
    const other = await holder.show(theirs.account);
    expect(other?.reused).toBe(false);
    await holder.leave(async () => mine.account);
    expect(mine.log).toEqual(["mint:q1"]);
    expect(theirs.log).toEqual(["mint:q1"]);
  });
});

describe("the look at the code on show, every second (lookAtCode)", () => {
  const at = (over: Partial<Parameters<typeof lookAtCode>[0]>) =>
    lookAtCode({
      leftMs: 9 * 60_000,
      withIt: false,
      active: true,
      renewing: false,
      retryAtMs: 0,
      nowMs: 1_000,
      failing: false,
      ...over,
    });

  it("renews at five minutes left only when the person was with it; else the screen rests", () => {
    expect(QR_RENEW_LEFT_MS).toBe(5 * 60_000);
    expect(at({ leftMs: QR_RENEW_LEFT_MS + 1, withIt: true })).toBe("keep");
    expect(at({ leftMs: QR_RENEW_LEFT_MS, withIt: true })).toBe("renew");
    // MUTATION: renewed untouched — a phone left on a table mints a code every five minutes.
    expect(at({ leftMs: QR_RENEW_LEFT_MS, withIt: false })).toBe("rest");
  });

  it("nothing in the background, and nothing while a renewal is on its way", () => {
    // MUTATION: looked at in the background — a code minted while the phone is in a pocket.
    expect(at({ leftMs: 60_000, withIt: true, active: false })).toBe("keep");
    expect(at({ leftMs: 3 * 60_000, withIt: true, renewing: true })).toBe("keep");
  });

  it("a failed renewal is tried again after its wait, and the code is taken off at the floor", () => {
    expect(QR_RENEW_RETRY_MS).toBe(20_000);
    expect(at({ leftMs: 4 * 60_000, withIt: true, retryAtMs: 20_000, nowMs: 5_000 })).toBe("keep");
    expect(at({ leftMs: 4 * 60_000, withIt: true, retryAtMs: 20_000, nowMs: 20_000 })).toBe(
      "renew",
    );
    // MUTATION: drawn to zero — a code a scan cannot reach in time stays on screen.
    expect(at({ leftMs: QR_SHOW_FLOOR_MS, withIt: true, failing: true })).toBe("fail");
    expect(at({ leftMs: QR_SHOW_FLOOR_MS, withIt: true })).toBe("rest");
  });
});

describe("the screen's guards", () => {
  it("a renewal on its way never keeps a code under the floor on show", () => {
    // MUTATION: the floor waits for a renewal — a hung mint leaves a dying code on show.
    expect(
      lookAtCode({
        leftMs: QR_SHOW_FLOOR_MS,
        withIt: true,
        active: true,
        renewing: true,
        retryAtMs: 0,
        nowMs: 0,
        failing: false,
      }),
    ).toBe("fail");
  });

  it("a code already hidden for a renewal waits for it, under the floor or not", () => {
    // MUTATION: the floor applied to a hidden code — the new code is thrown away as it arrives.
    expect(
      lookAtCode({
        leftMs: QR_SHOW_FLOOR_MS - 1,
        withIt: true,
        active: true,
        renewing: true,
        hidden: true,
        retryAtMs: 0,
        nowMs: 0,
        failing: false,
      }),
    ).toBe("keep");
  });

  it("a server clock that throws takes the code down, never leaves it unjudged", () => {
    const code = { door_id: "q1", valid_until_min: 10 };
    expect(codeLeftOrFailure(code, () => 5 * 60_000)).toEqual({ leftMs: 5 * 60_000 });
    const skew = new Error("clock skew");
    // MUTATION: the throw let out — the timer dies and the code stays on show.
    expect(
      codeLeftOrFailure(code, () => {
        throw skew;
      }),
    ).toEqual({ failure: skew });
  });

  it("nothing is minted until the app is in front", async () => {
    let state = "background";
    const listeners = new Set<(s: string) => void>();
    const app = {
      current: () => state,
      onChange: (l: (s: string) => void) => {
        listeners.add(l);
        return () => listeners.delete(l);
      },
    };
    let settled = false;
    const waiting = untilActive(app).then(() => (settled = true));
    await new Promise(r => setTimeout(r, 0));
    // MUTATION: settled at once — a code minted in a pocket.
    expect(settled).toBe(false);
    state = "active";
    for (const l of [...listeners]) l("active");
    await waiting;
    expect(settled).toBe(true);
    expect(listeners.size).toBe(0);
    await expect(untilActive(app)).resolves.toBeUndefined();
  });

  it("after two renewals inside one code's life, a leave withdraws all three", async () => {
    clock.ms = 29_000_000 * 60_000;
    const holder = new FriendCodeOnShow<ShownCode>();
    const { account, log } = fakeAccount();
    await holder.show(account);
    clock.ms += 60_000;
    await holder.renew(account);
    clock.ms += 60_000;
    await holder.renew(account);
    await holder.leave(async () => account);
    // MUTATION: only the latest kept — after two renewals the oldest stays live past a leave.
    expect(log.at(-1)).toBe("withdraw:q3,q1,q2");
  });
});

describe("the hook renews in place and earns a successor only from the person", () => {
  const hook = read("src/features/friends/hooks/useFriendInviteCode.ts");

  it("a renewal keeps the screen ready: the new picture replaces the old in one render", () => {
    const renew = hook.slice(hook.indexOf("const renew = (hide: boolean) => {"));
    expect(renew).toMatch(/if \(hide\) setState\(\{ phase: "loading" \}\);/);
    // The tick's renewal never hides the code.
    // MUTATION: `loading` during the mint — the screen blinks and the light restarts.
    expect(hook).toMatch(/if \(next === "renew"\) \{[\s\S]*?renew\(false\);/);
  });

  it("a hidden renewal tells the look it is hidden, so the floor never shows the old code", () => {
    // MUTATION: the flag never set — a hidden renewal draws the code it is replacing.
    expect(hook).toMatch(
      /const renew = \(hide: boolean\) => \{\s*renewing = true;\s*hidden = hide;/,
    );
    // MUTATION: the flag never passed — the look cannot tell a hidden renewal from a shown one.
    expect(hook).toMatch(/renewing,\s*hidden,/);
  });

  it("opening the screen is not a touch; a touch or the app back in front is", () => {
    expect(hook).toMatch(/let qr = shown\.code;\s*\/\/[^\n]*\n\s*withIt\.current = false;/);
    expect(hook).toMatch(/if \(s !== "active"\) return;\s*withIt\.current = true;/);
    expect(hook).toMatch(/const touched = useCallback\(\(\) => \{\s*withIt\.current = true;/);
    // Back in front with the code near its end: never drawn again, a new one minted hidden.
    expect(hook).toMatch(/<= QR_RENEW_LEFT_MS\) renew\(true\);/);
  });

  it("the time a code has left is read on the server's clock", () => {
    expect(hook).toContain("const serverNowMs = () => infra.serverClock.nowMs();");
    expect(hook).toContain("const left = codeLeftOrFailure(qr, serverNowMs);");
    expect(hook).not.toMatch(/valid_until_min \* 60_000 - Date\.now\(\)/);
  });
});

describe("leaving withdraws through the code's own account, once it can", () => {
  type Infra = Parameters<typeof setLocalFirstInfra>[0];
  /** A stack of `accountId` whose relations are wired when `wire` is called. */
  function stack(accountId: string, doors: CodeAccount<ShownCode>["doors"]) {
    let wire!: (ok: boolean) => void;
    const wired = new Promise<boolean>(r => (wire = r));
    const infra = {
      selfUserId: () => accountId,
      whenRelationsWired: () => wired,
      serverClock: { nowMs: () => clock.ms },
      get relations() {
        return { doors };
      },
    } as unknown as Infra;
    return { infra, wire };
  }

  afterEach(() => setLocalFirstInfra(null));

  it("a stack still wiring its relations is waited for, and the code is withdrawn", async () => {
    const holder = new FriendCodeOnShow<ShownCode>();
    const { account, live, log } = fakeAccount("me");
    await holder.show(account);
    // The stack is being rebuilt as the screen closes: its relations are not wired yet.
    const next = stack("me", account.doors as never);
    setLocalFirstInfra(next.infra);
    const leaving = holder.leave(codeAccountFor as never);
    await new Promise(r => setTimeout(r, 0));
    expect(log).toEqual(["mint:q1"]);
    next.wire(true);
    await leaving;
    // MUTATION: the account taken as it stands at the leave — no relations, nothing withdrawn,
    //   and the code is scanned and accepted until it runs out.
    expect(log).toEqual(["mint:q1", "withdraw:q1"]);
    expect(live.size).toBe(0);
  });

  it("no stack at the leave: the next stack of the same account withdraws it", async () => {
    const holder = new FriendCodeOnShow<ShownCode>();
    const { account, log } = fakeAccount("me");
    await holder.show(account);
    setLocalFirstInfra(null);
    const leaving = holder.leave(codeAccountFor as never);
    await new Promise(r => setTimeout(r, 0));
    const next = stack("me", account.doors as never);
    next.wire(true);
    setLocalFirstInfra(next.infra);
    await leaving;
    expect(log).toEqual(["mint:q1", "withdraw:q1"]);
  });

  it("another account signed in: nothing to withdraw through, said and not waited on", async () => {
    const holder = new FriendCodeOnShow<ShownCode>();
    const { account, log } = fakeAccount("me");
    await holder.show(account);
    setLocalFirstInfra(stack("someone-else", account.doors as never).infra);
    await holder.leave(codeAccountFor as never);
    expect(log).toEqual(["mint:q1"]);
  });

  it("a screen mounted again with the same holder shows a code again, never spins", async () => {
    const holder = new FriendCodeOnShow<ShownCode>();
    const { account, log } = fakeAccount();
    await holder.show(account);
    const leaving = holder.leave(async () => account);
    holder.open();
    // MUTATION: `left` kept after the remount — every show answers null and the screen spins.
    const again = await holder.show(account);
    await leaving;
    expect(again).toEqual({ code: expect.objectContaining({ door_id: "q2" }), reused: false });
    expect(log).toEqual(["mint:q1", "withdraw:q1", "mint:q2"]);
  });
});

describe("the keeper's word on a held code (DoorKeeper.heldQr)", () => {
  it("answers a code of this device's pool while it is live, and nothing once withdrawn or run out", async () => {
    const B = makeParty("bob");
    await goLive(B);
    const qr = await B.doors.mintQrDoor();
    expect(await B.doors.heldQr(qr.door_id)).toMatchObject({ door_id: qr.door_id });
    const other = await B.doors.mintQrDoor();
    await B.doors.withdrawQr(other.door_id);
    expect(await B.doors.heldQr(other.door_id)).toBeNull();
    B.clock.now += 24 * 60 * 60 * 1000 + 60_000;
    // MUTATION: the validity not read — a code past its end is shown again, dead.
    expect(await B.doors.heldQr(qr.door_id)).toBeNull();
  });
});

describe("the hook and the screen keep the code for the screen", () => {
  const hook = read("src/features/friends/hooks/useFriendInviteCode.ts");
  const screen = read("src/features/friends/screens/FriendQrScreen.tsx");

  it("the drawing effect's cleanup withdraws nothing; the screen's end leaves", () => {
    const cleanup = hook.slice(hook.indexOf("    return () => {\n      cancelled = true;"));
    expect(cleanup.slice(0, cleanup.indexOf("};"))).not.toMatch(/withdraw|leave/);
    expect(hook).toMatch(
      /holder\.open\(\);\s*return \(\) => \{\s*void holder\.leave\(codeAccountFor\);/,
    );
    expect(hook).toContain("mint: () => (fresh ? holder.newCode(account) : holder.show(account)),");
  });

  it("the code is drawn as large as the screen allows, at error correction M", () => {
    expect(QR_MAX_DP).toBe(320);
    // MUTATION: a fixed 210 — 0.37 mm modules an older phone's camera reads only up close.
    expect(qrSizeFor(360)).toBe(296);
    expect(qrSizeFor(430)).toBe(320);
    expect(screen).toMatch(/<QRCode\s+value=\{state\.uri\}\s+size=\{qrSize\}\s+ecl="M"/);
    expect(screen).toContain("width: qrSize + 32, height: qrSize + 32");
  });
});

describe("the screen held on and bright for a code (CodeLight)", () => {
  function light() {
    const calls: string[] = [];
    let timer: { fire: () => void; ms: number } | null = null;
    const l = new CodeLight({
      hold: on => calls.push(on ? "hold" : "release"),
      bright: on => calls.push(on ? "raise" : "restore"),
      setTimer: (fire, ms) => (timer = { fire, ms }),
      clearTimer: () => (timer = null),
    });
    return { l, calls, fire: () => timer?.fire(), timerMs: () => timer?.ms ?? null };
  }

  it("held and raised while the code shows; given back when it no longer does", () => {
    const { l, calls } = light();
    l.show(true);
    expect(calls).toEqual(["hold", "raise"]);
    l.show(false);
    // MUTATION: never given back — the phone stays lit and awake after the code.
    expect(calls).toEqual(["hold", "raise", "release", "restore"]);
  });

  it("given back once the person has not touched the screen for the bound; a touch starts it again", () => {
    const { l, calls, fire, timerMs } = light();
    l.show(true);
    expect(timerMs()).toBe(CODE_LIGHT_IDLE_MS);
    expect(CODE_LIGHT_IDLE_MS).toBe(2 * 60 * 1000);
    fire();
    // MUTATION: the time since the last touch not read — a phone left on a table stays lit.
    expect(calls).toEqual(["hold", "raise", "release", "restore"]);
    l.touch();
    expect(calls.slice(4)).toEqual(["hold", "raise"]);
  });

  it("given back when the app leaves the front, and held again when it returns", () => {
    const { l, calls } = light();
    l.show(true);
    l.appActive(false);
    // MUTATION: not given back on the background — the iPhone stays at full brightness.
    expect(calls).toEqual(["hold", "raise", "release", "restore"]);
    l.appActive(true);
    expect(calls.slice(4)).toEqual(["hold", "raise"]);
  });

  it("a touch with no code on screen holds nothing", () => {
    const { l, calls } = light();
    l.touch();
    l.appActive(true);
    expect(calls).toEqual([]);
  });
});

describe("a scanned code whose door is closed", () => {
  const qr: FriendQr = {
    userId: "bob",
    deviceId: "dev-bob",
    door: { door_id: "a".repeat(32), token: "tok", expires_min: 9 },
    secret: "b".repeat(32),
    fingerprint: friendQrFingerprint({
      userId: "bob",
      accountPublicKey: new Uint8Array(32).fill(1),
      rootHash: new Uint8Array(32).fill(2),
    }),
  };

  it("is said as closed, never as 'could not compare'", async () => {
    const check = await checkFriendQr(qr, {
      readQrDoor: async () => {
        throw new RpcError({ code: "DOOR_CLOSED", message: "closed", retryable: false });
      },
      peerTrust: { findAccountIdentity: async () => null },
      serverNowMs: () => 0,
      serverTimeMeasured: () => true,
    });
    // MUTATION: folded into "unavailable" — a request is queued through a closed door.
    expect(check).toEqual({ kind: "closed" });
  });

  it("sends nothing: refused by name before any request is written, unless a friend's or already on its way", () => {
    const accept = read("src/features/friends/hooks/useFriendInviteAccept.ts");
    const closed = accept.indexOf('if (check.kind === "closed") {');
    expect(closed).toBeGreaterThan(0);
    expect(closed).toBeLessThan(accept.indexOf("await requestByFriendQr("));
    const branch = accept.slice(closed, accept.indexOf("const ownFingerprint ="));
    expect(branch).toContain('rel?.state === "active" && rel.conversationHeld');
    expect(branch).toContain('if (rel?.state !== "requested_out") {');
    expect(branch).toMatch(
      /setState\(\{ phase: "refused", error: friendQrNoLongerWorks \}\);\s*return;/,
    );
  });
});

describe("a mint the server refuses with a named wait is a wait (mintThroughWaits)", () => {
  const WAIT = new Error("wait, please");
  const BROKEN = new Error("broken");
  function run(results: unknown[], over: () => boolean = () => false) {
    const calls = { mint: 0, waits: [] as number[], slept: [] as number[], active: 0 };
    let now = 1_000;
    const go = mintThroughWaits({
      mint: async () => {
        const next = results[calls.mint++];
        if (next instanceof Error) throw next;
        return next as string;
      },
      waitOf: err => (err === WAIT ? 12_000 : null),
      onWait: readyAtMs => calls.waits.push(readyAtMs),
      sleep: async ms => {
        calls.slept.push(ms);
        now += ms;
      },
      untilActive: async () => {
        calls.active++;
      },
      over,
      nowMs: () => now,
    });
    return { go, calls };
  }

  it("says when, waits that long, and mints once more", async () => {
    const { go, calls } = run([WAIT, "code"]);
    // MUTATION: the refusal thrown — the screen shows a failure whose "Try again" is refused again.
    await expect(go).resolves.toBe("code");
    expect(calls.waits).toEqual([13_000]);
    expect(calls.slept).toEqual([12_000]);
    expect(calls.active).toBe(1);
    expect(calls.mint).toBe(2);
  });

  it("waits again when the server names another wait", async () => {
    const { go, calls } = run([WAIT, WAIT, "code"]);
    await expect(go).resolves.toBe("code");
    expect(calls.mint).toBe(3);
    expect(calls.slept).toEqual([12_000, 12_000]);
  });

  it("a wait longer than two minutes is a failure, not a countdown", async () => {
    const LONG = new Error("come back much later");
    let waits = 0;
    const go = mintThroughWaits({
      mint: async () => {
        throw LONG;
      },
      waitOf: () => QR_MINT_WAIT_MAX_MS + 1_000,
      onWait: () => waits++,
      sleep: async () => undefined,
      untilActive: async () => undefined,
      over: () => false,
      nowMs: () => 0,
    });
    // MUTATION: no bound — the screen counts down for as long as any layer names.
    await expect(go).rejects.toBe(LONG);
    expect(waits).toBe(0);
    expect(QR_MINT_WAIT_MAX_MS).toBe(120_000);
  });

  it("any other failure is a failure, with no wait", async () => {
    const { go, calls } = run([BROKEN]);
    await expect(go).rejects.toBe(BROKEN);
    expect(calls.waits).toEqual([]);
    expect(calls.mint).toBe(1);
  });

  it("a screen left during the wait mints nothing more", async () => {
    // Left while the wait runs: the sleep ends, nothing is minted.
    let calls: { slept: number[]; mint: number; active: number } = {
      slept: [],
      mint: 0,
      active: 0,
    };
    const started = run([WAIT, "code"], () => calls.slept.length > 0);
    calls = started.calls;
    const go = started.go;
    await expect(go).resolves.toBeUndefined();
    // MUTATION: minted after a leave — a live code for a screen nobody is looking at.
    expect(calls.mint).toBe(1);
    // Nor waited on: a left screen does not wait for the app to come back to the front.
    expect(calls.active).toBe(0);
  });
});
