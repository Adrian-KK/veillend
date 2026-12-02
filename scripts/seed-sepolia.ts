import { FhevmType } from "@fhevm/mock-utils";
import type { ContractTransactionResponse } from "ethers";
import { ethers, fhevm, network } from "hardhat";
import addresses from "../frontend/config/addresses.json";
import { ConfidentialToken__factory, IERC20__factory, LendingPool__factory } from "../typechain-types";

const liquidity = 20_000_000n;
const collateral = 5_000n;
const debt = 2_000_000n;

async function confirm(label: string, send: () => Promise<ContractTransactionResponse>) {
  console.log(`Sending ${label}`);
  const tx = await send();
  console.log(`${label} broadcast: ${tx.hash}`);
  // Give the RPC time to serve the confirmed state to subsequent requests.
  const receipt = await tx.wait(2, 180_000);
  if (receipt?.status !== 1) {
    throw new Error(`${label} did not confirm successfully (${tx.hash})`);
  }
  console.log(`${label} confirmed in block ${receipt.blockNumber}: ${tx.hash}`);
  return receipt.blockNumber;
}

async function main() {
  if (network.name !== "sepolia" || addresses.network !== network.name ||
      (await ethers.provider.getNetwork()).chainId !== BigInt(addresses.chainId)) {
    throw new Error("Expected the configured Sepolia deployment");
  }

  const [deployer] = await ethers.getSigners();
  if (!deployer || deployer.address !== ethers.getAddress(addresses.deployer)) {
    throw new Error("The configured signer does not match the deployment signer");
  }
  const account = deployer.address;
  const poolAddress = ethers.getAddress(addresses.lendingPool);
  const usdcAddress = ethers.getAddress(addresses.usdc);
  const cUsdcAddress = ethers.getAddress(addresses.cUSDC);
  const cWethAddress = ethers.getAddress(addresses.cWETH);
  const usdc = IERC20__factory.connect(usdcAddress, deployer);
  const cUsdc = ConfidentialToken__factory.connect(cUsdcAddress, deployer);
  const cWeth = ConfidentialToken__factory.connect(cWethAddress, deployer);
  const pool = LendingPool__factory.connect(poolAddress, deployer);

  console.log(`Checking Sepolia starting state for ${account}`);
  const [underlying, debtToken, collateralToken, usdcDecimals, wethDecimals,
    usdcRate, usdcBalance, liquidityHandle, collateralHandle, debtHandle] = await Promise.all([
    cUsdc.underlying(), pool.debtToken(), pool.collateralToken(), cUsdc.decimals(), cWeth.decimals(),
    cUsdc.rate(), usdc.balanceOf(account), pool.liquidityOf(account), pool.collateralOf(account),
    pool.debtOf(account),
  ]);
  if (underlying !== usdcAddress || debtToken !== cUsdcAddress || collateralToken !== cWethAddress ||
      usdcDecimals !== 6n || wethDecimals !== 6n || usdcRate !== 1n) {
    throw new Error("On-chain token configuration differs from the configured deployment");
  }
  if ([liquidityHandle, collateralHandle, debtHandle].some((handle) => handle !== ethers.ZeroHash)) {
    throw new Error("The deployer already has an initialized pool position");
  }
  if (usdcBalance < liquidity) {
    throw new Error(`Expected at least ${liquidity} USDC base units, found ${usdcBalance}`);
  }

  console.log("Initializing live encryption and decryption");
  await fhevm.initializeCLIApi();
  if (fhevm.isMock) throw new Error("Expected live encryption and decryption");

  async function verify(label: string, expected: bigint, handle: string, contract: string) {
    console.log(`Checking ${label}`);
    const actual = await fhevm.userDecryptEuint(FhevmType.euint64, handle, contract, deployer);
    if (actual !== expected) {
      throw new Error(`${label} mismatch: decrypted ${actual} base units, expected ${expected}`);
    }
    console.log(`${label} verified: ${actual} base units`);
  }

  async function encrypt(amount: bigint) {
    const input = fhevm.createEncryptedInput(poolAddress, account);
    input.add64(amount);
    const encrypted = await input.encrypt();
    return [encrypted.handles[0], encrypted.inputProof] as const;
  }

  async function approvePool(label: string, token: typeof cUsdc) {
    const block = await ethers.provider.getBlock("latest");
    if (!block) throw new Error("Could not read the current Sepolia block");
    await confirm(label, () => token.setOperator(poolAddress, block.timestamp + 3600));
  }

  const cUsdcHandle = await cUsdc.confidentialBalanceOf(account);
  if (cUsdcHandle !== ethers.ZeroHash) {
    await verify("Starting cUSDC balance", 0n, cUsdcHandle, cUsdcAddress);
  }
  await verify("Starting cWETH balance", collateral, await cWeth.confidentialBalanceOf(account), cWethAddress);

  if (await usdc.allowance(account, cUsdcAddress) !== liquidity) {
    await confirm("USDC approval", () => usdc.approve(cUsdcAddress, liquidity));
  } else {
    console.log("Reusing the confirmed USDC allowance of 20000000 base units");
  }
  const wrapBlock = await confirm("Wrap 20 USDC", () => cUsdc.wrap(account, liquidity));
  await verify("Wrapped cUSDC balance", liquidity,
    await cUsdc.confidentialBalanceOf(account, { blockTag: wrapBlock }), cUsdcAddress);

  const liquidityInput = await encrypt(liquidity);
  await approvePool("cUSDC operator approval", cUsdc);
  const liquidityBlock = await confirm("Deposit 20 cUSDC liquidity", () => pool.depositLiquidity(account, ...liquidityInput));
  await verify("Pool liquidity", liquidity, await pool.liquidityOf(account, { blockTag: liquidityBlock }), poolAddress);

  const collateralInput = await encrypt(collateral);
  await approvePool("cWETH operator approval", cWeth);
  const collateralBlock = await confirm("Deposit 0.005 cWETH collateral", () => pool.depositCollateral(account, ...collateralInput));
  await verify("Pool collateral", collateral, await pool.collateralOf(account, { blockTag: collateralBlock }), poolAddress);

  const borrowInput = await encrypt(debt);
  const borrowBlock = await confirm("Borrow 2 cUSDC", () => pool.borrow(account, ...borrowInput));
  await verify("Pool debt", debt, await pool.debtOf(account, { blockTag: borrowBlock }), poolAddress);
}

main().catch((error: unknown) => {
  let message = error instanceof Error ? error.message : "Unknown error";
  for (const secret of [process.env.DEPLOYER_PRIVATE_KEY, process.env.SEPOLIA_RPC_URL]) {
    if (!secret) continue;
    message = message.replaceAll(secret, "[redacted]");
    const unprefixed = secret.replace(/^0x/i, "");
    message = message.replaceAll(unprefixed.toLowerCase(), "[redacted]");
    message = message.replaceAll(unprefixed.toUpperCase(), "[redacted]");
  }
  console.error(message);
  process.exitCode = 1;
});
