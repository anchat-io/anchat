/**
 * The rule for what a user search may ask.
 *
 * A stranger is found by an exact username or a pair code and by nothing else;
 * the client states the length once (`src/shared/userSearchQuery.ts`). The
 * typed text never reaches the server: it is blinded and looked up
 * by its directory tag (`directory-evaluate`, `directory-find`), so the server
 * holds no query rule of its own. This holds that no substring path survives on
 * either side and that no client path asks `user.search` for "everyone".
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  USER_SEARCH_HINT,
  noOneFoundText,
  noOneHasCodeText,
  noOneHasUsernameOrCodeText,
  noOneHasUsernameText,
  searchedAsPairCode,
  searchedAsUsername,
  pressSearchText,
  searchableUserQuery,
  userSearchEmptyState,
} from "@/shared/userSearchQuery";

const ROOT = join(__dirname, "..", "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

describe("no substring search is left", () => {
  it("the server matches a tag whole: no LIKE, no display name in the condition", () => {
    const fn = read("serverless/directory-find/function.go");
    // MUTATION: restoring a LIKE branch makes this fail.
    expect(fn).not.toMatch(/\bLIKE\b/);
    expect(fn).not.toContain("EscapeLike");
    expect(fn).toContain("u.username_tag = ?");
    expect(fn).toContain("us.invite_code_tag = ?");
  });

  it("the client has no substring helper and no local substring query", () => {
    const shared = read("src/shared/userSearchQuery.ts");
    expect(shared).not.toMatch(/isSubstringSearch|escapeLike|MIN_SUBSTRING_SEARCH_LENGTH/);
    expect(read("src/presentation/hooks/useUsers.ts")).not.toMatch(/\bLIKE\b/);
  });
});

describe("searchableUserQuery", () => {
  it("sends nothing for an empty or blank query", () => {
    for (const q of ["", " ", "   \n", "@", " @ ", "@  "]) {
      expect(searchableUserQuery(q)).toBeNull();
    }
  });
  it("sends the trimmed query, one character included: short usernames exist", () => {
    // MUTATION: a minimum of 3 makes a one-character username unfindable.
    expect(searchableUserQuery(" a ")).toBe("a");
    expect(searchableUserQuery("  ab  ")).toBe("ab");
    expect(searchableUserQuery("ABC234")).toBe("ABC234");
  });
  it("drops one leading @, the way a handle is written, as the server does", () => {
    // MUTATION: sending "@maria" searches for a username that does not exist.
    expect(searchableUserQuery("@maria")).toBe("maria");
    expect(searchableUserQuery("  @maria ")).toBe("maria");
    expect(searchableUserQuery("@ maria")).toBe("maria");
    expect(searchableUserQuery("@@maria")).toBe("@maria");
    expect(searchableUserQuery("ma@ria")).toBe("ma@ria");
  });
  it("counts characters, not UTF-16 units", () => {
    expect(searchableUserQuery("😀")).toBe("😀");
  });
});

describe("the Add friends empty state", () => {
  it("asks for an exact username or an invite code until something is typed", () => {
    expect(userSearchEmptyState("", null, null)).toEqual({ kind: "hint", text: USER_SEARCH_HINT });
    expect(userSearchEmptyState("  @ ", null, null).kind).toBe("hint");
    // Nothing searchable wins over an old answer.
    expect(userSearchEmptyState("", "maria", null).kind).toBe("hint");
    expect(USER_SEARCH_HINT).toBe("Type their exact username (like @maria) or an invite code");
  });

  it("a name typed and not searched yet says to press Search, never 'no one'", () => {
    // MUTATION: dropping the answeredQuery check turns typing into "No one has the username".
    const typing = userSearchEmptyState("mar", null, null);
    expect(typing).toEqual({ kind: "ready", text: 'Press Search to find "mar"' });
    expect(pressSearchText(" @Maria ")).toBe('Press Search to find "Maria"');
    // Typing after an answered search is idle for the new text.
    expect(userSearchEmptyState("maria2", "maria", null).kind).toBe("ready");
  });

  it("names the username that no one has only after that search was answered", () => {
    expect(noOneHasUsernameText(" @Maria ")).toBe('No one has the username "Maria"');
    expect(userSearchEmptyState("@maria ", "maria", null)).toEqual({
      kind: "none-found",
      text: 'No one has the username "maria"',
    });
  });

  it("a code that was searched says that no one has that code", () => {
    // MUTATION: the one username text for every answered search says "No one has the
    // username "2BCDEF"" of a code, which no one claimed to be a username.
    expect(userSearchEmptyState("2bcdef", "2bcdef", null)).toEqual({
      kind: "none-found",
      text: 'No one has the invite code "2bcdef"',
    });
    // A text with both shapes asked both: it says both.
    expect(userSearchEmptyState("abc234", "abc234", null).text).toBe(
      'No one has the username or invite code "abc234"',
    );
    // A name that is no code keeps the username text.
    expect(noOneFoundText("maria")).toBe('No one has the username "maria"');
    expect(noOneHasCodeText(" 2BCDEF ")).toBe('No one has the invite code "2BCDEF"');
    expect(noOneHasUsernameOrCodeText(" @abc234 ")).toBe(
      'No one has the username or invite code "abc234"',
    );
    // "@2bcdef" is no code (the server reads the raw text) and no username (a letter first).
    expect(searchedAsPairCode("@2bcdef")).toBe(false);
    expect(searchedAsUsername("2bcdef")).toBe(false);
    expect(searchedAsUsername("abc234")).toBe(true);
    expect(searchedAsPairCode("abc234")).toBe(true);
    // The "O", "I", "0" and "1" are not in the alphabet.
    expect(searchedAsPairCode("ABCDE0")).toBe(false);
    expect(searchedAsPairCode("ABCDEI")).toBe(false);
  });

  it("the client's two shapes are the server's and the generator's", () => {
    const go = read("serverless/oramahost/usertag.go");
    expect(go).toContain(
      "(c >= 'A' && c <= 'H') || (c >= 'J' && c <= 'N') || (c >= 'P' && c <= 'Z') || (c >= '2' && c <= '9')",
    );
    expect(read("src/features/subscription/stealthCode.ts")).toContain("/^[A-HJ-NP-Z2-9]{6}$/");
    expect(read("src/shared/userSearchQuery.ts")).toContain("/^[A-HJ-NP-Z2-9]{6}$/");
    expect(read("src/shared/userSearchQuery.ts")).toContain("/^[A-Za-z][A-Za-z0-9_]{0,31}$/");
  });

  it("a search that did not happen never reads as 'no one'", () => {
    // MUTATION: ignoring the failure turns a refused search into "No one has the username".
    const failed = userSearchEmptyState(
      "maria",
      null,
      "Too many searches — try again in 7 minutes.",
    );
    expect(failed).toEqual({ kind: "failed", text: "Too many searches — try again in 7 minutes." });
    expect(userSearchEmptyState("", null, "Too many searches — try again later.").kind).toBe(
      "hint",
    );
  });

  it("the hook states an answer only after the stale guard, and clears it on a new search, a failure and a reset", () => {
    const text = read("src/presentation/hooks/useUsers.ts");
    const search = text.slice(text.indexOf("const searchUsers"), text.indexOf("const refresh ="));
    // MUTATION: setting it before the guard lets a superseded search mark an answer.
    expect(search.indexOf("setAnsweredQuery(trimmed)")).toBeGreaterThan(
      search.indexOf("requestSeqRef.current !== mySeq) return"),
    );
    expect(search.match(/setAnsweredQuery\(null\)/g)).toHaveLength(2);
    const reset = text.slice(text.indexOf("const resetUsers"));
    expect(reset.slice(0, reset.indexOf("}, []);"))).toContain("setAnsweredQuery(null)");
    expect(read("src/features/friends/components/UserSearchPanel.tsx")).toMatch(
      /userSearchEmptyState\(\s*searchFlow\.searchQuery,\s*answeredQuery,/,
    );
  });
});

describe("no client path asks for everyone", () => {
  function walk(dir: string, out: string[] = []): string[] {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full, out);
      else if (/\.(ts|tsx)$/.test(name)) out.push(full);
    }
    return out;
  }
  it("sends `user.search` only with a query that passed searchableUserQuery", () => {
    const offenders: string[] = [];
    for (const file of walk(join(ROOT, "src"))) {
      const text = readFileSync(file, "utf8");
      // An empty literal query is the browse that no longer exists.
      if (/"user\.search"[^)]*query:\s*(""|'')/s.test(text)) offenders.push(file);
      if (/query:\s*(""|'')\s*,\s*limit/.test(text)) offenders.push(file);
    }
    // MUTATION: restoring the empty-query browse in useUsers makes this list non-empty.
    expect(offenders).toEqual([]);
  });

  it("useUsers asks the server only through searchableUserQuery and privateLookup, never `user.search`", () => {
    const text = read("src/presentation/hooks/useUsers.ts");
    expect(text).toContain("searchableUserQuery(query)");
    // The lookup gets the checked, trimmed query, not the raw input.
    expect(text).toMatch(/privateLookup\(trimmed,/);
    // MUTATION: findById's old probe (the id as the query) spends a token on a call that cannot answer.
    expect(text).not.toContain('"user.search"');
    expect(text).not.toContain('"user.lookup"');
    // The lookup goes with no session (the anonymous invoke), never through the account's socket.
    expect(text).toContain("invoke: anonymousDirectoryInvoke");
    // The use case sends one evaluate and one find, each once: one token per query.
    const useCase = read("src/core/use-cases/directory/privateLookup.ts");
    expect(useCase.match(/\(\s*"directory\.evaluate",/g)).toHaveLength(1);
    expect(useCase.match(/\(\s*"directory\.find",/g)).toHaveLength(1);
  });

  it("a failed search is shown, not swallowed into an empty list", () => {
    const text = read("src/presentation/hooks/useUsers.ts");
    // MUTATION: a `.catch(() => [])` on the call makes a refused search read "no one".
    expect(read("src/core/use-cases/directory/privateLookup.ts")).not.toMatch(/\.catch\(/);
    expect(text).not.toMatch(/privateLookup[\s\S]{0,400}\.catch\(/);
    expect(read("src/features/friends/components/UserSearchPanel.tsx")).toContain(
      "userSearchFailureText(searchError)",
    );
  });
});
