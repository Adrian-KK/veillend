import {
  getAddress, isHash, parseEventLogs, parseUnits, zeroAddress,
  type Abi, type Address, type Hash, type Hex, type PublicClient, type TransactionReceipt,
  type WalletClient,
} from "viem";
import {
  addresses, collateralSymbol, collateralTokenAddress, confidentialTokenAbi, CONFIDENTIAL_DECIMALS,
  debtSymbol, debtTokenAddress, erc20Abi, lendingPoolAbi, m2LeveragePoolAbi, wethAbi,
  type Asset, type Market,
} from "./contracts";
import type { Fhevm } from "./fhevm";

const tokens: Record<Asset, { underlying: Address; wrapper: Address }> = {
  WETH: { underlying: addresses.weth, wrapper: addresses.cWETH },
  USDC: { underlying: addresses.usdc, wrapper: addresses.cUSDC },
};

type PoolMethod = "depositCollateral" | "withdrawCollateral" | "borrow" | "repay"
  | "depositLiquidity" | "withdrawLiquidity";

// `operator`, when set, is the ERC-7984 token the pool must be approved to pull
// before the action runs (collateral for deposits, debt for repay/liquidity).
export type Action =
  | { kind: "pool"; label: string; unit: string; method: PoolMethod; operator?: Address }
  | { kind: "wrap" | "unwrap"; label: string; unit: string; asset: Asset }
  | { kind: "wrapETH"; label: string; unit: string }
  | { kind: "leverage"; label: string; unit: string }
  | { kind: "deleverage"; label: string; unit: string };

export type ActionGroup = { title: string; actions: Action[] };
export type PositionField = { label: string; unit: string; method: "collateralOf" | "debtOf" | "liquidityOf" };

// The valid open-leverage multiples and deleverage targets are fixed on-chain.
export const LEVERAGE_TIERS = [1, 2, 3, 4] as const;
export const DELEVERAGE_TARGETS = [1, 2, 3] as const;

// Pool operations route through the selected market: the collateral asset is
// deposited/withdrawn, the debt asset is borrowed/repaid and supplied as
// liquidity. Wrap & unwrap are not tied to a market and stay constant. The
// leverage market appends its open/reduce forms to the collateral group.
export function marketActionGroups(market: Market): ActionGroup[] {
  const collateral = collateralSymbol(market);
  const debt = debtSymbol(market);
  const collateralDebt: Action[] = [
    { kind: "pool", label: "Deposit collateral", unit: collateral, method: "depositCollateral", operator: collateralTokenAddress(market) },
    { kind: "pool", label: "Withdraw collateral", unit: collateral, method: "withdrawCollateral" },
    { kind: "pool", label: "Borrow", unit: debt, method: "borrow" },
    { kind: "pool", label: "Repay", unit: debt, method: "repay", operator: debtTokenAddress(market) },
  ];
  if (market.leverage) {
    collateralDebt.push(
      { kind: "leverage", label: "Open leverage", unit: debt },
      { kind: "deleverage", label: "Reduce leverage", unit: collateral },
    );
  }
  return [
    { title: "Wrap & unwrap", actions: [
      { kind: "wrapETH", label: "Wrap ETH", unit: "ETH" },
      { kind: "wrap", label: "Wrap WETH", unit: "WETH", asset: "WETH" },
      { kind: "wrap", label: "Wrap USDC", unit: "USDC", asset: "USDC" },
      { kind: "unwrap", label: "Unwrap cWETH", unit: "cWETH", asset: "WETH" },
      { kind: "unwrap", label: "Unwrap cUSDC", unit: "cUSDC", asset: "USDC" },
    ] },
    { title: "Collateral & debt", actions: collateralDebt },
    { title: "Liquidity", actions: [
      { kind: "pool", label: "Deposit liquidity", unit: debt, method: "depositLiquidity", operator: debtTokenAddress(market) },
      { kind: "pool", label: "Withdraw liquidity", unit: debt, method: "withdrawLiquidity" },
    ] },
  ];
}

export function marketPositionFields(market: Market): PositionField[] {
  return [
    { label: "Collateral", unit: collateralSymbol(market), method: "collateralOf" },
    { label: "Debt", unit: debtSymbol(market), method: "debtOf" },
    { label: "Liquidity", unit: debtSymbol(market), method: "liquidityOf" },
  ];
}

