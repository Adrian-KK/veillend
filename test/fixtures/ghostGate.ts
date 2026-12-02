import { FhevmType } from "@fhevm/mock-utils";
import type { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { expect } from "chai";
import type { TransactionResponse } from "ethers";
import { ethers, fhevm, network } from "hardhat";
import {
  ConfidentialToken__factory, GhostGate__factory, LendingPool__factory,
  MockERC20__factory, MockPriceFeed__factory, RateEpoch__factory, type LendingPool,
} from "../../typechain-types";

export const price = 166_400_000_000n;
export const max64 = (1n << 64n) - 1n;
export const position0 = [5_000n, 2_000_000n, 19_472_600n] as const;
export const position1 = [2_000_000n, 0n, 5_000n] as const;
export type Position = readonly [collateral: bigint, debt: bigint, liquidity: bigint];
export type Market = 0 | 1;

export async function decrypt64(handle: string): Promise<bigint> {
  return handle === ethers.ZeroHash ? 0n : fhevm.debugger.decryptEuint(FhevmType.euint64, handle);
}

async function decryptAmounts(handles: readonly string[]) {
  // The mock coprocessor consumes logs through one shared cursor.
  const amounts: bigint[] = [];
  for (const handle of handles) amounts.push(await decrypt64(handle));
  return amounts;
}

export async function mineTogether<T extends readonly TransactionResponse[]>(
  submit: () => Promise<T>, timestamp?: number,
) {
  await network.provider.send("evm_setAutomine", [false]);
  try {
    if (timestamp !== undefined) await time.setNextBlockTimestamp(timestamp);
    const transactions = await submit();
    await network.provider.send("evm_mine");
    return transactions;
  } finally {
    await network.provider.send("evm_setAutomine", [true]);
  }
}

export async function deployGhostGate(rate = 0n, initialPrice = price) {
  const [deployer, owner, submitter, other] = await ethers.getSigners();
  const weth = await new MockERC20__factory(deployer).deploy("Wrapped Ether", "WETH", 18);
  const usdc = await new MockERC20__factory(deployer).deploy("USD Coin", "USDC", 6);
  const wrapper = new ConfidentialToken__factory(deployer);
  const cWeth = await wrapper.deploy(weth, "Confidential WETH", "cWETH");
  const cUsdc = await wrapper.deploy(usdc, "Confidential USDC", "cUSDC");
  const feed = await new MockPriceFeed__factory(deployer).deploy(initialPrice);
  const rate0 = await new RateEpoch__factory(deployer).deploy(rate);
  const rate1 = await new RateEpoch__factory(deployer).deploy(rate);

  const nonce = await deployer.getNonce();
  const [m0Address, m1Address, gateAddress] = [0, 1, 2].map((offset) =>
    ethers.getCreateAddress({ from: deployer.address, nonce: nonce + offset }));
  const pools = new LendingPool__factory(deployer);
  const m0 = await pools.deploy(cWeth, cUsdc, feed, rate0, true, gateAddress, { nonce });
  await m0.waitForDeployment();
  const m1 = await pools.deploy(cUsdc, cWeth, feed, rate1, false, gateAddress, { nonce: nonce + 1 });
  await m1.waitForDeployment();
  const gate = await new GhostGate__factory(deployer).deploy(m0Address, m1Address, cWeth, cUsdc, feed, { nonce: nonce + 2 });
  await gate.waitForDeployment();
  expect(await m0.getAddress()).to.equal(m0Address);
  expect(await m1.getAddress()).to.equal(m1Address);
  expect(await gate.getAddress()).to.equal(gateAddress);
  expect(await m0.ghostGate()).to.equal(gateAddress);
  expect(await m1.ghostGate()).to.equal(gateAddress);
  expect(await gate.m0()).to.equal(m0Address);
  expect(await gate.m1()).to.equal(m1Address);

  const markets = [m0, m1] as const;
  const marketAddresses = [m0Address, m1Address] as const;
  const tokens = [cWeth, cUsdc] as const;
  const underlying = [weth, usdc] as const;
  const wallets = [owner.address, submitter.address, other.address, gateAddress];

  async function encrypt(pool: LendingPool, amount: bigint, actor = owner) {
    const input = fhevm.createEncryptedInput(await pool.getAddress(), actor.address);
    input.add64(amount);
    const { handles, inputProof } = await input.encrypt();
    return [handles[0], inputProof] as const;
  }

  async function seed(p0: Position = position0, p1: Position = position1) {
    const positions = [p0, p1];
    for (const market of [0, 1] as const) {
      const token = tokens[market];
      const amount = (positions[market][0] + positions[1 - market][2]) * await token.rate();
      if (amount !== 0n) {
        await underlying[market].mint(owner.address, amount);
        await underlying[market].connect(owner).approve(token, amount);
        await token.connect(owner).wrap(owner.address, amount);
        for (const pool of markets) await token.connect(owner).setOperator(pool, (1n << 48n) - 1n);
      }
    }
    for (const market of [0, 1] as const) {
      const pool = markets[market];
      const [collateral, , liquidity] = positions[market];
      if (collateral !== 0n) await pool.connect(owner).depositCollateral(owner.address, ...await encrypt(pool, collateral));
      if (liquidity !== 0n) await pool.connect(owner).depositLiquidity(owner.address, ...await encrypt(pool, liquidity));
    }
  }

  async function borrow(market: Market, amount: bigint) {
    const pool = markets[market];
    return pool.connect(owner).borrow(owner.address, ...await encrypt(pool, amount));
  }

  async function open(p0: Position = position0, p1: Position = position1) {
    await seed(p0, p1);
    await borrow(0, p0[1]);
    await borrow(1, p1[1]);
    expect((await accounting()).positions).to.deep.equal([p0, p1]);
  }

  async function accounting(account = owner.address) {
    const positions = await Promise.all(markets.map(async (pool) => Promise.all([
      pool.collateralOf(account), pool.debtOf(account), pool.liquidityOf(account),
    ])));
    const totals = await Promise.all(markets.map((pool) => pool.totalLent()));
    const custody = await Promise.all(tokens.map((token) =>
      Promise.all(marketAddresses.map((pool) => token.confidentialBalanceOf(pool)))));
    // _lastAccrual is the fourth storage mapping in LendingPool.
    const clockSlot = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address", "uint256"], [account, 3]));
    const clocks = await Promise.all(marketAddresses.map(async (pool) =>
      BigInt(await ethers.provider.getStorage(pool, clockSlot))));
    const walletValues = [];
    const supply = [];
    for (const [index, token] of tokens.entries()) {
      const balances = [];
      for (const address of wallets) {
        balances.push([await decrypt64(await token.confidentialBalanceOf(address)), await underlying[index].balanceOf(address)]);
      }
      walletValues.push(balances);
      supply.push(await decrypt64(await token.confidentialTotalSupply()));
    }
    return {
      positions: [await decryptAmounts(positions[0]), await decryptAmounts(positions[1])],
      totals: await decryptAmounts(totals),
      custody: [await decryptAmounts(custody[0]), await decryptAmounts(custody[1])],
      raw: { positions, totals, custody, clocks },
      wallets: walletValues,
      supply,
    };
  }

  async function readRequest(account = owner) {
    const id = await gate.activeRequestOf(account.address);
    expect(id).to.be.greaterThan(0n);
    const request = await gate.getRequest(id);
    const { clearValues, decryptionProof } = await fhevm.publicDecrypt([request.safetyHandle]);
    const safe = clearValues[request.safetyHandle as `0x${string}`];
    if (typeof safe !== "boolean") throw new Error("Expected a decrypted safety bit");
    return { id, request, safe, decryptionProof };
  }

  async function request(market: Market, ttl = 300, actor: HardhatEthersSigner = owner) {
    const tx = await gate.connect(actor).requestNetting(market, await time.latest() + 1 + ttl);
    const receipt = (await tx.wait())!;
    expect(receipt.gasUsed).to.be.at.most(3_000_000n);
    const pending = await readRequest(actor);
    const [event] = await gate.queryFilter(gate.filters.NettingRequested(), receipt.blockNumber);
    expect([...event.args]).to.deep.equal([
      pending.id, actor.address, BigInt(market), pending.request.deadline, pending.request.price, pending.request.safetyHandle,
    ]);
    return { ...pending, receipt };
  }

  return {
    deployer, owner, submitter, other, feed, rate0, rate1, m0, m1, gate, markets, marketAddresses,
    cWeth, cUsdc, tokens, weth, usdc, encrypt, seed, borrow, open, accounting, readRequest, request,
  };
}

export type GhostGateFixture = Awaited<ReturnType<typeof deployGhostGate>>;
