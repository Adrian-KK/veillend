import { loadFixture, time } from "@nomicfoundation/hardhat-network-helpers";
import { expect } from "chai";
import { ethers } from "hardhat";
import { RateEpoch__factory } from "../typechain-types";

describe("RateEpoch", function () {
  async function deployRateEpoch() {
    const [keeper, other] = await ethers.getSigners();
    const rateEpoch = await new RateEpoch__factory(keeper).deploy(45);
    return { keeper, other, rateEpoch };
  }

  it("publishes the initial rate for epoch zero", async function () {
    const { keeper, rateEpoch } = await loadFixture(deployRateEpoch);
    expect(await rateEpoch.keeper()).to.equal(keeper.address);
    expect(await rateEpoch.currentEpoch()).to.equal(0n);
    expect(await rateEpoch.epochRate(0)).to.equal(45n);
    expect(await rateEpoch.currentRate()).to.equal(45n);
    expect(await rateEpoch.EPOCH_DURATION()).to.equal(300n);
  });

  it("rejects closing an epoch before its duration elapses", async function () {
    const { rateEpoch } = await loadFixture(deployRateEpoch);
    await expect(rateEpoch.closeEpoch(60)).to.be.revertedWithCustomError(rateEpoch, "EpochNotOver");
  });

  it("advances the epoch and publishes the keeper's next rate", async function () {
    const { rateEpoch } = await loadFixture(deployRateEpoch);
    await time.increase(300);
    await expect(rateEpoch.closeEpoch(60)).to.emit(rateEpoch, "EpochClosed").withArgs(1n, 60n);
    expect(await rateEpoch.currentEpoch()).to.equal(1n);
    expect(await rateEpoch.currentRate()).to.equal(60n);
    expect(await rateEpoch.epochRate(0)).to.equal(45n);
    expect(await rateEpoch.epochRate(1)).to.equal(60n);
  });

  it("rejects a non-keeper even after the epoch ends", async function () {
    const { other, rateEpoch } = await loadFixture(deployRateEpoch);
    await time.increase(300);
    await expect(rateEpoch.connect(other).closeEpoch(60)).to.be.revertedWithCustomError(rateEpoch, "NotKeeper");
  });

  it("rejects closing twice during the same epoch", async function () {
    const { rateEpoch } = await loadFixture(deployRateEpoch);
    await time.increase(300);
    await rateEpoch.closeEpoch(60);
    await expect(rateEpoch.closeEpoch(70)).to.be.revertedWithCustomError(rateEpoch, "EpochNotOver");
  });

  it("maps timestamps to epochs at the 300-second boundaries", async function () {
    const { rateEpoch } = await loadFixture(deployRateEpoch);
    const start = await rateEpoch.startTime();
    expect(await rateEpoch.epochOf(start - 1n)).to.equal(0n);
    expect(await rateEpoch.epochOf(start)).to.equal(0n);
    expect(await rateEpoch.epochOf(start + 299n)).to.equal(0n);
    expect(await rateEpoch.epochOf(start + 300n)).to.equal(1n);
    expect(await rateEpoch.epochOf(start + 600n)).to.equal(2n);
  });
});
