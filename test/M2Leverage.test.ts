import { takeSnapshot, time } from "@nomicfoundation/hardhat-network-helpers";
import { expect } from "chai";
import { ethers, fhevm } from "hardhat";
import { configureMarkets, readMarkets, scanMarkets } from "../keeper/index";
import { decrypt64, deployGhostGate, mineTogether } from "./fixtures/ghostGate";
import { decryptFor, deployM2, encrypt, MAX_U64, measureMock, mockKeeperFhevm, U } from "./fixtures/m2";

describe("M2 leverage market", function () {
  this.timeout(120_000);

  it("M2-01 · matches 1× with an ordinary loan and pays the owner's wallet", async function () {
    const plain = await deployM2();
    const levered = await deployM2();
    const normal = await plain.borrow(U / 2n);
    const { pool, owner } = levered;
    const nonce = await pool.positionNonce(owner.address);
    const tx = await pool.connect(owner).leveragedBorrow(
      1, ...await encrypt(pool, owner, U / 2n), nonce, await time.latest() + 1,
    );
    const receipt = (await tx.wait())!;
    const [leverage] = await pool.queryFilter(pool.filters.LeverageBorrowed(), receipt.blockNumber);
    const [borrow] = await pool.queryFilter(pool.filters.Borrowed(), receipt.blockNumber);
    expect([...borrow.args]).to.deep.equal([owner.address, owner.address, leverage.args.borrowed]);
    expect(await decryptFor(owner, levered.poolAddress, leverage.args.addedCollateral)).to.equal(0n);
    expect(await plain.pool.queryFilter(plain.pool.filters.Borrowed(), normal.blockNumber)).to.have.length(1);
    const actual = await levered.balances();
    expect(actual).to.deep.equal(await plain.balances());
    expect(actual).to.include({ C: U, D: U / 2n, L: 0n, B: 4_500_000n, T: U / 2n, wallet: U / 2n, S: U });
  });

  it("M2-02 · settles 2×, 3× and 4× at exact balances using one pull and one mint", async function () {
    for (const gear of [2, 3, 4]) {
      const f = await deployM2();
      const receipt = await f.leverage(gear);
      const principal = BigInt(gear - 1) * U;
      const [event] = await f.pool.queryFilter(f.pool.filters.LeverageBorrowed(), receipt.blockNumber);
      expect(event.args.owner).to.equal(f.owner.address);
      expect(event.args.leverage).to.equal(BigInt(gear));
      expect(event.args.nonce).to.equal(1n);
      expect(await decryptFor(f.owner, f.poolAddress, event.args.borrowed)).to.equal(principal);
      expect(await decryptFor(f.owner, f.poolAddress, event.args.addedCollateral)).to.equal(principal);
      const pulls = await f.token.queryFilter(f.token.filters.ConfidentialTransfer(), receipt.blockNumber);
      const mints = await f.vault.queryFilter(f.vault.filters.ConfidentialTransfer(), receipt.blockNumber);
      expect(pulls).to.have.length(1);
      expect(mints).to.have.length(1);
      expect([...pulls[0].args]).to.deep.equal([f.poolAddress, f.vaultAddress, event.args.borrowed]);
      expect([...mints[0].args]).to.deep.equal([ethers.ZeroAddress, f.poolAddress, event.args.addedCollateral]);
      expect(await f.balances()).to.deep.equal({
        C: U + principal, D: principal, L: 0n, B: 5n * U - principal, T: principal, LP: 5n * U, wallet: 0n,
        S: U + principal, R: U + principal + 100_000n, custody: U + principal,
      });
      if (gear === 4) {
        const lots = [17n, 33n, 47n, 60n].map((k) => k * (U / 100n) / 20n);
        expect(lots).to.deep.equal([8_500n, 16_500n, 23_500n, 30_000n]);
        expect(lots.map((end, i) => (end - (lots[i - 1] ?? 0n)) * 100n))
          .to.deep.equal([850_000n, 800_000n, 700_000n, 650_000n]);
        measureMock("4× opening, index 100, positive", receipt);
      }
    }
  });

  it("M2-03 · rounds uneven 3× prefixes and settles a 4× position at index 101", async function () {
    const uneven = await deployM2({ seed: 1_000_100n });
    const prefixes = [1n, 2n, 3n].map((step) => step * 2n * 10_001n / 3n);
    expect(prefixes).to.deep.equal([6_667n, 13_334n, 20_002n]);
    await uneven.leverage(3);
    expect(await uneven.balances()).to.include({ C: 3_000_300n, D: 2_000_200n, B: 2_999_800n, T: 2_000_200n });

    const matured = await deployM2({ activationBeforeSeed: true });
    expect(await matured.vault.shareIndex()).to.equal(101n);
    const receipt = await matured.leverage(4);
    expect(await matured.balances()).to.include({ C: 4n * U, D: 3_030_000n, B: 1_970_000n, T: 3_030_000n });
    measureMock("4× opening, index 101, positive", receipt);
  });

  it("M2-04 · rejects unsupported public inputs and atomically zeros an underfunded 4×", async function () {
    const f = await deployM2({ cash: 2n * U });
    const pool = f.pool.connect(f.owner);
    const nonce = await pool.positionNonce(f.owner.address);
    const deadline = await time.latest() + 60;
    const before = await f.balances();
    for (const gear of [0, 5, 255]) {
      await expect(pool.leveragedBorrow(gear, ethers.ZeroHash, "0x", nonce, deadline))
        .to.be.revertedWithCustomError(pool, "InvalidLeverage").withArgs(gear);
    }
    const input = await encrypt(pool, f.owner, U);
    await expect(pool.leveragedBorrow(4, ...input, nonce, deadline)).to.be.revertedWithCustomError(pool, "InvalidLeverageInput");
    await expect(pool.leveragedBorrow(1, ethers.ZeroHash, "0x", nonce, deadline))
      .to.be.revertedWithCustomError(pool, "InvalidLeverageInput");
    await expect(pool.leveragedBorrow(4, ethers.ZeroHash, "0x", nonce, await time.latest()))
      .to.be.revertedWithCustomError(pool, "DeadlineExpired");
    await expect(pool.deleverage(4, nonce, deadline)).to.be.revertedWithCustomError(pool, "InvalidDeleverageTarget");
    expect(await pool.positionNonce(f.owner.address)).to.equal(nonce);
    const receipt = await f.leverage(4);
    measureMock("4× opening, index 100, zero liquidity gate", receipt);
    expect(await f.balances()).to.deep.equal(before);
    expect(await pool.positionNonce(f.owner.address)).to.equal(nonce + 1n);
  });

  it("M2-05 · accepts a four-batch 3× seed and zeros a non-batch 4× seed", async function () {
    const small = await deployM2({ seed: 400n });
    const prefixes = [2n, 5n, 8n];
    expect(prefixes.map((end, i) => 10n * end <= 9n * (4n + (prefixes[i - 1] ?? 0n))))
      .to.deep.equal([true, true, true]);
    await small.leverage(3);
    expect(await small.balances()).to.include({ C: 1200n, D: 800n, B: 4_999_200n, T: 800n });
    const odd = await deployM2({ seed: 399n });
    const before = await odd.balances();
    await odd.leverage(4);
    expect(await odd.balances()).to.deep.equal(before);
  });

  it("M2-06 · ignores the ETH quote and liquidates only after the test index drops below the boundary", async function () {
    const f = await deployM2({ variable: true });
    await f.leverage(4);
    await f.wrap(f.liquidator, U);
    await f.oracle.setPrice(829n * 10n ** 8n);
    expect((await f.health()).unhealthy).to.equal(false);
    await f.testVault!.setIndex(84);
    expect((await f.health()).unhealthy).to.equal(false);
    await f.testVault!.setIndex(83);
    const pending = await f.health();
    expect(pending.unhealthy).to.equal(true);
    expect(await f.position()).to.include({ C: 4n * U, D: 3n * U });
    const tx = await f.finalized(pending, U);
    const receipt = (await tx.wait())!;
    const [event] = await f.pool.queryFilter(f.pool.filters.LiquidationFinalized(), receipt.blockNumber);
    expect([...event.args].slice(0, 3)).to.deep.equal([f.owner.address, f.liquidator.address, pending.id]);
    expect(await decryptFor(f.liquidator, f.tokenAddress, event.args.repaid)).to.equal(U);
    expect(await decryptFor(f.liquidator, f.vaultAddress, event.args.seized)).to.equal(1_265_061n);
    expect(await f.balances()).to.include({ C: 2_734_939n, D: 2n * U, B: 3n * U, T: 2n * U });
  });

  it("M2-07 · accrues exactly 600,750 before a same-block liquidation at 13,350 seconds", async function () {
    const f = await deployM2({ rate: 45 });
    const opened = await f.leverage(4);
    measureMock("4× opening with active accrual", opened);
    expect((await f.health()).unhealthy).to.equal(false);
    await f.wrap(f.liquidator, U);
    const { last } = await f.accrual();
    const timestamp = Number(last) + 13_350;
    const repayment = await encrypt(f.pool, f.liquidator, U);
    const snapshot = await takeSnapshot();
    await time.setNextBlockTimestamp(timestamp);
    const preview = await f.health();
    expect(preview.unhealthy).to.equal(true);
    expect(await f.position()).to.include({ D: 3n * U });
    expect((await f.accrual()).last).to.equal(last);
    // The same time, position and sequence reproduce this mock request handle after restoring the fixture.
    await snapshot.restore();
    // Move past the mock coprocessor's processed block before replaying, without changing the settlement time.
    await time.increase(1);
    const pool = f.pool.connect(f.liquidator);
    const [request, finalize] = await mineTogether(async () => {
      const request = await pool.requestLiquidation(f.owner.address, { gasLimit: 4_000_000 });
      const finalize = await pool.finalizeLiquidation(
        f.owner.address, preview.id, true, preview.decryptionProof, ...repayment, { gasLimit: 4_000_000 },
      );
      return [request, finalize] as const;
    }, timestamp);
    const requestReceipt = (await request.wait())!;
    const receipt = (await finalize.wait())!;
    expect(requestReceipt.blockNumber).to.equal(receipt.blockNumber);
    expect((await ethers.provider.getBlock(receipt.blockNumber))!.timestamp).to.equal(timestamp);
    const [event] = await f.pool.queryFilter(f.pool.filters.LiquidationFinalized(), receipt.blockNumber);
    expect([...event.args].slice(0, 3)).to.deep.equal([f.owner.address, f.liquidator.address, preview.id]);
    const repaid = await decryptFor(f.liquidator, f.tokenAddress, event.args.repaid);
    expect(repaid).to.equal(U);
    expect(await decryptFor(f.liquidator, f.vaultAddress, event.args.seized)).to.equal(1_050_000n);
    const balance = await f.balances();
    expect(balance).to.include({ C: 2_950_000n, D: 2_600_750n, B: 3n * U, T: 2_600_750n, custody: 2_950_000n });
    expect(balance.D + repaid).to.equal(3_600_750n);
    expect(balance.D + repaid - 3n * U).to.equal(600_750n);
    measureMock("interest-triggered health request", requestReceipt);
    measureMock("finalizeLiquidation, accrued and positive", receipt);
  });

  it("M2-08 · treats the LLTV boundary as healthy and the next base unit as unhealthy", async function () {
    const equal = await deployM2({ variable: true });
    await equal.withDebt(3_600_000n);
    expect((await equal.position()).D).to.equal(3_600_000n);
    const healthy = await equal.health();
    expect(healthy.unhealthy).to.equal(false);
    await expect(equal.finalized(healthy, U)).to.be.revertedWithCustomError(equal.pool, "NotLiquidatable");
    const over = await deployM2({ variable: true });
    await over.withDebt(3_600_001n);
    expect((await over.position()).D).to.equal(3_600_001n);
    expect((await over.health()).unhealthy).to.equal(true);
  });

  it("M2-09 · uses one vault burn to reverse 4→2 and can start from an unhealthy position", async function () {
    const f = await deployM2();
    await f.leverage(4);
    const receipt = await f.reverse(2);
    expect(await f.balances()).to.include({ C: 2n * U, D: U, B: 4n * U, T: U, R: 2_100_000n, S: 2n * U });
    const [event] = await f.pool.queryFilter(f.pool.filters.Deleveraged(), receipt.blockNumber);
    const burns = await f.vault.queryFilter(f.vault.filters.ConfidentialTransfer(), receipt.blockNumber);
    const returned = await f.token.queryFilter(f.token.filters.ConfidentialTransfer(f.vaultAddress, f.poolAddress),
      receipt.blockNumber);
    expect(burns).to.have.length(1);
    expect(returned).to.have.length(1);
    expect([...burns[0].args]).to.deep.equal([f.poolAddress, ethers.ZeroAddress, event.args.burned]);
    expect(await decrypt64(returned[0].args.amount)).to.equal(2n * U);
    for (const [handle, amount] of [[event.args.burned, 2n * U], [event.args.repaid, 2n * U], [event.args.surplus, 0n]] as const) {
      expect(await decryptFor(f.owner, f.poolAddress, handle)).to.equal(amount);
    }
    measureMock("4→2 deleverage, index 100, positive", receipt);

    const troubled = await deployM2({ variable: true });
    await troubled.withDebt(3_700_000n);
    expect((await troubled.health()).unhealthy).to.equal(true);
    await troubled.reverse(2);
    expect(await troubled.balances()).to.include({ C: 600_000n, D: 300_000n, B: 4_700_000n, T: 300_000n });
    expect((await troubled.health()).unhealthy).to.equal(false);

    const toThree = await deployM2();
    await toThree.leverage(4);
    await toThree.reverse(3);
    expect(await toThree.balances()).to.include({ C: 3n * U, D: 2n * U, B: 3n * U, T: 2n * U });
  });

  it("M2-10 · rounds a 4→1 burn up by a batch, pays the surplus and zeros insolvent positions", async function () {
    const f = await deployM2({ variable: true });
    await f.withDebt(3_000_001n);
    const before = await f.balances();
    const receipt = await f.reverse(1);
    const [event] = await f.pool.queryFilter(f.pool.filters.Deleveraged(), receipt.blockNumber);
    expect(await decryptFor(f.owner, f.poolAddress, event.args.burned)).to.equal(3_000_100n);
    expect(await decryptFor(f.owner, f.poolAddress, event.args.surplus)).to.equal(99n);
    expect(await f.balances()).to.include({ C: 999_900n, D: 0n, T: 0n, wallet: before.wallet + 99n });
    measureMock("4→1 deleverage, index 100, positive", receipt);

    const unusable = await deployM2({ variable: true });
    await unusable.withDebt(4n * U);
    const unchanged = await unusable.balances();
    await unusable.reverse(1);
    expect(await unusable.balances()).to.deep.equal(unchanged);
  });

  it("M2-11 · consumes one of two competing nonces and makes a fresh at-target reversal a zero", async function () {
    const f = await deployM2();
    const pool = f.pool.connect(f.owner);
    const nonce = await pool.positionNonce(f.owner.address);
    const deadline = await time.latest() + 60;
    const submit = () => pool.leveragedBorrow(4, ethers.ZeroHash, "0x", nonce, deadline, { gasLimit: 4_000_000 });
    const transactions = await mineTogether(async () => [await submit(), await submit()] as const);
    const outcomes = await Promise.allSettled(transactions.map((tx) => tx.wait()));
    expect(outcomes.map((outcome) => outcome.status)).to.deep.equal(["fulfilled", "rejected"]);
    await expect(submit()).to.be.revertedWithCustomError(pool, "StalePositionNonce").withArgs(nonce, nonce + 1n);
    expect(await f.balances()).to.include({ C: 4n * U, D: 3n * U });
    await f.reverse(2);
    const atTarget = await f.balances();
    const receipt = await f.reverse(2);
    const [event] = await pool.queryFilter(pool.filters.Deleveraged(), receipt.blockNumber);
    for (const handle of [event.args.burned, event.args.repaid, event.args.surplus]) {
      expect(await decryptFor(f.owner, f.poolAddress, handle)).to.equal(0n);
    }
    expect(await f.balances()).to.deep.equal(atTarget);
    measureMock("4→2 circuit, zero at existing target", receipt);
  });

  it("M2-12 · rejects foreign proofs, operators, pool-only calls and unrelated decryptions", async function () {
    const f = await deployM2();
    const { owner, other, lender, vault, pool, token } = f;
    const before = await f.balances();
    const ownerInput = await encrypt(pool, owner, U);
    const foreignInput = await encrypt(pool, other, U);
    await expect(pool.connect(other).depositCollateral(owner.address, ...foreignInput))
      .to.be.revertedWithCustomError(pool, "UnauthorizedCollateralDeposit").withArgs(other.address, owner.address);
    await expect(pool.connect(other).repay(owner.address, ...foreignInput))
      .to.be.revertedWithCustomError(pool, "UnauthorizedRepayment").withArgs(other.address, owner.address);
    await expect(pool.connect(other).depositCollateral(other.address, ...ownerInput)).to.be.reverted;
    await expect(vault.connect(other).canDepositFromPool(ethers.ZeroHash, ethers.ZeroHash))
      .to.be.revertedWithCustomError(vault, "OnlyPool");
    await expect(vault.connect(other).depositFromPool(ethers.ZeroHash)).to.be.revertedWithCustomError(vault, "OnlyPool");
    await expect(vault.connect(other).redeemForPool(ethers.ZeroHash)).to.be.revertedWithCustomError(vault, "OnlyPool");
    await expect(vault.connect(other).bindPool(pool)).to.be.revertedWithCustomError(vault, "OnlyBinder");
    await expect(vault.connect(lender).bindPool(pool)).to.be.revertedWithCustomError(vault, "PoolAlreadyBound");
    await token.connect(other).setOperator(vault, 0);
    await expect(vault.connect(other).deposit(...await encrypt(vault, other, U)))
      .to.be.revertedWithCustomError(token, "ERC7984UnauthorizedSpender");
    await vault.connect(other).setOperator(pool, 0);
    await expect(pool.connect(other).depositCollateral(other.address, ...foreignInput))
      .to.be.revertedWithCustomError(vault, "ERC7984UnauthorizedSpender");
    expect(await f.balances()).to.deep.equal(before);
    for (const handle of [await pool.collateralOf(owner.address), await pool.debtOf(owner.address), await pool.totalLent()]) {
      await expect(decryptFor(other, f.poolAddress, handle)).to.be.rejected;
    }
    await expect(decryptFor(owner, f.poolAddress, await pool.totalLent())).to.be.rejected;

    const receipt = await f.leverage(4);
    const [opened] = await pool.queryFilter(pool.filters.LeverageBorrowed(), receipt.blockNumber);
    for (const handle of [opened.args.borrowed, opened.args.addedCollateral]) {
      await expect(decryptFor(other, f.poolAddress, handle)).to.be.rejected;
      await expect(fhevm.publicDecrypt([handle])).to.be.rejected;
    }
    const reverse = await f.reverse(1);
    const [reversed] = await pool.queryFilter(pool.filters.Deleveraged(), reverse.blockNumber);
    for (const handle of [reversed.args.burned, reversed.args.repaid, reversed.args.surplus]) {
      await expect(decryptFor(other, f.poolAddress, handle)).to.be.rejected;
      await expect(fhevm.publicDecrypt([handle])).to.be.rejected;
    }
    await expect(vault.connect(owner).requestDiscloseEncryptedAmount(opened.args.addedCollateral))
      .to.be.revertedWithCustomError(vault, "AmountDisclosureDisabled");
    await expect(vault.discloseEncryptedAmount(opened.args.addedCollateral, 3n * U, "0x"))
      .to.be.revertedWithCustomError(vault, "AmountDisclosureDisabled");
    await expect(decryptFor(owner, f.vaultAddress, await vault.confidentialTotalSupply())).to.be.rejected;
  });

  it("M2-13 · binds liquidation proofs to their request, snapshots and lifetime", async function () {
    const f = await deployM2({ variable: true, activationDelay: 2400 });
    await f.withDebt(3_700_000n);
    await f.wrap(f.liquidator, 4n * U);
    const { pool, owner } = f;
    const a = await f.health();
    const b = await f.health();
    expect(a.unhealthy && b.unhealthy).to.equal(true);
    expect(a.id).to.not.equal(b.id);
    await expect(pool.connect(f.liquidator).finalizeLiquidation(
      owner.address, b.id, true, a.decryptionProof, ...await encrypt(pool, f.liquidator, U),
    )).to.be.reverted;

    await f.postCollateral(owner, 0n);
    await expect(f.finalized(a, U)).to.be.revertedWithCustomError(pool, "StaleLiquidation").withArgs(a.id);
    await f.seedCollateral(f.other, U);
    const aggregate = await f.health();
    const originalNonce = await pool.positionNonce(owner.address);
    await f.borrow(100_000n, f.other);
    expect(await pool.positionNonce(owner.address)).to.equal(originalNonce);
    await expect(f.finalized(aggregate, U)).to.be.revertedWithCustomError(pool, "StaleLiquidation");

    await time.increase(300);
    const rate = await f.health();
    await f.epoch.closeEpoch(45);
    await expect(f.finalized(rate, U)).to.be.revertedWithCustomError(pool, "StaleLiquidation");
    await time.increaseTo(await f.epoch.startTime() + 600n);
    await f.epoch.closeEpoch(0);

    await f.testVault!.setIndex(0);
    await time.increaseTo(f.activationTime - 3);
    const index = await f.health();
    expect(index.unhealthy).to.equal(true);
    await time.setNextBlockTimestamp(f.activationTime);
    await expect(f.finalized(index, U)).to.be.revertedWithCustomError(pool, "StaleLiquidation");

    const expires = await f.health();
    await expect(pool.pruneLiquidation(expires.id)).to.be.revertedWithCustomError(pool, "LiquidationNotExpired");
    const expiresAt = (await ethers.provider.getBlock(expires.receipt.blockNumber))!.timestamp + 120;
    await time.setNextBlockTimestamp(expiresAt + 1);
    await expect(f.finalized(expires, U)).to.be.revertedWithCustomError(pool, "StaleLiquidation");
    await expect(pool.pruneLiquidation(expires.id)).to.emit(pool, "LiquidationPruned").withArgs(expires.id);
    await expect(f.finalized(expires, U)).to.be.revertedWithCustomError(pool, "InvalidLiquidationRequest");

    const clean = await deployM2({ variable: true });
    await clean.withDebt(3_700_000n);
    await clean.wrap(clean.liquidator, 1_850_000n);
    const valid = await clean.health();
    await expect(clean.finalized(valid, 1_850_000n)).to.emit(clean.pool, "LiquidationFinalized");
    expect(await clean.balances()).to.include({ C: 2_057_500n, D: 1_850_000n, T: 1_850_000n });
    await expect(clean.finalized(valid, U)).to.be.revertedWithCustomError(clean.pool, "InvalidLiquidationRequest");
    expect(await clean.position()).to.include({ C: 2_057_500n, D: 1_850_000n });
  });

  it("M2-14 · verifies the vault's actual mint and burn, ACL, yield and issuance limits", async function () {
    const f = await deployM2({ seed: 0n });
    const { owner, other, token, vault } = f;
    await f.wrap(owner, U);
    const deposited = await f.depositVault(owner, U);
    const [minted] = await vault.queryFilter(vault.filters.VaultDeposited(), deposited.blockNumber);
    expect(minted.args.account).to.equal(owner.address);
    expect(await decryptFor(owner, f.tokenAddress, minted.args.credited)).to.equal(U);
    expect(await decryptFor(owner, f.vaultAddress, minted.args.minted)).to.equal(U);
    expect(await decryptFor(owner, f.vaultAddress, await vault.confidentialBalanceOf(owner.address))).to.equal(U);
    await expect(decryptFor(owner, f.vaultAddress, await vault.confidentialTotalSupply())).to.be.rejected;
    await expect(decryptFor(other, f.tokenAddress, minted.args.credited)).to.be.rejected;
    await expect(decryptFor(other, f.vaultAddress, minted.args.minted)).to.be.rejected;
    await expect(fhevm.publicDecrypt([minted.args.minted])).to.be.rejected;
    await time.increaseTo(f.activationTime);
    expect(await vault.shareIndex()).to.equal(101n);
    const redeem = await vault.connect(owner).redeem(...await encrypt(vault, owner, U));
    const [redeemed] = await vault.queryFilter(vault.filters.VaultRedeemed(), (await redeem.wait())!.blockNumber);
    expect(await decryptFor(owner, f.vaultAddress, redeemed.args.burned)).to.equal(U);
    expect(await decryptFor(owner, f.tokenAddress, redeemed.args.paid)).to.equal(1_010_000n);
    await expect(decryptFor(other, f.vaultAddress, redeemed.args.burned)).to.be.rejected;
    await expect(decryptFor(other, f.tokenAddress, redeemed.args.paid)).to.be.rejected;
    expect(await decryptFor(owner, f.tokenAddress, await token.confidentialBalanceOf(owner.address))).to.equal(1_010_000n);
    expect(await f.balances()).to.include({ R: 90_000n, S: 0n });

    for (const [funding, wallet, request] of [
      [100_000n, 1n, U], [0n, U, U], [100_000n, 10_100_000n, 10_000_001n],
      [100_000n, U, MAX_U64],
    ] as const) {
      const rejected = await deployM2({ seed: 0n, yieldFunding: funding });
      await rejected.wrap(rejected.owner, wallet);
      const before = await rejected.balances();
      const receipt = await rejected.depositVault(rejected.owner, request);
      const [event] = await rejected.vault.queryFilter(rejected.vault.filters.VaultDeposited(), receipt.blockNumber);
      expect(await decryptFor(rejected.owner, rejected.tokenAddress, event.args.credited)).to.equal(0n);
      expect(await decryptFor(rejected.owner, rejected.vaultAddress, event.args.minted)).to.equal(0n);
      expect(await rejected.balances()).to.deep.equal(before);
    }

    const full = await deployM2({ seed: 0n });
    await full.wrap(full.owner, 10n * U + 1n);
    await full.depositVault(full.owner, 10n * U);
    const atCap = await full.balances();
    expect(atCap).to.include({ S: 10n * U, R: 10_100_000n, wallet: 1n });
    await full.depositVault(full.owner, 1n);
    expect(await full.balances()).to.deep.equal(atCap);

    const invalidBurn = await vault.connect(owner).redeem(...await encrypt(vault, owner, MAX_U64));
    const [burn] = await vault.queryFilter(vault.filters.VaultRedeemed(), (await invalidBurn.wait())!.blockNumber);
    expect(await decryptFor(owner, f.vaultAddress, burn.args.burned)).to.equal(0n);
    expect(await decryptFor(owner, f.tokenAddress, burn.args.paid)).to.equal(0n);
  });

  it("M2-15 · skips active netting on M0/M1, scans M2, and resumes both old pools after expiry", async function () {
    const legacy = await deployGhostGate();
    await legacy.open();
    const m2 = await deployM2();
    await m2.leverage(4);
    await m2.seedCollateral(m2.other, U);
    const { request } = await legacy.request(0);
    const env = await keeperEnv(legacy, m2, [
      legacy.owner.address, legacy.owner.address, `${m2.owner.address}, ${m2.other.address}, ${m2.other.address.toLowerCase()}`,
    ]);
    const configurations = readMarkets(env);
    expect(configurations[2].borrowers).to.deep.equal([m2.owner.address, m2.other.address]);
    expect(m2.pool.interface.hasFunction("ghostGate")).to.equal(false);
    const instances = await configureMarkets(configurations, legacy.deployer, mockKeeperFhevm, true);

    await time.increaseTo(request.deadline);
    const active = await scanMarkets(instances, true);
    expect(active.failed).to.equal(false);
    expect(active.markets.map(({ market, rateEpoch }) => [market, rateEpoch])).to.deep.equal([
      ["m0", env.M0_RATE_EPOCH_ADDRESS], ["m1", env.M1_RATE_EPOCH_ADDRESS], ["m2", env.M2_RATE_EPOCH_ADDRESS],
    ]);
    expect(active.markets[0].liquidations).to.deep.equal([
      { borrower: legacy.owner.address, unhealthy: null, skipped: "active-netting" },
    ]);
    expect(active.markets[1].liquidations).to.deep.equal(active.markets[0].liquidations);
    expect(active.markets[2].liquidations.map(({ borrower, unhealthy }) => [borrower, unhealthy]))
      .to.deep.equal([[m2.owner.address, false], [m2.other.address, false]]);
    for (const pool of legacy.markets) expect(await pool.queryFilter(pool.filters.LiquidationRequested())).to.have.length(0);

    const expired = await scanMarkets(instances, true);
    expect(expired.failed).to.equal(false);
    for (const pool of legacy.markets) expect(await pool.queryFilter(pool.filters.LiquidationRequested())).to.have.length(1);
    expect(await m2.pool.queryFilter(m2.pool.filters.LiquidationRequested())).to.have.length(4);
  });

  it("M2-16 · isolates a failed pool, enforces keeper identity, and reserves settlement for ordinary mode", async function () {
    const legacy = await deployGhostGate();
    await legacy.open();
    const m2 = await deployM2({ variable: true });
    await m2.leverage(4, m2.owner);
    await m2.testVault!.setIndex(83);
    await m2.wrap(m2.lender, U);
    const env = await keeperEnv(legacy, m2, [legacy.owner.address, legacy.submitter.address, m2.owner.address]);

    expect(() => readMarkets({ ...env, POOL_ADDRESS: env.M0_POOL_ADDRESS })).to.throw("cannot be combined");
    expect(() => readMarkets({ ...env, M2_POOL_ADDRESS: undefined })).to.throw("Missing M2_POOL_ADDRESS");
    expect(() => readMarkets({ ...env, M2_NEXT_RATE_BPS: "101" })).to.throw("exceeds 100 bps");
    expect(() => readMarkets({ ...env, M1_POOL_ADDRESS: env.M0_POOL_ADDRESS })).to.throw("unique pool");
    expect(() => readMarkets({ ...env, M1_RATE_EPOCH_ADDRESS: env.M0_RATE_EPOCH_ADDRESS })).to.throw("unique rateEpoch");
    const configurations = readMarkets(env);
    const mismatched = await deployM2({ seed: 0n, rateKeeper: m2.other });
    const mismatchConfig = readMarkets({
      ...env, M2_POOL_ADDRESS: mismatched.poolAddress, M2_RATE_EPOCH_ADDRESS: await mismatched.epoch.getAddress(),
    });
    await expect(configureMarkets(mismatchConfig, legacy.deployer, mockKeeperFhevm, false))
      .to.be.rejectedWith("m2 RateEpoch keeper differs");
    expect(await configureMarkets(mismatchConfig, legacy.deployer, mockKeeperFhevm, true)).to.have.length(3);
    await expect(configureMarkets(readMarkets({
      ...env, M2_RATE_EPOCH_ADDRESS: await mismatched.epoch.getAddress(),
    }), legacy.deployer, mockKeeperFhevm, false)).to.be.rejectedWith("m2 rateEpoch does not match");
    await expect(configureMarkets(readMarkets({
      ...env, M2_POOL_ADDRESS: m2.other.address,
    }), legacy.deployer, mockKeeperFhevm, true)).to.be.rejectedWith("requires code");

    let decryptionCall = 0;
    const fhevmWithFailure = {
      ...mockKeeperFhevm,
      publicDecrypt: async (handles: string[]) => {
        if (++decryptionCall === 2) throw new Error("M1 fixture decryption failed");
        return mockKeeperFhevm.publicDecrypt(handles);
      },
    };
    await time.increase(610);
    for (const rate of [legacy.rate0, m2.epoch]) {
      while (await rate.currentEpoch() < await rate.epochOf(await time.latest())) await rate.closeEpoch(0);
    }
    const checkInstances = await configureMarkets(configurations, legacy.deployer, fhevmWithFailure, true);
    const nonce = await legacy.deployer.getNonce();
    const check = await scanMarkets(checkInstances, true);
    expect(check.failed).to.equal(true);
    expect(await legacy.deployer.getNonce()).to.equal(nonce + 3);
    expect(check.markets.map(({ epoch }) => epoch?.closed)).to.deep.equal([false, false, false]);
    expect(check.markets.map(({ liquidations }) => liquidations[0].unhealthy)).to.deep.equal([false, null, true]);
    expect(check.markets[1].liquidations[0].error).to.equal("M1 fixture decryption failed");
    expect(await legacy.rate1.currentEpoch()).to.equal(0n);
    expect(await m2.pool.queryFilter(m2.pool.filters.LiquidationFinalized())).to.have.length(0);

    const legacyLender = legacy.deployer;
    decryptionCall = 0;
    const live = await scanMarkets(await configureMarkets(configurations, legacyLender, fhevmWithFailure, false), false);
    expect(live.failed).to.equal(true);
    expect(live.markets.map(({ epoch }) => epoch?.closed)).to.deep.equal([false, true, false]);
    expect(await legacy.rate1.currentEpoch()).to.equal(1n);
    expect(live.markets[2].liquidations[0].unhealthy).to.equal(true);
    const [settlement] = await m2.pool.queryFilter(m2.pool.filters.LiquidationFinalized());
    expect(live.markets[2].liquidations[0]).to.include({
      finalizeTx: settlement.transactionHash, repaidHandle: settlement.args.repaid, seizedHandle: settlement.args.seized,
    });
    expect([...settlement.args].slice(0, 2)).to.deep.equal([m2.owner.address, legacyLender.address]);
    expect(await decryptFor(legacyLender, m2.tokenAddress, settlement.args.repaid)).to.equal(U);
    expect(await decryptFor(legacyLender, m2.vaultAddress, settlement.args.seized)).to.equal(1_265_061n);
    expect((await m2.position()).D).to.equal(2n * U);

    const requests = await Promise.all([legacy.m0, legacy.m1, m2.pool].map(async (pool) =>
      pool.queryFilter(pool.filters.LiquidationRequested())));
    const blocks = requests.map((events) => events.at(-1)!.blockNumber);
    expect(blocks[0]).to.be.lessThan(blocks[1]);
    expect(blocks[1]).to.be.lessThan(blocks[2]);
    const legacyMode = readMarkets({ POOL_ADDRESS: env.M0_POOL_ADDRESS, RATE_EPOCH_ADDRESS: env.M0_RATE_EPOCH_ADDRESS });
    const legacyInstances = await configureMarkets(legacyMode, legacyLender, mockKeeperFhevm, true);
    const emptyNonce = await legacyLender.getNonce();
    expect((await scanMarkets(legacyInstances, true)).failed).to.equal(false);
    expect(await legacyLender.getNonce()).to.equal(emptyNonce);
  });

  it("M2-17 · exercises empty handles, largest inputs, post-yield settlement and close-factor limits", async function () {
    const empty = await deployM2({ seed: 0n, cash: 0n, yieldFunding: 0n });
    const { pool, owner } = empty;
    expect(await pool.collateralOf(owner.address)).to.equal(ethers.ZeroHash);
    expect(await pool.debtOf(owner.address)).to.equal(ethers.ZeroHash);
    expect((await empty.health()).unhealthy).to.equal(false);
    await empty.leverage(4);
    await empty.reverse(3);
    await empty.borrow(MAX_U64);
    expect(await empty.balances()).to.include({ C: 0n, D: 0n, B: 0n, T: 0n, R: 0n, S: 0n });
    await empty.wrap(owner, U);
    await empty.depositVault(owner, U);
    expect(await empty.balances()).to.include({ R: 0n, S: 0n, wallet: U });

    const cap = await pool.MAX_LIQUIDITY_RECORD();
    await empty.wrap(empty.lender, cap + 5n);
    await pool.depositLiquidity(empty.lender.address, ...await encrypt(pool, empty.lender, MAX_U64));
    expect(await empty.balances()).to.include({ B: cap, LP: cap });
    await pool.withdrawLiquidity(empty.lender.address, ...await encrypt(pool, empty.lender, MAX_U64));
    expect(await empty.balances()).to.include({ B: 0n, LP: 0n });

    const ordinary = await deployM2();
    await ordinary.oracle.setPrice(0);
    await ordinary.borrow(MAX_U64);
    expect(await ordinary.balances()).to.include({ D: 900_000n, wallet: 900_000n });
    const ordinaryPool = ordinary.pool.connect(ordinary.owner);
    await ordinaryPool.withdrawCollateral(ordinary.owner.address, ...await encrypt(ordinaryPool, ordinary.owner, MAX_U64));
    expect((await ordinary.position()).C).to.equal(U);
    await ordinaryPool.repay(ordinary.owner.address, ...await encrypt(ordinaryPool, ordinary.owner, MAX_U64));
    await ordinaryPool.withdrawCollateral(ordinary.owner.address, ...await encrypt(ordinaryPool, ordinary.owner, MAX_U64));
    expect(await ordinary.balances()).to.include({ C: 0n, D: 0n, B: 5n * U, T: 0n, custody: 0n });

    const m = await deployM2({ rate: 45, activationBeforeSeed: true });
    const matured = await m.leverage(4);
    measureMock("4× opening, index 101, accrued and positive", matured);
    const deadline = await time.latest() + 60;
    const nonce = await m.pool.positionNonce(m.owner.address);
    const activatedReverse = (await (await m.pool.connect(m.owner).deleverage(2, nonce, deadline)).wait())!;
    measureMock("4→2 deleverage, index 101, accrued and positive", activatedReverse);
    const afterReverse = await m.balances();
    const elapsed = BigInt((await ethers.provider.getBlock(activatedReverse.blockNumber))!.timestamp -
      (await ethers.provider.getBlock(matured.blockNumber))!.timestamp);
    const accrued = 3_030_000n * 45n * elapsed / 3_000_000n;
    const reverseLots = (2n * (3_030_000n + accrued) - 4_040_000n + 100n) / 101n;
    expect(afterReverse).to.include({
      C: 4n * U - 100n * reverseLots, D: 3_030_000n + accrued - 101n * reverseLots,
      B: 1_970_000n + 101n * reverseLots,
    });
    const maturedToOne = await deployM2({ rate: 45, activationBeforeSeed: true });
    await maturedToOne.leverage(4);
    const closed = await maturedToOne.reverse(1);
    expect((await maturedToOne.position()).D).to.equal(0n);
    measureMock("4→1 deleverage, index 101, accrued and positive", closed);

    const distressed = await deployM2({ variable: true });
    await distressed.withDebt(3_700_000n);
    const before = await distressed.balances();
    const first = await distressed.health();
    const zero = (await (await distressed.finalized(first, MAX_U64)).wait())!;
    const [noFunds] = await distressed.pool.queryFilter(distressed.pool.filters.LiquidationFinalized(), zero.blockNumber);
    expect(await decryptFor(distressed.liquidator, distressed.tokenAddress, noFunds.args.repaid)).to.equal(0n);
    expect(await decryptFor(distressed.liquidator, distressed.vaultAddress, noFunds.args.seized)).to.equal(0n);
    expect(await distressed.balances()).to.deep.equal(before);
    measureMock("finalizeLiquidation, zero payer balance", zero);
    await distressed.wrap(distressed.liquidator, 2n * U);
    const next = await distressed.health();
    const paid = (await (await distressed.finalized(next, MAX_U64)).wait())!;
    const [settlement] = await distressed.pool.queryFilter(distressed.pool.filters.LiquidationFinalized(), paid.blockNumber);
    const repaid = await decryptFor(distressed.liquidator, distressed.tokenAddress, settlement.args.repaid);
    const seized = await decryptFor(distressed.liquidator, distressed.vaultAddress, settlement.args.seized);
    expect(repaid).to.equal(before.D / 2n);
    expect(seized).to.equal((repaid * 105n + 99n) / 100n);
    expect(await distressed.balances()).to.include({ D: before.D - repaid, C: before.C - seized, B: before.B + repaid });
    measureMock("finalizeLiquidation, positive close-factor bound", paid);
  });

  it("M2-18 · leaves the accrual clock intact during previews and carries fractional interest on writes", async function () {
    async function finalPreview(intermediate: boolean) {
      const f = await deployM2({ rate: 45 });
      await f.leverage(4);
      const { last } = await f.accrual();
      const initial = await f.position();
      if (intermediate) {
        for (const elapsed of [7, 150, 300, 1000, 13_333]) {
          await time.setNextBlockTimestamp(Number(last) + elapsed);
          expect((await f.health()).unhealthy).to.equal(false);
          expect((await f.accrual()).last).to.equal(last);
          expect(await f.position()).to.deep.equal(initial);
        }
      }
      await time.setNextBlockTimestamp(Number(last) + 13_334);
      const result = await f.health();
      expect((await f.accrual()).last).to.equal(last);
      await time.setNextBlockTimestamp(Number(last) + 13_350);
      await f.pool.connect(f.owner).repay(f.owner.address, ...await encrypt(f.pool, f.owner, 0n));
      return { unhealthy: result.unhealthy, ...(await f.position()) };
    }
    const single = await finalPreview(false);
    expect(single).to.deep.equal({ unhealthy: true, C: 4n * U, D: 3_600_750n, L: 0n });
    expect(await finalPreview(true)).to.deep.equal(single);

    const tiny = await deployM2({ rate: 200 });
    await tiny.borrow(1n);
    await tiny.wrap(tiny.owner, 1n);
    const { last } = await tiny.accrual();
    for (const [i, expected] of [[1, 1_000_000n], [2, 2_000_000n], [3, 0n]] as const) {
      await time.setNextBlockTimestamp(Number(last) + i * 10_000);
      await tiny.pool.connect(tiny.owner).repay(tiny.owner.address, ...await encrypt(tiny.pool, tiny.owner, 0n));
      expect((await tiny.accrual()).remainder).to.equal(expected);
      expect((await tiny.position()).D).to.equal(i < 3 ? 1n : 2n);
    }
    await time.setNextBlockTimestamp(Number(last) + 30_010);
    await tiny.pool.connect(tiny.owner).repay(tiny.owner.address, ...await encrypt(tiny.pool, tiny.owner, 2n));
    expect((await tiny.position()).D).to.equal(0n);
    expect((await tiny.accrual()).remainder).to.equal(0n);

    await tiny.borrow(1n);
    const restarted = await tiny.accrual();
    await time.setNextBlockTimestamp(restarted.last + 366n * 86_400n);
    await tiny.pool.connect(tiny.owner).repay(tiny.owner.address, ...await encrypt(tiny.pool, tiny.owner, 0n));
    expect((await tiny.position()).D).to.equal(1_052n);
    expect((await tiny.accrual()).remainder).to.equal(600_000n);
  });

  it("M2-19 · zeros all four loops when the last borrowing prefix breaches LLTV", async function () {
    const f = await deployM2({ seed: 400n });
    const lots = [17n, 33n, 47n, 60n].map((k) => k * 4n / 20n);
    expect(lots).to.deep.equal([3n, 6n, 9n, 12n]);
    expect(lots.map((value, i) => 10n * value <= 9n * (4n + (lots[i - 1] ?? 0n))))
      .to.deep.equal([true, true, true, false]);
    const before = await f.balances();
    const receipt = await f.leverage(4);
    await expectZeroOpen(f, receipt.blockNumber);
    expect(await f.balances()).to.deep.equal(before);
    measureMock("4× opening, index 100, zero prefix gate", receipt);
  });

  it("M2-20 · zeros the transfer and mint when the aggregate vault supply would exceed the cap", async function () {
    const f = await deployM2();
    await f.wrap(f.other, 7n * U);
    await f.depositVault(f.other, 7n * U);
    const before = await f.balances();
    expect(before).to.include({ C: U, D: 0n, B: 5n * U, T: 0n, S: 8n * U, R: 8_100_000n });
    const receipt = await f.leverage(4);
    await expectZeroOpen(f, receipt.blockNumber);
    expect(await f.balances()).to.deep.equal(before);
    measureMock("4× opening, index 100, zero supply gate", receipt);
  });
});

