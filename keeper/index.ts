import { setTimeout } from "node:timers/promises";
import { getAddress, isError, JsonRpcProvider, type Signer, Wallet, ZeroAddress } from "ethers";
import {
  GhostGate__factory, LendingPool__factory, M2LeveragePool__factory, RateEpoch__factory, type LendingPool,
} from "../typechain-types";
import { createFhevmAdapter } from "./fhevmAdapter";
import { createKeeper, errorMessage, type KeeperFhevm, type MarketId } from "./keeper";

const markets = ["m0", "m1", "m2"] as const;
const marketKeys = ["POOL_ADDRESS", "RATE_EPOCH_ADDRESS", "BORROWERS", "REPAY_AMOUNT", "NEXT_RATE_BPS"] as const;
type Env = NodeJS.ProcessEnv;

function required(env: Env, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

function integer(env: Env, name: string, fallback: string): bigint {
  const value = env[name]?.trim() ?? fallback;
  if (!/^\d+$/.test(value)) throw new Error(`${name} must be a non-negative decimal integer`);
  return BigInt(value);
}

function address(value: string, name: string): string {
  try {
    const normalized = getAddress(value);
    if (normalized !== ZeroAddress) return normalized;
  } catch {
    // The variable name is sufficient for a configuration error.
  }
  throw new Error(`${name} contains an invalid address`);
}

export function readMarkets(env: Env) {
  const isMultiPool = markets.some((market) =>
    marketKeys.some((key) => env[`${market.toUpperCase()}_${key}`] !== undefined));
  if (isMultiPool && marketKeys.some((key) => env[key] !== undefined)) {
    throw new Error("Legacy and multi-pool keeper configuration cannot be combined");
  }

  const ids: readonly (MarketId | null)[] = isMultiPool ? markets : [null];
  const configurations = ids.map((market) => {
    const prefix = market ? `${market.toUpperCase()}_` : "";
    const poolKey = `${prefix}POOL_ADDRESS`;
    const epochKey = `${prefix}RATE_EPOCH_ADDRESS`;
    const borrowersKey = `${prefix}BORROWERS`;
    const repayKey = `${prefix}REPAY_AMOUNT`;
    const rateKey = `${prefix}NEXT_RATE_BPS`;
    const repayAmount = integer(env, repayKey, "1000000000");
    const nextRateBps = Number(integer(env, rateKey, "45"));
    if (repayAmount >= 1n << 64n) throw new Error(`${repayKey} exceeds uint64`);
    if (!Number.isSafeInteger(nextRateBps)) throw new Error(`${rateKey} exceeds the safe integer range`);
    if (market === "m2" && nextRateBps > 100) throw new Error(`${rateKey} exceeds 100 bps`);
    const borrowers = (env[borrowersKey] ?? "").split(",").map((value) => value.trim())
      .filter(Boolean).map((value) => address(value, borrowersKey));
    return {
      market, pool: address(required(env, poolKey), poolKey), rateEpoch: address(required(env, epochKey), epochKey),
      borrowers: [...new Set(borrowers)], repayAmount, nextRateBps,
    };
  });

  for (const field of ["pool", "rateEpoch"] as const) {
    if (new Set(configurations.map((configuration) => configuration[field])).size !== configurations.length) {
      throw new Error(`Each market must have a unique ${field} address`);
    }
  }
  return configurations;
}

async function getGhostGate(pool: LendingPool, signer: Signer, legacy: boolean) {
  const poolAddress = await pool.getAddress();
  try {
    const address = await pool.ghostGate();
    if (address !== poolAddress && address !== ZeroAddress) return GhostGate__factory.connect(address, signer);
  } catch (error) {
    // Legacy V1 deployments have no GhostGate getter.
    if (!legacy || !isError(error, "CALL_EXCEPTION") || error.data !== "0x") throw error;
  }
}

export async function configureMarkets(
  configurations: ReturnType<typeof readMarkets>,
  signer: Signer & { address: string },
  fhevm: KeeperFhevm,
  checkOnly: boolean,
) {
  const provider = signer.provider;
  if (!provider) throw new Error("The keeper signer has no provider");
  const instances = [];

  for (const configuration of configurations) {
    const { pool: poolAddress, rateEpoch: epochAddress } = configuration;
    const [poolCode, epochCode] = await Promise.all([provider.getCode(poolAddress), provider.getCode(epochAddress)]);
    if (poolCode === "0x" || epochCode === "0x") {
      throw new Error(`${configuration.market ?? "Legacy pool"} requires code at both configured addresses`);
    }

    const pool = configuration.market === "m2"
      ? M2LeveragePool__factory.connect(poolAddress, signer)
      : LendingPool__factory.connect(poolAddress, signer);
    const rateEpoch = RateEpoch__factory.connect(epochAddress, signer);
    if (await pool.rateEpoch() !== epochAddress) {
      throw new Error(`${configuration.market ?? "Legacy pool"} rateEpoch does not match the configured address`);
    }
    if (!checkOnly && configuration.market !== null && await rateEpoch.keeper() !== signer.address) {
      throw new Error(`${configuration.market} RateEpoch keeper differs from the configured signer. Use --check-only.`);
    }

    let market: MarketId = "m2";
    let ghostGate;
    if (configuration.market !== "m2") {
      const legacyPool = LendingPool__factory.connect(poolAddress, signer);
      market = configuration.market ?? (await legacyPool.collateralIsPriced() ? "m0" : "m1");
      ghostGate = await getGhostGate(legacyPool, signer, configuration.market === null);
    }
    const { borrowers, repayAmount, nextRateBps } = configuration;
    const keeper = createKeeper({ pool, rateEpoch, ghostGate, signer, fhevm, repayAmount, nextRateBps });
    instances.push({ market, pool: poolAddress, rateEpoch: epochAddress, borrowers, keeper });
  }
  return instances;
}

export async function scanMarkets(instances: Awaited<ReturnType<typeof configureMarkets>>, checkOnly: boolean) {
  const markets = [];
  let failed = false;
  for (const { market, pool, rateEpoch, borrowers, keeper } of instances) {
    try {
      const { liquidations, epoch } = await keeper.runOnce(borrowers, checkOnly);
      markets.push({ market, pool, rateEpoch, liquidations, epoch });
      if (epoch.error || liquidations.some(({ skipped, unhealthy, error }) =>
        error || (checkOnly && !skipped && unhealthy !== false))) failed = true;
    } catch (error) {
      markets.push({ market, pool, rateEpoch, liquidations: [], epoch: null, error: errorMessage(error) });
      failed = true;
    }
  }
  return { markets, failed };
}

function redact(message: string) {
  for (const key of [process.env.RPC_URL, process.env.PRIVATE_KEY]) {
    const secret = key?.trim();
    if (!secret) continue;
    message = message.replaceAll(secret, "[redacted]");
    const bare = secret.replace(/^0x/i, "");
    if (bare) message = message.replaceAll(bare.toLowerCase(), "[redacted]").replaceAll(bare.toUpperCase(), "[redacted]");
  }
  return message.replace(/https?:\/\/[^\s"')]+/gi, "[redacted URL]");
}

function format(value: unknown) {
  return JSON.stringify(value, (_key, field: unknown) =>
    typeof field === "bigint" ? field.toString() : typeof field === "string" ? redact(field) : field);
}

async function main() {
  const env = process.env;
  const configurations = readMarkets(env);
  const pollInterval = Number(integer(env, "POLL_INTERVAL_MS", "60000"));
  if (pollInterval < 1 || pollInterval > 2_147_483_647) throw new Error("POLL_INTERVAL_MS is out of range");
  const provider = new JsonRpcProvider(required(env, "RPC_URL"));
  try {
    const signer = new Wallet(required(env, "PRIVATE_KEY"), provider);
    const once = process.argv.includes("--once");
    const checkOnly = process.argv.includes("--check-only");
    const fhevm = await createFhevmAdapter(signer);
    const instances = await configureMarkets(configurations, signer, fhevm, checkOnly);
    do {
      const summary = await scanMarkets(instances, checkOnly);
      console.log(format(summary));
      if (once) {
        process.exitCode = summary.failed ? 1 : 0;
        return;
      }
      await setTimeout(pollInterval);
    } while (true);
  } finally {
    provider.destroy();
  }
}

if (require.main === module) {
  main().catch((error: unknown) => {
    console.error(format({ error: errorMessage(error) }));
    process.exitCode = 1;
  });
}

