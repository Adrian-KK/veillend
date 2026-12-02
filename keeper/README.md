# Keeper

Run from the repository root with Node.js 22 or newer and the project's installed dependencies. Compile first with `npx hardhat compile` to generate the contract artifacts.

Set these environment variables in the shell that runs the keeper.

| Variable | Value |
| --- | --- |
| `RPC_URL` | Sepolia JSON-RPC endpoint (chain ID 11155111) |
| `PRIVATE_KEY` | Keeper wallet private key |
| `POOL_ADDRESS` | Deployed LendingPool address |
| `RATE_EPOCH_ADDRESS` | Deployed RateEpoch address used by the pool |
| `BORROWERS` | Comma-separated borrower addresses. Leave empty for epoch maintenance only. |
| `REPAY_AMOUNT` | Fixed amount in six-decimal cUSDC units. Defaults to `1000000000` (1,000 cUSDC). |
| `NEXT_RATE_BPS` | Rate to set at each epoch closure. Defaults to `45`. |
| `POLL_INTERVAL_MS` | Delay between passes. Defaults to `60000`. |

The wallet needs Sepolia ETH for gas, wrapped cUSDC for repayments, and an active cUSDC operator authorization for the pool. The wallet must also be the configured keeper on RateEpoch to close epochs.

Run one pass and exit:

```powershell
npx ts-node keeper/index.ts --once
```

`--check-only` is not read-only: it still broadcasts the `requestLiquidation` health-check transaction for each borrower, and only skips submitting the liquidation and closing epochs. Use it with an empty borrower list when no health-check transaction should be sent at all.

Poll continuously:

```powershell
npx ts-node keeper/index.ts
```

Each pass logs a JSON line with borrower outcomes and epoch status. JSON encodes bigint values as decimal strings. A borrower error includes `unhealthy: null` if the keeper never obtained a valid health bit. Epoch checks use the latest block timestamp. Each pass closes at most one overdue epoch, even if several are due.

The keeper decrypts only the public boolean health bit from each liquidation request. It never sees plaintext debt, collateral, or actual repayment. It skips healthy borrowers and uses the configured fixed repayment for unhealthy borrowers. A successful result's `repaid` field reports the **requested** amount. The pool limits repayment to the 50% close factor and the cUSDC transfer can yield less. The pool caps collateral seizure at available collateral separately.

The keeper cannot size repayments from encrypted debt. It uses the configured next rate because it has no plaintext utilization signal. A production keeper that sets rates based on utilization would need the pool to publish that metric.

The installed Node relayer SDK import and types were verified locally. Sepolia initialization, input proof generation, and public decryption still need a live end-to-end run. Keeper tests use the in-process FHEVM mock.
