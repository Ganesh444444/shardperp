# ShardPerp & Prediction

Isolated-pool perpetual futures with wallet-signed execution on Solana Devnet.\
A quantitative prediction workspace featuring 1-second Swing Prediction, correlated outcomes, and netted margin.

![Solana Devnet](https://img.shields.io/badge/Solana-Devnet-14F195)
![Anchor and Rust](https://img.shields.io/badge/Anchor-Rust-18181B)
![Project status](https://img.shields.io/badge/Status-Hackathon%20Prototype-FF4F1F)

| Quick link | Open |
| --- | --- |
| **Live Demo** | [Launch Live App](<https://shardperp-psi.vercel.app/web/>) |
| **Demo Video (2 min)** | [Watch Demo Video](<https://youtu.be/aPSDm_VgNew>) |
| **Solana Devnet Program** | [8NqP57PY6siYSHy8CT5tVc3KZX1wzLnGSrA8NiZ9XpwS](https://explorer.solana.com/address/8NqP57PY6siYSHy8CT5tVc3KZX1wzLnGSrA8NiZ9XpwS?cluster=devnet) |

This checkout contains the **Prediction** app, Solana workspace programs, and reference pricing engines. The hosted project also includes the **SHARD/PERP** terminal and its separately deployed Devnet program. [Hosted landing page](https://shardperp-psi.vercel.app/) · [Hosted Prediction](https://shardperp-psi.vercel.app/prism.html#crypto)

## Why ShardPerp & Prediction

- **Isolate perpetual market risk.** Traders and liquidity providers need to know which capital backs a position. Each base mint has its own market account and SPL collateral vault, so a long-tail market's losses stay within its own pool.
- **Price and margin more expressive predictions.** Short-horizon traders can test how a price moves through a 1-second step race, price contracts as expiry approaches, combine correlated outcomes, and size collateral against the worst joint payoff.

## SHARD/PERP · Isolated-pool perpetuals

**BTC-PERP, ETH-PERP, and SOL-PERP** are initialized on Devnet with separate SPL vaults and synthetic USDC collateral. Traders can open, reduce, and close isolated positions. ShardVault supports deposits and redemptions, and absorbs market losses in **Junior → Insurance → Senior** order. [Live market manifest](https://shardperp-psi.vercel.app/web/deployment.json)

| Live feature | How it works |
| --- | --- |
| Leverage and liquidation | Majors support **1×–125×**, with **0.80%** minimum initial margin and **0.40%** maintenance margin. The terminal previews liquidation. The program checks a fresh signed mark, open interest, and funded payout capacity. |
| Funding and settlement | The hourly funding rate is bounded to **±10 bps**. Each position snapshots the cumulative funding index. Closing or liquidating settles price and funding PnL against the isolated vault. |
| Pro order workflows | The browser manages triggers and schedules for stops, take-profits, trailing stops, TWAP, chase, and scale. Executable fills go through wallet approval and the Devnet program. |
| Hosted oracle and faucet | The serverless oracle route refreshes the selected major using a dedicated Devnet signer. The synthetic USDC faucet endpoint requires a separately configured mint signer. |

Verified Devnet examples · [BTC open](https://explorer.solana.com/tx/4QSvtFHLMFvegvKnHYkAzffLYkhYkbhJMAky1RWLDWhz6z1S7d6ajMNZBUu3bZCFryuY5fD8PXPhSkfN51sJsWuL?cluster=devnet) · [BTC close](https://explorer.solana.com/tx/5ccV2WU7dT7XxrWoQUyHpZaSKmuaGMhd7VYHWsrsHvpmfJxSUyZeVuWMeyaTFMzfWQY1mG3KiadRNoBsELiHb75T?cluster=devnet) · [ETH IOC fill](https://explorer.solana.com/tx/2ooDjgUQdeY5mmiUnSG4dAqSCoqbiDjciNyPDE1tr6ivGGyn8pNXDbVWFssYcPRw5YErHAT6KUg6cgnUhXzCdFCb?cluster=devnet) · [SOL stop fill](https://explorer.solana.com/tx/4ipwQuGZM9ZJjQnJhGadC1qt9h7q9myjBobGXV8kD87RHXD7V5uBqBXprkDBdCRBpyBK2MWy2og6tW7DtysGCoPm?cluster=devnet)

### Core execution and five layers of defense

**Two-phase Reserve–Commit** creates a trade intent, then revalidates execution conditions at commit. The trade path keeps `GlobalConfig` read-only and writes to market- and user-scoped PDAs. This reduces contention on shared writable accounts as aggregate block capacity grows under changes such as SIMD-0286. [SIMD-0286](https://github.com/solana-foundation/solana-improvement-documents/blob/main/proposals/0286-raise-block-limits-to-100M.md)

| Layer | Devnet implementation and design scope |
| --- | --- |
| 1 · Oracle integrity | The fixture checks signer, freshness, and slippage, and clamps reported mark velocity. Multi-source TWAP and cross-feed checks are production design extensions. |
| 2 · Graduation and circuit breaker | The design gates long-tail listings on verified liquidity and creator capital. The fixture enforces depth-based net open interest and switches to **Close-Only** when signed spot depth falls below **$35,000**. |
| 3 · Risk pricing | The fee design prices skew, borrowing, and early exits separately. On-chain listing logic can identify a creator from the canonical launchpad bonding curve. Creator fee distribution is a design target. |
| 4 · Solvency | The deployed vault reserves funded payout capacity and routes losses through Junior, Insurance, and Senior. Hedge-aware auto-deleveraging (ADL) limited to unrealized PnL is a design target. |
| 5 · Operational controls | The Pause-Only guardian can tighten market status. Governance thresholds and timelock parameters are recorded as metadata in this fixture. |

## Prediction · Quantitative market workspace

### Featured · Swing Prediction

Follow **BTC, ETH, or SOL** on a 1-second candle feed and trade which direction reaches its target first. The step counter scores completed candles from a moving anchor using integer micro-USD (`1 USD = 1e6` units). In this checkout, a full step is **$5 for BTC**, **$2 for ETH**, and **$0.10 for SOL**. **AUDIT OK** reports that the counter's integrity check agrees with the scored path. Race modes are **50 Sprint**, **100 Standard**, and **150 Marathon**, with a **150 ms** anti-snipe delay on paper fills. [Step counter](app/step-counter.js) · [Race integration](app/prediction.js)

| Product | What traders can test |
| --- | --- |
| Swing Prediction | Which side reaches its step target first |
| Crypto Up or Down | Whether the reference price finishes above or below the window's strike in **5m**, **15m**, or **1h** |
| Stock Spreads | Exposure to a stock's price range at the close |
| Smart Combos | A joint outcome across correlated market legs |
| Portfolio Margin | Collateral sized to the worst payout across mutually exclusive outcomes |

### Quantitative protocol innovations

1. **Netted `O(N)` partition margining and Token-2022 yield model.** Compute worst-case loss in one pass over mutually exclusive outcomes and model how freed collateral can accrue yield. [Netted program](programs/netted/) · [Rust engine](crates/netted-engine/)
2. **Gaussian copula bundles.** The Genz multivariate normal CDF prices a joint outcome from the leg probabilities and their correlation matrix. The workspace program checks the submitted joint price against Fréchet bounds. [Bundles program](programs/bundles/) · [Rust engine](crates/bundles-engine/)
3. **Time-decay pm-AMM.** A Black–Scholes digital model estimates expiry-sensitive probabilities. Newton–Raphson solves for post-trade reserves under the AMM invariant. [Pricing engine](crates/pm-exchange/)
4. **Three-path hybrid CLOB settlement and quadratic fees.** The reference EVM contracts cover complementary matching, minting, and merging, with a probability-weighted fee proportional to `p(1−p)`. The local UI source viewer and `infra.test.mjs` read these Solidity fixtures, which account for the Solidity share in GitHub's language breakdown. [Reference contracts](contracts/) · [Inventory test](app/infra.test.mjs)

## Solana programs

| Program | Cluster | Program ID | Status | Link |
| --- | --- | --- | --- | --- |
| ShardPerp | Devnet | `8NqP57PY6siYSHy8CT5tVc3KZX1wzLnGSrA8NiZ9XpwS` | Live | [Explorer](https://explorer.solana.com/address/8NqP57PY6siYSHy8CT5tVc3KZX1wzLnGSrA8NiZ9XpwS?cluster=devnet) |
| Swing Race | Workspace | `Sw1ngRace1111111111111111111111111111111111` | Source Verified (Stub ID) | [Code](programs/swing_race/) |
| Equities Spread | Workspace | `C1ockSprd1111111111111111111111111111111111` | Source Verified (Stub ID) | [Code](programs/equities_spread/) |
| Bundles | Workspace | `BundLe1111111111111111111111111111111111111` | Source Verified (Stub ID) | [Code](programs/bundles/) |
| Netted | Workspace | `NettEd1111111111111111111111111111111111111` | Source Verified (Stub ID) | [Code](programs/netted/) |

- **Live Devnet execution.** The SHARD/PERP fixture trades and settles the three majors and handles ShardVault transactions on Solana. The browser simulates supported actions before wallet approval.
- **Prediction execution.** The hosted workspace uses live feeds with paper collateral and execution. Its Anchor programs and Rust engines are workspace implementations. The local server also exposes an optional `@pm-amm/sdk` Devnet wallet bridge for supported Up or Down rounds.

## Repository map

```text
app/        Prediction workspace, HTTP server, feeds, and SQLite storage
src/        Wallet bridge and prediction client
scripts/    Resolution keeper and support tools
crates/     Rust pricing and margin engines
programs/   Prediction Anchor workspace
contracts/  EVM reference fixtures
```

## 60-second judge walkthrough

1. Open the hosted root. It redirects to the landing page at `/web/`. Choose **Launch Terminal** (`/web/#terminal`) and switch among BTC, ETH, and SOL. Change leverage and watch the liquidation estimate. Open a Devnet receipt above to verify settlement.
2. Choose **Prediction** to open `/prism.html#crypto` via `/web/prediction`. Switch to **Swing Prediction** (`/prism.html#arena`), choose a race length, and watch the counter and audit status as steps register. Standalone Up or Down is at `/crypto`.
3. Open **Smart Combos** to change correlation or **Portfolio Margin** to inspect how the worst-case payoff determines required collateral.

### Run locally

Use Node.js 20.18 or later, npm, and the `sqlite3` CLI.

```sh
npm ci
npm run build:predict
npm start
```

Local portfolio state is stored in SQLite. Set `PREDICTION_DB_PATH` to use a separate database. [Markets](http://127.0.0.1:4173/) · [Prediction workspace](http://127.0.0.1:4173/prediction.html)

### Run tests

```sh
npm test
cargo test --manifest-path crates/pm-exchange/Cargo.toml
cargo test --manifest-path crates/bundles-engine/Cargo.toml
cargo test --manifest-path crates/netted-engine/Cargo.toml
```
