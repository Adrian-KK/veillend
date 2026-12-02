import { FhevmType } from "@fhevm/mock-utils";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { expect } from "chai";
import { ethers, fhevm } from "hardhat";
import { MockPriceFeed__factory, RateEpoch__factory } from "../typechain-types";
import { deployFundedPool, ethUsdPrice, unit } from "./fixtures/fundedPool";

describe("Interest", function () {
  async function borrowWithRate(initialRate?: number) {
    const [deployer] = await ethers.getSigners();
    const priceFeed = await new MockPriceFeed__factory(deployer).deploy(ethUsdPrice);
    const rateEpoch = initialRate === undefined ? ethers.ZeroAddress :
      await (await new RateEpoch__factory(deployer).deploy(initialRate)).getAddress();
    const fixture = await deployFundedPool(await priceFeed.getAddress(), rateEpoch);
    const { alice, pool, encrypt } = fixture;
    await pool.connect(alice).borrow(alice.address, ...await encrypt(alice, 3_000n * unit));
    return { ...fixture, priceFeed };
  }

  async function repayAfterOneEpoch(fixture: Awaited<ReturnType<typeof borrowWithRate>>) {
    const { alice, pool, encrypt, decryptAliceDebt } = fixture;
    await time.increase(300);
    await pool.connect(alice).repay(alice.address, ...await encrypt(alice, 1_000n * unit));
    const debt = await decryptAliceDebt();
    expect(await fhevm.debugger.decryptEuint(FhevmType.euint64, await pool.totalLent())).to.equal(debt);
    return debt;
  }

  it("adds about 13.5 cUSDC of interest to a 3,000 cUSDC debt after one epoch", async function () {
    const debt = await repayAfterOneEpoch(await borrowWithRate(45));
    expect(debt).to.be.closeTo(2_013_500_000n, 1n);
  });

  it("charges no interest when the pool has no rate contract", async function () {
    expect(await repayAfterOneEpoch(await borrowWithRate())).to.equal(2_000_000_000n);
  });

  it("charges no interest at a zero rate", async function () {
    expect(await repayAfterOneEpoch(await borrowWithRate(0))).to.equal(2_000_000_000n);
  });

  it("accrues outstanding debt before a second borrow", async function () {
    const { alice, pool, encrypt, decryptAliceDebt } = await borrowWithRate(45);
    await time.increase(300);
    await pool.connect(alice).borrow(alice.address, ...await encrypt(alice, 100n * unit));
    expect(await decryptAliceDebt()).to.equal(3_113_500_000n);
  });

  it("accrues outstanding debt before calculating a collateral withdrawal", async function () {
    const { alice, pool, encrypt, decryptAliceDebt } = await borrowWithRate(45);
    await time.increase(300);
    await pool.connect(alice).withdrawCollateral(alice.address, ...await encrypt(alice, 2n * unit));
    expect(await decryptAliceDebt()).to.equal(3_013_500_000n);
    const collateral = await pool.collateralOf(alice.address);
    expect(await fhevm.userDecryptEuint(FhevmType.euint64, collateral, await pool.getAddress(), alice))
      .to.equal(1_255_625n);
  });

  it("includes pending interest in the requested health bit", async function () {
    const { alice, pool, priceFeed, decryptAliceDebt } = await borrowWithRate(1);
    const borrowedAt = await time.latest();
    await priceFeed.setPrice(187_500_000_000n); // 2 WETH at 80% LLTV supports exactly 3,000 cUSDC.
    await time.setNextBlockTimestamp(borrowedAt + 150);
    await pool.requestLiquidation(alice.address);
    expect(await decryptAliceDebt()).to.equal(3_000_000_000n);
    await time.setNextBlockTimestamp(borrowedAt + 300);
    const tx = await pool.requestLiquidation(alice.address);
    const receipt = await tx.wait();
    const [request] = await pool.queryFilter(pool.filters.LiquidationRequested(alice.address), receipt!.blockNumber);
    const requestId = request.args.requestId as `0x${string}`;
    const { clearValues } = await fhevm.publicDecrypt([requestId]);
    expect(clearValues[requestId]).to.equal(true);
    expect(await decryptAliceDebt()).to.equal(3_000_300_000n);
  });

  it("accrues outstanding debt before finalizing a liquidation", async function () {
    const { lender, alice, pool, priceFeed, encrypt, decryptAliceDebt } = await borrowWithRate(45);
    await priceFeed.setPrice(ethUsdPrice / 3n);
    const tx = await pool.requestLiquidation(alice.address);
    const receipt = await tx.wait();
    const request = receipt?.logs.map((log) => pool.interface.parseLog(log))
      .find((log) => log?.name === "LiquidationRequested");
    expect(request?.args.borrower).to.equal(alice.address);
    const requestId = request!.args.requestId as `0x${string}`;
    const { clearValues, decryptionProof } = await fhevm.publicDecrypt([requestId]);
    expect(clearValues[requestId]).to.equal(true);

    await time.increase(300);
    await pool.finalizeLiquidation(alice.address, requestId, true, decryptionProof,
      ...await encrypt(lender, 1_000n * unit));
    expect(await decryptAliceDebt()).to.equal(2_013_500_000n);
  });
});
