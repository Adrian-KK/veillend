import { FhevmType } from "@fhevm/mock-utils";
import type { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { ethers, fhevm } from "hardhat";
import { ConfidentialToken__factory, LendingPool__factory, MockERC20__factory } from "../../typechain-types";

export const unit = 1_000_000n;
export const ethUsdPrice = 300_000_000_000n;

export async function deployFundedPool(priceFeed: string, rateEpoch = ethers.ZeroAddress, collateralIsPriced = true) {
  const [lender, alice] = await ethers.getSigners();
  const erc20 = new MockERC20__factory(lender);
  const weth = await erc20.deploy("Wrapped Ether", "WETH", 18);
  const usdc = await erc20.deploy("USD Coin", "USDC", 6);
  const confidentialToken = new ConfidentialToken__factory(lender);
  const cWETH = await confidentialToken.deploy(await weth.getAddress(), "Confidential WETH", "cWETH");
  const cUSDC = await confidentialToken.deploy(await usdc.getAddress(), "Confidential USDC", "cUSDC");
  const [collateralToken, debtToken] = collateralIsPriced ? [cWETH, cUSDC] : [cUSDC, cWETH];
  const [underlyingCollateral, underlyingDebt] = collateralIsPriced ? [weth, usdc] : [usdc, weth];
  const nonce = await lender.getNonce();
  const standalone = ethers.getCreateAddress({ from: lender.address, nonce });
  const pool = await new LendingPool__factory(lender).deploy(
    await collateralToken.getAddress(), await debtToken.getAddress(), priceFeed, rateEpoch, collateralIsPriced, standalone,
    { nonce },
  );
  const poolAddress = await pool.getAddress();

  const liquidity = collateralIsPriced ? 10_000n * unit : 5_000n;
  const lenderBalance = (liquidity + (collateralIsPriced ? 1_000n * unit : 1_000n)) * await debtToken.rate();
  await underlyingDebt.mint(lender.address, lenderBalance);
  await underlyingDebt.approve(await debtToken.getAddress(), lenderBalance);
  await debtToken.wrap(lender.address, lenderBalance);
  await debtToken.setOperator(poolAddress, (1n << 48n) - 1n);

  const collateral = 2n * unit * await collateralToken.rate();
  await underlyingCollateral.mint(alice.address, collateral);
  await underlyingCollateral.connect(alice).approve(await collateralToken.getAddress(), collateral);
  await collateralToken.connect(alice).wrap(alice.address, collateral);
  await collateralToken.connect(alice).setOperator(poolAddress, (1n << 48n) - 1n);
  await debtToken.connect(alice).setOperator(poolAddress, (1n << 48n) - 1n);

  async function encrypt(signer: HardhatEthersSigner, amount: bigint) {
    const input = fhevm.createEncryptedInput(poolAddress, signer.address);
    input.add64(amount);
    const encrypted = await input.encrypt();
    return [encrypted.handles[0], encrypted.inputProof] as const;
  }

  async function decryptAliceDebt() {
    return fhevm.userDecryptEuint(FhevmType.euint64, await pool.debtOf(alice.address), poolAddress, alice);
  }

  await pool.depositLiquidity(lender.address, ...await encrypt(lender, liquidity));
  await pool.connect(alice).depositCollateral(alice.address, ...await encrypt(alice, 2n * unit));
  return { lender, alice, pool, encrypt, decryptAliceDebt, collateralToken, debtToken };
}
