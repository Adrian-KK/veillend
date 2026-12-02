import { FhevmType } from "@fhevm/mock-utils";
import { ethers, fhevm } from "hardhat";
import addresses from "../frontend/config/addresses.json";
import { ConfidentialToken__factory, LendingPool__factory, OracleAdapter__factory } from "../typechain-types";
import { confirm, poolReadback, positionHandles, readState, reportError, saveState, sepoliaSigner } from "./m1-sepolia";

const liquidity = 5_000n;
const collateral = 2_000_000n;

async function main() {
  const signer = await sepoliaSigner();
  const account = signer.address;
  const state = readState();
  if (!state?.lendingPoolM1 || !state.rateEpochM1 || state.lendingPoolM1 === addresses.lendingPool) {
    throw new Error("Deploy M1 before seeding it");
  }
  const poolAddress = state.lendingPoolM1;
  const pool = LendingPool__factory.connect(poolAddress, signer);
  const m0 = LendingPool__factory.connect(addresses.lendingPool, signer);
  const cWeth = ConfidentialToken__factory.connect(addresses.cWETH, signer);
  const cUsdc = ConfidentialToken__factory.connect(addresses.cUSDC, signer);
  const oracle = OracleAdapter__factory.connect(addresses.priceFeed, signer);
  const weth = new ethers.Contract(addresses.weth, [
    "function deposit() payable", "function allowance(address,address) view returns (uint256)",
    "function approve(address,uint256) returns (bool)",
  ], signer);

  const [collateralToken, debtToken, priceFeed, rateEpoch, collateralIsPriced, cWethUnderlying, wethRate, usdcDecimals,
    wethDecimals] = await Promise.all([pool.collateralToken(), pool.debtToken(), pool.priceFeed(), pool.rateEpoch(),
    pool.collateralIsPriced(), cWeth.underlying(), cWeth.rate(), cUsdc.decimals(), cWeth.decimals()]);
  if (collateralToken !== addresses.cUSDC || debtToken !== addresses.cWETH || priceFeed !== addresses.priceFeed ||
      rateEpoch !== state.rateEpochM1 || collateralIsPriced || cWethUnderlying !== ethers.getAddress(addresses.weth) ||
      wethRate !== 10n ** 12n || usdcDecimals !== 6n || wethDecimals !== 6n) {
    throw new Error("Unexpected M1 market or token configuration");
  }
  await fhevm.initializeCLIApi();
  if (fhevm.isMock) throw new Error("Expected the live Sepolia FHEVM");

  async function decrypt(handle: string, contract: string) {
    if (handle === ethers.ZeroHash) return 0n;
    return fhevm.userDecryptEuint(FhevmType.euint64, handle, contract, signer);
  }
  async function encrypt(amount: bigint) {
    const input = fhevm.createEncryptedInput(poolAddress, account);
    input.add64(amount);
    const encrypted = await input.encrypt();
    return [encrypted.handles[0], encrypted.inputProof] as const;
  }
  async function expiry() {
    const block = await ethers.provider.getBlock("latest");
    if (!block) throw new Error("Could not read Sepolia block timestamp");
    return block.timestamp + 3600;
  }
  async function verifyM0() {
    const [handles, readback] = await Promise.all([positionHandles(m0, account), poolReadback(m0)]);
    if (handles.some((handle, index) => handle !== state!.m0[index]) ||
        readback.some((value, index) => value !== state!.m0Pool?.[index])) {
      throw new Error("M0 position handles or pool reads changed");
    }
    const values = await Promise.all(handles.map((handle) => decrypt(handle, addresses.lendingPool)));
    if (values[0] !== 19_472_600n || values[1] !== 5_000n || values[2] !== 2_000_000n) {
      throw new Error("M0 decrypted positions differ from the expected starting position");
    }
    console.log("M0 verified: liquidity 19.472600 cUSDC, collateral 0.005000 cWETH, debt 2.000000 cUSDC");
  }

  async function approveOperator(token: typeof cUsdc, label: string, depositLabel: string) {
    if (state!.transactions[depositLabel]) return;
    if (state!.transactions[label] && await token.isOperator(account, poolAddress)) return;
    // An interrupted run may have reached the operator's one-hour expiry before the deposit.
    const approvalLabel = state!.transactions[label] ? `${label} renewed at ${await ethers.provider.getBlockNumber()}` : label;
    await confirm(state!, approvalLabel, async () => token.setOperator(poolAddress, await expiry()));
  }

  await verifyM0();
  if (!state.transactions["Deposit 2 cUSDC collateral"]) {
    const cUsdcBalance = await decrypt(await cUsdc.confidentialBalanceOf(account), addresses.cUSDC);
    if (cUsdcBalance < collateral) throw new Error("Expected at least 2 cUSDC in the seeding wallet");
  }

  const wethAmount = liquidity * wethRate;
  await confirm(state, "Wrap 0.005 ETH into WETH", () => weth.deposit({ value: wethAmount }));
  if (state.transactions["Approve WETH wrapper"] || await weth.allowance(account, addresses.cWETH) < wethAmount) {
    await confirm(state, "Approve WETH wrapper", () => weth.approve(addresses.cWETH, wethAmount));
  }
  await confirm(state, "Wrap 0.005 WETH into cWETH", () => cWeth.wrap(account, wethAmount));
  await approveOperator(cWeth, "Approve M1 as cWETH operator", "Deposit 0.005 cWETH liquidity");
  await confirm(state, "Deposit 0.005 cWETH liquidity", async () =>
    pool.depositLiquidity(account, ...await encrypt(liquidity)));
  await approveOperator(cUsdc, "Approve M1 as cUSDC operator", "Deposit 2 cUSDC collateral");
  await confirm(state, "Deposit 2 cUSDC collateral", async () => pool.depositCollateral(account, ...await encrypt(collateral)));

  if (!state.transactions["Borrow cWETH"]) {
    const price = await oracle.latestPrice();
    if (price <= 0n || price >= 1n << 64n) throw new Error("Invalid live ETH/USD price");
    const maxBorrow = (collateral * await pool.lltv() / 100n) * 100_000_000n / price;
    const amount = maxBorrow / 2n;
    if (amount === 0n || amount > liquidity) throw new Error("Live oracle produced an unusable borrow amount");
    state.borrowPrice = price.toString();
    state.borrowAmount = amount.toString();
    saveState(state);
  }
  if (!state.borrowAmount) throw new Error("Missing planned borrow amount");
  const borrowed = BigInt(state.borrowAmount);
  console.log(`Borrow at ETH/USD ${ethers.formatUnits(state.borrowPrice!, 8)}: ${ethers.formatUnits(borrowed, 6)} cWETH`);
  const receipt = await confirm(state, "Borrow cWETH", async () => pool.borrow(account, ...await encrypt(borrowed)));
  const [liquidityHandle, collateralHandle, debtHandle] = await Promise.all([
    pool.liquidityOf(account, { blockTag: receipt.blockNumber }), pool.collateralOf(account, { blockTag: receipt.blockNumber }),
    pool.debtOf(account, { blockTag: receipt.blockNumber }),
  ]);
  const values = await Promise.all([liquidityHandle, collateralHandle, debtHandle].map((handle) => decrypt(handle, poolAddress)));
  if (values[0] !== liquidity || values[1] !== collateral || values[2] !== borrowed) {
    throw new Error(`M1 decrypted position mismatched expectations (base units: ${values.join(", ")})`);
  }
  state.verified = { liquidity: values[0].toString(), collateral: values[1].toString(), debt: values[2].toString() };
  saveState(state);
  console.log("M1 decrypted in six-decimal base units", state.verified);
  await verifyM0();
}

main().catch(reportError);
