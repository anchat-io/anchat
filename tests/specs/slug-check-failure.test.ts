/**
 * A public group's link that could not be checked is said by what failed. A suspended account's check is refused `ACCOUNT_SUSPENDED`, and no retry
 * changes that. Any other failure (no network, a server error) is worth trying again. Both
 * used to leave the field silent: the check never passed and nothing said why
 * (CreateGroupModal and GroupProfileScreen logged and reset to "idle").
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { ERROR_CODES, slugCheckFailureNote } from "@/shared/errorMessages";

const ROOT = join(__dirname, "../..");

describe("slug check failures", () => {
  it("names a suspension apart from a failure worth retrying", () => {
    const suspended = slugCheckFailureNote({ code: "ACCOUNT_SUSPENDED", message: "suspended" });
    const offline = slugCheckFailureNote({ code: "NETWORK_ERROR" });
    // MUTATION: one wording for both, and a suspended person is told to check the connection.
    expect(suspended).toContain("(GRP-045)");
    expect(suspended).toMatch(/suspended/);
    expect(offline).toContain("(GRP-046)");
    expect(offline).not.toMatch(/suspended/);
    expect(slugCheckFailureNote(new Error("boom"))).toBe(offline);
    expect(slugCheckFailureNote(null)).toBe(offline);
    // MUTATION: a code support cannot look up.
    expect(ERROR_CODES["GRP-045"]).toBeDefined();
    expect(ERROR_CODES["GRP-046"]).toBeDefined();
  });

  it.each([
    "src/features/chats/components/CreateGroupModal/CreateGroupModal.tsx",
    "src/features/profile/screens/GroupProfileScreen.tsx",
  ])("%s shows the failure instead of going silent", file => {
    const src = readFileSync(join(ROOT, file), "utf8");
    // MUTATION: the catch resetting the field to "idle" with nothing said.
    expect(src).toMatch(/setSlugCheckState\("failed"\);\s*setSlugError\(slugCheckFailureNote\(err\)\)/);
    // Every catch that touches the slug state, read to its end (braces counted), resets
    // nothing to "idle".
    for (const at of [...src.matchAll(/catch\s*(\(\w*\))?\s*\{/g)].map(m => m.index ?? 0)) {
      let depth = 0;
      let end = src.indexOf("{", at);
      for (; end < src.length; end++) {
        if (src[end] === "{") depth++;
        else if (src[end] === "}" && --depth === 0) break;
      }
      const body = src.slice(at, end);
      if (body.includes("setSlugCheckState")) expect(body).not.toContain('setSlugCheckState("idle")');
    }
  });

  it("a failed check is asked again at Create, and a failed save says why", () => {
    const create = readFileSync(
      join(ROOT, "src/features/chats/components/CreateGroupModal/CreateGroupModal.tsx"),
      "utf8",
    );
    // MUTATION: "try again" with no way to try again but editing the link.
    expect(create).toMatch(/if \(state === "failed"\) state = await runSlugCheck\(slug\)/);
    expect(create).toContain('showAlert("Link not checked"');
    const edit = readFileSync(join(ROOT, "src/features/profile/screens/GroupProfileScreen.tsx"), "utf8");
    expect(edit).toContain('showAlert("Handle not saved", slugCheckFailureNote(err))');
  });
});
