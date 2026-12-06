/**
 * Reserved names.
 *
 * The property under test: the server is the only judge of a reserved name,
 * and nothing in the repo names one. A namespace's reserved names are its
 * operator's `held_names`, loaded from a file kept outside the repo; an
 * open-source repo that carried a list (or admin wallets) would hand both to
 * every fork. The app asks the server (`slug.check-availability`,
 * `username.check`) and does what it answers: `available` and `granted` (the
 * operator granted THIS account the held name) let the field submit, `taken`
 * and `reserved` are refused by their own words.
 */
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { nameAvailabilityOf, slugCheckOutcome, validateSlug } from "@/shared/slug";

const APP = resolve(__dirname, "../..");
const read = (rel: string) => readFileSync(resolve(APP, rel), "utf8");

describe("no reserved name in the repo", () => {
  it("neither the app nor the server carries a word list or an admin wallet", () => {
    expect(read("src/shared/slug.ts")).not.toMatch(/RESERVED_SLUGS|isReservedName|bypassReserved/);
    expect(read("serverless/oramahost/slug.go")).not.toMatch(/reservedSlugs|IsReservedSlug/);
    expect(read("serverless/oramahost/reservednames.go")).not.toMatch(
      /IsReservedSlug|wallet = \?|Wallet\s+string/,
    );
    expect(existsSync(resolve(APP, "src/shared/admin/adminWallets.ts"))).toBe(false);
  });

  it("the slug's format is the app's to check; no word is refused here", () => {
    // MUTATION: a list back in validateSlug — a granted name could never be typed.
    for (const s of ["reservedname", "held-slug", "abc"]) expect(validateSlug(s)).toBeNull();
    expect(validateSlug("A B")).not.toBeNull();
    expect(validateSlug("ab")).not.toBeNull();
    expect(validateSlug("a--b")).not.toBeNull();
  });
});

describe("what a slug field does with the server's answer", () => {
  it("available and granted submit; taken and reserved are refused by name", () => {
    expect(slugCheckOutcome({ status: "available", available: true })).toEqual({
      ok: true,
      granted: false,
    });
    // MUTATION: `granted` read as not available — the granted account cannot
    // create its group with the slug the operator gave it.
    expect(slugCheckOutcome({ status: "granted", available: true })).toEqual({
      ok: true,
      granted: true,
    });
    expect(slugCheckOutcome({ status: "taken", available: false })).toEqual({
      ok: false,
      reason: "taken",
      error: "This slug is already taken",
    });
    expect(slugCheckOutcome({ status: "reserved", available: false })).toEqual({
      ok: false,
      reason: "reserved",
      error: "This slug is reserved",
    });
  });

  it("an answer without a status is an error, never a guess", () => {
    expect(() => slugCheckOutcome({ available: true })).toThrow(/no availability status/);
    expect(() => nameAvailabilityOf({ status: "free" }, "username.check")).toThrow(
      /username\.check answered no availability status/,
    );
  });

  it("the create-group modal and the group's edit drawer read it through slugCheckOutcome", () => {
    const modal = read("src/features/chats/components/CreateGroupModal/CreateGroupModal.tsx");
    // MUTATION: the modal reading `available` alone, or keeping a local bypass.
    expect(modal).toMatch(/"slug\.check-availability"/);
    expect(modal).toMatch(
      /const outcome = slugCheckOutcome\(result\);\s*if \(outcome\.ok\) \{\s*setSlugCheckState\("available"\)/,
    );
    expect(modal).not.toMatch(/result\.available|isAdminWallet|bypassReserved/);
    const drawer = read("src/features/profile/screens/GroupProfileScreen.tsx");
    expect(drawer).toMatch(/slugCheckOutcome\(result\)/);
    expect(drawer).not.toMatch(/result\.available|isAdminWallet|bypassReserved/);
  });
});
