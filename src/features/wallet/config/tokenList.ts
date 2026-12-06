/**
 * ERC-20 Token List for EVM chains
 * Popular tokens with contract addresses, decimals, and icon URLs.
 * Icons from TrustWallet assets CDN.
 */

interface TokenConfig {
  symbol: string;
  name: string;
  decimals: number;
  /** Contract address per chain ID (1=mainnet, 137=polygon, 42161=arbitrum) */
  addresses: Record<number, string>;
  iconUrl: string;
}

const TRUST_CDN =
  "https://raw.githubusercontent.com/trustwallet/assets/master/blockchains/ethereum/assets";

export const EVM_TOKENS: TokenConfig[] = [
  {
    symbol: "USDT",
    name: "Tether USD",
    decimals: 6,
    addresses: {
      1: "0xdAC17F958D2ee523a2206206994597C13D831ec7",
      137: "0xc2132D05D31c914a87C6611C10748AEb04B58e8F",
      42161: "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9",
    },
    iconUrl: `${TRUST_CDN}/0xdAC17F958D2ee523a2206206994597C13D831ec7/logo.png`,
  },
  {
    symbol: "USDC",
    name: "USD Coin",
    decimals: 6,
    addresses: {
      1: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
      137: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359",
      42161: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
      8453: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    },
    iconUrl: `${TRUST_CDN}/0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48/logo.png`,
  },
  {
    symbol: "DAI",
    name: "Dai Stablecoin",
    decimals: 18,
    addresses: {
      1: "0x6B175474E89094C44Da98b954EedeAC495271d0F",
      137: "0x8f3Cf7ad23Cd3CaDbD9735AFf958023239c6A063",
      42161: "0xDA10009cBd5D07dd0CeCc66161FC93D7c9000da1",
      8453: "0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb",
    },
    iconUrl: `${TRUST_CDN}/0x6B175474E89094C44Da98b954EedeAC495271d0F/logo.png`,
  },
  {
    symbol: "WBTC",
    name: "Wrapped BTC",
    decimals: 8,
    addresses: {
      1: "0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599",
      137: "0x1BFD67037B42Cf73acF2047067bd4F2C47D9BfD6",
      42161: "0x2f2a2543B76A4166549F7aaB2e75Bef0aefC5B0f",
    },
    iconUrl: `${TRUST_CDN}/0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599/logo.png`,
  },
  {
    symbol: "WETH",
    name: "Wrapped Ether",
    decimals: 18,
    addresses: {
      1: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
      137: "0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619",
      42161: "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1",
      8453: "0x4200000000000000000000000000000000000006",
    },
    iconUrl: `${TRUST_CDN}/0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2/logo.png`,
  },
  {
    symbol: "LINK",
    name: "Chainlink",
    decimals: 18,
    addresses: {
      1: "0x514910771AF9Ca656af840dff83E8264EcF986CA",
      137: "0x53E0bca35eC356BD5ddDFebbD1Fc0fD03FaBad39",
      42161: "0xf97f4df75117a78c1A5a0DBb814Af92458539FB4",
    },
    iconUrl: `${TRUST_CDN}/0x514910771AF9Ca656af840dff83E8264EcF986CA/logo.png`,
  },
  {
    symbol: "UNI",
    name: "Uniswap",
    decimals: 18,
    addresses: {
      1: "0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984",
      137: "0xb33EaAd8d922B1083446DC23f610c2567fB5180f",
      42161: "0xFa7F8980b0f1E64A2062791cc3b0871572f1F7f0",
    },
    iconUrl: `${TRUST_CDN}/0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984/logo.png`,
  },
  {
    symbol: "AAVE",
    name: "Aave",
    decimals: 18,
    addresses: {
      1: "0x7Fc66500c84A76Ad7e9c93437bFc5Ac33E2DDaE9",
      137: "0xD6DF932A45C0f255f85145f286eA0b292B21C90B",
      42161: "0xba5DdD1f9d7F570dc94a51479a000E3BCE967196",
    },
    iconUrl: `${TRUST_CDN}/0x7Fc66500c84A76Ad7e9c93437bFc5Ac33E2DDaE9/logo.png`,
  },
  {
    symbol: "MATIC",
    name: "Polygon",
    decimals: 18,
    addresses: {
      1: "0x7D1AfA7B718fb893dB30A3aBc0Cfc608AaCfeBB0",
    },
    iconUrl: `${TRUST_CDN}/0x7D1AfA7B718fb893dB30A3aBc0Cfc608AaCfeBB0/logo.png`,
  },
  {
    symbol: "ARB",
    name: "Arbitrum",
    decimals: 18,
    addresses: {
      42161: "0x912CE59144191C1204E64559FE8253a0e49E6548",
    },
    iconUrl:
      "https://raw.githubusercontent.com/trustwallet/assets/master/blockchains/arbitrum/info/logo.png",
  },
];
