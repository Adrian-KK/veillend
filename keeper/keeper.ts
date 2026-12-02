import type { LogDescription, TransactionReceipt } from "ethers";
import type { GhostGate, LendingPool, RateEpoch } from "../typechain-types";

export type MarketId = "m0" | "m1" | "m2";

export interface KeeperFhevm {
  createEncryptedInput(contractAddress: string, userAddress: string): {
    add64(value: bigint): void;
    encrypt(): Promise<{ handles: string[]; inputProof: string }>;
  };
  publicDecrypt(handles: string[]): Promise<{
    clearValues: Record<string, unknown>;
    decryptionProof: string;
  }>;
}

type LiquidationPool = Pick<LendingPool,
  "getAddress" | "runner" | "requestLiquidation" | "finalizeLiquidation"
> & { interface: Pick<LendingPool["interface"], "parseLog"> };

interface KeeperConfig {
  pool: LiquidationPool;
  rateEpoch: RateEpoch;
  ghostGate?: Pick<GhostGate, "activeRequestOf" | "getRequest">;
  signer: { address: string };
  fhevm: KeeperFhevm;
  repayAmount: bigint;
  nextRateBps: number;
}

interface LiquidationResult {
  borrower: string;
  unhealthy: boolean | null;
  skipped?: "active-netting";
  requestId?: string;
  requestTx?: string;
  finalizeTx?: string;
  repaidHandle?: string;
  seizedHandle?: string;
  error?: string;
}

interface EpochResult {
  closed: boolean;
  epoch: bigint | null;
  error?: string;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createKeeper({ pool, rateEpoch, ghostGate, signer, fhevm, repayAmount, nextRateBps }: KeeperConfig) {
  async function hasActiveNetting(borrower: string): Promise<boolean> {
    if (!ghostGate) return false;
    const block = await pool.runner?.provider?.getBlock("latest");
    if (!block) throw new Error("Could not read the latest block for the netting check");
    const atBlock = { blockTag: block.number };
    const requestId = await ghostGate.activeRequestOf(borrower, atBlock);
    if (requestId === 0n) return false;
    const { deadline } = await ghostGate.getRequest(requestId, atBlock);
    return deadline >= BigInt(block.timestamp);
  }

  function event(
    receipt: TransactionReceipt | null, address: string, name: string,
  ): LogDescription {
    const parsed = receipt?.logs
      .filter((log) => log.address.toLowerCase() === address.toLowerCase())
      .map((log) => pool.interface.parseLog(log))
      .find((log) => log?.name === name);
    if (!parsed) throw new Error(`Missing ${name} in the pool receipt`);
    return parsed;
  }

  async function liquidateBorrower(borrower: string, checkOnly = false): Promise<LiquidationResult> {
    const result: LiquidationResult = { borrower, unhealthy: null };
    try {
      if (await hasActiveNetting(borrower)) return { ...result, skipped: "active-netting" };

      const poolAddress = await pool.getAddress();
      const tx = await pool.requestLiquidation(borrower);
      result.requestTx = tx.hash;
      if (checkOnly) console.log(`Keeper health request broadcast ${tx.hash}`);
      const receipt = await tx.wait();
      if (checkOnly && receipt) console.log(`Keeper health request confirmed in block ${receipt.blockNumber} ${tx.hash}`);
      const request = event(receipt, poolAddress, "LiquidationRequested");
      const requestId: unknown = request.args.requestId;
      if (typeof requestId !== "string") throw new Error("Missing LiquidationRequested request ID");
      result.requestId = requestId;

      const { clearValues, decryptionProof } = await fhevm.publicDecrypt([requestId]);
      const healthBit = clearValues[requestId];
      if (typeof healthBit !== "boolean") throw new Error("Liquidation health bit is not a boolean");
      result.unhealthy = healthBit;
      if (checkOnly || !healthBit) return result;

      const input = fhevm.createEncryptedInput(poolAddress, signer.address);
      input.add64(repayAmount);
      const { handles: [handle], inputProof } = await input.encrypt();
      if (!handle) throw new Error("Missing encrypted repayment handle");
      if (await hasActiveNetting(borrower)) return { ...result, skipped: "active-netting" };

      const finalized = await pool.finalizeLiquidation(borrower, requestId, true, decryptionProof, handle, inputProof);
      const settlement = event(await finalized.wait(), poolAddress, "LiquidationFinalized");
      const { repaid, seized } = settlement.args;
      if (settlement.args.requestId !== requestId || typeof repaid !== "string" || typeof seized !== "string") {
        throw new Error("LiquidationFinalized does not match the submitted request");
      }
      return { ...result, finalizeTx: finalized.hash, repaidHandle: repaid, seizedHandle: seized };
    } catch (error) {
      return { ...result, error: errorMessage(error) };
    }
  }

  async function processBorrowers(borrowers: string[], checkOnly = false): Promise<LiquidationResult[]> {
    const results: LiquidationResult[] = [];
    for (const borrower of borrowers) results.push(await liquidateBorrower(borrower, checkOnly));
    return results;
  }

  async function closeDueEpochs(checkOnly = false): Promise<EpochResult> {
    let epoch: bigint | null = null;
    try {
      const block = await pool.runner?.provider?.getBlock("latest");
      if (!block) throw new Error("Could not read the latest block for the epoch check");
      const dueEpoch = await rateEpoch.epochOf(block.timestamp);
      epoch = await rateEpoch.currentEpoch();
      if (checkOnly || dueEpoch <= epoch) return { closed: false, epoch };

      const tx = await rateEpoch.closeEpoch(nextRateBps);
      await tx.wait();
      return { closed: true, epoch: epoch + 1n };
    } catch (error) {
      return { closed: false, epoch, error: errorMessage(error) };
    }
  }

  async function runOnce(borrowers: string[], checkOnly = false) {
    const liquidations = await processBorrowers(borrowers, checkOnly);
    return { liquidations, epoch: await closeDueEpochs(checkOnly) };
  }

  return { liquidateBorrower, processBorrowers, closeDueEpochs, runOnce };
}

