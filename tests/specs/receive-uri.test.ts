/**
 * The Receive QR. Base names its chain (EIP-681 with the
 * chain id), Ethereum stays the bare mainnet form, Bitcoin and Solana keep theirs.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { receiveNetworkNote, receiveUri, sharedAddressText } from "@/features/wallet/receiveUri";

const ADDR = "0x0000000000000000000000000000000000000001";

it("Base carries its chain id", () => {
  // MUTATION: Base back to the bare form (a scanning wallet reads it as Ethereum).
  expect(receiveUri("Base", ADDR)).toBe(`ethereum:${ADDR}@8453`);
});
it("Ethereum stays the bare mainnet URI", () => {
  expect(receiveUri("Ethereum", ADDR)).toBe(`ethereum:${ADDR}`);
});
it("Bitcoin and Solana keep their schemes", () => {
  expect(receiveUri("Bitcoin", "bc1qxyz")).toBe("bitcoin:bc1qxyz");
  expect(receiveUri("Solana", "SoL1")).toBe("solana:SoL1");
});
it("the sheet draws its QR from it", () => {
  const src = readFileSync(
    join(__dirname, "../../src/features/wallet/components/ReceiveSheet.tsx"),
    "utf8",
  );
  expect(src).toContain("receiveUri(chainLabel, walletAddress)");
});

describe("one EVM address receives on Ethereum and Base", () => {
  const NOTE =
    "This address receives on both Ethereum and Base. In the wallet that sends, check the network: what is sent on Base arrives on Base.";
  it("the Ethereum and Base tabs say so under the address", () => {
    expect(receiveNetworkNote("Ethereum")).toBe(NOTE);
    // MUTATION: only "Ethereum" in receiveNetworkNote — the Base tab says nothing.
    expect(receiveNetworkNote("Base")).toBe(NOTE);
  });
  it("Solana and Bitcoin say nothing", () => {
    expect(receiveNetworkNote("Solana")).toBeNull();
    expect(receiveNetworkNote("Bitcoin")).toBeNull();
  });
  it("the shared text names the network it was shared for", () => {
    expect(sharedAddressText("Base", ADDR)).toBe(`My Base wallet address: ${ADDR}`);
    expect(sharedAddressText("Ethereum", ADDR)).toBe(`My Ethereum wallet address: ${ADDR}`);
  });
  it("the sheet draws both", () => {
    const src = readFileSync(
      join(__dirname, "../../src/features/wallet/components/ReceiveSheet.tsx"),
      "utf8",
    );
    // MUTATION: the note's Text removed from the sheet.
    expect(src).toContain("{receiveNetworkNote(chainLabel)}</Text>");
    expect(src).toContain("message: sharedAddressText(chainLabel, walletAddress)");
  });
});
