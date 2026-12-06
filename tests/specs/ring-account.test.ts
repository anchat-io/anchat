/**
 * Whose a ring is, on this phone (b46 review fix): no wake names an account, so the
 * call surfaces read the account the native side mapped the tag to when it OPENED the ring, else
 * map the tag `t` themselves — never a payload's own `recipientUserId`.
 *
 * MUTATIONS (each fails the named case):
 *   - `recipientUserId` read from any payload → "a wake's own recipientUserId is never read"
 *   - a lookup failure taken for an account    → "a tag that maps nowhere, or a table that cannot be read, names no account"
 *   - CallKeep reading `recipientUserId` itself → "the call surfaces read a ring's account through ringAccount alone"
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { openedRingAccount, ringAccountId, ringAccountOf } from "@/calling/native/ringAccount";

const table = { accountForTag: async (tag: string) => (tag === "tag-a" ? "acct-a" : null) };

describe("ringAccountOf", () => {
  it("an opened ring is the account the native side opened it for", async () => {
    const data = { ringState: "opened", recipientUserId: "acct-n", t: "tag-a" };
    expect(await ringAccountOf(data, table)).toEqual({ kind: "account", accountId: "acct-n" });
    expect(openedRingAccount(data)).toBe("acct-n");
  });

  it("any other ring is its tag, mapped on this phone", async () => {
    const locked = { ringState: "unopened_locked", t: "tag-a" };
    expect(ringAccountId(await ringAccountOf(locked, table))).toBe("acct-a");
  });

  it("a wake's own recipientUserId is never read", async () => {
    const wake = { recipientUserId: "acct-claimed", t: "tag-a" };
    expect(ringAccountId(await ringAccountOf(wake, table))).toBe("acct-a");
    expect(openedRingAccount(wake)).toBeNull();
    const noTag = { ringState: "unopened_locked", recipientUserId: "acct-claimed" };
    expect(await ringAccountOf(noTag, table)).toEqual({ kind: "unnamed" });
  });

  it("a tag that maps nowhere, or a table that cannot be read, names no account", async () => {
    expect(await ringAccountOf({ t: "tag-x" }, table)).toEqual({ kind: "tag_unknown" });
    const unreadable = {
      accountForTag: async () => {
        throw new Error("keychain locked");
      },
    };
    const r = await ringAccountOf({ t: "tag-a" }, unreadable);
    expect(r).toEqual({ kind: "tag_store_unreadable" });
    expect(ringAccountId(r)).toBeNull();
  });
});

describe("the call surfaces", () => {
  it("the call surfaces read a ring's account through ringAccount alone", () => {
    for (const f of ["CallKeepService.android.ts", "CallKeepService.ios.ts"]) {
      const src = readFileSync(join(__dirname, "../../src/calling/native", f), "utf8");
      expect(src).not.toMatch(/(data|rawData\??)\.recipientUserId/);
      expect(src).toMatch(/ringAccountOf\(/);
    }
  });
});
