import { FhevmType } from "@fhevm/mock-utils";
import { setBalance, time } from "@nomicfoundation/hardhat-network-helpers";
import { expect } from "chai";
import type { ContractTransactionReceipt, Interface } from "ethers";
import { ethers, fhevm } from "hardhat";
import {
  decrypt64, deployGhostGate, max64, mineTogether, position0, position1, price,
  type GhostGateFixture, type Market, type Position,
} from "./fixtures/ghostGate";
import { ConfidentialToken__factory, MockERC20__factory, MockGhostGateTransfer__factory } from "../typechain-types";

const borrowedWeth = [2_000_000n, 479n, 5_000n] as const;
const empty = [0n, 0n, 0n] as const;
type Pending = Awaited<ReturnType<GhostGateFixture["readRequest"]>>;
type Accounting = Awaited<ReturnType<GhostGateFixture["accounting"]>>;

function finalize(fixture: GhostGateFixture, pending: Pending) {
  const { gate, submitter } = fixture;
  return gate.connect(submitter).finalizeNetting(pending.id, pending.safe, pending.decryptionProof);
}

async function assertSettlement(
  fixture: GhostGateFixture, pending: Pending, before: Accounting, receipt: ContractTransactionReceipt,
  positions: readonly [Position, Position], amount: bigint,
) {
  const { gate, markets, marketAddresses, tokens, weth, usdc, owner } = fixture;
  const debtMarket = Number(pending.request.debtMarket) as Market;
  const sourceMarket = debtMarket === 0 ? 1 : 0;
  const source = marketAddresses[sourceMarket];
  const debt = marketAddresses[debtMarket];
  const interfaces = new Map<string, Interface>([
    [await gate.getAddress(), gate.interface],
    [marketAddresses[0], markets[0].interface],
    [marketAddresses[1], markets[1].interface],
    [await tokens[0].getAddress(), tokens[0].interface],
    [await tokens[1].getAddress(), tokens[1].interface],
    [await weth.getAddress(), weth.interface],
    [await usdc.getAddress(), usdc.interface],
  ]);
  const events = receipt.logs.flatMap((log) => {
    const parsed = interfaces.get(log.address)?.parseLog(log);
    return parsed ? [{ address: log.address, ...parsed }] : [];
  });
  expect(events.map(({ name }) => name)).to.deep.equal([
    "PublicDecryptionVerified", "ConfidentialTransfer", "GhostGateCollateralReleased", "GhostGateDebtCredited",
    "NettingFinalized",
  ]);
  const [, transfer, release, credit, finalized] = events;
  expect(transfer.address).to.equal(await tokens[sourceMarket].getAddress());
  expect(transfer.args.from).to.equal(source);
  expect(transfer.args.to).to.equal(debt);
  expect(await decrypt64(transfer.args.amount)).to.equal(amount);
  expect(release.address).to.equal(source);
  expect([...release.args]).to.deep.equal([owner.address, debt, transfer.args.amount]);
  expect(credit.address).to.equal(debt);
  expect([...credit.args]).to.deep.equal([owner.address, transfer.args.amount]);
  expect([...finalized.args]).to.deep.equal([pending.id, owner.address, BigInt(debtMarket), receipt.from]);
  expect(receipt.gasUsed).to.be.at.most(2_000_000n);

  const after = await fixture.accounting();
  expect(after.positions).to.deep.equal(positions);
  expect(after.totals).to.deep.equal(positions.map((position) => position[1]));
  const custody = before.custody.map((balances) => [...balances]);
  custody[sourceMarket][sourceMarket] -= amount;
  custody[sourceMarket][debtMarket] += amount;
  expect(after.custody).to.deep.equal(custody);
  expect(after.wallets).to.deep.equal(before.wallets);
  expect(after.supply).to.deep.equal(before.supply);
  expect(await gate.activeRequestOf(owner.address)).to.equal(0n);
  expect([...(await gate.getRequest(pending.id))]).to.deep.equal([
    ethers.ZeroAddress, 0n, 0n, 0n, ethers.ZeroHash, ethers.ZeroHash, ethers.ZeroHash,
  ]);
}

