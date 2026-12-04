"use client";

import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { useRef, useState, type FormEvent } from "react";
import {
  BaseError, ContractFunctionRevertedError, formatUnits, getAddress, isHash, parseEventLogs,
  type Address, type Hash, type Hex, type PublicClient,
} from "viem";
import {
  WagmiProvider, useAccount, useConnect, useDisconnect, usePublicClient, useSwitchChain, useWalletClient,
} from "wagmi";
import {
  DELEVERAGE_TARGETS, executeAction, executeDeleverage, executeLeverage, formatAmount,
  LEVERAGE_TIERS, marketActionGroups, marketPositionFields, poolAbi, unwrapStorageKey,
  type Action, type Send,
} from "@/lib/actions";
import {
  addresses, collateralSymbol, debtSymbol, isDeployed, markets, MARKET_IDS,
  type Market, type MarketId,
} from "@/lib/contracts";
import { initializeFhevm, type Fhevm } from "@/lib/fhevm";
import { readMarket } from "@/lib/market";
import { SUPPORTED_CHAINS, wagmiConfig } from "@/lib/wagmi";
import styles from "./page.module.css";

type Status = { message: string; tone?: "success" | "error"; hashes: { label: string; hash: Hash }[] };
const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const deploymentChain = addresses.chainId === 31337 || addresses.chainId === 11155111
  ? addresses.chainId : undefined;

function errorMessage(error: unknown): string {
  if (error instanceof BaseError) return error.shortMessage;
  if (error instanceof Error) {
    return error.cause instanceof Error ? `${error.message} ${errorMessage(error.cause)}` : error.message;
  }
  return String(error);
}

function StatusLine({ status }: { status?: Status }) {
  return (
    <div className={styles.status} role="status">
      <span data-tone={status?.tone}>{status?.message}</span>
      {status?.hashes.map(({ label, hash }) => (
        <span key={hash} className={styles.hash}>{label} <code>{hash}</code></span>
      ))}
    </div>
  );
}

function ActionForm({ action, account, disabled, status, run }: {
  action: Action;
  account?: Address;
  disabled: boolean;
  status?: Status;
  run: (action: Action, input: string, resume?: boolean) => void;
}) {
  const [input, setInput] = useState("");
  const storageKey = action.kind === "unwrap" && account ? unwrapStorageKey(action.asset, account) : null;
  const pending = useQuery({
    queryKey: ["pending-unwrap", storageKey, disabled, status?.message, status?.hashes.length],
    queryFn: () => storageKey ? localStorage.getItem(storageKey) : null,
    enabled: Boolean(storageKey),
    retry: false,
  });
  const canResume = pending.data && isHash(pending.data);
  const id = action.label.toLowerCase().replaceAll(" ", "-");

  function submit(event: FormEvent) {
    event.preventDefault();
    run(action, input, Boolean(canResume));
  }

  return (
    <form className={styles.action} onSubmit={submit}>
      <label htmlFor={id}>{action.label}</label>
      <div className={styles.actionControls}>
        {canResume ? (
          <button disabled={disabled} type="submit">Resume {action.label.toLowerCase()}</button>
        ) : (
          <>
            <div className={styles.amount}>
              <input id={id} type="text" inputMode="decimal" autoComplete="off" placeholder="0.00"
                value={input} onChange={(event) => setInput(event.target.value)} disabled={disabled} />
              <span>{action.unit}</span>
            </div>
            <button disabled={disabled} type="submit">{action.label}</button>
          </>
        )}
      </div>
      <StatusLine status={status} />
    </form>
  );
}

// M2-only: open a leverage position. The multiple is a fixed selector (1–4),
// never a free-form number; 1× is a plain borrow and takes an encrypted amount.
function OpenLeverageForm({ disabled, status, run }: {
  disabled: boolean;
  status?: Status;
  run: (tier: number, input: string) => void;
}) {
  const [tier, setTier] = useState<number>(2);
  const [input, setInput] = useState("");

  function submit(event: FormEvent) {
    event.preventDefault();
    run(tier, input);
  }

  return (
    <form className={styles.action} onSubmit={submit}>
      <label htmlFor="open-leverage">Open leverage</label>
      <div className={styles.actionControls}>
        <select id="open-leverage" className={styles.select} value={tier} disabled={disabled}
          onChange={(event) => setTier(Number(event.target.value))}>
          {LEVERAGE_TIERS.map((value) => (
            <option key={value} value={value}>{value}×{value === 1 ? " · plain borrow" : ""}</option>
          ))}
        </select>
        {tier === 1 && (
          <div className={styles.amount}>
            <input type="text" inputMode="decimal" autoComplete="off" placeholder="0.00"
              value={input} onChange={(event) => setInput(event.target.value)} disabled={disabled} />
            <span>cUSDC</span>
          </div>
        )}
        <button disabled={disabled} type="submit">Open</button>
      </div>
      <StatusLine status={status} />
    </form>
  );
}

