import { FhevmType } from "@fhevm/mock-utils";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { expect } from "chai";
import { ethers, fhevm } from "hardhat";
import { MockPriceFeed__factory, RateEpoch__factory } from "../typechain-types";
import { deployFundedPool } from "./fixtures/fundedPool";

describe("M1 reverse market", function () {
  async function deployReverseMarket() {
    const [lender] = await ethers.getSigners();
    const priceFeed = await new MockPriceFeed__factory(lender).deploy(166_369_000_000n);
    const rateEpoch = await new RateEpoch__factory(lender).deploy(45);
    const fixture = await deployFundedPool(await priceFeed.getAddress(), await rateEpoch.getAddress(), false);
    const { pool, alice, encrypt } = fixture;
    const poolAddress = await pool.getAddress();

    async function positionCollateral() {
      return fhevm.userDecryptEuint(FhevmType.euint64, await pool.collateralOf(alice.address), poolAddress, alice);
    }

    async function borrow(amount: bigint) {
      return pool.connect(alice).borrow(alice.address, ...await encrypt(alice, amount));
    }

    async function checkHealth() {
      const receipt = await (await pool.requestLiquidation(alice.address)).wait();
      const [request] = await pool.queryFilter(pool.filters.LiquidationRequested(alice.address), receipt!.blockNumber);
      const requestId = request.args.requestId as `0x${string}`;
      const { clearValues, decryptionProof } = await fhevm.publicDecrypt([requestId]);
      return { requestId, unhealthy: clearValues[requestId], decryptionProof };
    }

    return { ...fixture, priceFeed, rateEpoch, positionCollateral, borrow, checkHealth };
  }

  it("silently clamps a 0.005 cWETH request to 0.000961 cWETH at $1,663.69", async function () {
    const { pool, borrow, decryptAliceDebt } = await deployReverseMarket();
    expect(await pool.collateralIsPriced()).to.equal(false);
    await expect(borrow(5_000n)).to.emit(pool, "Borrowed");
    expect(await decryptAliceDebt()).to.equal(961n);
  });

  it("borrows exactly 0.000500 cWETH below the cap", async function () {
    const { borrow, decryptAliceDebt } = await deployReverseMarket();
    await borrow(500n);
    expect(await decryptAliceDebt()).to.equal(500n);
  });

  it("clamps over-withdrawal, repays the debt, and withdraws the remaining collateral", async function () {
    const { alice, pool, borrow, encrypt, decryptAliceDebt, positionCollateral } = await deployReverseMarket();
    await borrow(500n);
    async function withdrawAll() {
      await pool.connect(alice).withdrawCollateral(alice.address, ...await encrypt(alice, 2_000_000n));
    }
    await withdrawAll();
    expect(await positionCollateral()).to.equal(1_039_807n);
    await pool.connect(alice).repay(alice.address, ...await encrypt(alice, 1_000n));
    expect(await decryptAliceDebt()).to.equal(0n);
    await withdrawAll();
    expect(await positionCollateral()).to.equal(0n);
  });

  it("liquidates after ETH rises, capping repayment at 50% and seizing cUSDC with a 5% bonus", async function () {
    const { alice, lender, pool, priceFeed, collateralToken, borrow, checkHealth, encrypt, decryptAliceDebt,
      positionCollateral } = await deployReverseMarket();
    await borrow(901n);
    expect((await checkHealth()).unhealthy).to.equal(false);
    await priceFeed.setPrice(200_001_000_000n);
    const { requestId, unhealthy, decryptionProof } = await checkHealth();
    expect(unhealthy).to.equal(true);
    await pool.connect(lender).finalizeLiquidation(alice.address, requestId, true, decryptionProof,
      ...await encrypt(lender, 901n));
    expect(await decryptAliceDebt()).to.equal(451n);
    expect(await positionCollateral()).to.equal(1_054_995n);
    const seized = await collateralToken.confidentialBalanceOf(lender.address);
    expect(await fhevm.userDecryptEuint(FhevmType.euint64, seized, await collateralToken.getAddress(), lender))
      .to.equal(945_005n);
  });

  it("accrues four cWETH base units on a 900-base-unit debt over one epoch at 45 bps", async function () {
    const { borrow, checkHealth, rateEpoch, decryptAliceDebt } = await deployReverseMarket();
    expect(await rateEpoch.currentRate()).to.equal(45n);
    await borrow(900n);
    await time.setNextBlockTimestamp(await time.latest() + 300);
    expect((await checkHealth()).unhealthy).to.equal(false);
    expect(await decryptAliceDebt()).to.equal(904n);
  });
});