async function settle(
  fixture: GhostGateFixture, pending: Pending, before: Accounting, positions: readonly [Position, Position],
  amount: bigint,
) {
  expect(pending.safe).to.equal(true);
  const receipt = (await (await finalize(fixture, pending)).wait())!;
  await assertSettlement(fixture, pending, before, receipt, positions, amount);
  return receipt;
}

async function rejectSettlement(fixture: GhostGateFixture, pending: Pending, error: string, args = [pending.id]) {
  const before = await fixture.accounting();
  await expect(finalize(fixture, pending)).to.be.revertedWithCustomError(fixture.gate, error).withArgs(...args);
  expect(await fixture.accounting()).to.deep.equal(before);
  expect(await fixture.gate.activeRequestOf(fixture.owner.address)).to.equal(pending.id);
  expect(await fixture.gate.getRequest(pending.id)).to.deep.equal(pending.request);
}

async function requestAtBorrow(fixture: GhostGateFixture, p0: Position, p1: Position) {
  const { gate, m0, m1, owner, seed, encrypt, accounting, readRequest } = fixture;
  await seed(p0, p1);
  const [input0, input1] = await Promise.all([encrypt(m0, p0[1]), encrypt(m1, p1[1])]);
  const t0 = await time.latest() + 1;
  const nonce = await owner.getNonce();
  const [borrow0, borrow1, request] = await mineTogether(async () => [
    await m0.connect(owner).borrow(owner.address, ...input0, { nonce, gasLimit: 3_000_000 }),
    await m1.connect(owner).borrow(owner.address, ...input1, { nonce: nonce + 1, gasLimit: 3_000_000 }),
    await gate.connect(owner).requestNetting(0, t0 + 300, { nonce: nonce + 2, gasLimit: 3_000_000 }),
  ] as const, t0);
  const receipt = (await request.wait())!;
  expect((await borrow0.wait())!.blockNumber).to.equal(receipt.blockNumber);
  expect((await borrow1.wait())!.blockNumber).to.equal(receipt.blockNumber);
  expect(receipt.gasUsed).to.be.at.most(3_000_000n);
  const before = await accounting();
  expect(before.raw.clocks).to.deep.equal([BigInt(t0), BigInt(t0)]);
  expect(before.positions).to.deep.equal([p0, p1]);
  return { pending: await readRequest(), receipt, t0, before };
}

