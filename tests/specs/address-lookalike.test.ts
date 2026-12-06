/**
 * When one address is made to look like another (src/shared/addressLookalike.ts). A real case on Ethereum mainnet: the
 * friend at 0x6a3561CC…Fb23, the bait at 0x6a352334…fb23.
 */
import { canonicalAddress, findLookalike, isLookalike } from "@/shared/addressLookalike";

const FRIEND = "0x6a3561CCE134e88a455E4E0789DA0B20EC8DFb23";
const BAIT = "0x6a35233401491064dc382b100210331cfb7efb23";

// Solana: 44 base58 characters, built so only the edges are chosen.
const solana = (head: string, tail: string) =>
  head + "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopq".slice(0, 44 - head.length - tail.length) + tail;
const SOL_KNOWN = solana("9xQe", "VFin");

describe("EVM", () => {
  it("the owner's bait looks like the friend's address", () => {
    expect(isLookalike("evm", BAIT, FRIEND)).toBe(true);
    expect(isLookalike("evm", FRIEND, BAIT)).toBe(true);
  });

  it("an address is never a lookalike of itself, in any spelling", () => {
    // MUTATION: drop the "different address" test and every exact match is flagged.
    expect(isLookalike("evm", FRIEND, FRIEND)).toBe(false);
    expect(isLookalike("evm", FRIEND, FRIEND.toLowerCase())).toBe(false);
    expect(isLookalike("evm", FRIEND.toUpperCase().replace("0X", "0x"), FRIEND)).toBe(false);
  });

  it("compares the edges in any case", () => {
    expect(isLookalike("evm", BAIT.toUpperCase().replace("0X", "0x"), FRIEND)).toBe(true);
  });

  it("the edges are four characters after the 0x, on both sides", () => {
    const base = "0x1234" + "a".repeat(32) + "5678";
    expect(isLookalike("evm", base, "0x1234" + "b".repeat(32) + "5678")).toBe(true);
    // One character off at the head, one at the tail.
    expect(isLookalike("evm", base, "0x1235" + "b".repeat(32) + "5678")).toBe(false);
    expect(isLookalike("evm", base, "0x1234" + "b".repeat(32) + "5679")).toBe(false);
    // The 0x is not one of the four: "0x12" + "34.." are compared from the 3rd character.
    expect(isLookalike("evm", base, "0x0234" + "b".repeat(32) + "5678")).toBe(false);
  });

  it("what is not an EVM address never looks like one", () => {
    expect(isLookalike("evm", "", FRIEND)).toBe(false);
    expect(isLookalike("evm", "0x6a35…fb23", FRIEND)).toBe(false);
    expect(isLookalike("evm", "Jupiter", "Jupiter")).toBe(false);
    expect(isLookalike("evm", FRIEND + "0", BAIT)).toBe(false);
  });
});

describe("Solana", () => {
  it("same first and last four, a different address", () => {
    const bait = solana("9xQe", "VFin").replace("ABCD", "ZZZZ");
    expect(bait).not.toBe(SOL_KNOWN);
    expect(isLookalike("solana", bait, SOL_KNOWN)).toBe(true);
  });

  it("the edges compare in any case: an eye does not tell 9xQe from 9xqe", () => {
    // MUTATION: compare the edges exactly again.
    expect(isLookalike("solana", solana("9xqe", "VFin"), SOL_KNOWN)).toBe(true);
    expect(isLookalike("solana", solana("9xQe", "vfin"), SOL_KNOWN)).toBe(true);
  });

  it("the address itself compares exactly: another case is another address", () => {
    expect(canonicalAddress("solana", SOL_KNOWN)).toBe(SOL_KNOWN);
    expect(isLookalike("solana", solana("9xQe", "VFin"), SOL_KNOWN)).toBe(false);
  });

  it("the same address is not its own lookalike", () => {
    expect(isLookalike("solana", SOL_KNOWN, SOL_KNOWN)).toBe(false);
  });

  it("an EVM address is not read as Solana, nor the other way", () => {
    expect(isLookalike("solana", BAIT, FRIEND)).toBe(false);
    expect(isLookalike("evm", SOL_KNOWN, solana("9xQe", "VFin").replace("ABCD", "ZZZZ"))).toBe(
      false,
    );
  });
});

describe("findLookalike", () => {
  it("names the known address it imitates, as it was given", () => {
    expect(findLookalike("evm", BAIT, ["0x" + "1".repeat(40), FRIEND])).toBe(FRIEND);
  });

  it("is null for an address that IS known, and for one that resembles none", () => {
    expect(findLookalike("evm", FRIEND, [FRIEND])).toBeNull();
    expect(findLookalike("evm", BAIT, ["0x" + "1".repeat(40)])).toBeNull();
    expect(findLookalike("evm", BAIT, [])).toBeNull();
  });
});

describe("Bitcoin", () => {
  const FRIEND_BTC = "bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh";
  const bait = "bc1qxy2k" + "q".repeat(30) + "0wlh";

  it("bech32: the four after bc1 and its version, and the last four", () => {
    // MUTATION: no Bitcoin rule (the kind returns null).
    expect(isLookalike("bitcoin", bait, FRIEND_BTC)).toBe(true);
    // The shared bc1q is not an edge: only "xy2k" and "0wlh" are.
    expect(isLookalike("bitcoin", "bc1qxy2j" + "q".repeat(30) + "0wlh", FRIEND_BTC)).toBe(false);
  });

  it("bech32 is one case: an upper-case spelling is the same address, not a lookalike", () => {
    expect(isLookalike("bitcoin", FRIEND_BTC.toUpperCase(), FRIEND_BTC)).toBe(false);
    expect(canonicalAddress("bitcoin", FRIEND_BTC.toUpperCase())).toBe(FRIEND_BTC);
    expect(isLookalike("bitcoin", bait.toUpperCase(), FRIEND_BTC)).toBe(true);
    // Mixed case is no bech32 address.
    expect(canonicalAddress("bitcoin", "bc1QXY2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh")).toBeNull();
  });

  it("another witness version or a legacy address does not look like a bech32 one", () => {
    expect(isLookalike("bitcoin", "bc1pxy2k" + "q".repeat(30) + "0wlh", FRIEND_BTC)).toBe(false);
    expect(isLookalike("bitcoin", "1xy2k" + "Q".repeat(25) + "0wlh", FRIEND_BTC)).toBe(false);
  });

  it("legacy base58: the version character, then four and four", () => {
    const legacy = "1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2";
    const legacyBait = "1BvBM" + "x".repeat(25) + "NVN2";
    expect(isLookalike("bitcoin", legacyBait, legacy)).toBe(true);
    expect(isLookalike("bitcoin", "3BvBM" + "x".repeat(25) + "NVN2", legacy)).toBe(false);
  });
});
