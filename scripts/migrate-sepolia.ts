import "dotenv/config";
import { FhevmType } from "@fhevm/mock-utils";
import type { ContractTransactionResponse } from "ethers";
import { ethers, fhevm, network } from "hardhat";
import { setTimeout as delay } from "node:timers/promises";
import addresses from "../frontend/config/addresses.json";
import state from "./migration-state.json";
import { ConfidentialToken__factory, IERC20__factory, LendingPool__factory, OracleAdapter__factory, RateEpoch__factory } from "../typechain-types";

const deployment = "0xde9ef4b8682ff2a284c193911cd3500f2034f659fa5c946820e0e18c6d29fdd6";
const collateral = 5_000n;
const principal = 2_000_000n;

async function main() {
  const [deployer] = await ethers.getSigners();
  const provider = ethers.provider;
  if (network.name !== "sepolia" || (await provider.getNetwork()).chainId !== 11155111n ||
      deployer?.address !== addresses.deployer || state.newPool !== addresses.lendingPool ||
      ethers.getAddress(state.oldPool) === ethers.getAddress(state.newPool)) {
    throw new Error("Expected the configured Sepolia pools and deployer");
  }

  const account = deployer.address;
  const receipt = await provider.getTransactionReceipt(deployment);
  if (receipt?.status !== 1 || receipt.from !== account || receipt.contractAddress !== state.newPool) {
    throw new Error("The deployment receipt does not match the configured new pool");
  }

  const old = LendingPool__factory.connect(state.oldPool, deployer);
  const next = LendingPool__factory.connect(state.newPool, deployer);
  const cUsdc = ConfidentialToken__factory.connect(addresses.cUSDC, deployer);
  const cWeth = ConfidentialToken__factory.connect(addresses.cWETH, deployer);
  const oracle = OracleAdapter__factory.connect(addresses.priceFeed, deployer);
  await fhevm.initializeCLIApi();
  if (fhevm.isMock) throw new Error("Expected live encryption and decryption");

  type Field = "liquidityOf" | "collateralOf" | "debtOf";
  type Token = typeof cUsdc;
  const decrypted = new Map<string, Promise<bigint>>();

  async function decryptWithRetry(handle: string, contract: string) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await fhevm.userDecryptEuint(FhevmType.euint64, handle, contract, deployer);
      } catch (error) {
        const waitingForAcl = error instanceof Error &&
          /is not authorized to user decrypt handle|block not found/i.test(error.message);
        if (!waitingForAcl || attempt === 4) throw error;
        console.log(`Waiting for the decryption RPC to recognize ${handle} (attempt ${attempt})`);
        await delay(12_000);
      }
    }
  }

  function decrypt(handle: string, contract: string) {
    if (handle === ethers.ZeroHash) return Promise.resolve(0n);
    const key = `${contract}:${handle}`;
    let value = decrypted.get(key);
    if (!value) {
      value = decryptWithRetry(handle, contract);
      decrypted.set(key, value);
    }
    return value;
  }

  async function position(pool: typeof old, field: Field, blockTag: number) {
    return decrypt(await pool[field](account, { blockTag }), await pool.getAddress());
  }

  async function wallet(token: Token, blockTag: number) {
    return decrypt(await token.confidentialBalanceOf(account, { blockTag }), await token.getAddress());
  }

  async function readStateAt(block: number) {
    const [oldLiquidity, oldCollateral, oldDebt, newLiquidity, newCollateral, newDebt, walletUsdc, walletWeth, reserves] =
      await Promise.all([
        position(old, "liquidityOf", block), position(old, "collateralOf", block), position(old, "debtOf", block),
        position(next, "liquidityOf", block), position(next, "collateralOf", block), position(next, "debtOf", block),
        wallet(cUsdc, block), wallet(cWeth, block),
        usdc.balanceOf(addresses.cUSDC, { blockTag: block }),
      ]);
    const wrappedUsdc = reserves / conversionRate;
    const oldPoolUsdc = wrappedUsdc - walletUsdc - (newLiquidity - newDebt);
    const values = { oldLiquidity, oldCollateral, oldDebt, newLiquidity, newCollateral, newDebt,
      walletUsdc, walletWeth, wrappedUsdc, oldPoolUsdc };
    requireState(reserves % conversionRate === 0n && oldPoolUsdc >= 0n && newLiquidity >= newDebt,
      "cUSDC wrapper reserves do not reconcile", values);
    return values;
  }

  async function snapshot(block: number) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await readStateAt(block);
      } catch (error) {
        if (attempt === 4 || !(error instanceof Error) || !/block not found/i.test(error.message)) throw error;
        console.log(`Waiting for the RPC to serve block ${block} (attempt ${attempt})`);
        await delay(4_000);
      }
    }
  }

  const [underlying, conversionRate, oldDebtToken, newDebtToken, oldCollateralToken,
    newCollateralToken, newOracle, newRateEpoch] =
    await Promise.all([
      cUsdc.underlying(), cUsdc.rate(), old.debtToken(), next.debtToken(),
      old.collateralToken(), next.collateralToken(), next.priceFeed(), next.rateEpoch(),
    ]);
  if (underlying !== addresses.usdc || conversionRate === 0n ||
      oldDebtToken !== addresses.cUSDC || newDebtToken !== addresses.cUSDC ||
      oldCollateralToken !== addresses.cWETH || newCollateralToken !== addresses.cWETH ||
      newOracle !== addresses.priceFeed || newRateEpoch !== addresses.rateEpoch) {
    throw new Error("The pools do not match the configured wrappers and market");
  }

  const usdc = IERC20__factory.connect(underlying, deployer);
  const rateEpoch = RateEpoch__factory.connect(newRateEpoch, deployer);
  type Position = Awaited<ReturnType<typeof snapshot>>;
  let confirmedBlock = receipt.blockNumber;

  function requireState(condition: boolean, message: string, values: Record<string, bigint>) {
    if (!condition) {
      throw new Error(`${message}. Base units: ${Object.entries(values).map(([key, value]) => `${key}=${value}`).join(", ")}`);
    }
  }

  async function latestBlock() {
    const block = await provider.getBlock("latest");
    if (!block || block.number < confirmedBlock) throw new Error("The RPC has not caught up to the confirmed state");
    return block;
  }

  async function read() {
    return snapshot((await latestBlock()).number);
  }

  async function confirm(label: string, send: () => Promise<ContractTransactionResponse>) {
    const [minedNonce, pendingNonce] = await Promise.all([
      provider.getTransactionCount(account, "latest"), provider.getTransactionCount(account, "pending"),
    ]);
    if (minedNonce !== pendingNonce) throw new Error(`Pending deployer transaction before ${label}`);
    const tx = await send();
    console.log(`${label} broadcast: ${tx.hash}`);
    const mined = await tx.wait(2, 180_000);
    if (mined?.status !== 1) throw new Error(`${label} failed (${tx.hash})`);
    console.log(`${label} status 1 at block ${mined.blockNumber}: ${tx.hash}`);
    confirmedBlock = mined.blockNumber;
    return mined.blockNumber;
  }

  async function approve(label: string, token: Token, pool: string) {
    const block = await latestBlock();
    if (await token.isOperator(account, pool, { blockTag: block.number })) {
      // Only reuse a still-active approval sent since the replacement pool was deployed.
      const events = await token.queryFilter(token.filters.OperatorSet(account, pool), receipt!.blockNumber, block.number);
      const previous = events.at(-1);
      if (previous && previous.args.until > BigInt(block.timestamp)) {
        const approved = await previous.getTransactionReceipt();
        if (approved.status !== 1) throw new Error(`${label} receipt did not confirm`);
        console.log(`${label} already status 1 at block ${approved.blockNumber}: ${approved.hash}`);
        return;
      }
    }
    const approved = await confirm(label, () => token.setOperator(pool, block.timestamp + 3600));
    if (!(await token.isOperator(account, pool, { blockTag: approved }))) {
      throw new Error(`${label} confirmed without an active permission`);
    }
  }

  async function execute(label: string, pool: typeof old, action: "withdrawLiquidity" | "repay" |
    "withdrawCollateral" | "depositLiquidity" | "depositCollateral" | "borrow", amount: bigint,
    verify: (after: Position) => boolean) {
    const input = fhevm.createEncryptedInput(await pool.getAddress(), account);
    input.add64(amount);
    const encrypted = await input.encrypt();
    console.log(`${label} requested ${amount} base units`);
    const block = await confirm(label, () => pool[action](account, encrypted.handles[0], encrypted.inputProof));
    const after = await snapshot(block);
    console.log(`${label} decrypted state at block ${block} (base units):`, after);
    requireState(verify(after), `${label} did not produce the expected balances`, after);
    return after;
  }

  async function verifyMarket() {
    const [price, lltv, epoch, rate] = await Promise.all([
      oracle.latestPrice(), next.lltv(), rateEpoch.currentEpoch(), rateEpoch.currentRate(),
    ]);
    requireState(price <= (1n << 64n) - 1n &&
      collateral * price / 100_000_000n * lltv / 100n >= principal &&
      lltv === 80n && epoch === 0n && rate === 45n, "Market does not support the target borrow", { price, lltv, epoch, rate });
    console.log("Market:", { price, lltv, epoch, rate });
  }

  const initialBlock = (await latestBlock()).number;
  let current = await snapshot(initialBlock);
  console.log(`Starting state at block ${initialBlock} (base units):`, current);
  requireState(current.oldCollateral + current.newCollateral + current.walletWeth === collateral &&
    [current.oldCollateral, current.newCollateral, current.walletWeth].every((value) => value === 0n || value === collateral) &&
    (current.newDebt === 0n || current.newDebt === principal) &&
    (current.newLiquidity === 0n || (current.oldDebt === 0n && current.oldLiquidity === 0n &&
      current.oldCollateral === 0n && current.walletUsdc === current.newDebt)) &&
    (current.newCollateral === 0n || current.newLiquidity >= principal) &&
    (current.newDebt === 0n || current.newCollateral === collateral),
  "Starting balances do not match a migration stage", current);
  await verifyMarket();

  if (current.oldDebt !== 0n) {
    const before = await read();
    requireState(before.oldDebt === principal && before.oldCollateral === collateral &&
      before.oldLiquidity - before.oldPoolUsdc === principal && before.walletUsdc >= principal,
    "Old pool cannot start or resume the initial withdrawal", before);
    if (before.oldPoolUsdc > 0n) {
      await execute("1. Withdraw old pool custody", old, "withdrawLiquidity", before.oldPoolUsdc,
        (after) => after.oldLiquidity === principal && after.oldDebt === before.oldDebt &&
          after.walletUsdc === before.wrappedUsdc && after.oldPoolUsdc === 0n);
    }

    await approve("Old pool cUSDC operator", cUsdc, state.oldPool);
    const funded = await read();
    requireState(funded.oldDebt === principal && funded.oldLiquidity === principal && funded.oldPoolUsdc === 0n &&
      funded.walletUsdc === funded.wrappedUsdc && funded.walletUsdc > funded.oldDebt,
    "Wallet and old pool do not match the repayment stage", funded);
    current = await execute("2. Repay old pool debt", old, "repay", funded.walletUsdc,
      (after) => after.oldDebt === 0n && after.oldLiquidity === funded.oldLiquidity &&
        after.oldPoolUsdc >= funded.oldDebt && after.walletUsdc + after.oldLiquidity >= principal);
    console.log(`Actual repayment: ${funded.walletUsdc - current.walletUsdc} base units`);
  }

  if (current.oldLiquidity !== 0n) {
    const before = await read();
    requireState(before.oldDebt === 0n && before.oldCollateral === collateral && before.oldLiquidity === principal &&
      before.oldPoolUsdc >= before.oldLiquidity && before.walletUsdc + before.oldLiquidity >= principal,
    "Old pool cannot return the remaining liquidity record", before);
    current = await execute("3. Withdraw remaining old liquidity", old, "withdrawLiquidity", before.oldLiquidity,
      (after) => after.oldLiquidity === 0n && after.walletUsdc === before.walletUsdc + before.oldLiquidity);
  }
  console.log(`Old pool cUSDC interest surplus: ${current.oldPoolUsdc} base units`);

  if (current.oldCollateral !== 0n) {
    requireState(current.oldDebt === 0n && current.oldLiquidity === 0n && current.walletWeth === 0n &&
      current.walletUsdc >= principal, "Old pool cannot return the collateral", current);
    current = await execute("4. Withdraw old collateral", old, "withdrawCollateral", collateral,
      (after) => after.oldCollateral === 0n && after.walletWeth === collateral);
  }

  if (current.newLiquidity === 0n) {
    await approve("New pool cUSDC operator", cUsdc, state.newPool);
    const before = await read();
    requireState(before.oldDebt === 0n && before.oldLiquidity === 0n && before.oldCollateral === 0n &&
      before.walletWeth === collateral && before.walletUsdc >= principal && before.newLiquidity === 0n,
    "Wallet and pools do not match the liquidity deposit stage", before);
    current = await execute("5. Deposit new liquidity", next, "depositLiquidity", before.walletUsdc,
      (after) => after.newLiquidity === before.walletUsdc && after.walletUsdc === 0n);
  }

  if (current.newCollateral === 0n) {
    requireState(current.walletWeth === collateral && current.newLiquidity >= principal &&
      current.newDebt === 0n && current.walletUsdc === 0n, "Wallet and new pool do not match the collateral deposit stage", current);
    await approve("New pool cWETH operator", cWeth, state.newPool);
    current = await execute("6. Deposit new collateral", next, "depositCollateral", collateral,
      (after) => after.newCollateral === collateral && after.walletWeth === 0n);
  }

  if (current.newDebt === 0n) {
    await verifyMarket();
    const before = await read();
    requireState(before.newLiquidity >= principal && before.newCollateral === collateral &&
      before.walletUsdc === 0n && before.newDebt === 0n, "New position cannot fund the target borrow", before);
    current = await execute("7. Borrow from the new pool", next, "borrow", principal,
      (after) => after.newDebt === principal && after.walletUsdc === principal);
  }

  const finalBlock = (await latestBlock()).number;
  const final = await snapshot(finalBlock);
  requireState(final.oldLiquidity === 0n && final.oldCollateral === 0n && final.oldDebt === 0n &&
    final.newLiquidity === current.newLiquidity && final.newLiquidity + final.oldPoolUsdc === final.wrappedUsdc &&
    final.newCollateral === collateral && final.newDebt === principal && final.walletUsdc === principal &&
    final.walletWeth === 0n, "Final balances do not match the migration target", final);
  console.log(`Migration verified at block ${finalBlock} (base units):`, final);
}

main().catch((error: unknown) => {
  let message = error instanceof Error ? error.message : "Unknown migration error";
  for (const secret of [process.env.DEPLOYER_PRIVATE_KEY, process.env.SEPOLIA_RPC_URL]) {
    if (!secret) continue;
    message = message.replaceAll(secret, "[redacted]");
    const key = secret.replace(/^0x/i, "");
    message = message.replaceAll(key.toLowerCase(), "[redacted]").replaceAll(key.toUpperCase(), "[redacted]");
  }
  console.error(message);
  process.exitCode = 1;
});