// M2-only: reduce to a lower multiple. Targets are limited to tiers below the
// last opened multiple (1× flattens to a plain position); with none tracked yet
// every valid target is offered.
function ReduceLeverageForm({ disabled, status, openedLeverage, run }: {
  disabled: boolean;
  status?: Status;
  openedLeverage?: number;
  run: (target: number) => void;
}) {
  const options = DELEVERAGE_TARGETS.filter((value) => openedLeverage === undefined || value < openedLeverage);
  const targets = options.length ? options : [1];
  const [target, setTarget] = useState<number>(1);
  const selected = targets.includes(target) ? target : targets[0];

  function submit(event: FormEvent) {
    event.preventDefault();
    run(selected);
  }

  return (
    <form className={styles.action} onSubmit={submit}>
      <label htmlFor="reduce-leverage">Reduce leverage</label>
      <div className={styles.actionControls}>
        <select id="reduce-leverage" className={styles.select} value={selected} disabled={disabled}
          onChange={(event) => setTarget(Number(event.target.value))}>
          {targets.map((value) => (
            <option key={value} value={value}>{value}×{value === 1 ? " · flatten to plain" : ""}</option>
          ))}
        </select>
        <button disabled={disabled} type="submit">Reduce</button>
      </div>
      <StatusLine status={status} />
    </form>
  );
}

