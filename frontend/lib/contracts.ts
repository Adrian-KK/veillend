// Contract ABIs (extracted from the compiled Hardhat artifacts in ../artifacts)
// and the deployed addresses written by scripts/deploy.ts.
import type { Abi, Address } from "viem";
import abis from "@/config/abis.json";
import addressesJson from "@/config/addresses.json";

export const lendingPoolAbi = abis.LendingPool as Abi;
export const m2LeveragePoolAbi = abis.M2LeveragePool as Abi;
export const yieldVaultAbi = abis.MockYieldVault as Abi;
export const confidentialTokenAbi = abis.ConfidentialToken as Abi;
export const erc20Abi = abis.MockERC20 as Abi;
export const wethAbi = abis.WETH9 as Abi; // canonical WETH9: deposit() payable, withdraw(uint256), ERC20 reads
export const priceFeedAbi = abis.MockPriceFeed as Abi; // latestPrice()/decimals() — shared with OracleAdapter
export const rateEpochAbi = abis.RateEpoch as Abi;

export interface DeployedAddresses {
  chainId: number;
  network: string;
  deployer: Address;
  weth: Address;
  usdc: Address;
  cWETH: Address;
  cUSDC: Address;
  priceFeed: Address;
  rateEpoch: Address;
  lendingPool: Address;
  rateEpochM1: Address;
  lendingPoolM1: Address;
  vaultM2: Address;
  shareTokenM2: Address;
  lendingPoolM2: Address;
  rateEpochM2: Address;
}

export const addresses = addressesJson as DeployedAddresses;

const ZERO = "0x0000000000000000000000000000000000000000";

// The placeholder config ships with zero addresses; a real deploy overwrites it.
export const isDeployed = addresses.lendingPool !== ZERO;

// The confidential assets this stack supports. Each maps to an underlying
// ERC-20 and its confidential wrapper (see the tokens map in actions.ts).
export type Asset = "WETH" | "USDC";

// Confidential wrapper symbol for an asset, e.g. "WETH" -> "cWETH".
export function wrapperSymbol(asset: Asset) {
  return `c${asset}`;
}

export type MarketId = "M0" | "M1" | "M2";

// A market borrows one confidential asset against another posted as collateral.
// M0/M1 share the oracle, LLTV, and epoch parameters; they differ only in which
// pool they route through and which asset is collateral vs. debt.
//
// M2 is the leverage market: the collateral is the yield-vault share cvcUSDC
// (minted by depositing cUSDC into the vault) and both the debt and the lent
// asset are cUSDC. Its optional fields carry the leverage-only wiring: the vault
// (which is also the share token), the collateral display symbol, the collateral
// ERC-7984 token used to approve the pool, and a flag that turns on the leverage
// forms. ETH is only ever a display quote here; M2 health never reads the oracle.
export interface Market {
  id: MarketId;
  name: string; // short label shown in the switcher, e.g. "M0"
  pool: Address; // pool contract for this market
  rateEpoch: Address; // RateEpoch feeding this market's borrow rate
  collateral: Asset; // underlying asset family of the collateral (for the debt leg reuse)
  debt: Asset; // asset borrowed (and supplied as liquidity)
  vault?: Address; // MockYieldVault — present only on the leverage market
  collateralSymbol?: string; // display symbol for the collateral, e.g. "cvcUSDC"
  collateralToken?: Address; // ERC-7984 collateral token to approve as pool operator
  leverage?: boolean; // enables the open/reduce leverage forms
}

export const MARKET_IDS = ["M0", "M1", "M2"] as const;

export const markets: Record<MarketId, Market> = {
  M0: {
    id: "M0", name: "M0",
    pool: addresses.lendingPool, rateEpoch: addresses.rateEpoch,
    collateral: "WETH", debt: "USDC",
  },
  M1: {
    id: "M1", name: "M1",
    pool: addresses.lendingPoolM1, rateEpoch: addresses.rateEpochM1,
    collateral: "USDC", debt: "WETH",
  },
  M2: {
    id: "M2", name: "M2",
    pool: addresses.lendingPoolM2, rateEpoch: addresses.rateEpochM2,
    // The debt leg is cUSDC (the "USDC" wrapper); the collateral is the vault share.
    collateral: "USDC", debt: "USDC",
    vault: addresses.vaultM2,
    collateralSymbol: "cvcUSDC",
    collateralToken: addresses.shareTokenM2,
    leverage: true,
  },
};

// Display symbol for a market's collateral: the leverage market overrides the
// plain wrapper symbol with its vault-share symbol (cvcUSDC).
export function collateralSymbol(market: Market) {
  return market.collateralSymbol ?? wrapperSymbol(market.collateral);
}

// Display symbol for a market's debt (and lent) asset.
export function debtSymbol(market: Market) {
  return wrapperSymbol(market.debt);
}

// ERC-7984 token addresses are needed to approve the pool as an operator before
// it pulls collateral or debt. The leverage market overrides the collateral token.
export function collateralTokenAddress(market: Market) {
  return market.collateralToken ?? tokenWrappers[market.collateral];
}

export function debtTokenAddress(market: Market) {
  return tokenWrappers[market.debt];
}

const tokenWrappers: Record<Asset, Address> = {
  WETH: addresses.cWETH,
  USDC: addresses.cUSDC,
};

// Confidential ERC-7984 tokens in this stack are normalised to 6 decimals by the
// wrapper, so "normal units" entered in the UI map to 6-decimal integer amounts.
export const CONFIDENTIAL_DECIMALS = 6;
export const PRICE_DECIMALS = 8;
