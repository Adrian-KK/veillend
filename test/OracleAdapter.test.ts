import { time } from "@nomicfoundation/hardhat-network-helpers";
import { expect } from "chai";
import { ethers } from "hardhat";
import { MockAggregator__factory, OracleAdapter__factory } from "../typechain-types";
import { deployFundedPool, ethUsdPrice, unit } from "./fixtures/fundedPool";

describe("OracleAdapter", function () {
  async function deployOracle() {
    const [deployer] = await ethers.getSigners();
    const aggregator = await new MockAggregator__factory(deployer).deploy(ethUsdPrice);
    const adapter = await new OracleAdapter__factory(deployer).deploy(await aggregator.getAddress(), 7_200);
    return { aggregator, adapter };
  }

  it("returns the latest aggregator price", async function () {
    const { aggregator, adapter } = await deployOracle();
    expect(await adapter.latestPrice()).to.equal(ethUsdPrice);
    await aggregator.setPrice(ethUsdPrice + 100_000_000n);
    expect(await adapter.latestPrice()).to.equal(ethUsdPrice + 100_000_000n);
  });

  it("reverts for data three hours old", async function () {
    const { aggregator, adapter } = await deployOracle();
    const now = await time.increase(10_800);
    const updatedAt = now - 10_800;
    await aggregator.setUpdatedAt(updatedAt);
    await expect(adapter.latestPrice()).to.be.revertedWithCustomError(adapter, "StalePrice").withArgs(updatedAt);
  });

  for (const answer of [0n, -1n]) {
    it(`reverts for an answer of ${answer}`, async function () {
      const { aggregator, adapter } = await deployOracle();
      await aggregator.setPrice(answer);
      await expect(adapter.latestPrice()).to.be.revertedWithCustomError(adapter, "InvalidPrice").withArgs(answer);
    });
  }

  it("reports eight decimals", async function () {
    const { adapter } = await deployOracle();
    expect(await adapter.decimals()).to.equal(8n);
  });

  it("lets a pool borrow with the adapter as its price feed", async function () {
    const { adapter } = await deployOracle();
    const { alice, pool, encrypt, decryptAliceDebt } = await deployFundedPool(await adapter.getAddress());
    expect(await pool.debtOf(alice.address)).to.not.equal(ethers.ZeroHash);
    expect(await pool.liquidityOf(alice.address)).to.not.equal(ethers.ZeroHash);
    await pool.connect(alice).borrow(alice.address, ...await encrypt(alice, 3_000n * unit));
    expect(await decryptAliceDebt()).to.equal(3_000n * unit);
  });
});
