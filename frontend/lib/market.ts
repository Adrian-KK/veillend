import type { Address, PublicClient } from "viem";
import { priceFeedAbi, rateEpochAbi, yieldVaultAbi, type Market } from "./contracts";
import { poolAbi } from "./actions";

export async function readMarket(client: PublicClient, market: Market) {
  const pool = { address: market.pool, abi: poolAbi(market) };
  const blockNumber = await client.getBlockNumber();
  const [feed, epochContract, lltv] = await Promise.all([
    client.readContract({ ...pool, functionName: "priceFeed", blockNumber }),
    client.readContract({ ...pool, functionName: "rateEpoch", blockNumber }),
    client.readContract({ ...pool, functionName: "lltv", blockNumber }),
  ]);

  const price = { address: feed as Address, abi: priceFeedAbi, blockNumber };
  const rate = { address: epochContract as Address, abi: rateEpochAbi, blockNumber };
  const [ethPrice, priceDecimals, epoch, borrowRate] = await Promise.all([
    client.readContract({ ...price, functionName: "latestPrice" }),
    client.readContract({ ...price, functionName: "decimals" }),
    client.readContract({ ...rate, functionName: "currentEpoch" }),
    client.readContract({ ...rate, functionName: "currentRate" }),
  ]);

  // The leverage market's health uses the vault's redemption index, not the ETH
  // oracle. Read the live index so the card reflects the activation switch
  // (100 -> 101) rather than a hard-coded value; ETH stays a display-only quote.
  const shareIndex = market.vault
    ? (await client.readContract({
        address: market.vault, abi: yieldVaultAbi, functionName: "shareIndex", blockNumber,
      }) as bigint)
    : undefined;

  return {
    lltv: lltv as bigint,
    ethPrice: ethPrice as bigint,
    priceDecimals: priceDecimals as number,
    epoch: epoch as bigint,
    borrowRate: borrowRate as bigint,
    shareIndex,
  };
}