async function keeperEnv(
  legacy: Awaited<ReturnType<typeof deployGhostGate>>, m2: Awaited<ReturnType<typeof deployM2>>,
  [b0, b1, b2]: [string, string, string],
) {
  return {
    M0_POOL_ADDRESS: await legacy.m0.getAddress(), M0_RATE_EPOCH_ADDRESS: await legacy.rate0.getAddress(),
    M0_BORROWERS: b0, M0_NEXT_RATE_BPS: "0",
    M1_POOL_ADDRESS: await legacy.m1.getAddress(), M1_RATE_EPOCH_ADDRESS: await legacy.rate1.getAddress(),
    M1_BORROWERS: b1, M1_NEXT_RATE_BPS: "0",
    M2_POOL_ADDRESS: m2.poolAddress, M2_RATE_EPOCH_ADDRESS: await m2.epoch.getAddress(),
    M2_BORROWERS: b2, M2_NEXT_RATE_BPS: "0", M2_REPAY_AMOUNT: U.toString(),
  };
}

async function expectZeroOpen(f: Awaited<ReturnType<typeof deployM2>>, block: number) {
  const [event] = await f.pool.queryFilter(f.pool.filters.LeverageBorrowed(), block);
  const transfers = await f.token.queryFilter(f.token.filters.ConfidentialTransfer(), block);
  const mints = await f.vault.queryFilter(f.vault.filters.ConfidentialTransfer(), block);
  expect(transfers).to.have.length(1);
  expect(mints).to.have.length(1);
  expect([...transfers[0].args]).to.deep.equal([f.poolAddress, f.vaultAddress, event.args.borrowed]);
  expect([...mints[0].args]).to.deep.equal([ethers.ZeroAddress, f.poolAddress, event.args.addedCollateral]);
  expect(await decryptFor(f.owner, f.poolAddress, event.args.borrowed)).to.equal(0n);
  expect(await decryptFor(f.owner, f.poolAddress, event.args.addedCollateral)).to.equal(0n);
}
