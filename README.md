# Shard Perp & Prediction

Shard Perp & Prediction is a market research and trading workspace for short-duration prediction markets, stock spreads, correlated combos, and portfolio margin. It combines live market data with local paper execution and an optional integration with PREDICT's Solana pm-AMM.

The app currently implements fixed-expiry products. Perpetual futures, funding rates, and liquidation infrastructure are outside the current build.

## Products

| Product | What it does |
| --- | --- |
| Explore | Browse event markets and manage paper positions. |
| Crypto Up or Down | Trade BTC, ETH, and SOL in UTC-aligned 5m, 15m, and 1h paper windows. Binance candles supply opening and closing prices. The paper orderbook, cash-out quotes, and PnL are illustrative. |
| Swing Prediction | Count whole price steps from a moving anchor using closed one-second candles. Follow the score, audit log, and share prices through settlement. |
| Stock Spreads | Explore bull, bear, and range spreads with intraday stock charts, strike overlays, break-even levels, and an expiry payoff curve. |
| Smart Combos | Model multi-leg payouts with a Gaussian copula that accounts for correlation between outcomes. |
| Portfolio Margin | Estimate worst-case collateral across mutually exclusive outcomes. Enter your own positions to compare netted and unnetted requirements. |

## Run locally

Prerequisites are Node.js 20.18 or later, npm, and the `sqlite3` CLI.

```sh
npm ci
npm run build:predict
npm start
```

Open [Markets](http://127.0.0.1:4173/) or [the trading workspace](http://127.0.0.1:4173/prediction.html). The server defaults to loopback and paper mode. Local portfolio state is stored in `app/data/prediction.db`. Set `PREDICTION_DB_PATH` to use a separate database.

## Solana and PREDICT

The Crypto ticket can connect to PREDICT on Devnet using a Wallet Standard wallet. SDK swaps and claims use on-chain accounts, transaction simulation, wallet approval, and explorer receipts. Paper fills and on-chain transactions have separate histories.

To publish your own rolling BTC markets, build the SDK and configure the app and keeper to use the same cluster. Run these commands in separate terminals after replacing the example values.

```sh
PREDICT_AUTHORITY='YOUR_KEEPER_PUBLIC_KEY' npm start
PREDICT_SIGNER_MODULE=/absolute/path/to/custody-wallet.mjs npm run keeper:predict
```

The signer module exports an Anchor-compatible `wallet`. Fund the authority with Devnet SOL and PREDICT mUSDC. The keeper uses the 60 completed one-second Binance candles preceding each boundary and resolves only markets it controls. Devnet is the default. `PREDICT_CLUSTER=mainnet-beta` selects real USDC.

Dynamic pm-AMM scales liquidity with time remaining. That gives short-expiry outcome tokens a time-aware quote without depending on makers to keep an order book populated. Constant-product pools and fixed-liquidity LMSR lack that explicit expiry adjustment. Parimutuel payout ratios depend on later bets. Protocol fees, liquidity, and price impact still affect execution.

[PREDICT hackathon guide](https://predict-pm-amm.dev/hackathon.md) · [SDK reference](https://predict-pm-amm.dev/llms.txt)

## Repository and verification

- `app/` contains the frontend, HTTP server, market-data adapters, and SQLite persistence.
- `src/` and `scripts/` contain the PREDICT client, position monitoring, analytics, and resolution keeper.
- `crates/` contains Rust reference engines. `programs/` and `contracts/` contain Anchor and Solidity sources with separate deployment workflows. Their presence does not imply that the local UI executes through them.

```sh
npm test
cargo test --manifest-path crates/pm-exchange/Cargo.toml
cargo test --manifest-path crates/bundles-engine/Cargo.toml
cargo test --manifest-path crates/netted-engine/Cargo.toml
```

### 60-second walkthrough

- **0–15s** — Show Crypto windows, live data, and the shared paper wallet.
- **15–30s** — Show one Swing step and its audit record, then switch from a stock price chart to its payoff curve.
- **30–45s** — Enter positions in Smart Combos and Portfolio Margin.
- **45–60s** — On configured Devnet, show a PREDICT position and a confirmed swap or claim receipt.
