# VeilLend

VeilLend is a confidential lending market on Sepolia. Supply cWETH as collateral, borrow cUSDC, and repay to withdraw collateral. Position amounts are stored as ciphertext, and users can decrypt their own positions with their wallets.

[Open the Sepolia demo](https://veillend.azurewebsites.net) · [Follow the guided tour](docs/tour.md)

## Architecture

- `ConfidentialToken` wraps WETH and USDC as cWETH and cUSDC. Inside the market, transfers, collateral, debt, and liquidity balances use encrypted amounts.
- `LendingPool` uses the public ETH/USD price and an 80% lending limit. Encrypted comparisons and selects clamp borrows to the requested amount, borrowing headroom, and available liquidity.
- Liquidation starts with a request to reveal one health bit. Finalization verifies the public decryption proof and computes repayment and collateral seizure on ciphertext.
- `OracleAdapter` checks that the ETH/USD price is positive and fresh. `RateEpoch` records the rates published by the keeper in five-minute epochs, and `LendingPool` accrues interest at the current rate when a position is updated.

The Sepolia oracle allows prices up to 24 hours old to tolerate delayed testnet updates. This window is for testnet use only. A production market needs a tighter window based on the feed heartbeat and market risk.

## Sepolia contracts

| Contract | Address |
| --- | --- |
| cWETH | `0x9e72244B0D7976740C616D46c17B86E4C3E48E6c` |
| cUSDC | `0xce793198Cc9Cb46D60EFd2c899Ff6c1aaD270103` |
| OracleAdapter | `0x50344D5f5530E38403858f71E33dd64C7356a629` |
| RateEpoch | `0x7EF866826c414b7eFf4C132D2AbB508E95cD0dF1` |
| LendingPool | `0x1A4B683c7bE8138fD12fFEbBB32B9e8b9b5A7a34` |

The replacement LendingPool deployment confirmed in Sepolia block 12257652 with status 1. It reuses the same tokens, oracle, and rate contract. [Deployment transaction](https://sepolia.etherscan.io/tx/0xde9ef4b8682ff2a284c193911cd3500f2034f659fa5c946820e0e18c6d29fdd6)

The Sepolia migration from `0x11f5982a76968D4541C0b5Bb6A7d4a49AB0C7BA2` to `0x1A4B683c7bE8138fD12fFEbBB32B9e8b9b5A7a34` is complete. Repayment requested the entire 20 cUSDC wallet balance. The old pool accrued interest in the transaction, pulled exactly 2.527400 cUSDC, and cleared the debt. The second withdrawal cleared the remaining 2 cUSDC liquidity record.

| Balance or record | Before, block 12257801 | After, block 12257845 |
| --- | ---: | ---: |
| Old pool recorded liquidity | 20.000000 cUSDC | 0 cUSDC |
| Old pool recorded collateral | 0.005000 cWETH | 0 cWETH |
| Old pool stored debt | 2.000000 cUSDC | 0 cUSDC |
| Old pool cUSDC custody, reconciled from wrapper reserves | 18.000000 cUSDC | 0.527400 cUSDC |
| New pool recorded liquidity | 0 cUSDC | 19.472600 cUSDC |
| New pool recorded collateral | 0 cWETH | 0.005000 cWETH |
| New pool stored debt | 0 cUSDC | 2.000000 cUSDC |
| Deployer cUSDC balance | 2.000000 cUSDC | 2.000000 cUSDC |
| Deployer cWETH balance | 0 cWETH | 0 cWETH |

The old pool retains 0.527400 cUSDC of interest, or 527,400 base units. This surplus sits outside its liquidity records and the pool has no lender-yield distribution.

All ten migration and operator transactions confirmed with status 1.

| Transaction | Block | Hash |
| --- | ---: | --- |
| Withdraw old pool custody | 12257805 | `0xeb0a4f65189bbf120606d2c6393839d3e4b7061d367b05ecfe60bfa4d98e1568` |
| Approve old pool to pull cUSDC | 12257815 | `0x4b013a13f58f78eb721132cf69b01d11ec034cc7a4ad19fade2604df52c605ea` |
| Repay old pool debt | 12257819 | `0x869a9bb0c0a6251df16a7ec4236f908932b0b6f2609319fa129ebbded7c1ce04` |
| Withdraw remaining old liquidity | 12257823 | `0x87aea54ce77fc5f89572996f1aab66398d1809d6717a1a244d04bc9c43537ed5` |
| Withdraw old collateral | 12257827 | `0x14d098e5b8864b9a72b42a4782b761b700adc756a30318b1c6e72103b4d64837` |
| Approve new pool to pull cUSDC | 12257830 | `0xa6b35b286e3c68ea23c4dbcaee17c2817c8c7c66f3d1c33da543ee6c2cc4f326` |
| Deposit new liquidity | 12257834 | `0x443f13ffeb9a01f8772397d8f396970c06e3587c6e4385474eb8d0d621ebbc64` |
| Approve new pool to pull cWETH | 12257836 | `0x204caa29319784d8807efb67d1912eb2058bdf2eaf43e3a5dea9b804ca2b8a92` |
| Deposit new collateral | 12257840 | `0x00dd91c83d282a4c536420e2ae6e54961daa8a21c837aa441c84940e52051976` |
| Borrow from the new pool | 12257844 | `0x5a3cf7901f1c67bce410000e19131de02b2683cafb9cfa05728592c3d058f2ab` |

The Azure ZIP deployment reported `RuntimeSuccessful` and the app restarted. The live homepage returned HTTP 200 and displayed ETH at $1,663.69, LLTV at 80%, epoch #0, and the rate at 0.45%. The frontend cutover remains incomplete. All 12 JavaScript files referenced by the homepage returned HTTP 200, and the homepage still references the chunk containing the old address. The chunk containing the new address is available directly. Three cache-busted checks confirmed the same result. [Old pool chunk](https://veillend.azurewebsites.net/_next/static/chunks/2yd2c3kmereb6.js) · [New pool chunk](https://veillend.azurewebsites.net/_next/static/chunks/2mhpg2d74_mk_.js)

## Sepolia M1 reverse market

M1 uses cUSDC as collateral and cWETH as debt, with an 80% LLTV and the shared ETH/USD OracleAdapter. Its separate RateEpoch starts at epoch 0 with a rate of 45 bps. Both markets use the same LendingPool implementation. The `collateralIsPriced` constructor flag selects the side that uses the ETH/USD quote.

| Contract | Address | Deployment transaction |
| --- | --- | --- |
| LendingPool M1 | `0xe0788Ff337A8e0EbA2F567a55AEf74D5A21FbeEf` | `0xa91b9330ea4b7667af1ac16eb0d8c2035dd0d153a838b41fbf4baa6bac8f1c68` |
| RateEpoch M1 | `0x0c7E8eA1C1d6e0c479fbe8f77340c61FCF05ad29` | `0x137339f998a85aa3ceb2d294271845f818443623b9fa92d55ade2c5c03cbb8a9` |

`scripts/m1-state.json` records the deployment and seeding transactions. The keeper can check M1 with `--once --check-only` to submit one health request per configured borrower and read the stored epoch. Check-only mode skips liquidation finalization and epoch closure.

## Run locally

From the repository root, install the contract dependencies and run the local FHEVM mock tests.

```bash
npm install
npx hardhat test
npx tsc --noEmit
npx hardhat coverage
```

Start the frontend from the repository root in a separate terminal.

```bash
cd frontend
npm install
npm run dev
```

Open `http://localhost:3000`. The frontend uses Sepolia by default. Run `npm run build` from `frontend` for a production build.

## Tests and coverage

The local FHEVM mock suite has 56 passing tests, including five for M1. Coverage measures the four contract source files and excludes mocks, interfaces, and inherited dependency code.

| Contract | Lines | Branches | Functions |
| --- | ---: | ---: | ---: |
| LendingPool | 100% | 97.5% | 100% |
| ConfidentialToken | 100% | 100% | 100% |
| OracleAdapter | 100% | 100% | 100% |
| RateEpoch | 100% | 100% | 100% |

Each core contract clears the 90% line coverage target. `ConfidentialToken` contains an empty constructor body, so its line result reflects zero counted statements. The coverage command writes the HTML report to `coverage/index.html` and the machine-readable report to `coverage.json`.

## License

BSD 3-Clause Clear License. See [LICENSE](LICENSE) for details.
