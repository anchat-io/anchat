/**
 * Address poisoning in Activity.
 *
 * On a phone, on Ethereum mainnet: right after sending 5 ANYONE to a
 * friend at 0x6a3561CC…Fb23, a bot emitted an ANYONE `Transfer` of 0 FROM the
 * owner's address TO 0x6a352334…fb23. Activity drew it as "you sent 0 ANYONE to
 * 0x6a35…fb23" — the row the attack needs, so the lookalike gets copied for the
 * next send.
 *
 * Covers the mapping of both hooks (useEvmActivity.parseTransfer,
 * useSolanaActivity.parseHeliusTx), the lookalike mark, and that a friend is
 * matched by the exact address only.
 */
// The hooks reach the network through walletRpc, which pulls in the whole
// composition root; only the pure mapping is under test here.
jest.mock("@/features/wallet/rpc/walletRpc", () => ({
  evmRpc: jest.fn(),
  evmChainName: jest.fn(),
  solanaRpc: jest.fn(),
  solanaParse: jest.fn(),
}));
// The kept known-recipient set is read and written through the infra; neither is
// under test here.
jest.mock("@/infrastructure/infraLifecycle", () => ({ appInfraState: () => ({ state: "none" }) }));
jest.mock("@/presentation/hooks/useInfraReactivity", () => ({ useInfra: () => null }));

import { parseTransfer, type AlchemyTransfer } from "@/features/wallet/hooks/useEvmActivity";
import { parseHeliusTx, type ActivityItem } from "@/features/wallet/hooks/useSolanaActivity";
import { counterpartyView, markLookalikes } from "@/features/wallet/activityLookalike";
import { friendForCounterparty } from "@/features/wallet/sendRecipient";
import type { FriendWallet } from "@/features/wallet/hooks/useFriendWallets";

const ME = "0x31f8334155ef7d834d61d3c7e6fdf6d095653df1";
const FRIEND = "0x6a3561CCE134e88a455E4E0789DA0B20EC8DFb23";
const BAIT = "0x6a35233401491064dc382b100210331cfb7efb23";
const BOT = "0xd6434d157f254276d69ede3bd9fc805482206908";
const TOKEN = "0x0000000000000000000000000000000000000abc";

function erc20(over: Partial<AlchemyTransfer>): AlchemyTransfer {
  return {
    blockNum: "0x18fe0cf",
    hash: "0x" + "ab".repeat(32),
    from: ME,
    to: FRIEND,
    value: 5,
    asset: "ANYONE",
    category: "erc20",
    rawContract: { address: TOKEN, decimal: "0x12", value: "0x4563918244f40000" },
    metadata: { blockTimestamp: "2026-10-19T10:00:00.000Z" },
    ...over,
  };
}

describe("EVM mapping", () => {
  it("a real send is a row", () => {
    const item = parseTransfer(erc20({}), ME, 1);
    expect(item).toMatchObject({ direction: "out", counterparty: FRIEND, amount: "5" });
  });

  it("the owner's bait — zero from my address to the lookalike — is not drawn", () => {
    // MUTATION: map every transfer to a row again.
    const bait = erc20({
      hash: "0xca8a33be",
      from: ME,
      to: BAIT,
      value: 0,
      rawContract: { address: TOKEN, decimal: "0x12", value: "0x0" },
    });
    expect(parseTransfer(bait, ME, 1)).toBeNull();
  });

  it("zero is proven by the raw amount, whatever Alchemy computed", () => {
    expect(
      parseTransfer(erc20({ value: null, rawContract: { address: TOKEN, value: "0x00" } }), ME, 1),
    ).toBeNull();
    // A decimals-less token: Alchemy has no value, the raw amount is not zero.
    expect(
      parseTransfer(erc20({ value: null, rawContract: { address: TOKEN, value: "0x01" } }), ME, 1),
    ).not.toBeNull();
  });

  it("an incoming zero from a stranger is not a receive either", () => {
    const t = erc20({ from: BOT, to: ME, value: 0, rawContract: { address: TOKEN, value: "0x0" } });
    expect(parseTransfer(t, ME, 1)).toBeNull();
  });

  it("a zero native transfer and a zero ERC-1155 are not drawn; an NFT is", () => {
    expect(
      parseTransfer(
        erc20({ category: "external", asset: "ETH", value: 0, rawContract: { value: "0x0" } }),
        ME,
        1,
      ),
    ).toBeNull();
    expect(
      parseTransfer(
        erc20({
          category: "erc1155",
          value: null,
          erc1155Metadata: [{ tokenId: "0x1", value: "0x0" }],
        }),
        ME,
        1,
      ),
    ).toBeNull();
    expect(
      parseTransfer(erc20({ category: "erc721", value: null, rawContract: undefined }), ME, 1),
    ).toMatchObject({ amount: "1" });
  });

  it("an amount that is absent is not taken for zero", () => {
    expect(parseTransfer(erc20({ value: null, rawContract: undefined }), ME, 1)).not.toBeNull();
  });
});

const SOL_ME = "GraUjrFEA5J4n25cX3pxZ2QNdZGjKkB2wyCWpVCGLdXP";
const SOL_FRIEND = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const SOL_BAIT = "9xQe" + "Z".repeat(36) + "VFin";
const MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

