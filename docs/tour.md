# VeilLend guided tour

## Why confidential lending?

On a transparent lending market, anyone can read a wallet’s collateral and debt and use the market rules to estimate when it will become liquidatable. VeilLend keeps those position amounts encrypted while leaving market rules and prices public. The chain still shows which addresses interact with the contracts and when. Wrapping WETH or USDC also exposes the underlying token amount at the point where it enters the confidential market.

## How the market works

The two confidential wrappers hold the underlying tokens and represent cWETH and cUSDC balances as encrypted integers. The pool stores collateral, debt, and liquidity the same way and grants each position owner permission to decrypt their own values. The ETH/USD price comes from `OracleAdapter`, which rejects stale or nonpositive prices.

To borrow, the pool uses the public price and the 80% lending limit to compute encrypted borrowing headroom. An encrypted select caps the request at that headroom and the available liquidity. The same execution path handles requests above and below the limit, so an oversized request can result in a smaller loan or zero.

Liquidation has two phases. A caller requests a health check, and the contract marks the encrypted result for public decryption. The result is one bit that says whether the debt exceeded the lending limit at the time of the check. A liquidator can then submit that result and its proof to finalize. The pool caps repayment at half the debt and computes collateral seizure on ciphertext, including a 5% bonus and a cap at the borrower’s available collateral.

`RateEpoch` starts with an initial rate and lets the keeper publish the next rate as each five-minute epoch ends. On a position update, the pool uses the current rate and the elapsed time since the last update to accrue interest into the encrypted debt.

## Walk through the demo

Open the [Sepolia demo](https://veillend.azurewebsites.net) and look at **Market M0** before connecting a wallet. The cWETH/cUSDC market card shows the ETH/USD price, lending limit, current epoch, and rate. Pool totals and position amounts appear as encrypted values.

Connect MetaMask on Sepolia with enough Sepolia ETH for gas and at least 0.005 WETH. In **Wrap & unwrap**, wrap 0.005 WETH into cWETH. In **Collateral & debt**, deposit the 0.005 cWETH. Approve the pool as an operator when prompted so it can transfer the confidential tokens for the deposit.

Request a borrow of 2 cUSDC. The amount received depends on the ETH/USD price, your encrypted borrowing headroom, and the pool’s available liquidity. The example assumes that all 2 cUSDC are available. Use **Decrypt position** to see your collateral and debt. The wallet prompt for that action is a signature and costs no gas.

Use **Check health** to send a transaction that makes the health bit publicly decryptable. The UI shows **Healthy** or **Unhealthy** after decrypting the result. This demonstrates the first liquidation phase.

To close the position, use **Repay**. The displayed debt reflects the last position update, so allow for any interest accrued since then. If needed, wrap extra USDC and approve the pool as an operator for cUSDC. The pool caps the transfer at the outstanding debt. Once the balance shows zero debt, use **Withdraw collateral**. If you later choose to unwrap back to WETH, the demo stores the pending unwrap in your browser so you can resume it.
