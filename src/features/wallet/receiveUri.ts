/**
 * The payment URI a Receive QR encodes.
 *
 * Base is an EVM chain with its own id: an EIP-681 URI without one reads as
 * Ethereum mainnet in a scanning wallet, so a Base QR could send the payer to the
 * wrong network. `ethereum:<addr>@8453` names it. Ethereum stays the bare form
 * (mainnet is the default), and Bitcoin and Solana keep their schemes.
 *
 * Pure — tested in tests/specs/receive-uri.test.ts.
 */

const BASE_CHAIN_ID = 8453;

export function receiveUri(chainLabel: string, address: string): string {
  if (chainLabel === "Base") return `ethereum:${address}@${BASE_CHAIN_ID}`;
  if (chainLabel === "Ethereum") return `ethereum:${address}`;
  if (chainLabel === "Bitcoin") return `bitcoin:${address}`;
  return `solana:${address}`;
}

/**
 * The line under an Ethereum or Base address: one address receives
 * on both networks, and what arrives where is decided by the network the payer's
 * wallet sends on. Null for Solana and Bitcoin.
 */
export function receiveNetworkNote(chainLabel: string): string | null {
  // MUTATION: only "Ethereum" — the Base tab, where the payer is likeliest to pick the wrong network, says nothing.
  if (chainLabel === "Ethereum" || chainLabel === "Base") {
    return "This address receives on both Ethereum and Base. In the wallet that sends, check the network: what is sent on Base arrives on Base.";
  }
  return null;
}

/** The text the Share button hands the system sheet: it names the network it was shared for. */
export function sharedAddressText(chainLabel: string, address: string): string {
  return `My ${chainLabel} wallet address: ${address}`;
}