function heliusTx(tokenTransfers: any[], nativeTransfers: any[] = []): any {
  return {
    signature: "sig1",
    timestamp: 1_760_000_000,
    fee: 5000,
    feePayer: SOL_ME,
    type: "TRANSFER",
    tokenTransfers,
    nativeTransfers,
  };
}

describe("Solana mapping", () => {
  it("a real token send is a row", () => {
    const item = parseHeliusTx(
      heliusTx([
        { fromUserAccount: SOL_ME, toUserAccount: SOL_FRIEND, tokenAmount: 5, mint: MINT },
      ]),
      SOL_ME,
    );
    expect(item).toMatchObject({ direction: "out", counterparty: SOL_FRIEND, amount: "5" });
  });

  it("a zero-value token transfer is not drawn", () => {
    // MUTATION: leave the zero transfers in the list.
    const bait = heliusTx([
      { fromUserAccount: SOL_ME, toUserAccount: SOL_BAIT, tokenAmount: 0, mint: MINT },
    ]);
    expect(parseHeliusTx(bait, SOL_ME)).toBeNull();
  });

  it("a zero transfer does not hide, or stand in for, the real one beside it", () => {
    const item = parseHeliusTx(
      heliusTx([
        { fromUserAccount: SOL_ME, toUserAccount: SOL_BAIT, tokenAmount: 0, mint: MINT },
        { fromUserAccount: SOL_ME, toUserAccount: SOL_FRIEND, tokenAmount: 7, mint: MINT },
      ]),
      SOL_ME,
    );
    expect(item).toMatchObject({ counterparty: SOL_FRIEND, amount: "7" });
  });
});

function row(over: Partial<ActivityItem>): ActivityItem {
  return {
    hash: "h",
    timestamp: 1,
    direction: "in",
    counterparty: BAIT,
    tokenSymbol: "ANYONE",
    amount: "3",
    status: "confirmed",
    explorerUrl: "https://etherscan.io/tx/h",
    ...over,
  };
}

describe("the lookalike mark", () => {
  // A send this account signed (knownRecipients.ts): only such a row makes an address known.
  const sentToFriend = row({
    hash: "s",
    direction: "out",
    counterparty: FRIEND,
    amount: "5",
    signedByAccount: true,
  });

  it("dust in from a lookalike of an address sent to is marked with that address", () => {
    // MUTATION: never set lookalikeOf.
    const [, dust] = markLookalikes([sentToFriend, row({ hash: "d" })], "evm");
    expect(dust.lookalikeOf).toBe(FRIEND);
  });

  it("the very address sent to is not marked — in or out, in any case", () => {
    const rows = markLookalikes(
      [
        sentToFriend,
        row({ hash: "in", counterparty: FRIEND }),
        row({ hash: "low", counterparty: FRIEND.toLowerCase() }),
      ],
      "evm",
    );
    expect(rows.map(r => r.lookalikeOf)).toEqual([undefined, undefined, undefined]);
  });

  it("nothing is known before an address has been sent to", () => {
    const rows = [row({ hash: "d" })];
    expect(markLookalikes(rows, "evm")).toEqual(rows);
  });

  it("a swap's venue and an empty counterparty are left alone", () => {
    const rows = markLookalikes(
      [
        sentToFriend,
        row({ direction: "swap", counterparty: "JUPITER" }),
        row({ counterparty: "" }),
      ],
      "evm",
    );
    expect(rows[1].lookalikeOf).toBeUndefined();
    expect(rows[2].lookalikeOf).toBeUndefined();
  });

  it("works on Solana addresses, compared exactly", () => {
    const rows = markLookalikes(
      [
        row({ hash: "s", direction: "out", counterparty: SOL_FRIEND, signedByAccount: true }),
        row({ hash: "d", counterparty: SOL_BAIT }),
      ],
      "solana",
    );
    expect(rows[1].lookalikeOf).toBe(SOL_FRIEND);
  });

  it("a marked row is named as suspicious and never by its own address", () => {
    const [, dust] = markLookalikes([sentToFriend, row({ hash: "d" })], "evm");
    const view = counterpartyView(dust, "0x6a…5233");
    expect(view.suspicious).toBe(true);
    expect(view.text).toBe("Suspicious: looks like 0x6a35…Fb23");
    expect(view.text).not.toContain(BAIT.slice(6, 12));
    expect(counterpartyView(sentToFriend, "@maria")).toEqual({ text: "@maria", suspicious: false });
  });
});

describe("a friend is matched by the exact address only", () => {
  const friend: FriendWallet = {
    userId: "maria",
    username: "maria",
    handle: "",
    displayName: "Maria",
    profilePictureUrl: null,
    avatarEncryptionKey: null,
    isCustomAvatar: false,
    conversationId: "dm-maria",
    addresses: { ETH: FRIEND, SOL: SOL_FRIEND },
  };

  it("the lookalike is not the friend, on either chain", () => {
    expect(friendForCounterparty([friend], BAIT)).toBeUndefined();
    expect(friendForCounterparty([friend], SOL_BAIT)).toBeUndefined();
  });

  it("the friend's own address is, in any case on EVM", () => {
    expect(friendForCounterparty([friend], FRIEND.toLowerCase())?.userId).toBe("maria");
    expect(friendForCounterparty([friend], SOL_FRIEND)?.userId).toBe("maria");
  });
});
