# VeilLend dashboard

## Run locally

Use Node.js 22 or newer. Run installs only if dependencies are missing.

```powershell
Set-Location D:\Codex\veillend
npm ci
Set-Location frontend
npm ci
```

Start the local FHEVM node in one terminal.

```powershell
Set-Location D:\Codex\veillend
npx hardhat node
```

Wait until the node reports that JSON-RPC is listening on port 8545. Deploy and start the dashboard in a second terminal.

```powershell
Set-Location D:\Codex\veillend
npx hardhat run scripts/deploy.ts --network localhost
Set-Location frontend
npm run dev -- --hostname 127.0.0.1
```

Open http://127.0.0.1:3000. The deploy script writes `frontend/config/addresses.json`. Redeploy after restarting a fresh local node. The local feed starts at $3,000, epoch #0 and a 45 bps borrow rate per epoch.

## Local wallet and transaction flows

- Set the injected wallet to chain ID `31337`, RPC `http://127.0.0.1:8545`, currency ETH. The deployer is the first account listed by the node and receives the mock WETH and USDC.
- Use **Decrypt position** to authorize reading your position. **Check health** submits a transaction that makes the current health bit public.
- Amounts use normal token units and allow up to six decimal places. Wrapping checks the underlying ERC-20 allowance. Collateral deposits, liquidity deposits, and repayments request a one-hour pool operator approval when required.
- The pool can apply less than the requested amount. After confirmation, the dashboard refreshes the position so you can see the recorded balances.
- If an unwrap stops after its request is submitted, reconnect the same wallet and click **Resume unwrap** on the corresponding token. The browser saves the request transaction hash until finalization.

## FHE runtime

Local 31337 uses the Hardhat plugin's mock relayer and test data. The dashboard's loopback-only route calls the mock SDK already provided by the root install. The browser wallet signs the decryption permit. The local node validates permissions and produces the proofs accepted by its contracts. Mock values have no cryptographic confidentiality.

The browser SDK's standard Hardhat cleartext preset uses a different verifier deployment. With this repo's plugin v0.4.2, the preset's KMS verifier `0x901F8942346f7AB3a01F6D7613119Bca447Bb030` returned empty data for `getVersion()`; the node reports its own KMS verifier at `0xbE0E383937d564D7FF0BC3b46c51f0bF8d5C311A`. The local route reads the actual verifier addresses from the running node. When the configured deployment is Sepolia, the dashboard uses the browser FHE transport and the Sepolia preset.

## Verification commands

Run the contract checks from the root and the production build from the frontend directory.

```powershell
Set-Location D:\Codex\veillend
npx hardhat test
npx tsc --noEmit
Set-Location frontend
npm run lint
npm run build
```
