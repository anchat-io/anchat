/**
 * What signing an admission came to (`signAdmissionAsThisAccount`)
 * — four facts, never one `null`. The one that matters most is the line between
 * "not yet" and "never": an admission retried forever that will never sign holds
 * a newcomer in limbo, and one failed that would have signed a moment later
 * tells an admin their action failed when nothing was wrong.
 *
 * RULE FOR THIS FILE: every case traces to that line, or to the scar in
 * `admissionSigning.ts` (a signature not possible at the tap was never tried
 * again).
 */
jest.mock("@/state/stores/authStore", () => ({
  authStore: { getState: () => mockAuth },
}));
jest.mock("@/data/crypto/v2/selfAccountIdentity", () => ({
  getSelfAccountPublicKey: async () => mockSelfKey,
}));
jest.mock("@/data/crypto/mnemonic/SeedStorage", () => ({
  SeedStorage: { loadSeed: async () => mockSeed },
}));
// The admission signs with the account identity kept apart from the seed.
jest.mock("@/data/crypto/v2/accountIdentityStore", () => ({
  ...jest.requireActual("@/data/crypto/v2/accountIdentityStore"),
  loadAccountIdentity: async () => {
    const { deriveAccountIdentity } = jest.requireActual("@/data/crypto/v2/accountIdentity");
    return mockSeed ? deriveAccountIdentity(mockSeed) : null;
  },
}));
jest.mock("@/core/use-cases/groupState/extendGroupState", () => ({
  extendGroupState: jest.fn(),
}));

import { extendGroupState } from "@/core/use-cases/groupState/extendGroupState";
import {
  recordOwnAdmissionLinkAsThisAccount,
  signAdmissionAsThisAccount,
} from "@/infrastructure/crypto/groupStateSigning";
import { RpcError } from "@/infrastructure/sync/types";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";

runRngHealthCheck();

let mockAuth: { userId: string | null; rootId: string | null };
let mockSelfKey: Uint8Array | null;
let mockSeed: Uint8Array | null;
const mockExtend = extendGroupState as jest.Mock;

beforeEach(() => {
  mockAuth = { userId: "admin-1", rootId: "root-1" };
  mockSelfKey = new Uint8Array(32).fill(1);
  mockSeed = new Uint8Array(32).fill(2);
  mockExtend.mockReset();
});

const sign = () => signAdmissionAsThisAccount("g1", ["newcomer"], {} as never);

describe("signing an admission", () => {
  it("hands back the link, built for the members admitted", async () => {
    const link = { seq: 4, link_blob: "b", author_sig: "s", created_at: "t" };
    mockExtend.mockImplementation(async (input: { timing?: { head_fetch_ms: number } }) => {
      // The extension fills the signing's clock.
      if (input.timing) input.timing.head_fetch_ms = 12;
      return { kind: "built", seq: 4, link };
    });
    expect(await sign()).toEqual({
      kind: "signed",
      link,
      // No identity fetched: not run, null — never a 0 that reads as measured.
      timing: { head_fetch_ms: 12, peer_trust_ms: null, peer_trust_fetches: 0 },
    });
    expect(mockExtend.mock.calls[0][0]).toMatchObject({
      conversationId: "g1",
      add: ["newcomer"],
      deliver: "return",
      // Never a current member, judged on the head's own fetch.
      addOnlyAdmitted: true,
    });
  });

  it("waits, not fails, while the seed cannot be read — the scar", async () => {
    mockSeed = null;
    expect((await sign()).kind).toBe("retry");
    expect(mockExtend).not.toHaveBeenCalled();
  });

  it("waits while the head cannot be read", async () => {
    mockExtend.mockRejectedValue(
      new RpcError({ code: "TIMEOUT", message: "slow", retryable: true }),
    );
    expect((await sign()).kind).toBe("retry");
  });

  it("waits while the group's own genesis has not reached the server", async () => {
    mockExtend.mockResolvedValue({ kind: "unverifiable", reason: "served-chain-empty" });
    expect((await sign()).kind).toBe("retry");
  });

  it("will never sign on a chain this device cannot verify", async () => {
    mockExtend.mockResolvedValue({ kind: "unverifiable", reason: "served-chain-forked" });
    expect(await sign()).toEqual({ kind: "cannot", reason: "served-chain-forked" });
  });

  it("will never sign for a member whose identity does not exist", async () => {
    mockExtend.mockRejectedValue(new Error("extendGroupState: no account identity for newcomer"));
    expect((await sign()).kind).toBe("cannot");
  });

  it("will never sign what the server refuses outright", async () => {
    mockExtend.mockRejectedValue(
      new RpcError({ code: "AUTH_FORBIDDEN", message: "not a participant", retryable: false }),
    );
    expect(await sign()).toEqual({ kind: "cannot", reason: "refused: AUTH_FORBIDDEN" });
  });

  it("is already recorded when everyone it admits is a current member — nothing to sign", async () => {
    // Another admin's approval landed first: the head's own read leaves the
    // newcomer out (`addOnlyAdmitted`), and nothing is left to add.
    mockExtend.mockResolvedValue({ kind: "unchanged" });
    // MUTATION: `unchanged` read as `cannot` — the admin is told nobody was
    // added, of a member the group holds.
    expect(await sign()).toEqual({ kind: "already-recorded" });
  });

  it("will never sign an admission of nobody, whatever the extension would answer", async () => {
    mockExtend.mockResolvedValue({ kind: "unchanged" });
    // MUTATION: the empty-admission guard dropped — admitting nobody reads as recorded.
    expect(await signAdmissionAsThisAccount("g1", [], {} as never)).toEqual({
      kind: "cannot",
      reason: "empty-admission",
    });
  });

  it("goes unlinked only into a group that has no chain at all", async () => {
    mockExtend.mockResolvedValue({ kind: "no-chain" });
    expect(await sign()).toEqual({ kind: "unlinked", reason: "no-chain" });
  });
});

describe("keeping an acknowledged admission's link", () => {
  const keep = () =>
    recordOwnAdmissionLinkAsThisAccount("g1", { seq: 4 }, { server_seq: 6 }, {} as never);

  it("keeps nothing, by name, with no signed-in account", async () => {
    mockAuth = { userId: null, rootId: null };
    await expect(keep()).resolves.toEqual({ kind: "skipped", reason: "no-account" });
  });

  it("keeps nothing, by name, with no account identity on this device", async () => {
    mockSelfKey = null;
    await expect(keep()).resolves.toEqual({ kind: "skipped", reason: "no-account" });
  });
});
