/**
 * What the person is told after an unblock (`unblockText`): what happened to the connection,
 * never a bare "unblocked" over a contact that stays silent.
 */
import { unblockText } from "@/presentation/utils/unblockText";

describe("the unblock says what happened to the connection", () => {
  it("each outcome has its own words, with the name the screen shows", () => {
    // MUTATION (one fixed text): a friend who cannot be reached is told nothing.
    expect(unblockText("reconnecting", "Tony")).toBe(
      "Unblocked. You'll be reconnected with Tony shortly.",
    );
    expect(unblockText("needs-pair", "Tony")).toBe(
      "Unblocked. To talk again, add Tony by username or pair code.",
    );
    expect(unblockText("retry-later", "Tony")).toBe(
      "Unblocked. Reconnecting with Tony will be tried again when you're online.",
    );
    expect(unblockText("unblocked", "Tony")).toBe("Unblocked.");
    expect(unblockText("not-blocked", "Tony")).toBe("Unblocked.");
  });
});
