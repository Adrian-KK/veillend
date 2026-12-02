import { FhevmType } from "@fhevm/mock-utils";
import type { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { expect } from "chai";
import { ethers, fhevm } from "hardhat";
import {
  ConfidentialToken__factory,
  LendingPool__factory,
  MockERC20__factory,
  MockPriceFeed__factory,
  type ConfidentialToken,
} from "../typechain-types";

describe("LendingPool", function () {
  const unit = 1_000_000n;
  const priceScale = 100_000_000n;

  async function deployFixture() {
    const [deployer, alice, bob] = await ethers.getSigners();
    const MockERC20 = new MockERC20__factory(deployer);
    const weth = await MockERC20.deploy("Wrapped Ether", "WETH", 18);
    const usdc = await MockERC20.deploy("USD Coin", "USDC", 6);
    const ConfidentialToken = new ConfidentialToken__factory(deployer);
    const cWETH = await ConfidentialToken.deploy(await weth.getAddress(), "Confidential WETH", "cWETH");
    const cUSDC = await ConfidentialToken.deploy(await usdc.getAddress(), "Confidential USDC", "cUSDC");
    const MockPriceFeed = new MockPriceFeed__factory(deployer);
    const priceFeed = await MockPriceFeed.deploy(3_000n * priceScale);
    const LendingPool = new LendingPool__factory(deployer);
    const nonce = await deployer.getNonce();
    const standalone = ethers.getCreateAddress({ from: deployer.address, nonce });
    const pool = await LendingPool.deploy(
      await cWETH.getAddress(), await cUSDC.getAddress(), await priceFeed.getAddress(), ethers.ZeroAddress, true, standalone,
      { nonce },
    );
    const poolAddress = await pool.getAddress();

    for (const actor of [deployer, alice, bob]) {
      const wethAmount = ethers.parseEther("10");
      const usdcAmount = (actor === deployer ? 10_000n : 1_000n) * unit;
      await weth.mint(actor.address, wethAmount);
      await usdc.mint(actor.address, usdcAmount);
      await weth.connect(actor).approve(await cWETH.getAddress(), wethAmount);
      await usdc.connect(actor).approve(await cUSDC.getAddress(), usdcAmount);
      await cWETH.connect(actor).wrap(actor.address, wethAmount);
      await cUSDC.connect(actor).wrap(actor.address, usdcAmount);
      await cWETH.connect(actor).setOperator(poolAddress, (1n << 48n) - 1n);
      await cUSDC.connect(actor).setOperator(poolAddress, (1n << 48n) - 1n);
    }

    async function encrypt(signer: HardhatEthersSigner, amount: bigint) {
      const input = fhevm.createEncryptedInput(poolAddress, signer.address);
      input.add64(amount);
      const encrypted = await input.encrypt();
      return [encrypted.handles[0], encrypted.inputProof] as const;
    }

    async function decryptPosition(handle: Promise<string>, signer: HardhatEthersSigner) {
      return fhevm.userDecryptEuint(FhevmType.euint64, await handle, poolAddress, signer);
    }

    await pool.connect(deployer).depositLiquidity(deployer.address, ...await encrypt(deployer, 10_000n * unit));
    return { deployer, alice, bob, cWETH, cUSDC, priceFeed, pool, poolAddress, encrypt, decryptPosition };
  }

  async function depositCollateral() {
    const fixture = await deployFixture();
    const { alice, pool, encrypt } = fixture;
    await pool.connect(alice).depositCollateral(alice.address, ...await encrypt(alice, 2n * unit));
    return fixture;
  }

  async function borrowWithinLimit() {
    const fixture = await depositCollateral();
    const { alice, pool, encrypt } = fixture;
    await pool.connect(alice).borrow(alice.address, ...await encrypt(alice, 3_000n * unit));
    return fixture;
  }

  async function borrowToLimit() {
    const fixture = await borrowWithinLimit();
    const { alice, pool, encrypt } = fixture;
    await pool.connect(alice).borrow(alice.address, ...await encrypt(alice, 10_000n * unit));
    return fixture;
  }

  async function repayPart() {
    const fixture = await borrowToLimit();
    const { alice, pool, encrypt } = fixture;
    await pool.connect(alice).repay(alice.address, ...await encrypt(alice, 1_000n * unit));
    return fixture;
  }

  async function decryptBalance(token: ConfidentialToken, signer: HardhatEthersSigner) {
    const handle = await token.confidentialBalanceOf(signer.address);
    return fhevm.userDecryptEuint(FhevmType.euint64, handle, await token.getAddress(), signer);
  }

  it("credits 2 WETH as Alice's collateral and holds the matching tokens", async function () {
    const { alice, cWETH, pool, poolAddress, decryptPosition } = await depositCollateral();
    expect(await decryptPosition(pool.collateralOf(alice.address), alice)).to.equal(2n * unit);
    const poolBalance = await cWETH.confidentialBalanceOf(poolAddress);
    expect(await fhevm.debugger.decryptEuint(FhevmType.euint64, poolBalance)).to.equal(2n * unit);
  });

  it("borrows 3,000 cUSDC against Alice's collateral", async function () {
    const { alice, cUSDC, pool, decryptPosition } = await borrowWithinLimit();
    expect(await decryptPosition(pool.debtOf(alice.address), alice)).to.equal(3_000n * unit);
    expect(await decryptBalance(cUSDC, alice)).to.equal(4_000n * unit);
  });

  it("clamps excess borrowing to a total debt of 4,800 cUSDC", async function () {
    const { alice, cUSDC, pool, decryptPosition } = await borrowToLimit();
    expect(await decryptPosition(pool.debtOf(alice.address), alice)).to.equal(4_800n * unit);
    expect(await decryptBalance(cUSDC, alice)).to.equal(5_800n * unit);
  });

  it("reduces Alice's debt and wallet balance by the 1,000 cUSDC repayment", async function () {
    const { alice, cUSDC, pool, decryptPosition } = await repayPart();
    expect(await decryptPosition(pool.debtOf(alice.address), alice)).to.equal(3_800n * unit);
    expect(await decryptBalance(cUSDC, alice)).to.equal(4_800n * unit);
    expect(await fhevm.debugger.decryptEuint(FhevmType.euint64, await pool.totalLent())).to.equal(3_800n * unit);
  });

  it("clamps collateral withdrawals to the amount that keeps the debt covered", async function () {
    const { alice, cWETH, pool, encrypt, decryptPosition } = await repayPart();
    await pool.connect(alice).withdrawCollateral(alice.address, ...await encrypt(alice, 2n * unit));
    expect(await decryptPosition(pool.collateralOf(alice.address), alice)).to.equal(1_583_334n);
    expect(await decryptBalance(cWETH, alice)).to.equal(8_416_666n);
  });

  it("clamps new borrowing to zero after the price falls to $1,000", async function () {
    const { alice, cUSDC, priceFeed, pool, encrypt, decryptPosition } = await repayPart();
    await priceFeed.setPrice(1_000n * priceScale);
    const balanceBefore = await decryptBalance(cUSDC, alice);
    await pool.connect(alice).borrow(alice.address, ...await encrypt(alice, 100n * unit));
    expect(await decryptPosition(pool.debtOf(alice.address), alice)).to.equal(3_800n * unit);
    expect(await decryptBalance(cUSDC, alice)).to.equal(balanceBefore);
  });

  it("blocks new borrowing and allows a debt-free withdrawal when the price is zero", async function () {
    const { alice, cWETH, cUSDC, priceFeed, pool, encrypt, decryptPosition } = await depositCollateral();
    await priceFeed.setPrice(0);

    await pool.connect(alice).borrow(alice.address, ...await encrypt(alice, unit));
    expect(await decryptPosition(pool.debtOf(alice.address), alice)).to.equal(0n);
    expect(await decryptBalance(cUSDC, alice)).to.equal(1_000n * unit);

    await pool.connect(alice).withdrawCollateral(alice.address, ...await encrypt(alice, 2n * unit));
    expect(await decryptPosition(pool.collateralOf(alice.address), alice)).to.equal(0n);
    expect(await decryptBalance(cWETH, alice)).to.equal(10n * unit);
  });

  it("rejects repayment for another borrower and exposes no withdrawal from another account", async function () {
    const { alice, bob, cWETH, pool, poolAddress, encrypt, decryptPosition } = await repayPart();
    await expect(pool.connect(bob).repay(alice.address, ...await encrypt(bob, unit)))
      .to.be.revertedWithCustomError(pool, "UnauthorizedRepayment")
      .withArgs(bob.address, alice.address);

    const foreignWithdrawal = new ethers.Interface([
      "function withdrawCollateral(address from, address to, bytes32 encryptedAmount, bytes inputProof)",
    ]);
    const data = foreignWithdrawal.encodeFunctionData("withdrawCollateral", [
      alice.address, bob.address, ...await encrypt(bob, unit),
    ]);
    await expect(bob.sendTransaction({ to: poolAddress, data })).to.be.reverted;

    const aliceBalance = await decryptBalance(cWETH, alice);
    await pool.connect(bob).withdrawCollateral(alice.address, ...await encrypt(bob, unit));
    expect(await decryptPosition(pool.collateralOf(alice.address), alice)).to.equal(2n * unit);
    expect(await decryptBalance(cWETH, alice)).to.equal(aliceBalance);
  });

  it("withdraws 6,000 cUSDC and clamps the next request to the remaining 200 cUSDC", async function () {
    const { deployer, cUSDC, pool, encrypt, decryptPosition } = await repayPart();
    await pool.connect(deployer).withdrawLiquidity(deployer.address, ...await encrypt(deployer, 6_000n * unit));
    expect(await decryptPosition(pool.liquidityOf(deployer.address), deployer)).to.equal(4_000n * unit);
    expect(await decryptBalance(cUSDC, deployer)).to.equal(6_000n * unit);

    await pool.connect(deployer).withdrawLiquidity(deployer.address, ...await encrypt(deployer, 1_000n * unit));
    expect(await decryptPosition(pool.liquidityOf(deployer.address), deployer)).to.equal(3_800n * unit);
    expect(await decryptBalance(cUSDC, deployer)).to.equal(6_200n * unit);
  });

  it("preserves accounting when token pulls exceed the sender's balance", async function () {
    const { alice, pool, encrypt, decryptPosition } = await borrowWithinLimit();
    await pool.connect(alice).depositCollateral(alice.address, ...await encrypt(alice, 9n * unit));
    expect(await decryptPosition(pool.collateralOf(alice.address), alice)).to.equal(2n * unit);

    await pool.connect(alice).depositLiquidity(alice.address, ...await encrypt(alice, 5_000n * unit));
    expect(await decryptPosition(pool.liquidityOf(alice.address), alice)).to.equal(0n);

    // Alice has 4,000 cUSDC before depositing 3,000 and attempting to repay 2,000.
    await pool.connect(alice).depositLiquidity(alice.address, ...await encrypt(alice, 3_000n * unit));
    await pool.connect(alice).repay(alice.address, ...await encrypt(alice, 2_000n * unit));
    expect(await decryptPosition(pool.debtOf(alice.address), alice)).to.equal(3_000n * unit);
  });

  it("clamps a liquidity withdrawal to the caller's deposit even when the pool holds more", async function () {
    const { alice, cUSDC, pool, encrypt, decryptPosition } = await deployFixture();
    await pool.connect(alice).depositLiquidity(alice.address, ...await encrypt(alice, 100n * unit));
    await pool.connect(alice).withdrawLiquidity(alice.address, ...await encrypt(alice, 200n * unit));
    expect(await decryptPosition(pool.liquidityOf(alice.address), alice)).to.equal(0n);
    expect(await decryptBalance(cUSDC, alice)).to.equal(1_000n * unit);
  });
});
