import "dotenv/config";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ethers, network } from "hardhat";
import addresses from "../frontend/config/addresses.json";
import { LendingPool__factory, RateEpoch__factory } from "../typechain-types";

const oldPool = "0x11f5982a76968D4541C0b5Bb6A7d4a49AB0C7BA2";
const configPath = join(__dirname, "../frontend/config/addresses.json");
const migrationPath = join(__dirname, "migration-state.json");

async function main() {
  const [deployer] = await ethers.getSigners();
  if (network.name !== "sepolia" || addresses.chainId !== 11155111 ||
      (await ethers.provider.getNetwork()).chainId !== 11155111n ||
      deployer?.address !== addresses.deployer) {
    throw new Error("Expected the configured Sepolia deployer");
  }

  const factory = await ethers.getContractFactory("LendingPool", deployer);
  const poolArgs = (nonce: number) => [
    addresses.cWETH, addresses.cUSDC, addresses.priceFeed, addresses.rateEpoch, true,
    ethers.getCreateAddress({ from: deployer.address, nonce }),
  ] as const;
  const resumeHash = process.env.SEPOLIA_POOL_DEPLOY_TX;
  let newPool: string;
  if (resumeHash) {
    const tx = await ethers.provider.getTransaction(resumeHash);
    const receipt = await ethers.provider.waitForTransaction(resumeHash, 2, 180_000);
    if (tx?.from !== deployer.address || tx.to !== null ||
        tx.data !== (await factory.getDeployTransaction(...poolArgs(tx.nonce))).data ||
        receipt?.status !== 1 || !receipt.contractAddress) {
      throw new Error("The supplied transaction does not confirm the expected pool deployment");
    }
    newPool = receipt.contractAddress;
    console.log(`Deployment confirmed: ${resumeHash}`);
  } else if (existsSync(migrationPath)) {
    const state = JSON.parse(readFileSync(migrationPath, "utf8"));
    if (state.oldPool !== oldPool) throw new Error("Unexpected old pool in migration state");
    newPool = ethers.getAddress(state.newPool);
  } else {
    if (addresses.lendingPool !== oldPool) throw new Error("Expected the old pool in frontend configuration");
    const nonce = await deployer.getNonce("pending");
    const pool = await factory.deploy(...poolArgs(nonce), { nonce });
    const tx = pool.deploymentTransaction();
    if (!tx) throw new Error("Missing pool deployment transaction");
    console.log(`Pool deployment broadcast: ${await pool.getAddress()} (${tx.hash})`);
    const receipt = await tx.wait(2, 180_000);
    if (receipt?.status !== 1 || !receipt.contractAddress) throw new Error("Pool deployment did not confirm");
    newPool = receipt.contractAddress;
    console.log(`Deployment confirmed: ${tx.hash} (block ${receipt.blockNumber})`);
  }

  if (newPool === oldPool) throw new Error("Expected a new pool address");
  const pool = LendingPool__factory.connect(newPool, deployer);
  const [lltv, priceFeed, rateEpoch, cWeth, cUsdc] = await Promise.all([
    pool.lltv(), pool.priceFeed(), pool.rateEpoch(), pool.collateralToken(), pool.debtToken(),
  ]);
  const rate = RateEpoch__factory.connect(rateEpoch, deployer);
  const [currentEpoch, currentRate] = await Promise.all([rate.currentEpoch(), rate.currentRate()]);
  console.log({ newPool, lltv, priceFeed, rateEpoch, currentEpoch, currentRate });
  if (lltv !== 80n || priceFeed !== addresses.priceFeed || rateEpoch !== addresses.rateEpoch ||
      currentEpoch !== 0n || currentRate !== 45n || cWeth !== addresses.cWETH || cUsdc !== addresses.cUSDC) {
    throw new Error("Pool configuration differs from the expected on-chain values");
  }

  writeFileSync(migrationPath, JSON.stringify({ oldPool, newPool }, null, 2) + "\n");
  writeFileSync(configPath, JSON.stringify({ ...addresses, lendingPool: newPool }, null, 2) + "\n");
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "Unknown deployment error";
  const key = process.env.DEPLOYER_PRIVATE_KEY?.replace(/^0x/i, "");
  console.error(key ? message.replace(new RegExp(key, "gi"), "[redacted]") : message);
  process.exitCode = 1;
});