// `value` (wei) is only supplied for payable calls — currently just the Wrap ETH
// deposit(); every other path omits it and behaves exactly as before.
export type Send = (
  label: string, address: Address, abi: Abi, functionName: string, args: readonly unknown[],
  onSubmitted?: (hash: Hash) => void, value?: bigint,
) => Promise<TransactionReceipt>;

type ActionContext = {
  account: Address;
  client: PublicClient;
  pool: Address;
  market: Market;
  getFhevm: () => Promise<Fhevm>;
  send: Send;
  step: (message: string) => void;
};

// M0/M1 route through the LendingPool ABI; the leverage market needs the
// M2LeveragePool ABI for its extra entry points. Shared read/write signatures
// are identical, so either ABI decodes the common calls.
export function poolAbi(market: Market): Abi {
  return market.leverage ? m2LeveragePoolAbi : lendingPoolAbi;
}

export function unwrapStorageKey(asset: Asset, account: Address) {
  return `veillend:unwrap:${addresses.chainId}:${tokens[asset].wrapper}:${account.toLowerCase()}`;
}

export async function executeAction(action: Action, input: string, context: ActionContext, resume = false) {
  const { account, client, pool, getFhevm, send, step } = context;
  const storageKey = action.kind === "unwrap" ? unwrapStorageKey(action.asset, account) : undefined;
  const savedHash = storageKey ? localStorage.getItem(storageKey) : null;
  const pendingHash = savedHash && isHash(savedHash) ? savedHash : undefined;
  if (resume && !pendingHash) throw new Error("No pending unwrap was found for this wallet.");
  if (pendingHash && !resume) throw new Error("Resume the pending unwrap before starting another.");

  // Wrap ETH calls the canonical WETH9 deposit() directly, forwarding the ETH as
  // msg.value. It's an 18-decimal native amount (not a 6-decimal confidential
  // one) and needs no approve, so it's handled before the shared parse below.
  if (action.kind === "wrapETH") {
    const value = parseEthAmount(input);
    await send("Wrap", addresses.weth, wethAbi, "deposit", [], undefined, value);
    return "Wrap confirmed.";
  }

  let amount = BigInt(0);
  if (!resume) amount = parseAmount(input);

  if (action.kind === "wrap") {
    const { underlying, wrapper } = tokens[action.asset];
    const rate = await client.readContract({
      address: wrapper, abi: confidentialTokenAbi, functionName: "rate",
    }) as bigint;
    const underlyingAmount = amount * rate;
    const allowance = await client.readContract({
      address: underlying, abi: erc20Abi, functionName: "allowance", args: [account, wrapper],
    }) as bigint;
    if (allowance < underlyingAmount) {
      await send("Approve underlying", underlying, erc20Abi, "approve", [wrapper, underlyingAmount]);
    }
    await send("Wrap", wrapper, confidentialTokenAbi, "wrap", [account, underlyingAmount]);
    return "Wrap confirmed.";
  }

  const fhe = await getFhevm();
  if (action.kind === "pool") {
    step("Encrypting amount…");
    const { handle, inputProof } = await fhe.createEncryptedInput(pool, account).encrypt(amount);
    if (action.operator) {
      const token = action.operator;
      const approved = await client.readContract({
        address: token, abi: confidentialTokenAbi, functionName: "isOperator", args: [account, pool],
      });
      if (!approved) {
        const { timestamp } = await client.getBlock();
        await send("Approve pool for 1 hour", token, confidentialTokenAbi, "setOperator", [pool, Number(timestamp) + 3600]);
      }
    }
    await send(action.label, pool, poolAbi(context.market), action.method, [account, handle, inputProof]);
    return "Transaction confirmed. See your position for the applied amounts.";
  }

  // Leverage and deleverage have their own entry points; only unwrap remains here.
  if (action.kind !== "unwrap") throw new Error("This action is not handled by executeAction.");
  const { wrapper } = tokens[action.asset];
  let receipt: TransactionReceipt;
  if (pendingHash) {
    step("Recovering unwrap request…");
    receipt = await client.waitForTransactionReceipt({ hash: pendingHash, timeout: 120_000 });
  } else {
    step("Encrypting amount…");
    const { handle, inputProof } = await fhe.createEncryptedInput(wrapper, account).encrypt(amount);
    receipt = await send("Request unwrap", wrapper, confidentialTokenAbi, "unwrap", [
      account, account, handle, inputProof,
    ], (hash) => localStorage.setItem(storageKey!, hash));
  }

  if (receipt.status === "reverted") {
    localStorage.removeItem(storageKey!);
    throw new Error("The unwrap request reverted. You can submit a new request.");
  }
  const [event] = parseEventLogs({
    abi: confidentialTokenAbi, eventName: "UnwrapRequested",
    logs: receipt.logs.filter((log) => getAddress(log.address) === getAddress(wrapper)),
  });
  if (!event) {
    localStorage.removeItem(storageKey!);
    throw new Error("The transaction did not emit an unwrap request.");
  }
  const { unwrapRequestId, amount: encryptedAmount, receiver } = event.args as {
    unwrapRequestId: Hex; amount: Hex; receiver: Address;
  };
  if (getAddress(receiver) !== getAddress(account)) throw new Error("Unexpected unwrap receiver.");
  const requester = await client.readContract({
    address: wrapper, abi: confidentialTokenAbi, functionName: "unwrapRequester", args: [unwrapRequestId],
  });
  if (requester === zeroAddress) {
    localStorage.removeItem(storageKey!);
    return "This unwrap has already been finalized.";
  }

  step("Publicly decrypting unwrap amount…");
  const { clearValues, decryptionProof } = await fhe.publicDecrypt([encryptedAmount]);
  const value = clearValues[encryptedAmount];
  if (typeof value !== "bigint") throw new Error("The relayer did not return a valid unwrap amount.");
  await send("Finalize unwrap", wrapper, confidentialTokenAbi, "finalizeUnwrap", [
    unwrapRequestId, value, decryptionProof,
  ]);
  localStorage.removeItem(storageKey!);
  return `Unwrap confirmed. ${formatAmount(value)} ${action.asset} released.`;
}

