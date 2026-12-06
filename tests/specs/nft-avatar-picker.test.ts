/**
 * The NFT avatar is CHOSEN in a picker of the person's own NFTs,
 * never the first one found; the chosen NFT's image reaches the avatar through
 * the one own-avatar path (`chooseOwnAvatarUrl` → `mockReplaceOwnAvatar`, kind
 * "url"); nothing chosen writes nothing.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  applyNftAvatarChoice,
  nftAvatarCandidates,
  offersNftAvatar,
  type OwnNft,
} from "@/shared/nftAvatarChoice";

const mockReplaceOwnAvatar = jest.fn(async () => undefined);
jest.mock("@/core/use-cases/profile/ownAvatar", () => ({
  replaceOwnAvatar: (...args: unknown[]) => (mockReplaceOwnAvatar as jest.Mock)(...args),
}));
jest.mock("@/infrastructure/CompositionRoot", () => ({
  getLocalFirstInfra: () => ({ db: "db", userRepo: "users", outboxRepo: "outbox" }),
}));
jest.mock("@/data/attachments/AttachmentManager", () => ({ getAttachmentManager: jest.fn() }));
jest.mock("@/data/attachments/outgoingFiles", () => ({ discardPendingAvatarFiles: jest.fn() }));

const nft = (over: Partial<OwnNft> = {}): OwnNft => ({
  contractAddress: "asset-1",
  tokenId: "",
  chain: "solana",
  name: "One",
  imageUri: "https://img.example/1.png",
  ...over,
});

describe("the picker offers the wallet's NFTs that have an image the profile can name", () => {
  it("keeps https images, in the wallet's order, each NFT once", () => {
    const got = nftAvatarCandidates([
      nft(),
      nft({ contractAddress: "asset-2", imageUri: "ipfs://bafy" }),
      nft({ contractAddress: "asset-3", imageUri: "http://plain.example/x.png" }),
      nft({ contractAddress: "asset-4", imageUri: null }),
      nft({
        contractAddress: "0xabc",
        tokenId: "7",
        chain: 1,
        imageUri: "https://img.example/7.png",
      }),
      nft(), // the same NFT twice
    ]);
    expect(got.map(c => c.key)).toEqual(["solana:asset-1:", "1:0xabc:7"]);
    expect(got[1].imageUri).toBe("https://img.example/7.png");
  });
});

describe("a choice reaches the avatar write only when it is made", () => {
  const candidates = nftAvatarCandidates([
    nft(),
    nft({ contractAddress: "asset-2", imageUri: "https://img.example/2.png" }),
  ]);

  it("the chosen NFT's image is written, once", async () => {
    const write = jest.fn(async () => undefined);
    await expect(applyNftAvatarChoice("solana:asset-2:", candidates, write)).resolves.toBe(true);
    // MUTATION: the first candidate written whatever was chosen — the old "first one found".
    expect(write.mock.calls).toEqual([["https://img.example/2.png"]]);
  });

  it("nothing chosen, or a key that is not shown, writes nothing", async () => {
    const write = jest.fn(async () => undefined);
    await expect(applyNftAvatarChoice(null, candidates, write)).resolves.toBe(false);
    await expect(applyNftAvatarChoice("solana:elsewhere:", candidates, write)).resolves.toBe(false);
    expect(write).not.toHaveBeenCalled();
  });

  it("a failed write reaches the picker, which stays open", async () => {
    await expect(
      applyNftAvatarChoice("solana:asset-1:", candidates, async () => {
        throw new Error("disk full");
      }),
    ).rejects.toThrow("disk full");
  });

  it("chooseOwnAvatarUrl hands the image to mockReplaceOwnAvatar as an external url, no key, nothing to upload", async () => {
    const { chooseOwnAvatarUrl } = await import("@/features/settings/services/ownAvatarActions");
    await applyNftAvatarChoice("solana:asset-1:", candidates, url =>
      chooseOwnAvatarUrl("user-1", url),
    );
    expect(mockReplaceOwnAvatar).toHaveBeenCalledTimes(1);
    expect((mockReplaceOwnAvatar.mock.calls[0] as unknown[])[0]).toEqual({
      userId: "user-1",
      choice: { kind: "url", url: "https://img.example/1.png" },
    });
  });
});

describe("Choose an NFT is offered only when there is one to choose", () => {
  it("none held: not offered", () => {
    expect(offersNftAvatar([], false, false)).toBe(false);
  });
  it("only NFTs with no usable image: not offered", () => {
    expect(
      offersNftAvatar([nft({ imageUri: null }), nft({ imageUri: "ipfs://x" })], false, false),
    ).toBe(false);
  });
  it("still reading, nothing held yet: not offered", () => {
    expect(offersNftAvatar([], true, false)).toBe(false);
  });
  it("one to choose: offered, even while a refresh reads", () => {
    expect(offersNftAvatar([nft()], false, false)).toBe(true);
    expect(offersNftAvatar([nft()], true, false)).toBe(true);
  });
  it("the read failed: offered, for the picker says it failed", () => {
    expect(offersNftAvatar([], false, true)).toBe(true);
  });
});

describe("the wiring, read from the source", () => {
  const read = (rel: string) => readFileSync(join(__dirname, "..", "..", "src", rel), "utf8");

  it("a wallet generated in this signup is never read for NFTs, so none is offered", () => {
    // MUTATION: the new wallet read anyway — a failed read (iOS) offers
    // "Choose an NFT" for a wallet that cannot hold one.
    expect(read("features/auth/components/AvatarForm.tsx")).toContain(
      "useOwnNftsBeforeAccount(walletIsNew ? null : walletAddress)",
    );
    // A wallet is new exactly when this signup generated its phrase.
    expect(read("features/auth/screens/LoginScreen.tsx")).toContain(
      "walletIsNew={generatedMnemonic !== null}",
    );
    // With no address there is nothing to read and nothing to offer.
    expect(offersNftAvatar([], false, false)).toBe(false);
  });

  it("the picker writes only through applyNftAvatarChoice", () => {
    const src = read("ui/NftAvatarPicker/NftAvatarPicker.tsx");
    expect(src).toContain("applyNftAvatarChoice(selected, candidates, onConfirm)");
    // Confirm is disabled until something is chosen.
    expect(src).toMatch(/disabled=\{!selected \|\| saving\}/);
  });

  it("Settings: the picker's confirmed image goes through chooseOwnAvatarUrl", () => {
    const src = read("features/settings/components/ProfileHero/ProfileHero.tsx");
    expect(src).toContain("<WalletNftAvatarPicker");
    expect(src).toMatch(/onConfirm=\{handleNftChosen\}/);
    expect(src).toMatch(/handleNftChosen[\s\S]*chooseOwnAvatarUrl\(user\.user_id, imageUri\)/);
    // MUTATION: the old reset that took the first NFT of a fixed collection.
    expect(src).not.toMatch(/getNftOwnershipInfo|handleResetToNft/);
  });

  it("Settings reads the wallet's own NFT list and offers the picker only for one", () => {
    const src = read("features/settings/components/ProfileHero/ProfileHero.tsx");
    expect(src).toContain("useCachedNFTs()");
    expect(src).toContain("offersNftAvatar(nfts, nftsLoading, nftsFailed)");
    expect(src).toMatch(/\.\.\.\(offersNft \? \[\{ text: "Choose an NFT"/);
  });

  it("Signup offers the picker only for one", () => {
    const form = read("features/auth/components/AvatarForm.tsx");
    expect(form).toContain("offersNftAvatar(nftRead.nfts, nftRead.loading, nftRead.failed)");
    expect(form).toContain("{walletAddress && offersNft && !nftUri && (");
  });

  it("Signup: an NFT choice is its url, written by chooseOwnAvatarUrl; a picture is sealed and uploaded", () => {
    const flow = read("features/auth/hooks/useAuthFlow.ts");
    expect(flow).toMatch(
      /choice\.kind === "picture"\) await chooseOwnAvatarPicture\(userId, choice\.uri\)/,
    );
    expect(flow).toMatch(/else await chooseOwnAvatarUrl\(userId, choice\.url\)/);
    // MUTATION: the first NFT found seeded as the avatar at sign-in, before any choice.
    expect(flow).not.toMatch(/getNftOwnershipInfo|nftImageUri/);
    const form = read("features/auth/components/AvatarForm.tsx");
    expect(form).toContain("<SignupNftAvatarPicker");
    expect(form).toContain('{ kind: "nft", url: nftUri }');
  });
});
