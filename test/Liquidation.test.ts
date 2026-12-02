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

describe("Liquidation", function () {
  const unit = 1_000_000n;
  const priceScale = 100_000_000n;
  const droppedPrice = 1_000n * priceScale;

  async function deployFixture(debt: bigint = 3_000n * unit) {
    const [deployer, alice, bob] = await ethers.getSigners();
    const MockERC20 = new MockERC20__factory(deployer);
    const weth = await MockERC20.deploy("Wrapped Ether", "WETH", 18);
    const usdc = await MockERC20.deploy("USD Coin", "USDC", 6);
    const ConfidentialToken = new ConfidentialToken__factory(deployer);
    const cWETH = await ConfidentialToken.deploy(await weth.getAddress(), "Confidential WETH", "cWETH");
    const cUSDC = await ConfidentialToken.deploy(await usdc.getAddress(), "Confidential USDC", "cUSDC");
    const priceFeed = await new MockPriceFeed__factory(deployer).deploy(3_000n * priceScale);
    const nonce = await deployer.getNonce();
    const standalone = ethers.getCreateAddress({ from: deployer.address, nonce });
    const pool = await new LendingPool__factory(deployer).deploy(
      await cWETH.getAddress(), await cUSDC.getAddress(), await priceFeed.getAddress(), ethers.ZeroAddress, true, standalone,
      { nonce },
    );
    const poolAddress = await pool.getAddress();

    for (const actor of [deployer, alice, bob]) {
      const wethAmount = ethers.parseEther("10");
      const usdcAmount = (actor === deployer ? 10_000n : 3_000n) * unit;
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

    async function decryptPosition(handle: Promise<string>) {
      return fhevm.userDecryptEuint(FhevmType.euint64, await handle, poolAddress, alice);
    }

    async function requestAndDecrypt(borrower: string) {
      const tx = await pool.connect(bob).requestLiquidation(borrower);
      const receipt = await tx.wait();
      const requested = receipt?.logs
        .map((log) => pool.interface.parseLog(log))
        .find((log) => log?.name === "LiquidationRequested");
      expect(requested?.args.borrower).to.equal(borrower);
      const requestId = requested!.args.requestId as `0x${string}`;
      const { clearValues, decryptionProof } = await fhevm.publicDecrypt([requestId]);
      const unhealthy = clearValues[requestId];
      if (typeof unhealthy !== "boolean") throw new Error("The liquidation request did not decrypt to a boolean");
      return { requestId, unhealthy, decryptionProof };
    }

    await pool.connect(deployer).depositLiquidity(deployer.address, ...await encrypt(deployer, 10_000n * unit));
    await pool.connect(alice).depositCollateral(alice.address, ...await encrypt(alice, 2n * unit));
    await pool.connect(alice).borrow(alice.address, ...await encrypt(alice, debt));
    return { deployer, alice, bob, cWETH, cUSDC, priceFeed, pool, encrypt, decryptPosition, requestAndDecrypt };
  }

  async function decryptBalance(token: ConfidentialToken, signer: HardhatEthersSigner) {
    const handle = await token.confidentialBalanceOf(signer.address);
    return fhevm.userDecryptEuint(FhevmType.euint64, handle, await token.getAddress(), signer);
  }

  it("rejects a healthy position", async function () {
    const { alice, bob, pool, encrypt, requestAndDecrypt } = await deployFixture();
    const emptyPosition = await requestAndDecrypt(bob.address);
    expect(emptyPosition.unhealthy).to.equal(false);

    const { requestId, unhealthy, decryptionProof } = await requestAndDecrypt(alice.address);
    expect(unhealthy).to.equal(false);
    const repayment = await encrypt(bob, 1_000n * unit);
    await expect(pool.connect(bob).finalizeLiquidation(alice.address, requestId, unhealthy, decryptionProof, ...repayment))
      .to.be.revertedWithCustomError(pool, "NotLiquidatable").withArgs(alice.address);
    await expect(pool.connect(bob).finalizeLiquidation(alice.address, requestId, true, decryptionProof, ...repayment))
      .to.be.reverted;
  });

  it("repays 1,000 cUSDC and seizes 1.05 cWETH after the price drops", async function () {
    const { alice, bob, cWETH, cUSDC, priceFeed, pool, encrypt, decryptPosition, requestAndDecrypt } = await deployFixture();
    await priceFeed.setPrice(droppedPrice);
    const { requestId, unhealthy, decryptionProof } = await requestAndDecrypt(alice.address);
    expect(unhealthy).to.equal(true);
    const wethBefore = await decryptBalance(cWETH, bob);
    const usdcBefore = await decryptBalance(cUSDC, bob);
    const lentBefore = await fhevm.debugger.decryptEuint(FhevmType.euint64, await pool.totalLent());

    await expect(pool.connect(bob).finalizeLiquidation(
      alice.address, requestId, unhealthy, decryptionProof, ...await encrypt(bob, 1_000n * unit),
    )).to.emit(pool, "LiquidationFinalized");

    expect(await decryptPosition(pool.debtOf(alice.address))).to.equal(2_000_000_000n);
    expect(await decryptPosition(pool.collateralOf(alice.address))).to.equal(950_000n);
    expect(await decryptBalance(cWETH, bob)).to.equal(wethBefore + 1_050_000n);
    expect(await decryptBalance(cUSDC, bob)).to.equal(usdcBefore - 1_000_000_000n);
    expect(await fhevm.debugger.decryptEuint(FhevmType.euint64, await pool.totalLent()))
      .to.equal(lentBefore - 1_000_000_000n);
  });

  it("caps repayment at 50% of the debt", async function () {
    const { alice, bob, priceFeed, pool, encrypt, decryptPosition, requestAndDecrypt } = await deployFixture();
    await priceFeed.setPrice(droppedPrice);
    const { requestId, unhealthy, decryptionProof } = await requestAndDecrypt(alice.address);

    await pool.connect(bob).finalizeLiquidation(
      alice.address, requestId, unhealthy, decryptionProof, ...await encrypt(bob, 2_000n * unit),
    );

    expect(await decryptPosition(pool.debtOf(alice.address))).to.equal(1_500_000_000n);
    expect(await decryptPosition(pool.collateralOf(alice.address))).to.equal(425_000n);
  });

  it("rejects invalid and replayed requests", async function () {
    const { alice, bob, priceFeed, pool, encrypt, requestAndDecrypt } = await deployFixture();
    await priceFeed.setPrice(droppedPrice);
    const { requestId, unhealthy, decryptionProof } = await requestAndDecrypt(alice.address);
    const repayment = await encrypt(bob, 1_000n * unit);
    const finalize = (id: string) =>
      pool.connect(bob).finalizeLiquidation(alice.address, id, unhealthy, decryptionProof, ...repayment);

    const unknownId = ethers.hexlify(ethers.randomBytes(32));
    await expect(finalize(unknownId)).to.be.revertedWithCustomError(pool, "InvalidLiquidationRequest").withArgs(unknownId);

    await finalize(requestId);
    await expect(finalize(requestId)).to.be.revertedWithCustomError(pool, "InvalidLiquidationRequest").withArgs(requestId);
  });

  it("rejects a request when the oracle price recovers and cures the position", async function () {
    const { alice, bob, priceFeed, pool, encrypt, requestAndDecrypt } = await deployFixture();
    await priceFeed.setPrice(droppedPrice);
    const { requestId, unhealthy, decryptionProof } = await requestAndDecrypt(alice.address);
    expect(unhealthy).to.equal(true);
    const repayment = await encrypt(bob, 1_000n * unit);
    const finalize = () =>
      pool.connect(bob).finalizeLiquidation(alice.address, requestId, unhealthy, decryptionProof, ...repayment);

    await priceFeed.setPrice(0n);
    await expect(finalize()).to.be.revertedWithCustomError(pool, "NotLiquidatable").withArgs(alice.address);
    await priceFeed.setPrice(3_000n * priceScale);
    expect((await requestAndDecrypt(alice.address)).unhealthy).to.equal(false);
    await expect(finalize()).to.be.revertedWithCustomError(pool, "InvalidLiquidationRequest").withArgs(requestId);
  });

  for (const action of ["repay", "depositCollateral"] as const) {
    it(`rejects a stale request after the borrower cures the position with ${action}`, async function () {
      const { alice, bob, priceFeed, pool, encrypt, requestAndDecrypt } = await deployFixture();
      await priceFeed.setPrice(droppedPrice);
      const { requestId, unhealthy, decryptionProof } = await requestAndDecrypt(alice.address);
      expect(unhealthy).to.equal(true);

      const amount = action === "repay" ? 1_500n * unit : 2n * unit;
      await pool.connect(alice)[action](alice.address, ...await encrypt(alice, amount));
      expect((await requestAndDecrypt(alice.address)).unhealthy).to.equal(false);
      await expect(pool.connect(bob).finalizeLiquidation(
        alice.address, requestId, unhealthy, decryptionProof, ...await encrypt(bob, 1_000n * unit),
      )).to.be.revertedWithCustomError(pool, "InvalidLiquidationRequest").withArgs(requestId);
    });
  }

  it("refreshes the same request ID for an unchanged borrower", async function () {
    const { alice, bob, priceFeed, pool, encrypt, requestAndDecrypt } = await deployFixture();
    await priceFeed.setPrice(droppedPrice);
    const first = await requestAndDecrypt(alice.address);
    const refreshed = await requestAndDecrypt(alice.address);
    expect(refreshed.requestId).to.equal(first.requestId);
    expect(refreshed.unhealthy).to.equal(true);
    await expect(pool.connect(bob).finalizeLiquidation(
      alice.address, refreshed.requestId, refreshed.unhealthy, refreshed.decryptionProof, ...await encrypt(bob, unit),
    )).to.emit(pool, "LiquidationFinalized");
  });

  it("rejects a colliding request for a different borrower", async function () {
    const { deployer, bob, pool, requestAndDecrypt } = await deployFixture();
    const { requestId, unhealthy } = await requestAndDecrypt(bob.address);
    expect(unhealthy).to.equal(false);
    await expect(pool.requestLiquidation(deployer.address))
      .to.be.revertedWithCustomError(pool, "InvalidLiquidationRequest").withArgs(requestId);
  });

  it("caps seizure at the borrower's available collateral", async function () {
    const { deployer, alice, bob, cWETH, pool, priceFeed, encrypt, decryptPosition, requestAndDecrypt } =
      await deployFixture(4_800n * unit);
    await priceFeed.setPrice(droppedPrice);
    const unfunded = await requestAndDecrypt(alice.address);
    const deployerWethBefore = await decryptBalance(cWETH, deployer);
    await pool.connect(deployer).finalizeLiquidation(
      alice.address, unfunded.requestId, unfunded.unhealthy, unfunded.decryptionProof,
      ...await encrypt(deployer, 2_400n * unit),
    );
    expect(await decryptPosition(pool.debtOf(alice.address))).to.equal(4_800_000_000n);
    expect(await decryptPosition(pool.collateralOf(alice.address))).to.equal(2_000_000n);
    expect(await decryptBalance(cWETH, deployer)).to.equal(deployerWethBefore);

    const { requestId, unhealthy, decryptionProof } = await requestAndDecrypt(alice.address);
    const wethBefore = await decryptBalance(cWETH, bob);
    await pool.connect(bob).finalizeLiquidation(
      alice.address, requestId, unhealthy, decryptionProof, ...await encrypt(bob, 2_400n * unit),
    );

    expect(await decryptPosition(pool.debtOf(alice.address))).to.equal(2_400_000_000n);
    expect(await decryptPosition(pool.collateralOf(alice.address))).to.equal(0n);
    expect(await decryptBalance(cWETH, bob)).to.equal(wethBefore + 2_000_000n);
  });
});
