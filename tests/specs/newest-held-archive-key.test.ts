/**
 * Which key a newcomer to a public group is pushed.
 *
 * Seen on phones: the owner's phone created a public group and
 * wrote; the key reached the owner's second phone, which read everything. That
 * second phone then added a member — and pushed nothing ("none-yet"), because it
 * looked for the key bound for writing (only the minting device has one) or a
 * key for the head as it stood (the addition had just moved it). The newcomer
 * waited on a phone that was switched off.
 *
 * RULE FOR THIS FILE: every case traces to that test or to the reason the
 * answer is read from the chain rather than from `created_at`.
 */
import { newestHeldArchiveKey } from "@/core/use-cases/archive/newestHeldArchiveKey";

const H1 = "head-1";
const H2 = "head-2";
const H3 = "head-3";

const key = (key_id: string, group_state_hash: string | null, created_at: string) => ({
  key_id,
  group_state_hash,
  created_at,
});

describe("the key a newcomer is pushed", () => {
  it("is the received key of an era the addition has already moved past", () => {
    // The second phone holds K1 for H1; the addition made the head H2.
    expect(newestHeldArchiveKey([key("K1", H1, "2026-10-03T14:38:00Z")], [H1, H2])).toBe("K1");
  });

  it("is the newest ERA's, however late an older one was collected", () => {
    // A received key's created_at is when it arrived here, not when it was made.
    expect(
      newestHeldArchiveKey(
        [key("K2", H2, "2026-10-03T10:00:00Z"), key("K1", H1, "2026-10-03T12:00:00Z")],
        [H1, H2, H3],
      ),
    ).toBe("K2");
  });

  it("is never a key whose era this device cannot place", () => {
    expect(
      newestHeldArchiveKey(
        [
          key("UNKNOWN", null, "2026-10-03T13:00:00Z"),
          key("FOREIGN", "other", "2026-10-03T13:00:00Z"),
        ],
        [H1, H2],
      ),
    ).toBeNull();
    expect(
      newestHeldArchiveKey(
        [key("K1", H1, "2026-10-03T10:00:00Z"), key("UNKNOWN", null, "2026-10-03T13:00:00Z")],
        [H1, H2],
      ),
    ).toBe("K1");
  });

  it("is nothing when nothing is held", () => {
    expect(newestHeldArchiveKey([], [H1])).toBeNull();
  });

  it("is the later collected of two keys minted at one head", () => {
    expect(
      newestHeldArchiveKey(
        [key("EARLY", H2, "2026-10-03T10:00:00Z"), key("LATE", H2, "2026-10-03T11:00:00Z")],
        [H1, H2],
      ),
    ).toBe("LATE");
  });
});
