/**
 * A group's key fan-out never addresses a member from a roster the
 * refresh left behind what the server announced, and says which of three facts
 * it met: the refresh never answered, the roster is held and behind, or nothing
 * is held at all.
 *
 * `trustFor` is the adapter's one door to a member's roster for a sender-key
 * distribution, an archive answer and a hand-over. The refresh itself is stood
 * in for (it is tested on its own); what this is about is what the adapter does
 * with the answer.
 */
jest.mock("@/core/use-cases/peerTrust/refreshPeerTrust", () => ({
  ...jest.requireActual("@/core/use-cases/peerTrust/refreshPeerTrust"),
  refreshPeerTrust: jest.fn(),
}));

import { GroupMessageCryptoAdapter } from "@/infrastructure/crypto/GroupMessageCryptoAdapter";
import { LapsedCopyRechecks } from "@/infrastructure/crypto/LapsedCopyRechecks";
import { refreshPeerTrust } from "@/core/use-cases/peerTrust/refreshPeerTrust";
import { logger } from "@/infrastructure/logger";
import { RpcError } from "@/infrastructure/sync/types";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { listing, testAccount, wireOf } from "../helpers/rosterChain";

const mockRefresh = refreshPeerTrust as jest.Mock;

const PEER = "22222222-2222-4222-8222-222222222222";
const peer = testAccount(PEER, 2);
const head = listing(peer, ["android-peer"]);

function setup(announced: number, opts: { advanceTo?: number } = {}) {
  const row = {
    peer_user_id: PEER,
    roster_version: head.rosterVersion,
    ...wireOf(head),
    expires_at: head.expiresAt,
    fetched_at: "2026-09-24T00:00:00.000Z",
    announced_version: announced,
  };
  const config = {
    selfUserId: "me",
    selfDeviceId: "ios-me",
    peerTrust: {
      findAccountIdentity: async () => ({ account_public_key: toBase64(peer.identity.publicKey) }),
      findRoster: async () => row,
    },
    serverTime: { nowMs: () => Date.parse("2026-09-26T00:00:00.000Z") },
    lapsedRechecks: new LapsedCopyRechecks(),
    db: {},
    rpc: {},
    sessions: {},
    rosterRevokedIds: {},
  };
  mockRefresh.mockImplementation(async () => {
    if (opts.advanceTo !== undefined) row.roster_version = opts.advanceTo;
    return { anchor: "matched", roster: "unchanged", rosterVersion: null };
  });
  const crypto = new GroupMessageCryptoAdapter(async () => config as never);
  const outcome = () =>
    (
      crypto as unknown as {
        memberTrustOutcome: (u: string, c: unknown) => Promise<{ kind: string }>;
      }
    ).memberTrustOutcome(PEER, config);
  const trustFor = () =>
    (crypto as unknown as { trustFor: (u: string, c: unknown) => Promise<unknown> }).trustFor(
      PEER,
      config,
    );
  return { outcome, trustFor };
}

beforeEach(() => mockRefresh.mockReset());

describe("a member is never addressed from a roster behind its announcement", () => {
  it("reports 'behind', and addresses nobody, when the refresh left the copy behind", async () => {
    // MUTATION: dropping the post-refresh judgement returns the stale roster.
    const warn = jest.spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const h = setup(head.rosterVersion + 2);
      expect(await h.outcome()).toEqual({ kind: "behind" });
      expect(await h.trustFor()).toBeNull();
      expect(warn).toHaveBeenCalledWith(
        "groupCrypto.member_roster_unusable",
        expect.objectContaining({ userId: PEER, fact: "PeerRosterBehindError" }),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("addresses the member once the refresh brought the copy level", async () => {
    const h = setup(head.rosterVersion + 2, { advanceTo: head.rosterVersion + 2 });
    expect(await h.outcome()).toMatchObject({ kind: "trust" });
  });

  it("does not refresh a member whose roster is current", async () => {
    const h = setup(head.rosterVersion);
    expect(await h.outcome()).toMatchObject({ kind: "trust" });
    expect(mockRefresh).not.toHaveBeenCalled();
  });

  it("lets a refresh that never answered through as it is, named in the log", async () => {
    // Not 'behind' and not 'none': no answer was received. The caller's send is
    // retried as a transient, and the log says the refresh failed.
    const warn = jest.spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const down = new RpcError({ code: "NOT_CONNECTED", message: "offline", retryable: true });
      const h = setup(head.rosterVersion + 2);
      mockRefresh.mockRejectedValue(down);
      await expect(h.outcome()).rejects.toBe(down);
      expect(warn).toHaveBeenCalledWith(
        "peerRoster.refresh_failed",
        expect.objectContaining({ peerUserId: PEER, error: "NOT_CONNECTED" }),
      );
    } finally {
      warn.mockRestore();
    }
  });
});
