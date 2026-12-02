import "dotenv/config";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { createInstance, SepoliaConfig } from "@zama-fhe/relayer-sdk/node";
import {
  Contract, formatEther, getCreateAddress, hexlify, id, Interface, JsonRpcProvider, toQuantity, Wallet, ZeroAddress, ZeroHash,
  type Block, type TransactionReceipt, type TransactionRequest,
} from "ethers";
import addresses from "../frontend/config/addresses.json";
import baseline from "./ghostgate-state.json";
import { measureHcu, sepoliaTrace } from "./m2-sepolia-hcu";
import { createFhevmAdapter } from "../keeper/fhevmAdapter";
import { configureMarkets, readMarkets } from "../keeper/index";
import {
  ConfidentialToken__factory, LendingPool__factory, M2LeveragePool__factory,
  MockYieldVault__factory, OracleAdapter__factory, RateEpoch__factory,
} from "../typechain-types";

const chainId = 11155111;
const codeVersion = "190e0517cc110c6e6791054614ebc8b6435c541d";
const yieldReserve = 100_000n;
const liquidity = 250_000n;
const seed = 50_000n;
const briefGasLimit = 30_000_000n;
const statePath = join(__dirname, "m2-state.json");
const addressesPath = join(__dirname, "../frontend/config/addresses.json");
const fheErrors = ["HCUTransactionDepthLimitExceeded", "HCUTransactionLimitExceeded",
  "HCUTransactionTotalLimitExceeded", "HCUBlockLimitExceeded"];

function stringify(value: unknown) {
  return JSON.stringify(value, (_key, field) => typeof field === "bigint" ? field.toString() : field, 2);
}