describe("GhostGate", function () {
  it("01 · cancels both cUSDC legs in full and restores lending cash", async function () {
    const fixture = await deployGhostGate();
    await fixture.open();
    const before = await fixture.accounting();
    const request = await fixture.request(0);
    expect(await fixture.accounting()).to.deep.equal(before);
    await settle(fixture, request, before, [[5_000n, 0n, position0[2]], [0n, 0n, position1[2]]], 2_000_000n);
    expect((await fixture.accounting()).custody[1][0]).to.equal(19_472_600n);
  });

  it("02 · settles the cWETH debt and preserves the residual collateral", async function () {
    const fixture = await deployGhostGate();
    await fixture.open(position0, borrowedWeth);
    const before = await fixture.accounting();
    await settle(fixture, await fixture.request(1), before, [[4_521n, position0[1], position0[2]], position1], 479n);
    expect((await fixture.accounting()).custody[0][1]).to.equal(5_000n);
  });

  it("03 · transfers the smaller source balance and leaves residual debt", async function () {
    const fixture = await deployGhostGate();
    await fixture.open([5_000n, 3_000_000n, position0[2]], position1);
    await settle(fixture, await fixture.request(0), await fixture.accounting(),
      [[5_000n, 1_000_000n, position0[2]], [0n, 0n, position1[2]]], 2_000_000n);
  });

  it("04 · rejects a source that would become unhealthy after release", async function () {
    const fixture = await deployGhostGate();
    await fixture.open(position0, borrowedWeth);
    const pending = await fixture.request(0);
    expect(pending.safe).to.equal(false);
    await rejectSettlement(fixture, pending, "UnsafeNetting");
  });

  it("05 · rejects a position that was unhealthy before settlement", async function () {
    const fixture = await deployGhostGate();
    await fixture.open();
    await fixture.feed.setPrice(40_000_000_000n);
    const pending = await fixture.request(0);
    expect(pending.safe).to.equal(false);
    await rejectSettlement(fixture, pending, "UnsafeNetting");
  });

  it("06 · consumes a request once under competing submissions and accepts a new zero transfer", async function () {
    const fixture = await deployGhostGate();
    const { gate, submitter, other } = fixture;
    await fixture.open();
    const before = await fixture.accounting();
    const pending = await fixture.request(0);
    const args = [pending.id, pending.safe, pending.decryptionProof, { gasLimit: 2_000_000 }] as const;
    const [first, second] = await mineTogether(async () => [
      await gate.connect(submitter).finalizeNetting(...args),
      await gate.connect(other).finalizeNetting(...args),
    ] as const);
    const receipts = await Promise.all([first, second].map((tx) => ethers.provider.getTransactionReceipt(tx.hash)));
    expect(receipts[0]!.blockNumber).to.equal(receipts[1]!.blockNumber);
    expect(receipts.map((receipt) => receipt!.status).sort()).to.deep.equal([0, 1]);
    const positions = [[5_000n, 0n, position0[2]], [0n, 0n, position1[2]]] as const;
    const successful = receipts[0]!.status === 1 ? first : second;
    await assertSettlement(fixture, pending, before, (await successful.wait())!, positions, 2_000_000n);
    await expect(finalize(fixture, pending)).to.be.revertedWithCustomError(gate, "InvalidNettingRequest")
      .withArgs(pending.id);
    const next = await fixture.request(0);
    expect(next.id).to.be.greaterThan(pending.id);
    await settle(fixture, next, await fixture.accounting(), positions, 0n);
  });

  it("07 · rejects every direct pool hook and isolates owner authorization", async function () {
    const fixture = await deployGhostGate();
    const { gate, m0, m1, owner, other } = fixture;
    await fixture.open(position0, borrowedWeth);
    const original = await fixture.accounting();
    const pending = await fixture.request(1);
    const unauthorized = m0.connect(other);
    const deadline = pending.request.deadline;
    for (const call of [
      () => unauthorized.ghostGateFingerprint(owner.address, true),
      () => unauthorized.ghostGatePreviewDebt(owner.address, deadline),
      () => unauthorized.ghostGatePlanSource(owner.address, price, deadline, ethers.ZeroHash),
      () => unauthorized.ghostGateCheckDebt(owner.address, price, ethers.ZeroHash, ethers.ZeroHash),
      () => unauthorized.ghostGateAccrueDebt(owner.address),
      () => unauthorized.ghostGateRelease(owner.address, m1, ethers.ZeroHash),
      () => unauthorized.ghostGateCredit(owner.address, ethers.ZeroHash),
    ]) {
      await expect(call()).to.be.revertedWithCustomError(m0, "GhostGateOnly").withArgs(other.address);
    }
    const thirdParty = await fixture.request(0, 300, other);
    expect(thirdParty.request.owner).to.equal(other.address);
    expect(await gate.activeRequestOf(owner.address)).to.equal(pending.id);
    await expect(gate.connect(other).cancelNetting(pending.id)).to.be.revertedWithCustomError(gate, "NotRequestOwner")
      .withArgs(pending.id, other.address);
    expect(await fixture.accounting()).to.deep.equal(original);
    expect((await fixture.accounting(other.address)).positions).to.deep.equal([empty, empty]);
  });

  it("08 · binds proofs to request IDs even when replacement requests share a block", async function () {
    const fixture = await deployGhostGate();
    const { gate, owner, submitter } = fixture;
    await fixture.open(position0, borrowedWeth);
    const before = await fixture.accounting();
    const deadline = await time.latest() + 301;
    const nonce = await owner.getNonce();
    const [a, cancel, b] = await mineTogether(async () => [
      await gate.connect(owner).requestNetting(1, deadline, { nonce, gasLimit: 3_000_000 }),
      await gate.connect(owner).cancelNetting(1n, { nonce: nonce + 1, gasLimit: 150_000 }),
      await gate.connect(owner).requestNetting(1, deadline, { nonce: nonce + 2, gasLimit: 3_000_000 }),
    ] as const);
    const [receiptA, receiptCancel, receiptB] = await Promise.all([a.wait(), cancel.wait(), b.wait()]);
    expect(receiptA!.blockNumber).to.equal(receiptB!.blockNumber);
    expect(receiptCancel!.blockNumber).to.equal(receiptB!.blockNumber);
    expect(receiptA!.gasUsed).to.be.at.most(3_000_000n);
    expect(receiptB!.gasUsed).to.be.at.most(3_000_000n);
    const [eventA, eventB] = await gate.queryFilter(
      gate.filters.NettingRequested(undefined, owner.address), receiptA!.blockNumber,
    );
    expect(eventA.args.safetyHandle).to.not.equal(eventB.args.safetyHandle);
    const proofA = await fhevm.publicDecrypt([eventA.args.safetyHandle]);
    const pending = await fixture.readRequest();
    expect(pending.id).to.equal(2n);
    const verifierErrors = new ethers.Contract(await gate.getAddress(), ["error KMSInvalidSigner(address invalidSigner)"]);
    await expect(gate.connect(submitter).finalizeNetting(pending.id, true, proofA.decryptionProof))
      .to.be.revertedWithCustomError(verifierErrors, "KMSInvalidSigner");
    await expect(gate.connect(submitter).finalizeNetting(pending.id, false, pending.decryptionProof))
      .to.be.revertedWithCustomError(verifierErrors, "KMSInvalidSigner");
    expect(await fixture.accounting()).to.deep.equal(before);
    await settle(fixture, pending, before, [[4_521n, position0[1], position0[2]], position1], 479n);
  });

  it("09 · detects changed positions or price and replaces an expired request", async function () {
    const fixture = await deployGhostGate();
    const { gate, owner, m0, weth, cWeth } = fixture;
    await fixture.open(position0, borrowedWeth);
    const now = await time.latest();
    const ownerGate = gate.connect(owner);
    await expect(ownerGate.requestNetting(2, now + 300)).to.be.revertedWithCustomError(gate, "InvalidDebtMarket")
      .withArgs(2n);
    await expect(ownerGate.requestNetting(1, now)).to.be.revertedWithCustomError(gate, "InvalidDeadline")
      .withArgs(now);
    const farDeadline = await time.latest() + 902;
    await expect(ownerGate.requestNetting(1, farDeadline)).to.be.revertedWithCustomError(gate, "InvalidDeadline")
      .withArgs(farDeadline);
    await fixture.feed.setPrice(max64 + 1n);
    await expect(ownerGate.requestNetting(1, await time.latest() + 300)).to.be.revertedWithCustomError(
      gate, "OraclePriceOutOfRange",
    ).withArgs(max64 + 1n);
    await fixture.feed.setPrice(price);
    const pending = await fixture.request(1);
    await expect(ownerGate.requestNetting(0, await time.latest() + 300)).to.be.revertedWithCustomError(
      gate, "ActiveNettingExists",
    ).withArgs(pending.id);
    const amount = 1_000n * await cWeth.rate();
    await weth.mint(owner.address, amount);
    await weth.connect(owner).approve(cWeth, amount);
    await cWeth.connect(owner).wrap(owner.address, amount);
    await m0.connect(owner).depositCollateral(owner.address, ...await fixture.encrypt(m0, 1_000n));
    expect((await fixture.accounting()).positions).to.deep.equal([[6_000n, position0[1], position0[2]], borrowedWeth]);
    await rejectSettlement(fixture, pending, "StaleNetting");

    const independent = await deployGhostGate();
    await independent.open(position0, borrowedWeth);
    const priced = await independent.request(1);
    await independent.feed.setPrice(price + 1n);
    await rejectSettlement(independent, priced, "OraclePriceChanged", [price, price + 1n]);
    await time.increaseTo(pending.request.deadline + 1n);
    await rejectSettlement(fixture, pending, "NettingExpired");
    const beforeReplacement = await fixture.accounting();
    const replacement = await fixture.request(1);
    const [cancelled] = await gate.queryFilter(gate.filters.NettingCancelled(pending.id, owner.address),
      replacement.receipt.blockNumber);
    expect(cancelled.args.requestId).to.equal(pending.id);
    expect((await gate.getRequest(pending.id)).owner).to.equal(ethers.ZeroAddress);
    expect(replacement.id).to.be.greaterThan(pending.id);
    expect(await fixture.accounting()).to.deep.equal(beforeReplacement);
  });

  it("10 · accrues actual target interest while using the deadline debt for safety", async function () {
    const fixture = await deployGhostGate(45n);
    const { pending, t0, before, receipt } = await requestAtBorrow(fixture, position0, position1);
    await time.setNextBlockTimestamp(t0 + 200);
    const finalized = await settle(fixture, pending, before,
      [[5_000n, 6_000n, position0[2]], [0n, 0n, position1[2]]], 2_000_000n);
    expect((await fixture.accounting()).raw.clocks).to.deep.equal([BigInt(t0 + 200), BigInt(t0 + 200)]);
    console.log(`      mock gas case 10 request=${receipt.gasUsed} finalize=${finalized.gasUsed}`);
  });

  it("11 · includes elapsed interest in the actual transfer quantity", async function () {
    const fixture = await deployGhostGate(45n);
    const { pending, t0, before, receipt } = await requestAtBorrow(fixture, [5_000n, 1_000_000n, position0[2]], position1);
    await time.setNextBlockTimestamp(t0 + 200);
    const finalized = await settle(fixture, pending, before,
      [[5_000n, 0n, position0[2]], [997_000n, 0n, position1[2]]], 1_003_000n);
    console.log(`      mock gas case 11 request=${receipt.gasUsed} finalize=${finalized.gasUsed}`);
  });

  it("12 · handles empty pools, protects position ACLs, and rejects insufficient custody", async function () {
    const blank = await deployGhostGate();
    const before = await blank.accounting();
    expect(before.raw.positions).to.deep.equal(Array(2).fill(Array(3).fill(ethers.ZeroHash)));
    expect(before.raw.custody).to.deep.equal(Array(2).fill(Array(2).fill(ethers.ZeroHash)));
    await settle(blank, await blank.request(0), before, [empty, empty], 0n);
    const blankCollateral = await blank.m1.collateralOf(blank.owner.address);
    const blankPool = await blank.m1.getAddress();
    expect(await fhevm.userDecryptEuint(FhevmType.euint64, blankCollateral, blankPool, blank.owner)).to.equal(0n);
    await expect(fhevm.userDecryptEuint(FhevmType.euint64, blankCollateral, blankPool, blank.other)).to.be.rejected;

    const fixture = await deployGhostGate();
    const { cUsdc, m1, other, owner } = fixture;
    await fixture.open();
    const source = await m1.getAddress();
    const impersonated = await ethers.getImpersonatedSigner(source);
    await setBalance(source, ethers.parseEther("1"));
    const input = fhevm.createEncryptedInput(await cUsdc.getAddress(), source);
    input.add64(1_000_000n);
    const { handles, inputProof } = await input.encrypt();
    await cUsdc.connect(impersonated)["confidentialTransfer(address,bytes32,bytes)"](other.address, handles[0], inputProof);
    const short = await fixture.accounting();
    expect(short.custody[1][1]).to.equal(1_000_000n);
    expect(short.positions).to.deep.equal([position0, position1]);
    const pending = await fixture.request(0);
    expect(pending.safe).to.equal(false);
    for (const handle of [await m1.collateralOf(owner.address), await cUsdc.confidentialBalanceOf(source)]) {
      await expect(fhevm.publicDecrypt([handle])).to.be.rejected;
    }
    await rejectSettlement(fixture, pending, "UnsafeNetting");
  });

  it("13 · rejects a match that is healthy immediately but unsafe at the deadline", async function () {
    const fixture = await deployGhostGate(45n);
    const p0 = [5_000n, 1_200_000n, position0[2]] as const;
    const p1 = [2_000_000n, 384n, position1[2]] as const;
    const { pending } = await requestAtBorrow(fixture, p0, p1);
    expect((800_000n * 80n / 100n) * 100_000_000n / price).to.equal(384n);
    expect((794_600n * 80n / 100n) * 100_000_000n / price).to.equal(382n);
    expect(pending.safe).to.equal(false);
    await rejectSettlement(fixture, pending, "UnsafeNetting");
  });

  it("14 · shares exact health boundaries with liquidation and checks wide arithmetic", async function () {
    for (const debt of [480n, 481n]) {
      const fixture = await deployGhostGate(0n, debt === 481n ? 166_000_000_000n : price);
      const { m1, owner } = fixture;
      const m1Position = [1_000_000n, debt, 5_000n] as const;
      await fixture.seed(empty, m1Position);
      await fixture.borrow(1, debt === 480n ? 1_000n : debt);
      await fixture.feed.setPrice(price);
      expect((await fixture.accounting()).positions).to.deep.equal([empty, m1Position]);
      const receipt = (await (await m1.requestLiquidation(owner.address)).wait())!;
      const [liquidation] = await m1.queryFilter(m1.filters.LiquidationRequested(owner.address), receipt.blockNumber);
      const { requestId } = liquidation.args;
      const { clearValues } = await fhevm.publicDecrypt([requestId]);
      expect(clearValues[requestId as `0x${string}`]).to.equal(debt > 480n);
      const pending = await fixture.request(1);
      expect(pending.safe).to.equal(debt === 480n);
      if (pending.safe) await settle(fixture, pending, await fixture.accounting(), [empty, m1Position], 0n);
      else await rejectSettlement(fixture, pending, "UnsafeNetting");
    }

    const wide = await deployGhostGate();
    const collateral = 250_000_000_000n;
    const limit = 120_192_307n;
    await wide.seed(empty, [collateral, 0n, limit + 1n]);
    await wide.borrow(1, limit + 1n);
    expect((await wide.accounting()).positions[1][1]).to.equal(limit);
    const cashLimited = await deployGhostGate();
    await cashLimited.seed(empty, [collateral, 0n, 5_000n]);
    await cashLimited.borrow(1, limit + 1n);
    expect((await cashLimited.accounting()).positions[1][1]).to.equal(5_000n);

    const growth = await deployGhostGate(45n, 100_000_000n);
    const largeDebt = 1_000_000_000_000_000_000n;
    const p1 = [2n * largeDebt, largeDebt, largeDebt] as const;
    const { pending } = await requestAtBorrow(growth, empty, p1);
    expect(largeDebt * 45n).to.be.greaterThan(max64);
    const cappedIncrease = (max64 / 45n) * 45n / 10_000n;
    expect((largeDebt + cappedIncrease) * 100_000_000n).to.be.lessThan(p1[0] * 80n / 100n * 100_000_000n);
    expect(pending.safe).to.equal(false);
    await rejectSettlement(growth, pending, "UnsafeNetting");

    const { gate, m1, owner, rate1 } = growth;
    const [ , last ] = (await growth.accounting()).raw.clocks;
    const from = await gate.getAddress();
    const to = await m1.getAddress();
    const preview = (at: bigint) => ethers.provider.call({
      from, to, data: m1.interface.encodeFunctionData("ghostGatePreviewDebt", [owner.address, at]),
    });
    await expect(preview(last - 1n)).to.be.revertedWithCustomError(m1, "AccrualOutOfRange").withArgs(to);
    await time.increaseTo(await rate1.startTime() + 300n);
    await rate1.closeEpoch(1n << 128n);
    await expect(preview(last + 301n)).to.be.revertedWithCustomError(m1, "AccrualOutOfRange").withArgs(to);
    await time.increaseTo(await rate1.startTime() + 600n);
    await rate1.closeEpoch(ethers.MaxUint256);
    await expect(preview(last + 301n)).to.be.revertedWithCustomError(m1, "AccrualOutOfRange").withArgs(to);
  });

  it("15 · wrapper returns the actual transfer and grants persistent sender and recipient ACL", async function () {
    const [deployer] = await ethers.getSigners();
    const underlying = await new MockERC20__factory(deployer).deploy("USD Coin", "USDC", 6);
    const wrapper = await new ConfidentialToken__factory(deployer).deploy(underlying, "Confidential USDC", "cUSDC");
    const harness = new MockGhostGateTransfer__factory(deployer);
    const sender = await harness.deploy();
    const recipient = await harness.deploy();
    const senderAddress = await sender.getAddress();
    const recipientAddress = await recipient.getAddress();
    await underlying.mint(deployer.address, 10n);
    await underlying.approve(wrapper, 10n);
    await wrapper.wrap(senderAddress, 10n);

    for (const [requested, credited] of [[7n, 7n], [4n, 0n]]) {
      const sent = await (await sender.send(wrapper, recipient, requested)).wait();
      const [transfer] = await wrapper.queryFilter(wrapper.filters.ConfidentialTransfer(senderAddress, recipientAddress),
        sent!.blockNumber);
      const [senderResult] = await sender.queryFilter(sender.filters.Incremented(), sent!.blockNumber);
      expect(await decrypt64(transfer.args.amount)).to.equal(credited);
      expect(await decrypt64(senderResult.args.result)).to.equal(credited + 1n);

      const received = await (await recipient.receiveHandle(transfer.args.amount)).wait();
      expect(received!.blockNumber).to.be.greaterThan(sent!.blockNumber);
      const [recipientResult] = await recipient.queryFilter(recipient.filters.Incremented(), received!.blockNumber);
      expect(await decrypt64(recipientResult.args.result)).to.equal(credited + 1n);
      expect(await decrypt64(await wrapper.confidentialBalanceOf(senderAddress))).to.equal(3n);
      expect(await decrypt64(await wrapper.confidentialBalanceOf(recipientAddress))).to.equal(7n);
    }
  });

  it("16 · a third-party liquidation check that accrues interest stales the netting proof", async function () {
    const fixture = await deployGhostGate(45n);
    const { pending, t0, before } = await requestAtBorrow(fixture, position0, position1);
    const { m0, gate, owner, other } = fixture;
    await time.setNextBlockTimestamp(t0 + 20);
    await m0.connect(other).requestLiquidation(owner.address);
    const changed = await fixture.accounting();
    expect(changed.raw.clocks[0]).to.equal(BigInt(t0 + 20));
    expect(changed.positions[0][1]).to.equal(2_000_600n);
    expect(changed.raw.positions[0][1]).to.not.equal(before.raw.positions[0][1]);
    const fingerprint = await ethers.provider.call({
      from: await gate.getAddress(), to: await m0.getAddress(),
      data: m0.interface.encodeFunctionData("ghostGateFingerprint", [owner.address, false]),
    });
    expect(fingerprint).to.not.equal(pending.request.debtFingerprint);
    expect(pending.safe).to.equal(true);
    await rejectSettlement(fixture, pending, "StaleNetting");
  });

  for (const market of [0, 1] as const) {
    it(`matches zero and positive business paths and per-entry gas in M${market}`, async function () {
      const measured = [];
      for (const positive of [false, true]) {
        const fixture = await deployGhostGate();
        const p0 = [position0[0], market === 0 && positive ? position0[1] : 0n, position0[2]] as const;
        const p1 = [position1[0], market === 1 && positive ? borrowedWeth[1] : 0n, position1[2]] as const;
        await fixture.open(p0, p1);
        const before = await fixture.accounting();
        const pending = await fixture.request(market);
        const amount = market === 0 ? p0[1] : p1[1];
        const after = market === 0
          ? [[p0[0], 0n, p0[2]], [p1[0] - amount, p1[1], p1[2]]] as const
          : [[p0[0] - amount, p0[1], p0[2]], [p1[0], 0n, p1[2]]] as const;
        const receipt = await settle(fixture, pending, before, after, amount);
        measured.push([pending.receipt.gasUsed, receipt.gasUsed] as const);
      }
      const [zero, positive] = measured;
      for (const [index, entry] of ["request", "finalize"].entries()) {
        const delta = zero[index] > positive[index] ? zero[index] - positive[index] : positive[index] - zero[index];
        expect(delta * 100n, entry).to.be.at.most(positive[index] * 10n);
      }
      console.log(`      mock gas M${market} zero request=${zero[0]} finalize=${zero[1]}` +
        ` positive request=${positive[0]} finalize=${positive[1]}`);
    });
  }
});
