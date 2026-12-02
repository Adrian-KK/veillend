import { readFileSync, writeFileSync } from "node:fs";
import { getCreateAddress } from "ethers";
import addresses from "../frontend/config/addresses.json";
import { LendingPool__factory, OracleAdapter__factory, RateEpoch__factory } from "../typechain-types";
import { configPath, confirm, poolReadback, positionHandles, readState, reportError, saveState, sepoliaSigner } from "./m1-sepolia";
import type { MarketState } from "./m1-sepolia";

async function main() {
  const signer = await sepoliaSigner();
  const m0 = LendingPool__factory.connect(addresses.lendingPool, signer);
  const oracle = OracleAdapter__factory.connect(addresses.priceFeed, signer);
  if (await oracle.latestPrice() <= 0n) throw new Error("The shared oracle returned a zero price");
  const state: MarketState = readState() ?? { m0: await positionHandles(m0, signer.address), transactions: {} };
  state.m0Pool ??= await poolReadback(m0);
  saveState(state);

  const rateReceipt = await confirm(state, "Deploy RateEpoch M1", async () =>
    (await new RateEpoch__factory(signer).deploy(45)).deploymentTransaction()!);
  const rateEpochM1 = rateReceipt.contractAddress;
  if (!rateEpochM1 || rateEpochM1 === addresses.rateEpoch) throw new Error("Expected an independent RateEpoch");
  state.rateEpochM1 = rateEpochM1;
  saveState(state);

  const poolReceipt = await confirm(state, "Deploy LendingPool M1", async () => {
    const nonce = await signer.getNonce("pending");
    const standalone = getCreateAddress({ from: signer.address, nonce });
    const pool = await new LendingPool__factory(signer).deploy(
      addresses.cUSDC, addresses.cWETH, addresses.priceFeed, rateEpochM1, false, standalone, { nonce },
    );
    return pool.deploymentTransaction()!;
  });
  const lendingPoolM1 = poolReceipt.contractAddress;
  if (!lendingPoolM1 || lendingPoolM1 === addresses.lendingPool) throw new Error("Expected a separate M1 pool");
  state.lendingPoolM1 = lendingPoolM1;
  saveState(state);

  const pool = LendingPool__factory.connect(lendingPoolM1, signer);
  const rate = RateEpoch__factory.connect(rateEpochM1, signer);
  const block = { blockTag: poolReceipt.blockNumber };
  const [lltv, priceFeed, rateEpoch, currentEpoch, currentRate, collateralToken, debtToken, collateralIsPriced] =
    await Promise.all([pool.lltv(block), pool.priceFeed(block), pool.rateEpoch(block), rate.currentEpoch(block),
      rate.currentRate(block), pool.collateralToken(block), pool.debtToken(block), pool.collateralIsPriced(block)]);
  if (lltv !== 80n || priceFeed !== addresses.priceFeed || rateEpoch !== rateEpochM1 || currentEpoch !== 0n ||
      currentRate !== 45n || collateralToken !== addresses.cUSDC || debtToken !== addresses.cWETH || collateralIsPriced) {
    throw new Error("M1 on-chain configuration verification failed");
  }
  console.log({ lendingPoolM1, rateEpochM1, lltv, priceFeed, currentEpoch, currentRate, collateralToken, debtToken,
    collateralIsPriced });

  const config = JSON.parse(readFileSync(configPath, "utf8"));
  writeFileSync(configPath, JSON.stringify({ ...config, lendingPoolM1, rateEpochM1 }, null, 2) + "\n");
}

main().catch(reportError);