function errorText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const detail = error as Error & {
    shortMessage?: string; data?: string;
    info?: { error?: { data?: string | { data?: string }; message?: string } };
  };
  const rpcError = detail.info?.error;
  const data = detail.data ?? (typeof rpcError?.data === "string" ? rpcError.data : rpcError?.data?.data);
  const known = fheErrors.find((name) => data?.startsWith(id(name + "()").slice(0, 10))) ??
    (data ? M2LeveragePool__factory.createInterface().parseError(data)?.name : undefined);
  let result = [known, detail.shortMessage ?? detail.message, rpcError?.message, data?.slice(0, 138)]
    .filter(Boolean).join(" | ");
  for (const secret of [process.env.DEPLOYER_PRIVATE_KEY, process.env.SEPOLIA_RPC_URL]) {
    if (secret) result = result.replaceAll(secret, "[redacted]");
  }
  return result.replace(/https?:\/\/[^\s"')]+/g, "[redacted URL]");
}

function event(receipt: TransactionReceipt, emitter: string, abi: Interface, name: string,
  route?: { from: string; to: string }) {
  const matches = receipt.logs.filter((log) => log.address === emitter)
    .map((log) => abi.parseLog(log)).filter((log) => log?.name === name &&
      (!route || (log.args.from === route.from && log.args.to === route.to)));
  assert.equal(matches.length, 1, `Expected one ${name} in ${receipt.hash}`);
  return matches[0]!.args;
}

function required(name: string) {
  const value = process.env[name];
  assert(value, `Missing ${name}`);
  return value;
}

type ReceiptRecord = {
  txHash: string; status: number | "broadcast"; nonce: number;
  blockNumber?: number; gasUsed?: bigint; blockGasLimit?: bigint; timestamp?: number;
  contractAddress?: string | null; gasPrice?: bigint; error?: string;
};

type GasSample = {
  path: string; case: string; network: string; codeVersion: string;
  depthError: boolean | null; txHash?: string; blockNumber?: number; gasUsed?: bigint;
  blockGasLimit?: bigint; transaction?: ReceiptRecord; error?: string;
  hcu?: Awaited<ReturnType<typeof measureHcu>>;
  traceRecovery?: { originalError: string; status: "recovered" };
};

type Checkpoint = {
  chainId: number; codeVersion: string; deployer: string; activationTime: number;
  vault: string; shareToken: string; rateEpoch: string; pool: string | null; deploymentBlock: number;
  transactions: { smoke: Record<string, ReceiptRecord>; [label: string]: ReceiptRecord | Record<string, ReceiptRecord> };
  acceptance: Record<string, unknown>; gasSamples: GasSample[];
  preflight: { blockNumber: number; keepers: string[]; existingPositionsMatched: boolean };
};

async function main() {
  const checkOnly = process.argv.includes("--check-only");
  const resumeSetup = process.argv.includes("--resume-setup");
  const resumeLiquidation = process.argv.includes("--resume-zero-finalize");
  const resumeAcceptance = process.argv.includes("--resume-acceptance-finalize");
  const resumeGate = process.argv.includes("--resume-gate") || resumeLiquidation || resumeAcceptance;
  const resume = resumeSetup || resumeGate;
  assert(!(resumeSetup && resumeGate), "Select one checkpoint");
  if (!checkOnly) assert.equal(existsSync(statePath), resume,
    "An existing M2 state requires an explicit checkpoint");
  const provider = new JsonRpcProvider(required("SEPOLIA_RPC_URL"), undefined, { pollingInterval: 1_500 });
  try {
    const signer = new Wallet(required("DEPLOYER_PRIVATE_KEY"), provider);
    const account = signer.address;
    assert.equal(account, addresses.deployer, "Unexpected deployer");
    assert.equal((await provider.getNetwork()).chainId, BigInt(chainId), "Expected Sepolia");
    assert.equal(addresses.lendingPool, baseline.newPools.m0);
    assert.equal(addresses.lendingPoolM1, baseline.newPools.m1);
    assert.equal(addresses.ghostGate, baseline.ghostGate);
    assert.equal(addresses.cUSDC, baseline.tokens.cUsdc);
    assert.equal(addresses.priceFeed, baseline.priceFeed);
    assert.equal(addresses.rateEpoch, baseline.rateEpochs.m0);
    assert.equal(addresses.rateEpochM1, baseline.rateEpochs.m1);

    async function block(tag: number | "latest" = "latest"): Promise<Block> {
      const value = await provider.getBlock(tag);
      assert(value, `Missing Sepolia block ${tag}`);
      return value;
    }

    async function walletStatus(at: Block) {
      const [balance, nonce, pendingNonce] = await Promise.all([
        provider.getBalance(account, at.number),
        provider.getTransactionCount(account, at.number),
        provider.getTransactionCount(account, "pending"),
      ]);
      return { blockNumber: at.number, balanceWei: balance, balanceETH: formatEther(balance), nonce, pendingNonce };
    }

    const preflightBlock = await block();
    const initialWallet = await walletStatus(preflightBlock);
    assert(initialWallet.balanceWei >= 10n ** 16n, "Deployer balance is below 0.01 Sepolia ETH");
    const at = { blockTag: preflightBlock.number };
    const previousPools = [addresses.lendingPool, addresses.lendingPoolM1];
    const previousEpochs = [addresses.rateEpoch, addresses.rateEpochM1];
    const pools = previousPools.map((address) => LendingPool__factory.connect(address, signer));
    const epochs = previousEpochs.map((address) => RateEpoch__factory.connect(address, signer));
    const token = ConfidentialToken__factory.connect(addresses.cUSDC, signer);
    const oracle = OracleAdapter__factory.connect(addresses.priceFeed, provider);
    const [poolConfig, keepers, tokenDecimals, priceDecimals] = await Promise.all([
      Promise.all(pools.map((pool) => Promise.all([pool.rateEpoch(at), pool.ghostGate(at)]))),
      Promise.all(epochs.map((epoch) => epoch.keeper(at))),
      token.decimals(at), oracle.decimals(at),
    ]);
    assert.deepEqual(poolConfig, previousEpochs.map((epoch) => [epoch, addresses.ghostGate]));
    assert.equal(tokenDecimals, 6n);
    assert.equal(priceDecimals, 8n);
    const sameKeeper = keepers.every((keeper) => keeper === account);
    const fhe = await createInstance({
      ...SepoliaConfig, network: { request: ({ method, params }) => provider.send(method, params ?? []) },
    });

    async function decrypt(pairs: { handle: string; contractAddress: string }[], owner = signer) {
      const inputs = pairs.filter(({ handle }) => handle !== ZeroHash);
      if (!inputs.length) return pairs.map(() => 0n);
      const contracts = [...new Set(inputs.map(({ contractAddress }) => contractAddress))];
      const key = fhe.generateKeypair();
      const start = Math.floor(Date.now() / 1_000);
      const authorization = fhe.createEIP712(key.publicKey, contracts, start, 1);
      const types = { UserDecryptRequestVerification: [...authorization.types.UserDecryptRequestVerification] };
      const signature = await owner.signTypedData(authorization.domain, types, authorization.message);
      for (let attempt = 1; ; ++attempt) {
        try {
          const result = await fhe.userDecrypt(
            inputs, key.privateKey, key.publicKey, signature.slice(2), contracts, owner.address, start, 1,
          );
          return pairs.map(({ handle }) => {
            if (handle === ZeroHash) return 0n;
            const value = result[handle as `0x${string}`];
            assert(typeof value === "bigint", `Missing euint64 clear value for ${handle}`);
            return value;
          });
        } catch (error) {
          if (attempt === 4 || !/not authorized|block not found|not yet available|not found|429|503/i.test(errorText(error))) {
            throw error;
          }
          await delay(8_000);
        }
      }
    }

    async function previousPositions(atBlock: number, includeWallet = false) {
      const options = { blockTag: atBlock };
      const handles = await Promise.all(pools.map((pool) => Promise.all([
        pool.collateralOf(account, options), pool.debtOf(account, options), pool.liquidityOf(account, options),
      ])));
      const pairs = handles.flatMap((row, index) => row.map((handle) => ({ handle, contractAddress: previousPools[index] })));
      if (includeWallet) pairs.push({
        handle: await token.confidentialBalanceOf(account, options), contractAddress: addresses.cUSDC,
      });
      return decrypt(pairs);
    }

    const positionsAndWallet = await previousPositions(preflightBlock.number, true);
    const previousPosition = positionsAndWallet.slice(0, 6);
    assert.deepEqual(previousPosition, [5_000n, 2_000_000n, 17_045_000n, 2_000_000n, 479n, 4_941n],
      "Existing M0/M1 position differs from the brief");
    console.log(stringify({ preflight: { wallet: initialWallet, keepers, sameKeeper,
      m0: previousPosition.slice(0, 3), m1: previousPosition.slice(3), cUSDC: positionsAndWallet[6] } }));
    if (checkOnly) return;
    assert(sameKeeper, "M0/M1 keeper differs from the deployer. Only --check-only is permitted");
    assert.equal(initialWallet.nonce, initialWallet.pendingNonce, "Deployer has a pending transaction");
    assert(positionsAndWallet[6] >= yieldReserve + liquidity + seed, "Insufficient deployer cUSDC");

    let nextNonce = initialWallet.nonce;
    const checkpoint = resume ? JSON.parse(readFileSync(statePath, "utf8")) as Checkpoint : null;
    if (checkpoint) {
      assert.equal(checkpoint.chainId, chainId);
      assert.equal(checkpoint.codeVersion, codeVersion);
      assert.equal(checkpoint.deployer, account);
      if (resumeSetup) {
        assert.equal(checkpoint.pool, null, "Setup recovery is only for a checkpoint before pool deployment");
        assert.equal(checkpoint.gasSamples.length, 0, "A measured gate must be reviewed before proceeding");
        assert.deepEqual(Object.keys(checkpoint.transactions).sort(),
          ["authorizeYieldFunding", "deployRateEpoch", "deployVault", "fundYield", "smoke"]);
        assert.deepEqual(checkpoint.transactions.smoke, {});
      } else if (resumeAcceptance) {
        const gate = checkpoint.acceptance.gate as { status: string };
        const vault = checkpoint.acceptance.vaultMintBurn as { status: string };
        const interest = checkpoint.acceptance.interestLiquidation as { status: string; reason: string };
        assert(checkpoint.pool && gate.status === "passed" && vault.status === "passed" &&
          interest.status === "failed" && /block not found|InvalidLiquidationRequest|StaleLiquidation/i.test(interest.reason) &&
          checkpoint.gasSamples.length === 8 && !checkpoint.transactions.smoke.acceptanceInterestFinalize0 &&
          !checkpoint.transactions.smoke.restoreDemoRepay,
        "Acceptance recovery requires a passed gate and an unbroadcast acceptance finalize");
        const knownNonces = Object.values(checkpoint.transactions.smoke).map(({ nonce }) => nonce);
        assert.equal(initialWallet.nonce, Math.max(...knownNonces) + 1, "Sender nonce changed after acceptance checkpoint");
      } else if (resumeLiquidation) {
        const failedEstimate = checkpoint.gasSamples.at(-1);
        const retryingEstimate = failedEstimate?.case === "positive" && !failedEstimate.transaction &&
          /InvalidLiquidationRequest|0x9bc4b632|StaleLiquidation/i.test(failedEstimate.error ?? "");
        const zero = checkpoint.gasSamples[6];
        if (retryingEstimate) {
          checkpoint.acceptance.gateAttempts = [...(checkpoint.acceptance.gateAttempts as unknown[] ?? []), failedEstimate];
          checkpoint.gasSamples.pop();
        }
        assert(checkpoint.pool && checkpoint.gasSamples.length === 7 &&
          checkpoint.gasSamples.slice(0, -1).every(({ hcu, depthError }) => !!hcu && depthError === false) &&
          zero?.path === "finalizeLiquidation" && zero.case === "zero" && zero.depthError === false &&
          zero.transaction?.status === 1 && zero.txHash === checkpoint.transactions.smoke.gateInterestFinalize0.txHash,
        "Liquidation recovery requires a confirmed zero finalize and six verified samples");
        const knownNonces = Object.values(checkpoint.transactions.smoke).map(({ nonce }) => nonce);
        assert.equal(initialWallet.nonce, Math.max(...knownNonces) + 1, "Sender nonce changed after last checkpoint receipt");
      } else {
        const first = checkpoint.gasSamples[0];
        const second = checkpoint.gasSamples[1];
        assert(checkpoint.pool && checkpoint.gasSamples.length <= 2 && first.hcu && first.depthError === false &&
          first.case === "positive" && !first.error, "Gate recovery expects the verified positive 4x checkpoint");
        if (second) assert(second.path === "4x open" && second.case === "zero" && second.depthError === false &&
          second.transaction?.status === 1, "Second gate sample must be a confirmed 4x zero receipt");
        assert.equal(initialWallet.nonce, (second ?? first).transaction!.nonce + 1, "Sender nonce changed after gate checkpoint");
      }
      assert.equal(checkpoint.activationTime > preflightBlock.timestamp + 3_600, true);
    }
    const activationTime = checkpoint?.activationTime ?? (preflightBlock.timestamp + 25 * 60 * 60);
    const transactions: Record<string, ReceiptRecord> = Object.fromEntries(
      Object.entries(checkpoint?.transactions ?? {}).filter(([label]) => label !== "smoke"),
    ) as Record<string, ReceiptRecord>;
    const smoke: Record<string, ReceiptRecord> = { ...checkpoint?.transactions.smoke };
    const gasSamples: GasSample[] = checkpoint?.gasSamples ?? [];
    const acceptance: Record<string, unknown> = {
      ...checkpoint?.acceptance,
      ...(!resumeAcceptance && { gate: { status: "running" }, vaultMintBurn: { status: "pending" },
        interestLiquidation: { status: "pending" }, keeper: { status: "pending" } }),
    };
    if (resumeSetup && checkpoint) acceptance.setupHistory = [checkpoint.acceptance.gate];
    if (resumeGate && checkpoint?.acceptance.setupHistory) acceptance.setupHistory = checkpoint.acceptance.setupHistory;
    const state = {
      chainId, vault: checkpoint?.vault ?? null as string | null, shareToken: checkpoint?.shareToken ?? null as string | null,
      debtToken: addresses.cUSDC, pool: checkpoint?.pool ?? null as string | null,
      rateEpoch: checkpoint?.rateEpoch ?? null as string | null,
      priceFeed: addresses.priceFeed, activationTime, keeper: account, deployer: account,
      deploymentBlock: null as number | null, transactions: { smoke, ...transactions },
      gasSamples, acceptance,
      preflight: checkpoint?.preflight ?? { blockNumber: preflightBlock.number, keepers, existingPositionsMatched: true },
      codeVersion,
    };
    function save() {
      const temp = statePath + ".tmp";
      writeFileSync(temp, stringify({ ...state, transactions: { ...transactions, smoke } }) + "\n");
      renameSync(temp, statePath);
    }

    async function send(label: string, request: TransactionRequest, records = smoke, sampled = false) {
      const latest = await block();
      const pending = await provider.getTransactionCount(account, "pending");
      assert.equal(pending, nextNonce, `Unexpected sender nonce before ${label}`);
      let estimate: bigint;
      if (label.includes("Finalize") && !label.includes("Operator")) {
        // Estimate against a specific canonical block containing the health request.
        // Some RPC backends route unpinned estimates to a lagging pending-state node.
        for (let attempt = 1; ; ++attempt) {
          try {
            estimate = BigInt(await provider.send("eth_estimateGas", [{
              from: account, to: request.to, data: request.data,
            }, toQuantity(latest.number)]));
            break;
          } catch (error) {
            if (attempt === 5 || !/block not found|InvalidLiquidationRequest/i.test(errorText(error))) throw error;
            await delay(3_000);
          }
        }
      } else {
        estimate = await signer.estimateGas(request);
      }
      const planningLimit = sampled && latest.gasLimit > briefGasLimit ? briefGasLimit : latest.gasLimit;
      const threshold = planningLimit * 4n / 5n;
      assert(estimate < threshold, `${label} Sepolia estimate ${estimate} approaches planning limit ${planningLimit}`);
      const headroom = estimate * 5n / 4n;
      const gasLimit = headroom > threshold ? threshold : headroom;
      const response = await signer.sendTransaction({ ...request, nonce: nextNonce, gasLimit });
      ++nextNonce;
      const entry: ReceiptRecord = { txHash: response.hash, nonce: response.nonce, status: "broadcast" };
      records[label] = entry;
      save();
      console.log(`${label} broadcast ${response.hash}`);
      let receipt: TransactionReceipt | null;
      try {
        receipt = await response.wait(1, 180_000);
      } catch (error) {
        receipt = await provider.getTransactionReceipt(response.hash);
        entry.error = errorText(error);
        if (!receipt) { save(); throw error; }
      }
      assert(receipt, `Missing receipt for ${label}`);
      const mined = await block(receipt.blockNumber);
      Object.assign(entry, {
        status: receipt.status, blockNumber: receipt.blockNumber, gasUsed: receipt.gasUsed,
        blockGasLimit: mined.gasLimit, timestamp: mined.timestamp, contractAddress: receipt.contractAddress,
        gasPrice: receipt.gasPrice,
      });
      save();
      console.log(`${label} block=${receipt.blockNumber} gasUsed=${receipt.gasUsed} status=${receipt.status}`);
      if (receipt.status !== 1) {
        try {
          await provider.call({
            from: account, to: response.to, data: response.data, value: response.value, blockTag: receipt.blockNumber - 1,
          });
        } catch (error) {
          entry.error = errorText(error);
          save();
        }
        throw new Error(`${label} reverted: ${entry.error ?? "unknown cause"}`);
      }
      if (sampled) {
        const actualLimit = mined.gasLimit < briefGasLimit ? mined.gasLimit : briefGasLimit;
        assert(receipt.gasUsed < actualLimit * 4n / 5n, `${label} gas used approaches planning limit ${actualLimit}`);
      }
      return receipt;
    }

    async function deploy(label: string, request: TransactionRequest) {
      const predicted = getCreateAddress({ from: account, nonce: nextNonce });
      assert.equal(await provider.getCode(predicted), "0x", `${label} CREATE address is occupied`);
      const receipt = await send(label, request, transactions);
      assert.equal(receipt.contractAddress, predicted, `${label} CREATE prediction differed from receipt`);
      assert.notEqual(await provider.getCode(predicted, receipt.blockNumber), "0x");
      return predicted;
    }

    async function confirmedSetup(label: string, to: string | null, data: string, recorded?: string) {
      assert(checkpoint);
      const entry = checkpoint.transactions[label] as ReceiptRecord;
      const [tx, receipt] = await Promise.all([
        provider.getTransaction(entry.txHash), provider.getTransactionReceipt(entry.txHash),
      ]);
      assert(tx && receipt?.status === 1, `Cannot reconcile ${label}`);
      assert.equal(tx.from, account);
      assert.equal(tx.nonce, entry.nonce);
      assert.equal(receipt.blockNumber, entry.blockNumber);
      assert.equal(String(receipt.gasUsed), String(entry.gasUsed));
      assert.equal(tx.to, to);
      assert(tx.data.startsWith(data), `${label} calldata differs from checkpoint`);
      if (to === null) {
        assert.equal(receipt.contractAddress, getCreateAddress({ from: account, nonce: entry.nonce }));
        assert.equal(receipt.contractAddress, recorded);
        assert.notEqual(await provider.getCode(recorded!, receipt.blockNumber), "0x");
      }
      transactions[label] = entry;
      return receipt;
    }

    async function encrypt(contract: string, amount: bigint) {
      const input = fhe.createEncryptedInput(contract, account);
      input.add64(amount);
      const { handles: [handle], inputProof } = await input.encrypt();
      return [hexlify(handle), hexlify(inputProof)] as const;
    }

    async function operator(label: string, wrapper: typeof token | ReturnType<typeof MockYieldVault__factory.connect>,
      target: string, records = smoke) {
      const receiptLabel = records[label] ? `${label}_${nextNonce}` : label;
      await send(receiptLabel, await wrapper.setOperator.populateTransaction(target, (await block()).timestamp + 3_600), records);
      assert(await wrapper.isOperator(account, target), `${label} operator did not take effect`);
    }

    async function sample(path: string, variant: string, label: string, request: TransactionRequest) {
      const item: GasSample = { path, case: variant, network: "sepolia", codeVersion, depthError: null };
      gasSamples.push(item);
      save();
      try {
        const receipt = await send(label, request, smoke, true);
        item.depthError = false;
        item.hcu = await measureHcu(provider, receipt);
        console.log(stringify({ path, case: variant, hcu: item.hcu }));
        return receipt;
      } catch (error) {
        item.error = errorText(error);
        if (/HCUTransactionDepthLimitExceeded/i.test(item.error)) item.depthError = true;
        throw error;
      } finally {
        item.transaction = smoke[label];
        item.txHash = smoke[label]?.txHash;
        item.blockNumber = smoke[label]?.blockNumber;
        item.gasUsed = smoke[label]?.gasUsed;
        item.blockGasLimit = smoke[label]?.blockGasLimit;
        save();
      }
    }

    async function runGate(
      pool: ReturnType<typeof M2LeveragePool__factory.connect>,
      vault: ReturnType<typeof MockYieldVault__factory.connect>,
      epoch: ReturnType<typeof RateEpoch__factory.connect>,
      firstOpen: TransactionReceipt,
    ) {
      const poolAddress = await pool.getAddress();
      const vaultAddress = await vault.getAddress();
      const base = 3_000_000n;
      const min = (a: bigint, b: bigint) => a < b ? a : b;
      const atPool = (handle: string) => ({ handle, contractAddress: poolAddress });
      const atVault = (handle: string) => ({ handle, contractAddress: vaultAddress });
      const atToken = (handle: string) => ({ handle, contractAddress: addresses.cUSDC });
      const accruedDebt = (debt: bigint, rate: bigint, elapsed: number, remainder = 0n) => {
        const numerator = debt * rate * BigInt(elapsed) + remainder;
        return { debt: debt + numerator / base, remainder: numerator % base };
      };

      async function position(atBlock: number) {
        const options = { blockTag: atBlock };
        const fields = [pool.collateralOf(account, options), pool.debtOf(account, options), pool.liquidityOf(account, options)];
        const [collateral, debt, lent] = await decrypt((await Promise.all(fields)).map(atPool));
        return { collateral, debt, lent };
      }

      async function open4x(label: string, expected: bigint, measured: boolean) {
        assert.equal(await vault.shareIndex(), 100n, "Gate fixture requires the original share index");
        const request = await pool.leveragedBorrow.populateTransaction(
          4, ZeroHash, "0x", await pool.positionNonce(account), (await block()).timestamp + 900);
        const receipt = measured ? await sample("4x open", expected ? "positive" : "zero", label, request)
          : await send(label, request);
        const result = event(receipt, poolAddress, pool.interface, "LeverageBorrowed");
        assert.deepEqual(await decrypt([atPool(result.borrowed), atPool(result.addedCollateral)]), [expected, expected]);
        return receipt;
      }

      async function down(label: string, target: number, positive: boolean) {
        const before = await position((await block()).number);
        const receipt = await sample(`4→${target} deleverage`, positive ? "positive" : "zero", label,
          await pool.deleverage.populateTransaction(target, await pool.positionNonce(account), (await block()).timestamp + 900));
        const result = event(receipt, poolAddress, pool.interface, "Deleveraged");
        const [burned, repaid, surplus] = await decrypt([result.burned, result.repaid, result.surplus].map(atPool));
        const after = await position(receipt.blockNumber);
        assert.equal(after.collateral, before.collateral - burned);
        assert.equal(after.lent, before.lent);
        assert.equal(burned, repaid + surplus, "Deleverage did not account for all index-100 redemption proceeds");
        assert.equal(await vault.shareIndex({ blockTag: receipt.blockNumber }), 100n);
        if (positive) {
          assert(burned > 0n && repaid > 0n, "Expected a positive deleverage");
          assert(before.collateral === 4n * seed && before.debt >= 3n * seed, "Expected a 4x opening fixture");
          if (target === 1) assert.equal(after.debt, 0n);
          if (target === 2) assert(2n * after.debt <= after.collateral, "Target 2x was not reached");
        } else {
          assert.deepEqual([burned, repaid, surplus], [0n, 0n, 0n]);
        }
        return receipt;
      }

      async function repay(label: string, amount: bigint) {
        const input = await encrypt(poolAddress, amount);
        await operator(label + "Operator", token, poolAddress);
        return send(label, await pool.repay.populateTransaction(account, ...input));
      }

      async function restoreSeed(prefix: string) {
        let current = await position((await block()).number);
        if (current.debt !== 0n) {
          const paid = await repay(prefix + "Repay", 1_000_000_000n);
          current = await position(paid.blockNumber);
        }
        assert.equal(current.debt, 0n);
        assert.equal(current.lent, liquidity);
        if (current.collateral < seed) {
          const sharesNeeded = seed - current.collateral;
          const walletShares = (await decrypt([atVault(await vault.confidentialBalanceOf(account))]))[0];
          if (walletShares < sharesNeeded) {
            const input = await encrypt(vaultAddress, sharesNeeded - walletShares);
            await operator(prefix + "MintOperator", token, vaultAddress);
            await send(prefix + "Mint", await vault.deposit.populateTransaction(...input));
          }
          const input = await encrypt(poolAddress, sharesNeeded);
          await operator(prefix + "CollateralOperator", vault, poolAddress);
          await send(prefix + "CollateralDeposit", await pool.depositCollateral.populateTransaction(account, ...input));
        } else if (current.collateral > seed) {
          const input = await encrypt(poolAddress, current.collateral - seed);
          await send(prefix + "Withdraw", await pool.withdrawCollateral.populateTransaction(account, ...input));
        }
        const surplusShares = (await decrypt([atVault(await vault.confidentialBalanceOf(account))]))[0];
        if (surplusShares > 0n) {
          const input = await encrypt(vaultAddress, surplusShares);
          await send(prefix + "RedeemSurplus", await vault.redeem.populateTransaction(...input));
        }
        const restored = await position((await block()).number);
        assert.deepEqual(restored, { collateral: seed, debt: 0n, lent: liquidity });
        return restored;
      }

      async function health(label: string, expectedIndex: bigint) {
        const receipt = await send(label, await pool.requestLiquidation.populateTransaction(account));
        const requestId: `0x${string}` = event(receipt, poolAddress, pool.interface, "LiquidationRequested").requestId;
        assert.equal(await vault.shareIndex({ blockTag: receipt.blockNumber }), expectedIndex);
        for (let attempt = 1; ; ++attempt) {
          try {
            const proof = await fhe.publicDecrypt([requestId]);
            const unhealthy = proof.clearValues[requestId];
            assert(typeof unhealthy === "boolean", "Expected a public health bit");
            console.log(`${label} unhealthy=${unhealthy} request=${requestId}`);
            return { receipt, requestId, unhealthy, proof: proof.decryptionProof };
          } catch (error) {
            if (attempt === 4 || !/not authorized|not yet|not found|429|503|timeout/i.test(errorText(error))) throw error;
            await delay(5_000);
          }
        }
      }

      async function historicalReceipt(label: string) {
        const row = smoke[label];
        assert(row?.status === 1, `Missing confirmed checkpoint transaction ${label}`);
        const receipt = await provider.getTransactionReceipt(row.txHash);
        assert(receipt?.status === 1 && receipt.to === poolAddress && receipt.from === account);
        assert.equal(receipt.blockNumber, row.blockNumber);
        assert.equal(String(receipt.gasUsed), String(row.gasUsed));
        return receipt;
      }

      async function liquidateByInterest(prefix: string, openReceipt: TransactionReceipt, gate: boolean) {
        const recoveringGate = gate && resumeLiquidation;
        const recoveringAcceptance = !gate && resumeAcceptance;
        const recovering = recoveringGate || recoveringAcceptance;
        const openBlock = await block(openReceipt.blockNumber);
        const index = await vault.shareIndex({ blockTag: openReceipt.blockNumber });
        const rate = await epoch.currentRate({ blockTag: openReceipt.blockNumber });
        assert.equal(index, 100n);
        assert.equal(rate, 45n);
        const open = await position(openReceipt.blockNumber);
        assert.equal(open.collateral, 4n * seed);
        assert.equal(open.debt, 3n * seed);
        const ceiling = open.collateral * index * 9n / 1_000n;
        const targetDebt = ceiling * 99n / 100n;
        let borrowed: TransactionReceipt;
        if (recoveringGate || recoveringAcceptance) {
          borrowed = await historicalReceipt(prefix + "NearLimit");
        } else {
          const pad = accruedDebt(open.debt, rate, (await block()).timestamp - openBlock.timestamp + 55).debt - open.debt;
          const input = await encrypt(poolAddress, targetDebt - open.debt - pad);
          borrowed = await send(prefix + "NearLimit", await pool.borrow.populateTransaction(account, ...input));
        }
        const borrowBlock = await block(borrowed.blockNumber);
        const beforeBorrow = accruedDebt(open.debt, rate, borrowBlock.timestamp - openBlock.timestamp);
        const borrowedHandle = event(borrowed, poolAddress, pool.interface, "Borrowed").amount;
        const [extra] = await decrypt([atToken(borrowedHandle)]);
        const startingDebt = beforeBorrow.debt + extra;
        assert(startingDebt < ceiling && startingDebt >= ceiling * 985n / 1_000n, "Interest fixture start outside 98.5–100% of LLTV");
        const predictedHealth = (timestamp: number) =>
          accruedDebt(startingDebt, rate, timestamp - borrowBlock.timestamp, beforeBorrow.remainder).debt <= ceiling;

        const name = gate ? "gateInterestFixture" : "interestLiquidation";
        type Evidence = {
          status: string; rateBps: bigint; index: bigint; initialRequestTx: string; reason?: string;
          polls: { txHash: string; blockNumber: number; timestamp: number; unhealthy: boolean }[];
          finalizations: { variant: string; requestTx: string; txHash: string; recomputed: boolean }[];
        };
        const first = recovering
          ? { receipt: await historicalReceipt(prefix + "Healthy"), unhealthy: false } : await health(prefix + "Healthy", index);
        const firstBlock = await block(first.receipt.blockNumber);
        assert(!first.unhealthy && predictedHealth(firstBlock.timestamp), "Expected a healthy starting position");
        const evidence: Evidence = recovering ? acceptance[name] as Evidence : {
          status: "polling", rateBps: rate, index, initialRequestTx: first.receipt.hash, polls: [], finalizations: [],
        };
        acceptance[name] = evidence;
        save();
        const until = borrowBlock.timestamp + 30 * 60;
        const wallDeadline = Date.now() + 30 * 60 * 1_000;
        let epochNumber = await epoch.epochOf(firstBlock.timestamp);
        let lastTime = borrowBlock.timestamp;
        let lastDebt = startingDebt;
        let lastRemainder = beforeBorrow.remainder;
        let lastCollateral = open.collateral;
        const positiveRequest = 50_000n;
        const amounts = gate && !recovering ? [0n, positiveRequest] : [positiveRequest];
        const inputs = await Promise.all(amounts.map((amount) => encrypt(poolAddress, amount)));
        if (recovering) {
          assert.equal(evidence.initialRequestTx, first.receipt.hash);
          assert.equal(String(evidence.rateBps), String(rate));
          assert.equal(String(evidence.index), String(index));
          const crossed = evidence.polls.find(({ unhealthy }) => unhealthy);
          assert(crossed && !predictedHealth(crossed.timestamp) && crossed.timestamp <= until);
          const requestReceipt = await provider.getTransactionReceipt(crossed.txHash);
          assert(requestReceipt?.status === 1 && requestReceipt.to === poolAddress && requestReceipt.blockNumber === crossed.blockNumber);
          const initialBit = event(first.receipt, poolAddress, pool.interface, "LiquidationRequested").requestId;
          const crossedBit = event(requestReceipt, poolAddress, pool.interface, "LiquidationRequested").requestId;
          assert.equal((await fhe.publicDecrypt([initialBit])).clearValues[initialBit], false);
          assert.equal((await fhe.publicDecrypt([crossedBit])).clearValues[crossedBit], true);
        }
        if (recoveringGate) {
          const crossed = evidence.polls.find(({ unhealthy }) => unhealthy)!;
          const requestReceipt = await provider.getTransactionReceipt(crossed.txHash);
          assert(requestReceipt);
          const crossedBit = event(requestReceipt, poolAddress, pool.interface, "LiquidationRequested").requestId;
          const zero = await historicalReceipt(prefix + "Finalize0");
          const result = event(zero, poolAddress, pool.interface, "LiquidationFinalized");
          assert.equal(result.requestId, crossedBit);
          assert.deepEqual(await decrypt([atToken(result.repaid), atVault(result.seized)]), [0n, 0n]);
          const z = await block(zero.blockNumber);
          assert.equal(await vault.shareIndex({ blockTag: z.number }), index);
          assert.equal(await epoch.currentRate({ blockTag: z.number }), rate);
          const expected = accruedDebt(startingDebt, rate, z.timestamp - lastTime, lastRemainder);
          lastDebt = expected.debt;
          lastRemainder = expected.remainder;
          lastTime = z.timestamp;
          assert.deepEqual(await position(z.number), { collateral: lastCollateral, debt: lastDebt, lent: liquidity });
          const sample = gasSamples.at(-1)!;
          assert.equal(sample.txHash, zero.hash);
          sample.hcu = await measureHcu(provider, zero);
          if (sample.error) {
            sample.traceRecovery = { originalError: sample.error, status: "recovered" };
            delete sample.error;
          }
          acceptance.gateHistory = [...(acceptance.gateHistory as unknown[] ?? []), checkpoint?.acceptance.gate];
          if (!evidence.finalizations.some(({ txHash }) => txHash === zero.hash)) {
            evidence.finalizations.push({ variant: "zero", requestTx: crossed.txHash, txHash: zero.hash, recomputed: true });
          }
          evidence.status = "settling";
          save();
          console.log(stringify({ recoveredReceipt: zero.hash, hcu: sample.hcu,
            settlement: { repaid: 0n, seized: 0n, debt: lastDebt, collateral: lastCollateral } }));
        }
        let latest = await block();
        console.log(`${prefix} polling every epoch until ${new Date(until * 1_000).toISOString()}`);

        let immediately = recovering;
        while (latest.timestamp < until && Date.now() < wallDeadline) {
          const current = await epoch.epochOf(latest.timestamp);
          if (current <= epochNumber && !immediately) {
            await delay(8_000);
            latest = await block();
            continue;
          }
          epochNumber = current;
          const checked = await health(immediately ? `${prefix}ResumedUnhealthy${nextNonce}` : `${prefix}Poll${epochNumber}`, index);
          immediately = false;
          const checkBlock = await block(checked.receipt.blockNumber);
          assert(checkBlock.timestamp <= until, "Health request confirmed outside the 30-minute window");
          assert.equal(checked.unhealthy, !predictedHealth(checkBlock.timestamp));
          evidence.polls.push({
            txHash: checked.receipt.hash, blockNumber: checkBlock.number, timestamp: checkBlock.timestamp,
            unhealthy: checked.unhealthy,
          });
          save();
          if (!checked.unhealthy) {
            latest = await block();
            continue;
          }

          let request = checked;
          for (const [offset, requestAmount] of amounts.entries()) {
            const i = recoveringGate ? offset + 1 : offset;
            const variant = requestAmount ? "positive" : "zero";
            let requestBlock = await block(request.receipt.blockNumber);
            const authorizationLabel = `${prefix}FinalizeOperator${i}`;
            await operator(smoke[authorizationLabel] ? authorizationLabel + "_" + nextNonce : authorizationLabel, token, poolAddress);
            if ((await block()).timestamp - requestBlock.timestamp >= 84) {
              request = await health(`${prefix}RefreshProof${i}`, index);
              requestBlock = await block(request.receipt.blockNumber);
            }
            assert(request.unhealthy, "Clear proof must show an unhealthy position");
            assert((await block()).timestamp < requestBlock.timestamp + 108, "Not enough time remains on the liquidation proof");
            const payload = await pool.finalizeLiquidation.populateTransaction(
              account, request.requestId, true, request.proof, ...inputs[offset]);
            const label = `${prefix}Finalize${i}`;
            const finalized = gate ? await sample("finalizeLiquidation", variant, label, payload) : await send(label, payload);
            const finalBlock = await block(finalized.blockNumber);
            const settleIndex = await vault.shareIndex({ blockTag: finalBlock.number });
            const settleRate = await epoch.currentRate({ blockTag: finalBlock.number });
            assert.equal(settleIndex, index);
            assert.equal(settleRate, rate);
            const result = event(finalized, poolAddress, pool.interface, "LiquidationFinalized");
            assert.equal(result.requestId, request.requestId);
            const [repaid, seized] = await decrypt([atToken(result.repaid), atVault(result.seized)]);
            const expected = accruedDebt(lastDebt, rate, finalBlock.timestamp - lastTime, lastRemainder);
            const expectedRepaid = min(requestAmount, min(expected.debt / 2n, lastCollateral * index / 105n));
            const expectedSeized: bigint = (expectedRepaid * 105n + index - 1n) / index;
            assert.deepEqual([repaid, seized], [expectedRepaid, expectedSeized], "Liquidation event amounts differ from chain-time calculation");
            lastDebt = expected.debt - repaid;
            lastCollateral -= seized;
            lastRemainder = lastDebt === 0n ? 0n : expected.remainder;
            lastTime = finalBlock.timestamp;
            assert.deepEqual(await position(finalBlock.number), { collateral: lastCollateral, debt: lastDebt, lent: liquidity });
            console.log(stringify({ settlement: label, block: finalBlock.number, rate, index,
              elapsed: finalBlock.timestamp - borrowBlock.timestamp, repaid, seized, position: { lastCollateral, lastDebt } }));
            evidence.finalizations.push({ variant, requestTx: request.receipt.hash, txHash: finalized.hash, recomputed: true });
            save();
            if (offset + 1 < amounts.length) request = await health(prefix + "RecheckUnhealthy", index);
          }
          evidence.status = "passed";
          delete evidence.reason;
          save();
          return true;
        }
        evidence.status = "not-triggered";
        save();
        return false;
      }

      async function verifyVault() {
        const aclAddress = "0xf0Ffdc93b7E186bC2f8CB3dAA75D86d1930A433D";
        const acl = new Contract(aclAddress, [
          "function persistAllowed(bytes32,address) view returns(bool)",
          "function isAllowedForDecryption(bytes32) view returns(bool)",
        ], provider);
        const outsider = new Wallet(Wallet.createRandom().privateKey);
        const results: { action: string; variant: string; txHash: string; actualAmountsVerified: boolean;
          unauthorizedRejected: boolean }[] = [];
        const poolAcl: { action: string; variant: string; txHash: string; transientHandoffVerified: boolean }[] = [];
        acceptance.vaultMintBurn = { status: "running", results, poolAcl };
        save();
        const amount = 10_000n;
        const walletBalances = async (blockNumber: number) => {
          const options = { blockTag: blockNumber };
          return decrypt([
            atToken(await token.confidentialBalanceOf(account, options)),
            atVault(await vault.confidentialBalanceOf(account, options)),
          ]);
        };
        const before = await walletBalances((await block()).number);
        for (const action of ["deposit", "redeem"] as const) {
          for (const value of [amount, 0n]) {
            const variant = value ? "positive" : "zero";
            const label = `vaultAcl_${action}_${variant}`;
            const input = await encrypt(vaultAddress, value);
            if (action === "deposit") await operator(label + "Operator", token, vaultAddress);
            const receipt = await send(label, await vault[action].populateTransaction(...input));
            const log = event(receipt, vaultAddress, vault.interface, action === "deposit" ? "VaultDeposited" : "VaultRedeemed");
            const pairs = action === "deposit"
              ? [atToken(log.credited), atVault(log.minted)] : [atVault(log.burned), atToken(log.paid)];
            assert.deepEqual(await decrypt(pairs), [value, value]);
            const options = { blockTag: receipt.blockNumber };
            for (const { handle, contractAddress } of pairs) {
              assert(await acl.persistAllowed(handle, account, options));
              assert(await acl.persistAllowed(handle, contractAddress, options));
              assert.equal(await acl.persistAllowed(handle, outsider.address, options), false);
              assert.equal(await acl.isAllowedForDecryption(handle, options), false);
            }
            await assert.rejects(() => decrypt(pairs, outsider), /not authorized|not allowed|ACL|permission/i);
            results.push({ action, variant, txHash: receipt.hash, actualAmountsVerified: true, unauthorizedRejected: true });
            save();
          }
        }
        assert.deepEqual(await walletBalances((await block()).number), before, "Vault round trip did not reconcile");

        const transient = new Interface(["function allowTransient(bytes32 handle,address account)"]);
        for (const [label, action, variant] of [
          ["open4xPositive", "mint", "positive"], ["open4xZero", "mint", "zero"],
          ["deleverageTo2Positive", "burn", "positive"], ["deleverageTo2Zero", "burn", "zero"],
        ] as const) {
          const receipt = await provider.getTransactionReceipt(smoke[label].txHash);
          assert(receipt?.status === 1);
          const log = event(receipt, vaultAddress, vault.interface, action === "mint" ? "VaultDeposited" : "VaultRedeemed");
          assert.equal(log.account, poolAddress);
          const outputs = action === "mint" ? [log.credited, log.minted] : [log.burned, log.paid];
          const assetRoute = action === "mint" ? { from: poolAddress, to: vaultAddress }
            : { from: vaultAddress, to: poolAddress };
          const assetTransfer = event(receipt, addresses.cUSDC, token.interface, "ConfidentialTransfer", assetRoute);
          const shareTransfer = event(receipt, vaultAddress, vault.interface, "ConfidentialTransfer");
          assert.deepEqual([assetTransfer.from, assetTransfer.to, assetTransfer.amount],
            action === "mint" ? [poolAddress, vaultAddress, outputs[0]] : [vaultAddress, poolAddress, outputs[1]]);
          assert.deepEqual([shareTransfer.from, shareTransfer.to, shareTransfer.amount],
            action === "mint" ? [ZeroAddress, poolAddress, outputs[1]] : [poolAddress, ZeroAddress, outputs[0]]);
          const traces = await sepoliaTrace<{ type: string; error?: string;
            action: { from?: string; to?: string; input?: string } }[]>("trace_transaction", [receipt.hash]);
          const grants = traces.filter(({ type, error, action }) => type === "call" && !error &&
            action.to?.toLowerCase() === aclAddress.toLowerCase() &&
            action.input?.startsWith(transient.getFunction("allowTransient")!.selector))
            .map(({ action }) => ({ from: action.from?.toLowerCase(), args: transient.parseTransaction({ data: action.input! })!.args }));
          assert(grants.some(({ from, args }) => from === poolAddress.toLowerCase() && args.account === vaultAddress),
            "Missing pool-to-vault transient ACL");
          for (const handle of outputs) {
            assert(grants.some(({ from, args }) => from === vaultAddress.toLowerCase() &&
              args.account === poolAddress && args.handle === handle), "Missing vault-to-pool transient ACL");
            assert.equal(await acl.persistAllowed(handle, outsider.address, { blockTag: receipt.blockNumber }), false);
          }
          poolAcl.push({ action, variant, txHash: receipt.hash, transientHandoffVerified: true });
          save();
        }
        acceptance.vaultMintBurn = { status: "passed", results, poolAcl, walletRoundTripVerified: true,
          poolTransfersVerified: true };
      }

      async function verifyKeeper() {
        const env: NodeJS.ProcessEnv = { ...process.env };
        for (const field of ["POOL_ADDRESS", "RATE_EPOCH_ADDRESS", "BORROWERS", "REPAY_AMOUNT", "NEXT_RATE_BPS"]) {
          delete env[field];
        }
        Object.assign(env, {
          RPC_URL: required("SEPOLIA_RPC_URL"), PRIVATE_KEY: required("DEPLOYER_PRIVATE_KEY"),
          M0_POOL_ADDRESS: previousPools[0], M0_RATE_EPOCH_ADDRESS: previousEpochs[0], M0_BORROWERS: "",
          M1_POOL_ADDRESS: previousPools[1], M1_RATE_EPOCH_ADDRESS: previousEpochs[1], M1_BORROWERS: "",
          M2_POOL_ADDRESS: poolAddress, M2_RATE_EPOCH_ADDRESS: await epoch.getAddress(), M2_BORROWERS: "",
        });
        const liveKeepers = await Promise.all([...epochs, epoch].map((rate) => rate.keeper()));
        assert.deepEqual(liveKeepers, [account, account, account]);
        const adapter = await createFhevmAdapter(signer);
        const startup = await configureMarkets(readMarkets(env), signer, adapter, false);
        assert.deepEqual(startup.map(({ market }) => market), ["m0", "m1", "m2"]);
        const checks: unknown[] = [];
        acceptance.keeper = { status: "running", sharedSigner: account, normalModeStartupValidated: true, checks };
        save();
        for (const demo of [false, true]) {
          const nonce = await provider.getTransactionCount(account, "pending");
          assert.equal(nonce, nextNonce);
          const { stdout } = await promisify(execFile)(process.execPath,
            ["-r", "ts-node/register", join(__dirname, "../keeper/index.ts"), "--once", "--check-only"],
            { env: { ...env, M2_BORROWERS: demo ? account : "" }, timeout: 180_000 });
          console.log(stdout.trim());
          const outcome = JSON.parse(stdout.trim().split(/\r?\n/).at(-1)!);
          checks.push({ demoBorrower: demo, outcome });
          save();
          assert.equal(outcome.failed, false);
          assert.deepEqual(outcome.markets.map((market: { market: string }) => market.market), ["m0", "m1", "m2"]);
          for (const market of outcome.markets) {
            assert.equal(market.epoch.closed, false);
            assert.equal(market.liquidations.length, demo && market.market === "m2" ? 1 : 0);
          }
          if (demo) {
            const row = outcome.markets[2].liquidations[0];
            assert.equal(row.borrower, account);
            assert.equal(row.unhealthy, false);
            assert(!row.finalizeTx);
            const receipt = await provider.getTransactionReceipt(row.requestTx);
            assert(receipt?.status === 1 && receipt.to === poolAddress && receipt.from === account);
            const b = await block(receipt.blockNumber);
            smoke.keeperM2Health = { txHash: receipt.hash, status: 1, nonce: nextNonce++, blockNumber: receipt.blockNumber,
              gasUsed: receipt.gasUsed, blockGasLimit: b.gasLimit, timestamp: b.timestamp };
          }
          assert.equal(await provider.getTransactionCount(account, "pending"), nextNonce);
          save();
        }
        acceptance.keeper = { status: "passed", sharedSigner: account, normalModeStartupValidated: true, checks };
      }

      async function recordAcceptance(name: string, work: () => Promise<void>) {
        try {
          await work();
        } catch (error) {
          acceptance[name] = { ...acceptance[name] as object, status: "failed", reason: errorText(error) };
          console.error(`${name}: ${errorText(error)}`);
          process.exitCode = 1;
        }
        save();
      }

      if (!resumeLiquidation && !resumeAcceptance) {
        const afterOpen = await position(firstOpen.blockNumber);
        assert.deepEqual(afterOpen, { collateral: 4n * seed, debt: 3n * seed, lent: liquidity });
        if (resumeGate && smoke.open4xZero) {
          const zero = gasSamples[1];
          const receipt = await historicalReceipt("open4xZero");
          assert.equal(zero.txHash, receipt.hash);
          assert.equal(zero.blockNumber, receipt.blockNumber);
          assert.equal(String(zero.gasUsed), String(receipt.gasUsed));
          const info = event(receipt, poolAddress, pool.interface, "LeverageBorrowed");
          assert.deepEqual(await decrypt([atPool(info.borrowed), atPool(info.addedCollateral)]), [0n, 0n]);
          zero.hcu = await measureHcu(provider, receipt);
          if (zero.error) {
            zero.traceRecovery = { originalError: zero.error, status: "recovered" };
            delete zero.error;
          }
          acceptance.gateHistory = [...(acceptance.gateHistory as unknown[] ?? []), checkpoint?.acceptance.gate];
          save();
          console.log(stringify({ recoveredReceipt: receipt.hash, hcu: zero.hcu }));
        } else {
          await open4x("open4xZero", 0n, true);
        }
        await down("deleverageTo2Positive", 2, true);
        await repay("prepareZeroDeleverage2", 5_000n);
        await down("deleverageTo2Zero", 2, false);
        await restoreSeed("resetAfterTarget2");

        await open4x("openForTarget1", 3n * seed, false);
        await down("deleverageTo1Positive", 1, true);
        await down("deleverageTo1Zero", 1, false);
        await restoreSeed("resetAfterTarget1");
      }

      if (!resumeAcceptance) {
        const openedForLiquidation = resumeLiquidation ? await historicalReceipt("openForGateLiquidation")
          : await open4x("openForGateLiquidation", 3n * seed, false);
        assert(await liquidateByInterest("gateInterest", openedForLiquidation, true), "Interest gate did not trigger within 30 minutes");
        const fixture = acceptance.gateInterestFixture as { finalizations: { requestTx: string }[]; requestSamples?: unknown[] };
        fixture.requestSamples = await Promise.all(fixture.finalizations.map(async ({ requestTx }) => {
          const receipt = await provider.getTransactionReceipt(requestTx);
          assert(receipt?.status === 1 && receipt.to === poolAddress);
          return { txHash: requestTx, blockNumber: receipt.blockNumber, gasUsed: receipt.gasUsed,
            blockGasLimit: (await block(receipt.blockNumber)).gasLimit, hcu: await measureHcu(provider, receipt) };
        }));
        acceptance.gate = { status: "passed", samples: gasSamples.length, gasPlanningLimit: briefGasLimit };
        gatePassed = true;
        save();

        await recordAcceptance("vaultMintBurn", verifyVault);
      } else {
        const entry = smoke.restoreDemoRepayOperator;
        if (entry?.status === "broadcast") {
          const receipt = await provider.getTransactionReceipt(entry.txHash);
          assert(receipt?.status === 1 && receipt.from === account && receipt.to === addresses.cUSDC);
          const confirmedBlock = await block(receipt.blockNumber);
          Object.assign(entry, { status: 1, blockNumber: receipt.blockNumber, gasUsed: receipt.gasUsed,
            gasPrice: receipt.gasPrice, blockGasLimit: confirmedBlock.gasLimit, timestamp: confirmedBlock.timestamp });
        }
        acceptance.interestHistory = [...(acceptance.interestHistory as unknown[] ?? []),
          { status: "failed", reason: (acceptance.interestLiquidation as { reason: string }).reason }];
      }
      await recordAcceptance("interestLiquidation", async () => {
        let liquidationPosition: TransactionReceipt;
        if (resumeAcceptance) {
          liquidationPosition = await historicalReceipt("openForAcceptanceLiquidation");
        } else {
          await restoreSeed("resetAfterGateLiquidation");
          liquidationPosition = await open4x("openForAcceptanceLiquidation", 3n * seed, false);
        }
        if (!await liquidateByInterest("acceptanceInterest", liquidationPosition, false)) process.exitCode = 1;
      });
      assert.notEqual((acceptance.interestLiquidation as { status: string }).status, "failed",
        "Acceptance finalize needs reconciliation before restoring the fixture");
      await recordAcceptance("demoPosition", async () => {
        const finalPosition = await restoreSeed("restoreDemo");
        acceptance.demoPosition = { status: "restored", blockNumber: (await block()).number };
        console.log(stringify({ m2DemoPosition: finalPosition }));
      });
      await recordAcceptance("keeper", verifyKeeper);
      const beforeConfig = JSON.parse(readFileSync(addressesPath, "utf8"));
      assert.deepEqual(beforeConfig, addresses, "Frontend addresses changed during deployment");
      const updated = { ...beforeConfig, vaultM2: vaultAddress, shareTokenM2: vaultAddress,
        lendingPoolM2: poolAddress, rateEpochM2: await epoch.getAddress() };
      const temp = addressesPath + ".tmp";
      writeFileSync(temp, stringify(updated) + "\n");
      renameSync(temp, addressesPath);
      assert.deepEqual(JSON.parse(readFileSync(addressesPath, "utf8")), updated);
      acceptance.frontendAddresses = { status: "updated" };
      save();
    }

    let gatePassed = resumeAcceptance;
    try {
      const rateDeployment = await new RateEpoch__factory(signer).getDeployTransaction(45);
      const vaultDeployment = await new MockYieldVault__factory(signer).getDeployTransaction(addresses.cUSDC, activationTime);
      if (checkpoint) {
        await confirmedSetup("deployRateEpoch", null, String(rateDeployment.data), checkpoint.rateEpoch);
        await confirmedSetup("deployVault", null, String(vaultDeployment.data), checkpoint.vault);
        state.rateEpoch = checkpoint.rateEpoch;
        state.vault = checkpoint.vault;
      } else {
        state.rateEpoch = await deploy("deployRateEpoch", rateDeployment);
      }
      state.deploymentBlock = transactions.deployRateEpoch.blockNumber!;
      const epoch = RateEpoch__factory.connect(state.rateEpoch, signer);
      assert.equal(await epoch.keeper(), account);
      assert.equal(await epoch.currentRate(), 45n);
      assert.equal(await epoch.EPOCH_DURATION(), 300n);
      if (!state.vault) {
        save();
        state.vault = await deploy("deployVault", vaultDeployment);
      }
      state.shareToken = state.vault;
      const vault = MockYieldVault__factory.connect(state.vault, signer);
      assert.equal(await vault.asset(), addresses.cUSDC);
      assert.equal(await vault.binder(), account);
      assert.equal(await vault.decimals(), 6n);
      assert.equal(await vault.activationTime(), BigInt(activationTime));
      assert.equal(await vault.pool(), resumeGate ? checkpoint?.pool : ZeroAddress);
      assert.equal(await vault.shareIndex(), 100n);
      let reserve: TransactionReceipt;
      if (checkpoint) {
        await confirmedSetup("authorizeYieldFunding", addresses.cUSDC, token.interface.getFunction("setOperator").selector);
        reserve = await confirmedSetup("fundYield", state.vault, vault.interface.getFunction("fundYield").selector);
        if (resumeSetup) assert.equal(nextNonce, transactions.fundYield.nonce + 1, "Sender nonce changed after setup checkpoint");
      } else {
        save();
        const reserveInput = await encrypt(state.vault, yieldReserve);
        await operator("authorizeYieldFunding", token, state.vault, transactions);
        reserve = await send("fundYield", await vault.fundYield.populateTransaction(...reserveInput), transactions);
      }
      const reserveHandle = event(reserve, state.vault, vault.interface, "YieldFunded").credited;
      assert.deepEqual(await decrypt([{ handle: reserveHandle, contractAddress: addresses.cUSDC }]), [yieldReserve]);
      save();

      const poolDeployment = await new M2LeveragePool__factory(signer)
        .getDeployTransaction(state.vault, addresses.priceFeed, state.rateEpoch);
      if (resumeGate && checkpoint?.pool) {
        await confirmedSetup("deployPool", null, String(poolDeployment.data), checkpoint.pool);
        state.pool = checkpoint.pool;
      } else {
        state.pool = await deploy("deployPool", poolDeployment);
      }
      save();
      const pool = M2LeveragePool__factory.connect(state.pool, signer);
      assert.deepEqual(await Promise.all([pool.vault(), pool.collateralToken(), pool.debtToken(), pool.priceFeed(),
        pool.rateEpoch(), pool.lltv()]), [state.vault, state.vault, addresses.cUSDC, addresses.priceFeed, state.rateEpoch, 90n]);
      assert(await token.isOperator(state.pool, state.vault), "M2 pool has not authorized the vault");
      let seeded: TransactionReceipt;
      if (resumeGate && checkpoint) {
        await confirmedSetup("bindPool", state.vault, String((await vault.bindPool.populateTransaction(state.pool)).data));
        await confirmedSetup("authorizeSeedLiquidity", addresses.cUSDC, token.interface.getFunction("setOperator").selector);
        seeded = await confirmedSetup("seedLiquidity", state.pool, pool.interface.getFunction("depositLiquidity").selector);
        Object.assign(smoke, checkpoint.transactions.smoke);
      } else {
        await send("bindPool", await vault.bindPool.populateTransaction(state.pool), transactions);
        const liquidityInput = await encrypt(state.pool, liquidity);
        await operator("authorizeSeedLiquidity", token, state.pool, transactions);
        seeded = await send("seedLiquidity",
          await pool.depositLiquidity.populateTransaction(account, ...liquidityInput), transactions);
      }
      assert.equal(await vault.pool(), state.pool);
      assert.deepEqual(await decrypt([{ handle: await pool.liquidityOf(account, { blockTag: seeded.blockNumber }),
        contractAddress: state.pool }]), [liquidity]);
      let opened: TransactionReceipt;
      if (resumeGate) {
        const confirmed = await provider.getTransactionReceipt(smoke.open4xPositive.txHash);
        assert(confirmed?.status === 1 && confirmed.to === state.pool && confirmed.from === account);
        opened = confirmed;
      } else {
        const vaultInput = await encrypt(state.vault, seed);
        await operator("authorizeDemoVaultDeposit", token, state.vault);
        const minted = await send("mintDemoSeed", await vault.deposit.populateTransaction(...vaultInput));
        const deposit = event(minted, state.vault, vault.interface, "VaultDeposited");
        assert.deepEqual(await decrypt([
          { handle: deposit.credited, contractAddress: addresses.cUSDC },
          { handle: deposit.minted, contractAddress: state.vault },
        ]), [seed, seed]);

        const collateralInput = await encrypt(state.pool, seed);
        await operator("authorizeDemoCollateral", vault, state.pool);
        const collateral = await send("depositDemoCollateral",
          await pool.depositCollateral.populateTransaction(account, ...collateralInput));
        const initialCollateral = await pool.collateralOf(account, { blockTag: collateral.blockNumber });
        assert.deepEqual(await decrypt([{ handle: initialCollateral, contractAddress: state.pool }]), [seed]);

        opened = await sample("4x open", "positive", "open4xPositive", await pool.leveragedBorrow.populateTransaction(
          4, ZeroHash, "0x", await pool.positionNonce(account), (await block()).timestamp + 900));
      }
      const leveraged = event(opened, state.pool, pool.interface, "LeverageBorrowed");
      assert.deepEqual(await decrypt([leveraged.borrowed, leveraged.addedCollateral]
        .map((handle) => ({ handle, contractAddress: state.pool! }))), [3n * seed, 3n * seed]);

      await runGate(pool, vault, epoch, opened);
    } catch (error) {
      if (!gatePassed) {
        acceptance.gate = { status: "no-go", reason: errorText(error) };
        for (const name of ["vaultMintBurn", "interestLiquidation", "keeper"]) {
          acceptance[name] = { status: "not-run", reason: "Gate stopped" };
        }
      } else {
        acceptance.incomplete = { status: "failed", reason: errorText(error) };
      }
      save();
      throw error;
    } finally {
      const finalBlock = await block();
      const finalPosition = await previousPositions(finalBlock.number);
      const unchanged = previousPosition.every((value, index) => value === finalPosition[index]);
      acceptance.existingPositions = { status: unchanged ? "passed" : "failed", blockNumber: finalBlock.number };
      save();
      const originalBlock = state.preflight.blockNumber;
      const [originalBalance, originalNonce, finalWallet] = await Promise.all([
        provider.getBalance(account, originalBlock), provider.getTransactionCount(account, originalBlock),
        walletStatus(finalBlock),
      ]);
      let m2DemoPosition;
      if (state.pool) {
        const pool = M2LeveragePool__factory.connect(state.pool, signer);
        const options = { blockTag: finalBlock.number };
        const fields = await Promise.all([pool.collateralOf(account, options), pool.debtOf(account, options),
          pool.liquidityOf(account, options), pool.positionNonce(account, options)]);
        const [collateral, debt, lent] = await decrypt(fields.slice(0, 3)
          .map((handle) => ({ handle: String(handle), contractAddress: state.pool! })));
        m2DemoPosition = { collateral, debt, lent, positionNonce: fields[3] };
      }
      console.log(stringify({ deployment: { ...state, transactions: { ...transactions, smoke } },
        finalWallet, walletChange: { originalBlock, originalBalance, originalNonce,
          balanceSpentWei: originalBalance - finalWallet.balanceWei, nonceChange: finalWallet.nonce - originalNonce },
        existingPositionsUnchanged: unchanged,
        m0: finalPosition.slice(0, 3), m1: finalPosition.slice(3), m2DemoPosition }));
      assert(unchanged, "M0/M1 positions changed");
    }
  } finally {
    provider.destroy();
  }
}

main().catch((error: unknown) => {
  console.error(errorText(error));
  process.exitCode = 1;
});