export function formatAmount(value: bigint) {
  const scale = BigInt(10) ** BigInt(CONFIDENTIAL_DECIMALS);
  const fraction = (value % scale).toString().padStart(CONFIDENTIAL_DECIMALS, "0").replace(/0+$/, "");
  return `${(value / scale).toLocaleString("en-US")}${fraction ? `.${fraction}` : ""}`;
}

// A positive 6-decimal amount, validated and converted to base units (both
// confidential assets normalise to 6 decimals, so this covers every form input).
export function parseAmount(input: string): bigint {
  if (!/^(?:\d+(?:\.\d{0,6})?|\.\d{1,6})$/.test(input.trim())) {
    throw new Error("Enter a positive amount with up to 6 decimal places.");
  }
  const amount = parseUnits(input.trim(), CONFIDENTIAL_DECIMALS);
  if (amount <= 0 || amount > BigInt("18446744073709551615")) {
    throw new Error("Amount is outside the supported range.");
  }
  return amount;
}

// Wrap ETH takes a native-ETH amount in the same visual format as the other
// forms (positive, up to 6 decimal places) but scales it to wei (18 decimals)
// for the payable deposit(). The upper bound is a fat-finger rail for the demo.
export function parseEthAmount(input: string): bigint {
  if (!/^(?:\d+(?:\.\d{0,6})?|\.\d{1,6})$/.test(input.trim())) {
    throw new Error("Enter a positive amount with up to 6 decimal places.");
  }
  const amount = parseUnits(input.trim(), 18);
  if (amount <= 0 || amount > parseUnits("1000000", 18)) {
    throw new Error("Amount is outside the supported range.");
  }
  return amount;
}

// Leverage and deleverage both take the latest position nonce and a valid
// deadline, read live from the chain rather than hard-coded, and decrypt the
// receipt amounts so a successful tx that settled to zero is reported honestly.
const LEVERAGE_DEADLINE_WINDOW = BigInt(3600); // seconds
const ZERO_HANDLE = `0x${"0".repeat(64)}` as Hex;

type LeverageContext = {
  account: Address;
  client: PublicClient;
  pool: Address;
  shareIndex: bigint;
  getFhevm: () => Promise<Fhevm>;
  send: Send;
  step: (message: string) => void;
  signer: WalletClient;
};

export type LeverageResult = { message: string; executed: boolean };

async function nonceAndDeadline(client: PublicClient, pool: Address, account: Address) {
  const [nonce, block] = await Promise.all([
    client.readContract({ address: pool, abi: m2LeveragePoolAbi, functionName: "positionNonce", args: [account] }),
    client.getBlock(),
  ]);
  return { nonce: nonce as bigint, deadline: BigInt(block.timestamp) + LEVERAGE_DEADLINE_WINDOW };
}

