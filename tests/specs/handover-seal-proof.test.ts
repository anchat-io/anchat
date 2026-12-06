/**
 * The seal-time proof of a hand-over:
 *
 *  - `handoverProofNeed`, in order: its own door run out is refused for good
 *    (`handover-door-expired`); the peer naming the very door it hands settles it unsent
 *    (`already-held`); the door the peer named covering `STATED_DOOR_MARGIN_MS` seals plain; else a
 *    door-bearing hand-over proves its own door, and a statement is refused
 *    (`statement-uncovered`);
 *  - `rosterHandshakeOf(…, required)`: a required proof rides as `0x06` or is
 *    `RosterProofUnfitError` — never a bare `0x04`;
 *  - `handedDoorProof`: the door form of the door handed, whatever the floor.
 *
 * The scheduler's use of them (no prekey claimed before the local preconditions, a reseal that
 * rides the unanswered session) is `deposit-scheduler.test.ts`; the receiver's admission by the
 * door form only is `full-recovery-roster-proof.test.ts`.
 */
import { STATED_DOOR_MARGIN_MS } from "@/config/deliveryTiming";
import { handoverProofNeed } from "@/infrastructure/delivery/DepositScheduler";
import {
  handedDoorProof,
  rosterHandshakeOf,
  RosterProofUnfitError,
} from "@/infrastructure/delivery/rosterProofSource";
import { DEPOSIT_KIND, readRosterHandshakeBody } from "@/data/crypto/v2/deposit";
import { ENVELOPE_HANDSHAKE } from "@/data/crypto/v2/directEnvelope";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const NOW = 30_000_000;
const MARGIN = STATED_DOOR_MARGIN_MS / 60_000;
const HANDED = { doorId: "h".repeat(32), expiresMin: NOW + 7 * 1440 };
const OTHER = "a".repeat(32);
const need = (
  stated: Array<{ doorId: string; expiresMin: number }>,
  handed: { doorId: string; expiresMin: number } | null = HANDED,
) => handoverProofNeed({ handed, stated, nowMin: NOW, marginMin: MARGIN });

describe("handoverProofNeed", () => {
  it("no door of ours stated: the proof is required", () => {
    // MUTATION (decided from our own record): a door on record the peer never opened counts.
    expect(need([])).toBe("proof-required");
  });

  it("the stated door with the margin left seals plain; one running out sooner does not", () => {
    // The steady state: an on-time renewal finds ≥ 23 h on the stated door.
    expect(need([{ doorId: OTHER, expiresMin: NOW + 23 * 60 }])).toBe("none");
    expect(need([{ doorId: OTHER, expiresMin: NOW + MARGIN }])).toBe("none");
    // MUTATION (the epoch as the bar): two thirds of renewals forced, a session and a
    //   one-time prekey per contact device every epoch.
    expect(need([{ doorId: OTHER, expiresMin: NOW + MARGIN - 1 }])).toBe("proof-required");
  });

  it("the peer naming the very door it hands: settled unsent", () => {
    // MUTATION (step 2 after 3, or the handed door ignored): a resealed hand-over the peer
    //   already holds starts a second session.
    expect(need([{ doorId: HANDED.doorId, expiresMin: HANDED.expiresMin }])).toBe("already-held");
  });

  it("its own door run out by the seal: refused, whatever is stated", () => {
    // MUTATION (sealed anyway): a proof naming a dead door, refused by the peer for good.
    expect(need([], { ...HANDED, expiresMin: NOW })).toBe("door-expired");
    expect(need([{ doorId: HANDED.doorId, expiresMin: NOW }], { ...HANDED, expiresMin: NOW })).toBe(
      "door-expired",
    );
  });

  it("a statement: plain when covered, refused when not — never forced", () => {
    expect(need([{ doorId: OTHER, expiresMin: NOW + 2 * MARGIN }], null)).toBe("none");
    // MUTATION (a statement forced like a door): a session for a word with no door to prove by.
    expect(need([], null)).toBe("statement-uncovered");
    expect(need([{ doorId: OTHER, expiresMin: NOW + MARGIN - 1 }], null)).toBe(
      "statement-uncovered",
    );
  });
});

describe("a required proof rides as 0x06 or not at all", () => {
  const envelope = Uint8Array.of(ENVELOPE_HANDSHAKE, 1, 2, 3);
  const TOKEN = "fresh-door.mac";

  it("the door form of the handed door, whatever the floor the peer said", () => {
    const proof = handedDoorProof(
      { links: [{} as never], doorToken: "older.mac", floor: 2, head: 4 },
      TOKEN,
      9,
    );
    expect(proof).toEqual({ links: [], doorToken: TOKEN, floor: 2, head: 4 });
    // At our head (nothing prepared): the door form all the same.
    expect(handedDoorProof(null, TOKEN, 9)).toEqual({
      links: [],
      doorToken: TOKEN,
      floor: 9,
      head: 9,
    });
    const sealed = rosterHandshakeOf(proof, envelope, "alice", "alice-1", true);
    expect(sealed.kind).toBe(DEPOSIT_KIND.ROSTER_HANDSHAKE);
    expect(readRosterHandshakeBody(sealed.body).proof).toEqual({ form: "door", doorToken: TOKEN });
  });

  it("required with no door to carry: RosterProofUnfitError, never a bare handshake", () => {
    const none = { links: [], doorToken: null, floor: 1, head: 1 };
    // MUTATION (the warn-and-0x04 fallback for a required proof): the hand-over goes bare, and a
    //   peer holding no stated door of ours can never judge it.
    expect(() => rosterHandshakeOf(none, envelope, "alice", "alice-1", true)).toThrow(
      RosterProofUnfitError,
    );
    // Not required: the old rule stands, a plain 0x04 said by name.
    expect(rosterHandshakeOf(none, envelope, "alice", "alice-1").kind).toBe(DEPOSIT_KIND.HANDSHAKE);
  });
});