function Dashboard() {
  const { address, chainId, connector, isConnected } = useAccount();
  const { connect, connectors, error: connectError, isPending: connecting } = useConnect();
  const { disconnect } = useDisconnect();
  const { switchChain, error: switchError, isPending: switching } = useSwitchChain();
  const marketClient = usePublicClient({ chainId: deploymentChain });
  const wrongNetwork = isConnected && chainId !== addresses.chainId;

  const [marketId, setMarketId] = useState<MarketId>("M0");
  const activeMarket = markets[marketId];

  const market = useQuery({
    queryKey: ["market", addresses.chainId, activeMarket.pool],
    queryFn: () => readMarket(marketClient!, activeMarket),
    enabled: isDeployed && Boolean(deploymentChain && marketClient),
    refetchInterval: 15_000,
    retry: false,
  });

  return (
    <>
      <header className={styles.header}>
        <div className={styles.headerInner}>
          <span className={styles.brand}><span className={styles.mark} aria-hidden="true" />VeilLend</span>
          <div className={styles.walletControls}>
            <span className={styles.network}><span aria-hidden="true" />{SUPPORTED_CHAINS[addresses.chainId] ?? "Unsupported network"}</span>
            {wrongNetwork ? (
              <button className={styles.primary} disabled={switching || !deploymentChain}
                onClick={() => deploymentChain && switchChain({ chainId: deploymentChain })}>
                {switching ? "Switching…" : "Switch network"}
              </button>
            ) : isConnected && address ? (
              <button onClick={() => disconnect()} title="Disconnect wallet" aria-label="Disconnect wallet">
                <code>{address.slice(0, 6)}…{address.slice(-4)}</code>
              </button>
            ) : (
              <button className={styles.primary} disabled={connecting || !connectors[0]}
                onClick={() => connectors[0] && connect({ connector: connectors[0] })}>
                {connecting ? "Connecting…" : "Connect wallet"}
              </button>
            )}
          </div>
        </div>
      </header>
      <main className={styles.main}>
        {(connectError || switchError) && <p className={styles.notice} role="alert">{errorMessage(connectError || switchError)}</p>}
        <div className={styles.overview}>
          <section className={styles.market} aria-labelledby="market-title">
            <div className={styles.marketHeading}>
              <div>
                <p className={styles.eyebrow}>Market {activeMarket.name}</p>
                <h1 id="market-title">
                  {collateralSymbol(activeMarket)} <span aria-label="to">→</span> {debtSymbol(activeMarket)}
                  {activeMarket.leverage && <span className={styles.leverageTag}> · Leverage</span>}
                </h1>
              </div>
              <div className={styles.vault} aria-hidden="true"><i /><i /><i /></div>
            </div>
            <div className={styles.switcher} role="group" aria-label="Select market">
              {MARKET_IDS.map((id) => {
                const option = markets[id];
                return (
                  <button key={id} type="button" data-active={id === marketId}
                    aria-pressed={id === marketId} onClick={() => setMarketId(id)}>
                    <strong>{option.name}</strong>
                    <span>{collateralSymbol(option)} → {debtSymbol(option)}</span>
                  </button>
                );
              })}
            </div>
            <dl className={styles.metrics}>
              {activeMarket.vault ? (
                <div><dt>Share index</dt><dd>{market.data?.shareIndex !== undefined ? `${market.data.shareIndex}` : "—"}</dd></div>
              ) : (
                <div><dt>ETH price</dt><dd>{market.data ? usd.format(Number(formatUnits(market.data.ethPrice, market.data.priceDecimals))) : "—"}</dd></div>
              )}
              <div><dt>LLTV</dt><dd>{market.data ? `${market.data.lltv}%` : "—"}</dd></div>
              <div><dt>Current epoch</dt><dd>{market.data ? `#${market.data.epoch}` : "—"}</dd></div>
              <div><dt>Borrow rate / epoch</dt><dd>{market.data ? `${formatUnits(market.data.borrowRate, 2)}%` : "—"}</dd></div>
            </dl>
            <div className={styles.marketFooter}>
              <span>Pool totals <strong>Encrypted</strong></span>
              {market.data && activeMarket.vault && market.data.shareIndex !== undefined && (
                <span>
                  cvcUSDC redeems at <strong>{(Number(market.data.shareIndex) / 100).toFixed(2)}</strong> cUSDC
                  {" · "}ETH quote {usd.format(Number(formatUnits(market.data.ethPrice, market.data.priceDecimals)))} (display only)
                </span>
              )}
              {market.data && <span>{addresses.chainId === 31337 ? "Local price feed · Mock FHE" : "On-chain price feed"}</span>}
              {!isDeployed && <span>Deploy the contracts to load market data.</span>}
              {market.isPending && isDeployed && deploymentChain && <span>Reading market…</span>}
              {market.isError && <span data-tone="error">Market read failed. Check the RPC and deployment.</span>}
            </div>
          </section>
          <WalletWorkspace
            key={`${connector?.uid ?? ""}:${address ?? ""}:${chainId ?? ""}:${marketId}`}
            market={activeMarket}
            account={isConnected && !wrongNetwork ? address : undefined}
            wrongNetwork={wrongNetwork}
            publicClient={marketClient}
            shareIndex={market.data?.shareIndex}
          />
        </div>
      </main>
    </>
  );
}

