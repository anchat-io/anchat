/**
 * The friend search looks up on SUBMIT only.
 *
 * Every `user.lookup` spends one unit of the caller's budget, and a lookup per
 * keystroke spent a new account's whole hour on one typed name. Typing sends
 * nothing; a submit sends exactly one lookup. The behaviour is the controller's
 * (`searchSubmit.ts`, which the modal is a thin shell over); the wiring — typing
 * never reaches `searchUsers`, the field's search key and the Search button
 * submit, the hook holds no debounce — is held by reading the search panel's source (UserSearchPanel, which the modal hosts).
 */
import fs from "node:fs";
import path from "node:path";

import { createSearchSubmit } from "@/features/friends/searchSubmit";

const SRC = path.join(__dirname, "..", "..", "src");
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8");

function harness() {
  const searched: string[] = [];
  const spinner: boolean[] = [];
  let resets = 0;
  const pending: Array<() => void> = [];
  const submit = createSearchSubmit({
    search: q => {
      searched.push(q);
      return new Promise<void>(resolve => pending.push(resolve));
    },
    reset: () => {
      resets++;
    },
    setSearching: s => {
      spinner.push(s);
    },
  });
  return {
    submit,
    searched,
    spinner,
    resets: () => resets,
    answer: async () => {
      pending.shift()?.();
      await Promise.resolve();
      await Promise.resolve();
    },
  };
}

describe("typing sends nothing, a submit sends exactly one lookup", () => {
  it("typing any number of characters asks the server nothing", () => {
    // MUTATION: onType calling search (the old per-keystroke lookup).
    const h = harness();
    for (let i = 0; i < 12; i++) h.submit.onType();
    expect(h.searched).toEqual([]);
  });

  it("typing drops the stale result (reset) each time", () => {
    const h = harness();
    h.submit.onType();
    h.submit.onType();
    expect(h.resets()).toBe(2);
  });

  it("a submit sends exactly one lookup with what was typed", () => {
    const h = harness();
    expect(h.submit.onSubmit("maria")).toBe(true);
    expect(h.searched).toEqual(["maria"]);
  });

  it("a second submit while one is in flight sends nothing more (a double tap costs one unit)", async () => {
    // MUTATION: the in-flight guard dropped.
    const h = harness();
    h.submit.onSubmit("maria");
    expect(h.submit.onSubmit("maria")).toBe(false);
    expect(h.searched).toEqual(["maria"]);
    await h.answer();
    // Once answered, a new submit is a new lookup.
    expect(h.submit.onSubmit("maria")).toBe(true);
    expect(h.searched).toEqual(["maria", "maria"]);
  });

  it("an empty or blank query is never submitted", () => {
    // MUTATION: the searchable check dropped — a blank lookup would reach the server.
    const h = harness();
    for (const q of ["", "  ", "@", " @ "]) expect(h.submit.onSubmit(q)).toBe(false);
    expect(h.searched).toEqual([]);
  });

  it("typing while a lookup is in flight drops it: the spinner stops and a new submit is allowed", async () => {
    // MUTATION: onType not clearing the in-flight lookup — the old answer would repaint a stale result.
    const h = harness();
    h.submit.onSubmit("mar");
    h.submit.onType();
    expect(h.spinner.at(-1)).toBe(false);
    expect(h.submit.onSubmit("maria")).toBe(true);
    expect(h.searched).toEqual(["mar", "maria"]);
    // The dropped lookup answering late does not clear the newer one's spinner.
    await h.answer();
    expect(h.spinner.at(-1)).toBe(true);
    await h.answer();
    expect(h.spinner.at(-1)).toBe(false);
  });

  it("closing the sheet drops the lookup and the result", () => {
    const h = harness();
    h.submit.onSubmit("maria");
    h.submit.onClose();
    expect(h.spinner.at(-1)).toBe(false);
    expect(h.resets()).toBe(1);
  });
});

describe("the search panel's wiring (the modal and the Search screen host it)", () => {
  const modal = read("features/friends/components/UserSearchPanel.tsx");

  it("typing goes through onType, which never reaches searchUsers", () => {
    // MUTATION: searchUsers called from handleSearchChange.
    const handler = modal.slice(
      modal.indexOf("const handleSearchChange"),
      modal.indexOf("const handleSubmitSearch"),
    );
    expect(handler).toContain("submit.onType()");
    expect(handler).not.toMatch(/searchUsers/);
    // Nothing else in the modal calls it directly either: the controller is the only caller.
    expect(modal.match(/searchUsers\(/g)).toHaveLength(1);
  });

  it("the field submits with the search key, and a Search button submits too", () => {
    // MUTATION: returnKeyType or onSubmitEditing dropped; the button removed.
    expect(modal).toContain('returnKeyType="search"');
    expect(modal).toContain("onSubmitEditing={handleSubmitSearch}");
    expect(modal).toMatch(/onPress=\{handleSubmitSearch\}[\s\S]*accessibilityLabel="Search"/);
  });

  it("PrivateTextInput passes both props through to the field (they are not forced traits)", () => {
    const traits = read("ui/PrivateTextInput/privateInputTraits.ts");
    const forced = traits.slice(traits.indexOf("export type ForcedTraitProp"));
    expect(forced.slice(0, forced.indexOf(";"))).not.toMatch(/returnKeyType|onSubmitEditing/);
    expect(read("ui/PrivateTextInput/PrivateTextInput.tsx")).toContain("{...props}");
  });

  it("useUsers holds no debounce: the one lookup is not delayed", () => {
    // MUTATION: the 300 ms timer back.
    expect(read("presentation/hooks/useUsers.ts")).not.toMatch(/debounceTimerRef|setTimeout\(/);
  });
});
