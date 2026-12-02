import { FhevmType } from "@fhevm/mock-utils";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { expect } from "chai";
import { ethers, fhevm } from "hardhat";
import { createKeeper, type KeeperFhevm } from "../keeper/keeper";
import { MockPriceFeed__factory, RateEpoch__factory } from "../typechain-types";
import { deployFundedPool, ethUsdPrice, unit } from "./fixtures/fundedPool";
import { deployGhostGate } from "./fixtures/ghostGate";

describe("Keeper", function () {
  const repayAmount = 1_000n * unit;
  const nextRateBps = 60;
  const droppedPrice = ethUsdPrice / 3n;

  const keeperFhevm: KeeperFhevm = {
    createEncryptedInput(contractAddress, userAddress) {
      const input = fhevm.createEncryptedInput(contractAddress, userAddress);
      return {
        add64: (value) => { input.add64(value); },
        async encrypt() {
          const { handles, inputProof } = await input.encrypt();
          return { handles: handles.map(ethers.hexlify), inputProof: ethers.hexlify(inputProof) };
        },
      };
    },
    publicDecrypt: (handles) => fhevm.publicDecrypt(handles),
  };

  async function setup() {
    const [lender] = await ethers.getSigners();
    const rateEpoch = await new RateEpoch__factory(lender).deploy(45);
    const priceFeed = await new MockPriceFeed__factory(lender).deploy(ethUsdPrice);
    const fixture = await deployFundedPool(await priceFeed.getAddress(), await rateEpoch.getAddress());
    const { alice, pool, encrypt } = fixture;
    await pool.connect(alice).borrow(alice.address, ...await encrypt(alice, 3_000n * unit));
    const keeper = createKeeper({ pool, rateEpoch, signer: lender, fhevm: keeperFhevm, repayAmount, nextRateBps });
    const poolAddress = await pool.getAddress();

    async function decryptAliceCollateral() {
      const handle = await pool.collateralOf(alice.address);
      return fhevm.userDecryptEuint(FhevmType.euint64, handle, poolAddress, alice);
    }

    return { ...fixture, keeper, priceFeed, rateEpoch, decryptAliceCollateral };
  }

  it("repays 1,000 cUSDC and seizes 1.05 WETH from an unhealthy borrower", async function () {
    const { alice, keeper, pool, priceFeed, decryptAliceDebt, decryptAliceCollateral } = await setup();
    expect(await decryptAliceDebt()).to.equal(3_000n * unit);
    expect(await decryptAliceCollateral()).to.equal(2n * unit);
    await priceFeed.setPrice(droppedPrice);

    const { liquidations } = await keeper.runOnce([alice.address]);

    expect(liquidations).to.have.length(1);
    expect(liquidations[0]).to.include({ borrower: alice.address, unhealthy: true });
    const [settled] = await pool.queryFilter(pool.filters.LiquidationFinalized(alice.address));
    expect(liquidations[0]).to.include({
      finalizeTx: settled.transactionHash, repaidHandle: settled.args.repaid, seizedHandle: settled.args.seized,
    });
    expect(await decryptAliceDebt()).to.equal(2_000n * unit);
    expect(await decryptAliceCollateral()).to.equal(950_000n);
  });

  it("polls an unchanged healthy borrower twice without errors or finalizing", async function () {
    const { alice, keeper, pool, decryptAliceDebt, decryptAliceCollateral } = await setup();
    const debt = await decryptAliceDebt();
    const collateral = await decryptAliceCollateral();

    const { liquidations } = await keeper.runOnce([alice.address]);
    const secondPoll = await keeper.runOnce([alice.address]);

    expect(liquidations).to.have.length(1);
    expect(liquidations[0]).to.include({ borrower: alice.address, unhealthy: false });
    expect(secondPoll.liquidations).to.have.length(1);
    expect(secondPoll.liquidations[0]).to.include({ borrower: alice.address, unhealthy: false });
    const requests = await pool.queryFilter(pool.filters.LiquidationRequested(alice.address));
    expect(requests).to.have.length(2);
    expect(requests[1].args.requestId).to.equal(requests[0].args.requestId);
    expect(liquidations[0]).to.include({ requestId: requests[0].args.requestId, requestTx: requests[0].transactionHash });
    expect(secondPoll.liquidations[0]).to.include({ requestId: requests[1].args.requestId, requestTx: requests[1].transactionHash });
    expect(await decryptAliceDebt()).to.equal(debt);
    expect(await decryptAliceCollateral()).to.equal(collateral);
    expect(await pool.queryFilter(pool.filters.LiquidationFinalized())).to.have.length(0);
  });

  it("closes a due epoch from chain time and skips a second close", async function () {
    const { keeper, rateEpoch } = await setup();
    await time.increase(300);

    expect(await keeper.closeDueEpochs()).to.deep.equal({ closed: true, epoch: 1n });
    expect(await rateEpoch.currentEpoch()).to.equal(1n);
    expect(await rateEpoch.currentRate()).to.equal(BigInt(nextRateBps));
    expect(await keeper.closeDueEpochs()).to.deep.equal({ closed: false, epoch: 1n });
  });

  it("uses a fresh request after a previous liquidation consumed its request", async function () {
    const { alice, keeper, pool, priceFeed, encrypt, decryptAliceDebt } = await setup();
    await priceFeed.setPrice(droppedPrice);

    // Use Alice's borrowed cUSDC for the manual liquidation to preserve the keeper's reserve.
    const tx = await pool.connect(alice).requestLiquidation(alice.address);
    const receipt = await tx.wait();
    const [request] = await pool.queryFilter(pool.filters.LiquidationRequested(alice.address), receipt!.blockNumber);
    const { requestId } = request.args;
    const { clearValues, decryptionProof } = await keeperFhevm.publicDecrypt([requestId]);
    expect(clearValues[requestId]).to.equal(true);
    const repayment = await encrypt(alice, repayAmount);
    const finalize = () => pool.connect(alice).finalizeLiquidation(
      alice.address, requestId, true, decryptionProof, ...repayment,
    );
    await (await finalize()).wait();
    await expect(finalize()).to.be.revertedWithCustomError(pool, "InvalidLiquidationRequest").withArgs(requestId);
    const debtAfterManual = await decryptAliceDebt();
    expect(debtAfterManual).to.equal(2_000n * unit);

    const { liquidations } = await keeper.runOnce([alice.address]);

    expect(liquidations).to.have.length(1);
    expect(liquidations[0]).to.include({ borrower: alice.address, unhealthy: true });
    expect(await decryptAliceDebt()).to.equal(debtAfterManual - repayAmount);
    const finalized = await pool.queryFilter(pool.filters.LiquidationFinalized(alice.address));
    expect(finalized).to.have.length(2);
    expect(finalized[0].args.requestId).to.equal(requestId);
    expect(finalized[1].args.requestId).to.not.equal(requestId);
    expect(liquidations[0]).to.include({
      requestId: finalized[1].args.requestId, finalizeTx: finalized[1].transactionHash,
      repaidHandle: finalized[1].args.repaid, seizedHandle: finalized[1].args.seized,
    });
  });

  it("skips active netting in regular and check-only scans and resumes after the deadline", async function () {
    const fixture = await deployGhostGate();
    const { owner, deployer, gate, m0, rate0 } = fixture;
    await fixture.open();
    const keeper = createKeeper({
      pool: m0, rateEpoch: rate0, ghostGate: gate, signer: deployer, fhevm: keeperFhevm, repayAmount, nextRateBps,
    });
    const { request } = await fixture.request(0);
    const expected = [{ borrower: owner.address, unhealthy: null, skipped: "active-netting" }];
    const before = await fixture.accounting();
    expect((await keeper.runOnce([owner.address])).liquidations).to.deep.equal(expected);
    expect((await keeper.runOnce([owner.address], true)).liquidations).to.deep.equal(expected);
    await time.increaseTo(request.deadline);
    expect((await keeper.runOnce([owner.address], true)).liquidations).to.deep.equal(expected);
    expect(await m0.queryFilter(m0.filters.LiquidationRequested(owner.address))).to.have.length(0);
    expect(await fixture.accounting()).to.deep.equal(before);

    await time.increaseTo(request.deadline + 1n);
    const { liquidations } = await keeper.runOnce([owner.address], true);
    const [checked] = await m0.queryFilter(m0.filters.LiquidationRequested(owner.address));
    expect(liquidations).to.deep.equal([{
      borrower: owner.address, unhealthy: false, requestId: checked.args.requestId, requestTx: checked.transactionHash,
    }]);
  });
});
