/**
 * The "Group member" / "User" label of a person whose profile this
 * device does not hold answers a tap with an explanation, through the app's own alert.
 * The decision is ONE helper (`isMissingProfilePlaceholder`), the texts live in the
 * formatter's module, and the bubble's sender name reaches the alert through both.
 * MemberItem is deliberately unchanged: its whole row is already a tap (member sheet /
 * owner transfer), and a name tap there would steal it.
 */
import fs from "node:fs";
import path from "node:path";

import {
  isMissingProfilePlaceholder,
  NAME_NOT_SHARED_MESSAGE,
  NAME_NOT_SHARED_TITLE,
} from "@/shared/formatters/userDisplay";

const SRC = path.join(__dirname, "..", "..", "src");
const read = (rel: string) =>
  fs
    .readFileSync(path.join(SRC, rel), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`])\/\/.*$/gm, "$1");

const stub = {
  display_name: null,
  username: null,
  handle_verified_for: null,
  profile_state: "profile-grant-missing",
};

describe("isMissingProfilePlaceholder", () => {
  it("is true only for no name, no verified handle and profile-grant-missing", () => {
    // MUTATION: state not compared / name or handle not considered.
    expect(isMissingProfilePlaceholder(stub)).toBe(true);
    expect(isMissingProfilePlaceholder({ ...stub, username: "x" })).toBe(true); // a claim, not a handle
    expect(isMissingProfilePlaceholder({ ...stub, display_name: "Marta" })).toBe(false);
    expect(
      isMissingProfilePlaceholder({ ...stub, username: "marta", handle_verified_for: "marta" }),
    ).toBe(false);
    expect(isMissingProfilePlaceholder({ ...stub, profile_state: "profile-key-stale" })).toBe(
      false,
    );
    expect(isMissingProfilePlaceholder({ ...stub, profile_state: null })).toBe(false);
    expect(isMissingProfilePlaceholder({ ...stub, username: "[deleted]" })).toBe(false);
    expect(isMissingProfilePlaceholder(null)).toBe(false);
    expect(isMissingProfilePlaceholder(undefined)).toBe(false);
  });
});

describe("the explanation", () => {
  it("says why the name is missing", () => {
    expect(NAME_NOT_SHARED_TITLE).toBe("Name not shared yet");
    expect(NAME_NOT_SHARED_MESSAGE).toBe(
      "This member's name is shared only by their own device. It appears when they next open AnChat.",
    );
  });

  it("the texts live in the formatter and nowhere else in src", () => {
    // MUTATION: a screen writing the title or message inline.
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.(ts|tsx)$/.test(e.name)) {
          const rel = path.relative(SRC, p);
          if (rel === path.join("shared", "formatters", "userDisplay.ts")) continue;
          const code = fs.readFileSync(p, "utf8");
          if (
            code.includes(NAME_NOT_SHARED_TITLE) ||
            code.includes("shared only by their own device")
          )
            offenders.push(rel);
        }
      }
    };
    walk(SRC);
    expect(offenders).toEqual([]);
  });
});

describe("the bubble's sender name", () => {
  const code = read(path.join("ui", "MessageBubble", "MessageBubble.tsx"));

  it("is a button only through the helper, and shows the alert with the shared texts", () => {
    // MUTATION: the helper bypassed, the alert from react-native, inline texts.
    expect(code).toMatch(/isMissingProfilePlaceholder\(senderUser\)\s*\?\s*\(\s*<Pressable/);
    expect(code).toMatch(/import \{ showAlert \} from "@\/shared\/alert"/);
    expect(code).toMatch(/showAlert\(NAME_NOT_SHARED_TITLE, NAME_NOT_SHARED_MESSAGE\)/);
    expect(code).toMatch(/accessibilityRole="button"\s+accessibilityHint=/);
  });
});

describe("MemberItem", () => {
  it("adds no tap target of its own (the row already opens something)", () => {
    const code = read(path.join("features", "profile", "components", "MemberItem.tsx"));
    expect(code).not.toMatch(/NAME_NOT_SHARED/);
    expect((code.match(/<Pressable/g) ?? []).length).toBe(1);
  });
});
