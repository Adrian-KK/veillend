// Deploys the full VeilLend M0 stack and writes the resulting addresses to
// frontend/config/addresses.json.
//
//   Local  : npx hardhat node           (in one terminal)
//            npx hardhat run scripts/deploy.ts --network localhost
//   Sepolia: WETH_ADDRESS=0x.. USDC_ADDRESS=0x.. npx hardhat run scripts/deploy.ts --network sepolia
//
// On local networks this deploys fresh mock ERC20s and a mock price feed and
// mints test funds to the deployer. On Sepolia it uses the real WETH/USDC token
// addresses from the environment and an OracleAdapter wired to the canonical
// Chainlink ETH/USD aggregator.
import { mkdirSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { ethers, network } from "hardhat";
import type { BaseContract, TransactionReceipt } from "ethers";

// Chainlink ETH/USD data feed on Ethereum Sepolia (8 decimals, ~1h heartbeat).
// Source: Chainlink Data Feeds docs (docs.chain.link, "Using Data Feeds").
const SEPOLIA_ETH_USD_FEED = "0x694AA1769357215DE4FAC081bf1f309aDC325306";
// Testnet only: the 24-hour window tolerates lagging Sepolia updates and is too loose for production markets.
const ORACLE_STALENESS_WINDOW = 24 * 60 * 60; // 1 day, seconds

// $3,000 with the eight-decimal scaling the pool expects from the price feed.
const LOCAL_ETH_USD_PRICE = 3_000n * 10n ** 8n;
const INITIAL_RATE_BPS = 45;

const CONFIG_PATH = join(__dirname, "..", "frontend", "config", "addresses.json");

async function main() {
  const [deployer] = await ethers.getSigners();
  const isSepolia = network.name === "sepolia";
  // Recover from an interrupted confirmation using the printed deployment hashes.
  const resume = isSepolia && process.env.SEPOLIA_DEPLOYMENT_TXS
    ? JSON.parse(process.env.SEPOLIA_DEPLOYMENT_TXS) as Record<string, string>
    : undefined;
  console.log(`Deploying VeilLend M0 to network "${network.name}" as ${deployer.address}`);

  async function deployAndConfirm(name: string, deploy: () => Promise<BaseContract>): Promise<string> {
    let hash = resume?.[name];
    if (resume && !hash) throw new Error(`Missing ${name} transaction in SEPOLIA_DEPLOYMENT_TXS`);
    let receipt: TransactionReceipt | null;
    if (hash) {
      receipt = await ethers.provider.getTransactionReceipt(hash);
    } else {
      const contract = await deploy();
      const transaction = contract.deploymentTransaction();
      if (!transaction) throw new Error(`Missing ${name} deployment transaction`);
      hash = transaction.hash;
      console.log(`${name} broadcast: ${await contract.getAddress()} (deployment tx ${hash})`);
      receipt = await transaction.wait();
    }

    const address = receipt?.contractAddress;
    if (receipt?.status !== 1 || receipt.from !== deployer.address || !address ||
        await ethers.provider.getCode(address) === "0x") {
      throw new Error(`${name} deployment receipt or on-chain code could not be confirmed (${hash})`);
    }
    console.log(`${name} confirmed: ${address} (deployment tx ${hash})`);
    return address;
  }

  let wethAddress: string;
  let usdcAddress: string;

  if (isSepolia) {
    wethAddress = requireEnv("WETH_ADDRESS");
    usdcAddress = requireEnv("USDC_ADDRESS");
    console.log(`Using Sepolia WETH ${wethAddress} / USDC ${usdcAddress}`);
  } else {
    const Mock = await ethers.getContractFactory("MockERC20");
    const weth = await Mock.deploy("Wrapped Ether", "WETH", 18);
    await weth.waitForDeployment();
    const usdc = await Mock.deploy("USD Coin", "USDC", 6);
    await usdc.waitForDeployment();
    wethAddress = await weth.getAddress();
    usdcAddress = await usdc.getAddress();

    // Seed the deployer with test funds (raw underlying units).
    const wethFunding = ethers.parseUnits("1000", 18);
    const usdcFunding = ethers.parseUnits("1000000", 6);
    await (await weth.mint(deployer.address, wethFunding)).wait();
    await (await usdc.mint(deployer.address, usdcFunding)).wait();
    console.log(`Minted 1000 WETH and 1,000,000 USDC to ${deployer.address}`);
  }

  const Confidential = await ethers.getContractFactory("ConfidentialToken");
  const cWethAddress = await deployAndConfirm("cWETH", () => Confidential.deploy(wethAddress, "Confidential WETH", "cWETH"));
  const cUsdcAddress = await deployAndConfirm("cUSDC", () => Confidential.deploy(usdcAddress, "Confidential USDC", "cUSDC"));

  let priceFeedAddress: string;
  if (isSepolia) {
    const Oracle = await ethers.getContractFactory("OracleAdapter");
    priceFeedAddress = await deployAndConfirm("OracleAdapter", () => Oracle.deploy(SEPOLIA_ETH_USD_FEED, ORACLE_STALENESS_WINDOW));
    console.log(`OracleAdapter -> Chainlink ETH/USD ${SEPOLIA_ETH_USD_FEED}`);
  } else {
    const Mock = await ethers.getContractFactory("MockPriceFeed");
    const feed = await Mock.deploy(LOCAL_ETH_USD_PRICE);
    await feed.waitForDeployment();
    priceFeedAddress = await feed.getAddress();
    console.log(`MockPriceFeed @ $3,000`);
  }

  const RateEpoch = await ethers.getContractFactory("RateEpoch");
  const rateEpochAddress = await deployAndConfirm("RateEpoch", () => RateEpoch.deploy(INITIAL_RATE_BPS));

  const LendingPool = await ethers.getContractFactory("LendingPool");
  // A standalone pool has no caller that can use its gateway hooks.
  const poolNonce = await deployer.getNonce("pending");
  const standalone = ethers.getCreateAddress({ from: deployer.address, nonce: poolNonce });
  const poolAddress = await deployAndConfirm("LendingPool", () =>
    LendingPool.deploy(cWethAddress, cUsdcAddress, priceFeedAddress, rateEpochAddress, true, standalone, { nonce: poolNonce }),
  );

  const chainId = Number((await ethers.provider.getNetwork()).chainId);
  const addresses = {
    chainId,
    network: network.name,
    deployer: deployer.address,
    weth: wethAddress,
    usdc: usdcAddress,
    cWETH: cWethAddress,
    cUSDC: cUsdcAddress,
    priceFeed: priceFeedAddress,
    rateEpoch: rateEpochAddress,
    lendingPool: poolAddress,
  };

  mkdirSync(dirname(CONFIG_PATH), { recursive: true });
  writeFileSync(CONFIG_PATH, JSON.stringify(addresses, null, 2) + "\n");

  console.log("\nDeployed VeilLend M0:");
  console.table(addresses);
  console.log(`\nWrote ${CONFIG_PATH}`);
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value || !ethers.isAddress(value)) {
    throw new Error(
      `Missing or invalid ${name}. On Sepolia you must pass the real token address, e.g. ${name}=0x... npx hardhat run scripts/deploy.ts --network sepolia`,
    );
  }
  return value;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