// cvcUSDC share amount -> redeemable cUSDC using the public share index I,
// where 100 shares redeem for I cUSDC base units: value = floor(shares * I / 100).
function shareValue(shares: bigint, shareIndex: bigint) {
  return (shares * shareIndex) / BigInt(100);
}

function requireAmount(value: unknown): bigint {
  if (typeof value !== "bigint") throw new Error("The relayer did not return a decrypted amount.");
  return value;
}

export async function executeLeverage(tier: number, input: string, ctx: LeverageContext): Promise<LeverageResult> {
  const { account, client, pool, shareIndex, getFhevm, send, step, signer } = ctx;
  const fhe = await getFhevm();
  let handle: Hex = ZERO_HANDLE;
  let inputProof: Hex = "0x";
  if (tier === 1) {
    // 1× is a plain borrow: it needs a non-zero encrypted input and proof.
    step("Encrypting amount…");
    const encrypted = await fhe.createEncryptedInput(pool, account).encrypt(parseAmount(input));
    handle = encrypted.handle as Hex;
    inputProof = encrypted.inputProof as Hex;
  }
  const { nonce, deadline } = await nonceAndDeadline(client, pool, account);
  const receipt = await send(
    `Open ${tier}× leverage`, pool, m2LeveragePoolAbi, "leveragedBorrow",
    [tier, handle, inputProof, nonce, deadline],
  );
  const [event] = parseEventLogs({
    abi: m2LeveragePoolAbi, eventName: "LeverageBorrowed",
    logs: receipt.logs.filter((log) => getAddress(log.address) === getAddress(pool)),
  });
  if (!event) throw new Error("The transaction did not emit a leverage result.");
  const { borrowed, addedCollateral } = event.args as { borrowed: Hex; addedCollateral: Hex };
  step("Decrypting leverage receipt…");
  const values = await fhe.userDecrypt([borrowed, addedCollateral], pool, signer);
  const borrowedAmount = requireAmount(values[borrowed]);
  const addedAmount = requireAmount(values[addedCollateral]);
  if (borrowedAmount === BigInt(0) && addedAmount === BigInt(0)) {
    return {
      executed: false,
      message: "This leverage settled to zero (no fill). Check your position and the pool's available cUSDC liquidity, then try again.",
    };
  }
  const added =
    addedAmount === BigInt(0)
      ? null
      : `${formatAmount(addedAmount)} cvcUSDC (≈ ${formatAmount(shareValue(addedAmount, shareIndex))} cUSDC)`;
  return {
    executed: true,
    message:
      added === null
        ? `Leverage opened. Borrowed ${formatAmount(borrowedAmount)} cUSDC.`
        : `Leverage opened. Borrowed ${formatAmount(borrowedAmount)} cUSDC, added ${added} collateral.`,
  };
}

export async function executeDeleverage(target: number, ctx: LeverageContext): Promise<LeverageResult> {
  const { account, client, pool, shareIndex, getFhevm, send, step, signer } = ctx;
  const fhe = await getFhevm();
  const { nonce, deadline } = await nonceAndDeadline(client, pool, account);
  const receipt = await send(`Reduce to ${target}×`, pool, m2LeveragePoolAbi, "deleverage", [target, nonce, deadline]);
  const [event] = parseEventLogs({
    abi: m2LeveragePoolAbi, eventName: "Deleveraged",
    logs: receipt.logs.filter((log) => getAddress(log.address) === getAddress(pool)),
  });
  if (!event) throw new Error("The transaction did not emit a deleverage result.");
  const { burned, repaid, surplus } = event.args as { burned: Hex; repaid: Hex; surplus: Hex };
  step("Decrypting deleverage receipt…");
  const values = await fhe.userDecrypt([burned, repaid, surplus], pool, signer);
  const burnedAmount = requireAmount(values[burned]);
  const repaidAmount = requireAmount(values[repaid]);
  const surplusAmount = requireAmount(values[surplus]);
  if (burnedAmount === BigInt(0)) {
    return {
      executed: false,
      message: "This deleverage settled to zero (no fill). The position may already be at or below the target. Check your position, then try again.",
    };
  }
  const redeemed = `${formatAmount(burnedAmount)} cvcUSDC (≈ ${formatAmount(shareValue(burnedAmount, shareIndex))} cUSDC)`;
  return {
    executed: true,
    message: `Reduced to ${target}×. Redeemed ${redeemed}, repaid ${formatAmount(repaidAmount)} cUSDC, returned ${formatAmount(surplusAmount)} cUSDC to your wallet.`,
  };
}
