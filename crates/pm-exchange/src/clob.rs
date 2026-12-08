//! Hybrid CLOB Matching Engine, Three-Path Settlement (`COMPLEMENTARY`, `MINT`, `MERGE`),
//! Anti-Sniping Taker Delay, 5s Dead-Man's Switch, and Native Conditional Orders.

use std::collections::HashMap;

use crate::math::{compute_quadratic_fee, FeeBreakdown};
use crate::position_manager::{ModuleType, PositionManager, TokenId};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OutcomeSide {
    Yes,
    No,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OrderSide {
    Buy,
    Sell,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SettlementPath {
    Complementary,
    Mint,
    Merge,
}

#[derive(Clone, Debug)]
pub struct LimitOrder {
    pub id: u64,
    pub market_id: u64,
    pub trader: String,
    pub outcome: OutcomeSide,
    pub side: OrderSide,
    /// Price in `(0.0, 1.0)` for the specified outcome (`YES` or `NO`).
    pub price: f64,
    pub remaining_shares: f64,
    pub post_only: bool,
    pub is_market_maker: bool,
    pub created_ts_ms: u64,
    /// Anti-sniping speed bump: aggressive taker orders become eligible at `created_ts_ms + taker_delay_ms`.
    pub eligible_ts_ms: u64,
}

#[derive(Clone, Debug)]
pub struct FillEvent {
    pub market_id: u64,
    pub path: SettlementPath,
    pub maker_id: u64,
    pub taker_id: u64,
    pub maker_trader: String,
    pub taker_trader: String,
    pub shares: f64,
    pub yes_price: f64,
    pub fees: FeeBreakdown,
    pub ts_ms: u64,
}

#[derive(Clone, Debug)]
pub enum ConditionalTrigger {
    StopLoss { trigger_price: f64 },
    TakeProfit { trigger_price: f64 },
    TrailingStop { trail_delta: f64, peak_price: f64 },
    Oco { stop_price: f64, take_profit_price: f64 },
}

#[derive(Clone, Debug)]
pub struct ConditionalOrder {
    pub id: u64,
    pub market_id: u64,
    pub trader: String,
    pub outcome: OutcomeSide,
    pub side: OrderSide,
    pub shares: f64,
    pub trigger: ConditionalTrigger,
    pub triggered: bool,
}

pub struct ClobEngine {
    pub next_order_id: u64,
    pub next_cond_id: u64,
    pub orders: Vec<LimitOrder>,
    pub pending_takers: Vec<LimitOrder>,
    pub conditional_orders: Vec<ConditionalOrder>,
    pub fills: Vec<FillEvent>,
    /// Last MM heartbeat timestamp per trader (ms)
    pub heartbeats: HashMap<String, u64>,
    pub dead_man_timeout_ms: u64,
    pub taker_delay_ms: u64,
    pub category_fee_rate: f64,
    pub rebate_share: f64,
    pub creator_volume_bps: f64,
}

impl ClobEngine {
    pub fn new(
        taker_delay_ms: u64,
        category_fee_rate: f64,
        rebate_share: f64,
        creator_volume_bps: f64,
    ) -> Self {
        Self {
            next_order_id: 1,
            next_cond_id: 1,
            orders: Vec::new(),
            pending_takers: Vec::new(),
            conditional_orders: Vec::new(),
            fills: Vec::new(),
            heartbeats: HashMap::new(),
            dead_man_timeout_ms: 5_000,
            taker_delay_ms: taker_delay_ms.clamp(0, 150),
            category_fee_rate,
            rebate_share,
            creator_volume_bps,
        }
    }

    /// Market maker Dead-Man's Switch heartbeat ping.
    pub fn heartbeat(&mut self, trader: &str, now_ms: u64) {
        self.heartbeats.insert(trader.to_string(), now_ms);
    }

    /// Sweep any market maker whose last heartbeat is older than `dead_man_timeout_ms` (5s).
    /// Returns number of cancelled resting orders.
    pub fn enforce_dead_mans_switch(&mut self, now_ms: u64) -> usize {
        let timeout = self.dead_man_timeout_ms;
        let heartbeats = &self.heartbeats;
        let before = self.orders.len();
        self.orders.retain(|o| {
            if !o.is_market_maker {
                return true;
            }
            match heartbeats.get(&o.trader) {
                Some(&last_ping) => now_ms.saturating_sub(last_ping) <= timeout,
                None => false,
            }
        });
        before - self.orders.len()
    }

    /// Maker cancellations always execute immediately (`0ms`), bypassing the taker speed bump.
    pub fn cancel_order_immediately(&mut self, order_id: u64, trader: &str) -> bool {
        let len_before = self.orders.len() + self.pending_takers.len();
        self.orders.retain(|o| !(o.id == order_id && o.trader == trader));
        self.pending_takers
            .retain(|o| !(o.id == order_id && o.trader == trader));
        (self.orders.len() + self.pending_takers.len()) < len_before
    }

    /// Submit a limit order.
    /// - If `post_only == true` and it would cross an existing resting order, it is rejected.
    /// - If aggressive on a speed-bumped market (`taker_delay_ms > 0`) and not `post_only`,
    ///   it enters `pending_takers` until `now_ms + taker_delay_ms` so makers can cancel stale quotes!
    pub fn submit_order(
        &mut self,
        pm: &mut PositionManager,
        market_id: u64,
        trader: &str,
        outcome: OutcomeSide,
        side: OrderSide,
        price: f64,
        shares: f64,
        post_only: bool,
        is_market_maker: bool,
        now_ms: u64,
    ) -> Result<u64, &'static str> {
        if shares <= 0.0 || price <= 0.0 || price >= 1.0 {
            return Err("invalid order price or size");
        }
        if is_market_maker {
            self.heartbeat(trader, now_ms);
        }

        let id = self.next_order_id;
        self.next_order_id += 1;

        let order = LimitOrder {
            id,
            market_id,
            trader: trader.to_string(),
            outcome,
            side,
            price,
            remaining_shares: shares,
            post_only,
            is_market_maker,
            created_ts_ms: now_ms,
            eligible_ts_ms: now_ms + if post_only { 0 } else { self.taker_delay_ms },
        };

        let crosses = self.would_cross(&order);
        if post_only && crosses {
            return Err("POST_ONLY order would immediately cross resting liquidity");
        }

        if crosses && self.taker_delay_ms > 0 {
            self.pending_takers.push(order);
            return Ok(id);
        }

        if crosses {
            self.match_order(pm, order, now_ms);
        } else {
            self.orders.push(order);
        }
        Ok(id)
    }

    /// Flush delayed aggressive taker orders whose `eligible_ts_ms <= now_ms`.
    pub fn process_pending_takers(&mut self, pm: &mut PositionManager, now_ms: u64) -> usize {
        let mut ready = Vec::new();
        let mut still_waiting = Vec::new();
        for o in self.pending_takers.drain(..) {
            if o.eligible_ts_ms <= now_ms {
                ready.push(o);
            } else {
                still_waiting.push(o);
            }
        }
        self.pending_takers = still_waiting;
        let count = ready.len();
        for o in ready {
            self.match_order(pm, o, now_ms);
        }
        count
    }

    fn normalized_yes_bid_or_ask(order: &LimitOrder) -> (bool, f64) {
        // Normalize every order onto YES-price coordinates:
        // - Buying YES @ p == Bid YES @ p
        // - Selling NO @ q == Bid YES @ (1 - q)
        // - Selling YES @ p == Ask YES @ p
        // - Buying NO @ q == Ask YES @ (1 - q)
        match (order.outcome, order.side) {
            (OutcomeSide::Yes, OrderSide::Buy) => (true, order.price),
            (OutcomeSide::No, OrderSide::Sell) => (true, 1.0 - order.price),
            (OutcomeSide::Yes, OrderSide::Sell) => (false, order.price),
            (OutcomeSide::No, OrderSide::Buy) => (false, 1.0 - order.price),
        }
    }

    fn would_cross(&self, incoming: &LimitOrder) -> bool {
        let (inc_is_yes_bid, inc_yes_px) = Self::normalized_yes_bid_or_ask(incoming);
        self.orders.iter().any(|maker| {
            if maker.market_id != incoming.market_id || maker.remaining_shares <= 1e-9 {
                return false;
            }
            let (mk_is_yes_bid, mk_yes_px) = Self::normalized_yes_bid_or_ask(maker);
            if inc_is_yes_bid == mk_is_yes_bid {
                return false;
            }
            if inc_is_yes_bid {
                inc_yes_px + 1e-9 >= mk_yes_px
            } else {
                mk_yes_px + 1e-9 >= inc_yes_px
            }
        })
    }

    fn match_order(&mut self, pm: &mut PositionManager, mut taker: LimitOrder, now_ms: u64) {
        let (taker_is_yes_bid, taker_yes_px) = Self::normalized_yes_bid_or_ask(&taker);

        // Collect candidate maker indices sorted by best YES price, then FIFO
        loop {
            if taker.remaining_shares <= 1e-9 {
                break;
            }
            let mut best_idx: Option<usize> = None;
            let mut best_px = if taker_is_yes_bid { f64::MAX } else { f64::MIN };

            for (idx, maker) in self.orders.iter().enumerate() {
                if maker.market_id != taker.market_id
                    || maker.remaining_shares <= 1e-9
                    || maker.trader == taker.trader
                {
                    continue;
                }
                let (mk_is_yes_bid, mk_yes_px) = Self::normalized_yes_bid_or_ask(maker);
                if mk_is_yes_bid == taker_is_yes_bid {
                    continue;
                }
                let crosses = if taker_is_yes_bid {
                    taker_yes_px + 1e-9 >= mk_yes_px
                } else {
                    mk_yes_px + 1e-9 >= taker_yes_px
                };
                if !crosses {
                    continue;
                }
                let better = if taker_is_yes_bid {
                    mk_yes_px < best_px
                } else {
                    mk_yes_px > best_px
                };
                if better {
                    best_px = mk_yes_px;
                    best_idx = Some(idx);
                }
            }

            let Some(idx) = best_idx else {
                break;
            };

            let maker = self.orders[idx].clone();
            let fill_shares = taker.remaining_shares.min(maker.remaining_shares);
            let (_, exec_yes_price) = Self::normalized_yes_bid_or_ask(&maker);

            if let Ok(path) = self.settle_atomic_fill(
                pm,
                taker.market_id,
                &maker,
                &taker,
                fill_shares,
                exec_yes_price,
                now_ms,
            ) {
                let fees = compute_quadratic_fee(
                    fill_shares,
                    self.category_fee_rate,
                    exec_yes_price,
                    self.rebate_share,
                    self.creator_volume_bps,
                );
                // Credit maker rebate and debit taker fee from USDC
                *pm.usdc_balances.entry(maker.trader.clone()).or_insert(0.0) += fees.maker_rebate_usdc;
                let taker_bal = pm.usdc_balances.entry(taker.trader.clone()).or_insert(0.0);
                *taker_bal = (*taker_bal - fees.taker_fee_usdc).max(0.0);

                self.fills.push(FillEvent {
                    market_id: taker.market_id,
                    path,
                    maker_id: maker.id,
                    taker_id: taker.id,
                    maker_trader: maker.trader.clone(),
                    taker_trader: taker.trader.clone(),
                    shares: fill_shares,
                    yes_price: exec_yes_price,
                    fees,
                    ts_ms: now_ms,
                });

                self.orders[idx].remaining_shares -= fill_shares;
                taker.remaining_shares -= fill_shares;
            } else {
                break;
            }
        }

        self.orders.retain(|o| o.remaining_shares > 1e-9);
        if taker.remaining_shares > 1e-9 {
            self.orders.push(taker);
        }
    }

    /// Three-Path Atomic Settlement on PositionManager:
    /// 1. `COMPLEMENTARY`: Maker sells YES (or NO), Taker buys same outcome (direct Position <-> USDC swap).
    /// 2. `MINT`: Maker buys YES @ p, Taker buys NO @ 1-p (pulls p + (1-p) = $1.00 USDC, mints 1 YES + 1 NO).
    /// 3. `MERGE`: Maker sells YES @ p, Taker sells NO @ 1-p (burns 1 YES + 1 NO, pays $1.00 USDC).
    fn settle_atomic_fill(
        &self,
        pm: &mut PositionManager,
        market_id: u64,
        maker: &LimitOrder,
        taker: &LimitOrder,
        shares: f64,
        yes_price: f64,
        _now_ms: u64,
    ) -> Result<SettlementPath, &'static str> {
        let yes_tok = TokenId::pack(market_id, ModuleType::Binary, 0);
        let no_tok = TokenId::pack(market_id, ModuleType::Binary, 1);

        match (maker.outcome, maker.side, taker.outcome, taker.side) {
            // Path 1: COMPLEMENTARY (same outcome, opposite sides)
            (OutcomeSide::Yes, OrderSide::Sell, OutcomeSide::Yes, OrderSide::Buy)
            | (OutcomeSide::Yes, OrderSide::Buy, OutcomeSide::Yes, OrderSide::Sell) => {
                let (seller, buyer) = if maker.side == OrderSide::Sell {
                    (&maker.trader, &taker.trader)
                } else {
                    (&taker.trader, &maker.trader)
                };
                let cost = shares * yes_price;
                if pm.balance_of(seller, yes_tok) + 1e-9 < shares || pm.usdc_of(buyer) + 1e-9 < cost {
                    return Err("insufficient balance for complementary YES");
                }
                *pm.balances.entry((seller.clone(), yes_tok)).or_insert(0.0) -= shares;
                *pm.balances.entry((buyer.clone(), yes_tok)).or_insert(0.0) += shares;
                *pm.usdc_balances.get_mut(buyer).unwrap() -= cost;
                pm.deposit_usdc(seller, cost);
                Ok(SettlementPath::Complementary)
            }
            (OutcomeSide::No, OrderSide::Sell, OutcomeSide::No, OrderSide::Buy)
            | (OutcomeSide::No, OrderSide::Buy, OutcomeSide::No, OrderSide::Sell) => {
                let (seller, buyer) = if maker.side == OrderSide::Sell {
                    (&maker.trader, &taker.trader)
                } else {
                    (&taker.trader, &maker.trader)
                };
                let no_price = 1.0 - yes_price;
                let cost = shares * no_price;
                if pm.balance_of(seller, no_tok) + 1e-9 < shares || pm.usdc_of(buyer) + 1e-9 < cost {
                    return Err("insufficient balance for complementary NO");
                }
                *pm.balances.entry((seller.clone(), no_tok)).or_insert(0.0) -= shares;
                *pm.balances.entry((buyer.clone(), no_tok)).or_insert(0.0) += shares;
                *pm.usdc_balances.get_mut(buyer).unwrap() -= cost;
                pm.deposit_usdc(seller, cost);
                Ok(SettlementPath::Complementary)
            }

            // Path 2: MINT (both sides BUY opposite outcomes: p + (1 - p) = $1.00)
            (OutcomeSide::Yes, OrderSide::Buy, OutcomeSide::No, OrderSide::Buy)
            | (OutcomeSide::No, OrderSide::Buy, OutcomeSide::Yes, OrderSide::Buy) => {
                let (yes_buyer, no_buyer) = if maker.outcome == OutcomeSide::Yes {
                    (&maker.trader, &taker.trader)
                } else {
                    (&taker.trader, &maker.trader)
                };
                let yes_cost = shares * yes_price;
                let no_cost = shares * (1.0 - yes_price);
                if pm.usdc_of(yes_buyer) + 1e-9 < yes_cost || pm.usdc_of(no_buyer) + 1e-9 < no_cost {
                    return Err("insufficient USDC for MINT");
                }
                *pm.usdc_balances.get_mut(yes_buyer).unwrap() -= yes_cost;
                *pm.usdc_balances.get_mut(no_buyer).unwrap() -= no_cost;
                pm.markets.get_mut(&market_id).ok_or("unknown market")?.vault_usdc += shares;

                *pm.balances.entry((yes_buyer.clone(), yes_tok)).or_insert(0.0) += shares;
                *pm.balances.entry((no_buyer.clone(), no_tok)).or_insert(0.0) += shares;
                Ok(SettlementPath::Mint)
            }

            // Path 3: MERGE (both sides SELL opposite outcomes: burns 1 YES + 1 NO, pays $1.00)
            (OutcomeSide::Yes, OrderSide::Sell, OutcomeSide::No, OrderSide::Sell)
            | (OutcomeSide::No, OrderSide::Sell, OutcomeSide::Yes, OrderSide::Sell) => {
                let (yes_seller, no_seller) = if maker.outcome == OutcomeSide::Yes {
                    (&maker.trader, &taker.trader)
                } else {
                    (&taker.trader, &maker.trader)
                };
                if pm.balance_of(yes_seller, yes_tok) + 1e-9 < shares
                    || pm.balance_of(no_seller, no_tok) + 1e-9 < shares
                {
                    return Err("insufficient shares for MERGE");
                }
                *pm.balances.entry((yes_seller.clone(), yes_tok)).or_insert(0.0) -= shares;
                *pm.balances.entry((no_seller.clone(), no_tok)).or_insert(0.0) -= shares;

                let m = pm.markets.get_mut(&market_id).ok_or("unknown market")?;
                m.vault_usdc = (m.vault_usdc - shares).max(0.0);

                pm.deposit_usdc(yes_seller, shares * yes_price);
                pm.deposit_usdc(no_seller, shares * (1.0 - yes_price));
                Ok(SettlementPath::Merge)
            }

            _ => Err("incompatible order sides"),
        }
    }

    /// Add a native server-side Conditional Order (Stop-Loss, Take-Profit, Trailing Stop, or OCO)
    /// without prematurely locking shares in the order book.
    pub fn add_conditional_order(
        &mut self,
        market_id: u64,
        trader: &str,
        outcome: OutcomeSide,
        side: OrderSide,
        shares: f64,
        trigger: ConditionalTrigger,
    ) -> u64 {
        let id = self.next_cond_id;
        self.next_cond_id += 1;
        self.conditional_orders.push(ConditionalOrder {
            id,
            market_id,
            trader: trader.to_string(),
            outcome,
            side,
            shares,
            trigger,
            triggered: false,
        });
        id
    }

    /// Evaluate conditional triggers on a price tick; returns IDs of newly triggered orders.
    pub fn evaluate_conditionals(&mut self, market_id: u64, current_yes_price: f64) -> Vec<u64> {
        let mut fired = Vec::new();
        for co in &mut self.conditional_orders {
            if co.triggered || co.market_id != market_id {
                continue;
            }
            let px = match co.outcome {
                OutcomeSide::Yes => current_yes_price,
                OutcomeSide::No => 1.0 - current_yes_price,
            };
            let should_fire = match &mut co.trigger {
                ConditionalTrigger::StopLoss { trigger_price } => px <= *trigger_price,
                ConditionalTrigger::TakeProfit { trigger_price } => px >= *trigger_price,
                ConditionalTrigger::TrailingStop {
                    trail_delta,
                    peak_price,
                } => {
                    if px > *peak_price {
                        *peak_price = px;
                    }
                    px <= (*peak_price - *trail_delta)
                }
                ConditionalTrigger::Oco {
                    stop_price,
                    take_profit_price,
                } => px <= *stop_price || px >= *take_profit_price,
            };
            if should_fire {
                co.triggered = true;
                fired.push(co.id);
            }
        }
        fired
    }
}
