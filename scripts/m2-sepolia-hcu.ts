import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { Contract, getAddress, type JsonRpcProvider, type TransactionReceipt } from "ethers";

const executor = "0x92C920834Ec8941d2C77D188936E1f7A6f49c127";
const implementationSlot = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const traceRpc = "https://ethereum-sepolia-rpc.publicnode.com";

interface VmOperation {
  op: string;
  ex?: { push: string[] };
  sub?: VmFrame;
}

interface VmFrame {
  code: string;
  ops: VmOperation[];
}

export async function sepoliaTrace<T>(method: string, params: unknown[]): Promise<T> {
  for (let attempt = 1; attempt <= 6; ++attempt) {
    const response = await fetch(traceRpc, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(30_000),
    });
    if (response.status === 429 || response.status >= 500) {
      await delay(8_000);
      continue;
    }
    assert(response.ok, `Sepolia trace HTTP ${response.status}`);
    const envelope = await response.json() as { result?: T; error?: { code: number; message: string } };
    if (envelope.result) return envelope.result;
    // A mined receipt can become visible before the replay endpoint indexes it.
    await delay(8_000);
  }
  throw new Error("Sepolia replay remained unavailable after six attempts");
}

export async function measureHcu(provider: JsonRpcProvider, receipt: TransactionReceipt) {
  const at = { blockTag: receipt.blockNumber };
  const host = new Contract(executor, ["function getHCULimitAddress() view returns(address)"], provider);
  const meterAddress: string = await host.getHCULimitAddress(at);
  const meter = new Contract(meterAddress, [
    "function getVersion() view returns(string)",
    "function getMaxHCUDepthPerTx() view returns(uint48)",
    "function getMaxHCUPerTx() view returns(uint48)",
  ], provider);
  const [version, depthLimit, totalLimit, implementation] = await Promise.all([
    meter.getVersion(at), meter.getMaxHCUDepthPerTx(at), meter.getMaxHCUPerTx(at),
    provider.getStorage(meterAddress, implementationSlot, receipt.blockNumber)
      .then((word) => getAddress("0x" + word.slice(-40))),
  ]);
  assert.equal(version, "HCULimit v0.5.0", "HCU trace layout needs verification for this version");
  const meterCode = await provider.getCode(implementation, receipt.blockNumber);
  assert.notEqual(meterCode, "0x", "Missing HCU meter implementation code");
  const traced = await sepoliaTrace<{ transactionHash: string; vmTrace: VmFrame }>(
    "trace_replayTransaction", [receipt.hash, ["vmTrace"]],
  );
  assert.equal(traced.transactionHash, receipt.hash, "Trace does not match the mined receipt");

  let totalHcu = 0n;
  let depthHcu = 0n;
  let meteredOperations = 0;
  let depthWrites = 0;
  function visit(frame: VmFrame) {
    const isMeter = frame.code === meterCode;
    for (const [index, operation] of frame.ops.entries()) {
      if (operation.sub) visit(operation.sub);
      if (!isMeter || operation.op !== "TSTORE") continue;
      const previous = frame.ops[index - 1];
      const pushed = previous.ex?.push ?? [];
      if (previous.op === "PUSH0" && pushed.at(-1) === "0x0") {
        // The meter writes the running transaction total at transient key zero.
        const value = BigInt(frame.ops[index - 2].ex!.push.at(-1)!);
        assert(value >= totalHcu, "HCU total decreased within a single transaction");
        totalHcu = value;
        ++meteredOperations;
      } else {
        // The meter writes the dependency depth at the encrypted output handle.
        assert(pushed.length >= 2 && BigInt(pushed.at(-1)!) > 2n ** 128n, "Unexpected HCU transient slot");
        const value = BigInt(pushed.at(-2)!);
        if (value > depthHcu) depthHcu = value;
        ++depthWrites;
      }
    }
  }
  visit(traced.vmTrace);
  assert(meteredOperations > 0 && depthWrites === meteredOperations, "Incomplete HCU trace");
  assert(depthHcu <= totalHcu && depthHcu <= depthLimit && totalHcu <= totalLimit, "HCU values exceed live limits");
  return { depthHcu, totalHcu, depthLimit, totalLimit, meteredOperations, meterAddress, implementation, version,
    source: "Sepolia transaction VM replay, HCULimit transient writes" };
}
