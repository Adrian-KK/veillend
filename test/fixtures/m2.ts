import { FhevmType } from "@fhevm/mock-utils";
import type { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { expect } from "chai";
import type { ContractTransactionReceipt } from "ethers";
import { ethers, fhevm } from "hardhat";
import type { KeeperFhevm } from "../../keeper/keeper";
import {
  ConfidentialToken__factory, M2LeveragePool__factory, MockERC20__factory, MockPriceFeed__factory,
  MockVariableIndexVault__factory, MockYieldVault__factory, RateEpoch__factory,
} from "../../typechain-types";
import { decrypt64 } from "./ghostGate";

export const U = 1_000_000n;
export const MAX_U64 = (1n << 64n) - 1n;
const operatorExpiry = (1n << 48n) - 1n;

export async function encrypt(contract: { getAddress(): Promise<string> }, signer: HardhatEthersSigner, amount: bigint) {
  const input = fhevm.createEncryptedInput(await contract.getAddress(), signer.address);
  input.add64(amount);
  const encrypted = await input.encrypt();
  return [ethers.hexlify(encrypted.handles[0]), ethers.hexlify(encrypted.inputProof)] as const;
}

export async function decryptFor(signer: HardhatEthersSigner, contractAddress: string, handle: string) {
  return handle === ethers.ZeroHash ? 0n : fhevm.userDecryptEuint(FhevmType.euint64, handle, contractAddress, signer);
}

export const mockKeeperFhevm: KeeperFhevm = {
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

export async function deployM2({
  seed = U, cash = 5n * U, rate = 0, yieldFunding = 100_000n, variable = false, activationDelay = 100_000,
  activationBeforeSeed = false, rateKeeper,
}: {
  seed?: bigint; cash?: bigint; rate?: number; yieldFunding?: bigint; variable?: boolean;
  activationDelay?: number; activationBeforeSeed?: boolean; rateKeeper?: HardhatEthersSigner;
} = {}) {
  const [lender, owner, liquidator, other] = await ethers.getSigners();
  const usdc = await new MockERC20__factory(lender).deploy("USD Coin", "USDC", 6);
  const token = await new ConfidentialToken__factory(lender).deploy(usdc, "Confidential USDC", "cUSDC");
  const epoch = await new RateEpoch__factory(rateKeeper ?? lender).deploy(rate);
  const oracle = await new MockPriceFeed__factory(lender).deploy(1658n * 10n ** 8n);
  const activationTime = await time.latest() + activationDelay;
  const testVault = variable ? await new MockVariableIndexVault__factory(lender).deploy(token, activationTime) : undefined;
  const vault = testVault ?? await new MockYieldVault__factory(lender).deploy(token, activationTime);
  const pool = await new M2LeveragePool__factory(lender).deploy(vault, oracle, epoch);
  const poolAddress = await pool.getAddress();
  const vaultAddress = await vault.getAddress();
  const tokenAddress = await token.getAddress();
  await vault.bindPool(pool);
  for (const signer of [lender, owner, liquidator, other]) {
    await token.connect(signer).setOperator(pool, operatorExpiry);
    await token.connect(signer).setOperator(vault, operatorExpiry);
    await vault.connect(signer).setOperator(pool, operatorExpiry);
  }

  async function wrap(signer: HardhatEthersSigner, amount: bigint) {
    await usdc.mint(signer.address, amount);
    await usdc.connect(signer).approve(token, amount);
    await token.connect(signer).wrap(signer.address, amount);
  }

  async function depositVault(signer: HardhatEthersSigner, amount: bigint) {
    return (await (await vault.connect(signer).deposit(...await encrypt(vault, signer, amount))).wait())!;
  }

  async function postCollateral(signer: HardhatEthersSigner, shares: bigint) {
    return pool.connect(signer).depositCollateral(signer.address, ...await encrypt(pool, signer, shares));
  }

  async function seedCollateral(signer: HardhatEthersSigner, shares: bigint) {
    const index = await vault.shareIndex();
    const amount = (shares * index + 99n) / 100n;
    await wrap(signer, amount);
    await depositVault(signer, amount);
    await postCollateral(signer, shares);
  }

  if (cash + yieldFunding > 0n) await wrap(lender, cash + yieldFunding);
  if (yieldFunding > 0n) await vault.fundYield(...await encrypt(vault, lender, yieldFunding));
  if (cash > 0n) await pool.depositLiquidity(lender.address, ...await encrypt(pool, lender, cash));
  if (activationBeforeSeed) await time.increaseTo(activationTime);
  if (seed > 0n) await seedCollateral(owner, seed);

  async function leverage(gear: number, signer = owner) {
    const nonce = await pool.positionNonce(signer.address);
    const tx = await pool.connect(signer).leveragedBorrow(gear, ethers.ZeroHash, "0x", nonce, await time.latest() + 60);
    return (await tx.wait())!;
  }

  async function reverse(target: number, signer = owner) {
    const nonce = await pool.positionNonce(signer.address);
    const tx = await pool.connect(signer).deleverage(target, nonce, await time.latest() + 60);
    return (await tx.wait())!;
  }

  async function borrow(amount: bigint, signer = owner) {
    const input = await encrypt(pool, signer, amount);
    return (await (await pool.connect(signer).borrow(signer.address, ...input)).wait())!;
  }

  async function withDebt(debt: bigint) {
    if (!testVault) throw new Error("A variable-index vault is required to seed this debt");
    await seedCollateral(owner, 3n * U);
    await testVault.setIndex(120);
    await borrow(debt);
    await testVault.setIndex(100);
  }

  async function health(borrower = owner, caller = liquidator) {
    const receipt = (await (await pool.connect(caller).requestLiquidation(borrower.address)).wait())!;
    const [event] = await pool.queryFilter(pool.filters.LiquidationRequested(borrower.address), receipt.blockNumber);
    const id = event.args.requestId as `0x${string}`;
    const { clearValues, decryptionProof } = await fhevm.publicDecrypt([id]);
    const unhealthy = clearValues[id];
    if (typeof unhealthy !== "boolean") throw new Error("Expected a boolean liquidation result");
    return { id, unhealthy, decryptionProof, receipt };
  }

  async function finalized(
    pending: Awaited<ReturnType<typeof health>>, amount: bigint, borrower = owner, caller = liquidator,
  ) {
    return pool.connect(caller).finalizeLiquidation(
      borrower.address, pending.id, pending.unhealthy, pending.decryptionProof, ...await encrypt(pool, caller, amount),
    );
  }

  async function position(signer = owner) {
    const { address } = signer;
    return {
      C: await decryptFor(signer, poolAddress, await pool.collateralOf(address)),
      D: await decryptFor(signer, poolAddress, await pool.debtOf(address)),
      L: await decryptFor(signer, poolAddress, await pool.liquidityOf(address)),
    };
  }

  async function balances(signer = owner) {
    return {
      ...(await position(signer)),
      B: await decrypt64(await token.confidentialBalanceOf(poolAddress)),
      T: await decrypt64(await pool.totalLent()),
      LP: await decryptFor(lender, poolAddress, await pool.liquidityOf(lender.address)),
      wallet: await decryptFor(signer, tokenAddress, await token.confidentialBalanceOf(signer.address)),
      S: await decrypt64(await vault.confidentialTotalSupply()),
      R: await decrypt64(await token.confidentialBalanceOf(vaultAddress)),
      custody: await decrypt64(await vault.confidentialBalanceOf(poolAddress)),
    };
  }

  async function accrual(signer = owner) {
    const slot = (index: number) => ethers.solidityPackedKeccak256(
      ["bytes32", "uint256"], [ethers.zeroPadValue(signer.address, 32), index],
    );
    // Local reads of the private remainder and clock mappings.
    return {
      remainder: await decrypt64(await ethers.provider.getStorage(poolAddress, slot(3))),
      last: BigInt(await ethers.provider.getStorage(poolAddress, slot(4))),
    };
  }

  return {
    lender, owner, liquidator, other, vault, testVault, token, pool, oracle, epoch,
    poolAddress, vaultAddress, tokenAddress, activationTime,
    wrap, depositVault, postCollateral, seedCollateral, leverage, reverse, borrow, withDebt, health, finalized,
    position, balances, accrual,
  };
}

export function measureMock(label: string, receipt: ContractTransactionReceipt, print = true) {
  const { globalHCU, maxHCUDepth } = fhevm.computeTransactionHCU(receipt);
  expect(globalHCU).to.be.greaterThan(0).and.lessThan(20_000_000);
  expect(maxHCUDepth).to.be.greaterThan(0).and.lessThan(5_000_000);
  if (print) {
    console.log(`      ${label} · mock gas=${receipt.gasUsed} depth HCU=${maxHCUDepth} total HCU=${globalHCU} (mock gas does not represent real on-chain cost)`);
  }
  return { globalHCU, maxHCUDepth };
}
