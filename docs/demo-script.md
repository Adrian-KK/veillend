# VeilLend — 3-Minute Demo Script

Live demo: **https://veillend.azurewebsites.net** (Sepolia testnet)
Presenter wallet: MetaMask, Sepolia network, with Sepolia ETH + a little WETH/USDC for the walkthrough.

## Setup (before recording)

- Open the demo site and connect MetaMask on Sepolia. Confirm the Market M0 card shows a live ETH price, LLTV 80%, epoch #0, and a 0.45% rate.
- The pool already holds 20 cUSDC of liquidity. Have ~0.01 WETH ready in the wallet for the wrap step.
- If a transaction is slow, keep talking — FHE calls take a few seconds each on Sepolia. Never refresh mid-transaction; the unwrap flow resumes from local storage.

## 0:00–0:20 — The problem

> "Lending on-chain today is fully transparent. Anyone can read your collateral, your debt, and your liquidation price — and trade against it. VeilLend is a lending pool where positions are encrypted end to end. You can see the market. You cannot see anyone's position."

## 0:20–0:50 — The market (no wallet needed)

- Point at **Market M0: cWETH → cUSDC**. ETH price is live from the Chainlink feed, LLTV 80%, epoch #0, 0.45% per epoch.
- Point at **Pool totals: Encrypted** and **My position: Encrypted**. "The pool works, the numbers are real, and the amounts are ciphertext. That is the whole point."

## 0:50–1:30 — Wrap and deposit collateral

1. In **Wrap & unwrap**, wrap 0.005 WETH → cWETH. "The wrap is 1:1. From here on, the token itself is confidential."
2. In **Collateral & debt**, deposit the 0.005 cWETH as collateral. "The pool now holds my collateral — as an encrypted balance. Even the pool operator cannot read it."

## 1:30–2:10 — Borrow

- Borrow 2 cUSDC. "The borrow check runs on ciphertext: the contract compares my encrypted collateral value against my encrypted debt and clamps the borrow to what I can afford — without ever decrypting either number, and without reverting. An over-borrow just silently borrows less."
- Note the 2 cUSDC arriving in the wallet as cUSDC.

## 2:10–2:40 — Prove it is yours, prove it is healthy

1. Click **Decrypt position**. "Only my wallet can decrypt my balances — the decryption is signed by my key, in my browser."
2. Click **Check health**. "Liquidation works the same way: the contract asks the network to reveal exactly one bit — healthy or not. One bit, nothing else."

## 2:40–3:00 — Close

- Repay the 2 cUSDC, withdraw the collateral. "Full loop: wrap, deposit, borrow, repay, withdraw — every step encrypted."
- Close on the architecture in one line: "Encrypted balances, branchless borrow checks, two-phase liquidation with a one-bit reveal, and an epoch rate machine — all on Sepolia, all verifiable on-chain. The contracts and the frontend are linked below."

## If something goes wrong live

- **Price card empty**: the page fetches the Chainlink feed on load — wait 10 seconds; it fills in.
- **A transaction stalls**: Sepolia is slow sometimes. Say so, move to the next talking point, and come back to it — the state is on-chain and nothing is lost.
- **Wallet popup for decryption**: that is expected — decryption is a signature in the wallet, not a transaction, and costs no gas.