function WalletWorkspace({ market, account, wrongNetwork, publicClient, shareIndex }: {
  market: Market;
  account?: Address;
  wrongNetwork: boolean;
  publicClient?: PublicClient;
  shareIndex?: bigint;
}) {
  const groups = marketActionGroups(market);
  const positionFields = marketPositionFields(market);
  const abi = poolAbi(market);
  const { data: signer } = useWalletClient({ chainId: deploymentChain, query: { enabled: Boolean(account && deploymentChain) } });
  const sdk = useRef<{ signer: typeof signer; promise: Promise<Fhevm> } | null>(null);
  const [statuses, setStatuses] = useState<Record<string, Status>>({});
  const [active, setActive] = useState<string>();
  const lock = useRef(false);
  const [position, setPosition] = useState<bigint[]>();
  const [positionMessage, setPositionMessage] = useState("");
  const [health, setHealth] = useState<"Healthy" | "Unhealthy">();
  const [openedLeverage, setOpenedLeverage] = useState<number>();
  const ready = Boolean(isDeployed && publicClient && account &&
    signer?.account.address.toLowerCase() === account.toLowerCase());

  function getFhevm() {
    if (!signer || !publicClient || !ready) throw new Error("Connect your wallet on the deployment network.");
    if (sdk.current?.signer === signer) return sdk.current.promise;
    const promise = initializeFhevm(publicClient, signer).catch((error: unknown) => {
      if (sdk.current?.promise === promise) sdk.current = null;
      throw error;
    });
    sdk.current = { signer, promise };
    return promise;
  }

  async function refreshPosition() {
    if (!publicClient || !account || !signer) throw new Error("Connect your wallet to decrypt your position.");
    setPositionMessage("Decrypting position…");
    try {
      const blockNumber = await publicClient.getBlockNumber();
      const handles = await Promise.all(positionFields.map(async ({ method }) => (
        await publicClient.readContract({
          abi, address: market.pool, functionName: method, args: [account], blockNumber,
        }) as Hex
      )));
      const values = await (await getFhevm()).userDecrypt(handles, market.pool, signer);
      setPosition(handles.map((handle) => {
        const value = values[handle];
        if (typeof value !== "bigint") throw new Error("The relayer did not return all position balances.");
        return value;
      }));
      setPositionMessage("");
    } catch (error) {
      setPosition(undefined);
      setPositionMessage(errorMessage(error));
    }
  }

  async function withWallet(label: string, work: (send: Send, step: (message: string) => void) => Promise<string>) {
    if (lock.current) return;
    if (!ready || !signer || !publicClient || !account) {
      setStatuses((current) => ({ ...current, [label]: { message: "Connect your wallet on the deployment network.", tone: "error", hashes: [] } }));
      return;
    }
    lock.current = true;
    setActive(label);
    const hashes: Status["hashes"] = [];
    const report = (message: string, tone?: Status["tone"]) => {
      setStatuses((current) => ({ ...current, [label]: { message, tone, hashes: [...hashes] } }));
    };
    const send: Send = async (step, address, abi, functionName, args, onSubmitted, value) => {
      if (await signer.getChainId() !== addresses.chainId || !(await signer.getAddresses())
        .some((candidate) => getAddress(candidate) === getAddress(account))) {
        throw new Error("The connected wallet or network changed.");
      }
      report(`${step} · Confirm in wallet`);
      const hash = await signer.writeContract({ address, abi, functionName, args, account, chain: signer.chain, value });
      hashes.push({ label: step, hash });
      report(`${step} · Waiting for confirmation…`);
      onSubmitted?.(hash);
      const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 120_000 });
      if (receipt.transactionHash !== hash) {
        hashes.push({ label: `${step} (replacement)`, hash: receipt.transactionHash });
        onSubmitted?.(receipt.transactionHash);
      }
      if (receipt.status !== "success") throw new Error(`${step} reverted.`);
      return receipt;
    };
    try {
      report("Preparing…");
      report(await work(send, report), "success");
      await refreshPosition();
    } catch (error) {
      report(errorMessage(error), "error");
    } finally {
      lock.current = false;
      setActive(undefined);
    }
  }

  function run(action: Action, input: string, resume?: boolean) {
    void withWallet(action.label, async (send, step) => {
      const message = await executeAction(action, input, {
        account: account!, client: publicClient!, pool: market.pool, market, getFhevm, send, step,
      }, resume);
      if (action.kind === "pool") setHealth(undefined);
      return message;
    });
  }

  function runLeverage(tier: number, input: string) {
    void withWallet("Open leverage", async (send, step) => {
      if (shareIndex === undefined) throw new Error("Market data is still loading. Try again in a moment.");
      const result = await executeLeverage(tier, input, {
        account: account!, client: publicClient!, pool: market.pool, shareIndex, getFhevm, send, step, signer: signer!,
      });
      if (result.executed) setOpenedLeverage(tier);
      setHealth(undefined);
      return result.message;
    });
  }

  function runDeleverage(target: number) {
    void withWallet("Reduce leverage", async (send, step) => {
      if (shareIndex === undefined) throw new Error("Market data is still loading. Try again in a moment.");
      const result = await executeDeleverage(target, {
        account: account!, client: publicClient!, pool: market.pool, shareIndex, getFhevm, send, step, signer: signer!,
      });
      if (result.executed) setOpenedLeverage(target);
      setHealth(undefined);
      return result.message;
    });
  }

  function checkHealth() {
    void withWallet("Health", async (send, step) => {
      const fhe = await getFhevm();
      const request = {
        address: market.pool, abi, functionName: "requestLiquidation", args: [account], account,
      } as const;
      let receipt: Awaited<ReturnType<Send>>;
      try {
        await publicClient!.simulateContract(request);
        receipt = await send("Request health bit", request.address, request.abi, request.functionName, request.args);
      } catch (error) {
        if (error instanceof BaseError && error.walk((cause) =>
          cause instanceof ContractFunctionRevertedError && cause.data?.errorName === "InvalidLiquidationRequest",
        )) return "position unchanged since the last check";
        throw error;
      }
      setHealth(undefined);
      const [event] = parseEventLogs({
        abi, eventName: "LiquidationRequested",
        logs: receipt.logs.filter((log) => getAddress(log.address) === getAddress(market.pool)),
      });
      if (!event) throw new Error("The transaction did not emit a health request.");
      const { requestId } = event.args as { requestId: Hex };
      step("Publicly decrypting health bit…");
      const { clearValues } = await fhe.publicDecrypt([requestId]);
      const unhealthy = clearValues[requestId];
      if (typeof unhealthy !== "boolean") throw new Error("The relayer did not return a valid health bit.");
      setHealth(unhealthy ? "Unhealthy" : "Healthy");
      return "Health check confirmed.";
    });
  }

  const disabled = !ready || Boolean(active);

  return (
    <>
      <section className={styles.position} aria-labelledby="position-title">
        <div className={styles.positionHeading}>
          <h2 id="position-title">My position</h2>
          {health && <span className={styles.health} data-unhealthy={health === "Unhealthy"} title="Result of the last health check">{health}</span>}
        </div>
        <dl className={styles.positionBalances}>
          {positionFields.map(({ label, unit, method }, index) => {
            const value = position ? position[index] : undefined;
            const redeemable = market.leverage && method === "collateralOf" && value !== undefined && shareIndex !== undefined
              ? ` · ≈ ${formatAmount((value * shareIndex) / BigInt(100))} cUSDC` : "";
            return (
              <div key={label}><dt>{label}</dt>
                <dd>{value !== undefined ? formatAmount(value) : "Encrypted"} <small>{unit}{redeemable}</small></dd></div>
            );
          })}
        </dl>
        <div className={styles.positionButtons}>
          <button disabled={disabled} onClick={() => {
            if (lock.current) return;
            lock.current = true;
            setActive("Decrypt");
            void refreshPosition().finally(() => {
              lock.current = false;
              setActive(undefined);
            });
          }}>Decrypt position</button>
          <button disabled={disabled} onClick={checkHealth}>Check health</button>
        </div>
        <p className={styles.positionMessage} role="status">{positionMessage || (
          wrongNetwork ? "Switch your wallet to the deployment network." :
          !account ? "Connect your wallet to decrypt balances or check health." :
          !isDeployed ? "Deploy the market to use your position." : ""
        )}</p>
        <StatusLine status={statuses.Health} />
      </section>
      <section className={styles.actionsSection} aria-labelledby="actions-title">
        <h2 id="actions-title">Actions</h2>
        <div className={styles.groups}>
          {groups.map(({ title, actions }) => (
            <section key={title} className={styles.group} aria-label={title}>
              <h3>{title}</h3>
              {actions.map((action) =>
                action.kind === "leverage" ? (
                  <OpenLeverageForm key={action.label} disabled={disabled}
                    status={statuses["Open leverage"]} run={runLeverage} />
                ) : action.kind === "deleverage" ? (
                  <ReduceLeverageForm key={action.label} disabled={disabled} openedLeverage={openedLeverage}
                    status={statuses["Reduce leverage"]} run={runDeleverage} />
                ) : (
                  <ActionForm key={action.label} action={action} account={account} disabled={disabled}
                    status={statuses[action.label]} run={run} />
                ),
              )}
            </section>
          ))}
        </div>
      </section>
    </>
  );
}

export default function Page() {
  const [queryClient] = useState(() => new QueryClient());
  return (
    <WagmiProvider config={wagmiConfig}>
      <QueryClientProvider client={queryClient}>
        <Dashboard />
      </QueryClientProvider>
    </WagmiProvider>
  );
}
