import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import type { ContractTransactionResponse } from "ethers";
import { ethers, network } from "hardhat";
import addresses from "../frontend/config/addresses.json";
import type { LendingPool } from "../typechain-types";

export const configPath = join(__dirname, "../frontend/config/addresses.json");
const statePath = join(__dirname, "m1-state.json");

export interface MarketState {
  m0: string[];
  m0Pool?: string[];
  transactions: Record<string, string>;
  rateEpochM1?: string;
  lendingPoolM1?: string;
  borrowPrice?: string;
  borrowAmount?: string;
  verified?: { liquidity: string; collateral: string; debt: string };
}

export async function sepoliaSigner() {
  if (network.name !== "sepolia" || (await ethers.provider.getNetwork()).chainId !== 11155111n) {
    throw new Error("Expected Sepolia (chain ID 11155111)");
  }
  const [signer] = await ethers.getSigners();
  if (signer?.address !== addresses.deployer ||
      addresses.lendingPool !== "0x1A4B683c7bE8138fD12fFEbBB32B9e8b9b5A7a34" ||
      addresses.cWETH !== "0x9e72244B0D7976740C616D46c17B86E4C3E48E6c" ||
      addresses.cUSDC !== "0xce793198Cc9Cb46D60EFd2c899Ff6c1aaD270103" ||
      addresses.priceFeed !== "0x50344D5f5530E38403858f71E33dd64C7356a629") {
    throw new Error("Unexpected signer or Sepolia market configuration");
  }
  return signer;
}

export async function positionHandles(pool: LendingPool, account: string) {
  return Promise.all([pool.liquidityOf(account), pool.collateralOf(account), pool.debtOf(account)]);
}

export async function poolReadback(pool: LendingPool) {
  const values = await Promise.all([
    pool.lltv(), pool.priceFeed(), pool.rateEpoch(), pool.collateralToken(), pool.debtToken(), pool.totalLent(),
  ]);
  return values.map(String);
}

export function readState(): MarketState | undefined {
  return existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : undefined;
}

export function saveState(state: MarketState) {
  const temporaryPath = `${statePath}.tmp`;
  writeFileSync(temporaryPath, JSON.stringify(state, null, 2) + "\n");
  renameSync(temporaryPath, statePath);
}

export async function confirm(state: MarketState, label: string, send: () => Promise<ContractTransactionResponse>) {
  let hash = state.transactions[label];
  if (!hash) {
    const tx = await send();
    hash = tx.hash;
    console.log(`${label} broadcast ${hash}`);
    state.transactions[label] = hash;
    saveState(state);
    // Wait for an extra block so the RPC serves the transaction's state to later reads and estimates.
    const receipt = await tx.wait(2, 180_000);
    if (receipt?.status !== 1) throw new Error(`${label} failed (${hash})`);
    console.log(`${label} confirmed in block ${receipt.blockNumber} ${hash}`);
    return receipt;
  }
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const receipt = await ethers.provider.getTransactionReceipt(hash);
    if (receipt) {
      if (receipt.status !== 1 || receipt.from !== addresses.deployer) {
        throw new Error(`${label} has no successful receipt from the configured signer (${hash})`);
      }
      if (await ethers.provider.getBlockNumber() > receipt.blockNumber) {
        console.log(`${label} confirmed in block ${receipt.blockNumber} ${hash}`);
        return receipt;
      }
    }
    await setTimeout(2_000);
  }
  throw new Error(`${label} timed out awaiting confirmation (${hash})`);
}

export function reportError(error: unknown) {
  const message = error instanceof Error ? error.message : "Unknown error";
  const secrets = [process.env.DEPLOYER_PRIVATE_KEY, process.env.SEPOLIA_RPC_URL];
  let safe = message;
  for (const secret of secrets) {
    if (!secret) continue;
    safe = safe.replaceAll(secret, "[redacted]");
    const bare = secret.replace(/^0x/i, "");
    safe = safe.replaceAll(bare.toLowerCase(), "[redacted]").replaceAll(bare.toUpperCase(), "[redacted]");
  }
  console.error(safe.replace(/https?:\/\/[^\s"')]+/gi, "[redacted URL]"));
  process.exitCode = 1;
}
