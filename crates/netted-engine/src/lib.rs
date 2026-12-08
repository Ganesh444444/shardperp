//! Pure-Rust O(N) Partition Margin Engine for Netted on Solana.
//!
//! Uses 6-decimal fixed-point micro-USDC units (`SCALE = 1_000_000`, so `$1.00 = 1_000_000`).
//! Designed to be shared identically between the off-chain verifier/tests and the
//! on-chain Solana Anchor program.

pub const SCALE: i128 = 1_000_000;
pub const BPS_DENOM: i128 = 10_000;
pub const SECONDS_PER_YEAR: i128 = 365 * 24 * 60 * 60;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum EngineError {
    EmptyMarket,
    LengthMismatch,
    InvalidPricesSum,
    InvalidOutcomePrice,
    InsufficientCollateral { required: i128, provided: i128 },
    NotLiquidatable,
    AlreadyResolved,
    NotResolved,
    InvalidWinningOutcome,
    Overflow,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PositionStatus {
    Open,
    Liquidatable,
    Liquidated,
    Settled,
}

/// A single outcome's YES/NO share counts (in whole or fractional scaled shares;
/// `1_000_000` represents 1.000000 share whose winning payout is `$1.00 = 1_000_000` micro-USDC).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct OutcomeShares {
    pub yes_shares: u64,
    pub no_shares: u64,
}

/// Partition market definition (exactly one of `N` outcomes wins).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PartitionMarket {
    /// Current YES prices in micro-USDC (`0..=1_000_000`), summing to `1_000_000`.
    pub yes_prices: Vec<u64>,
    /// Maintenance margin ratio in bps (e.g. `8_000` = 80% of initial margin, or buffer trigger).
    pub maintenance_bps: u16,
    /// Liquidation discount in bps (e.g. `500` = 5% discount to liquidator).
    pub liquidation_discount_bps: u16,
    /// Yield APR in bps for Token-2022 interest-bearing freed USDC (e.g. `400` = 4.00% APR).
    pub yield_apr_bps: u16,
    /// Admin-resolved winning outcome index (explicitly centralized for hackathon MVP).
    pub winning_outcome: Option<usize>,
}

/// Summary of margin, collateral, Polymarket comparison, and yield.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MarginSummary {
    /// Total cash outlay if bought un-netted (`YES * p_i + NO * (1 - p_i)`).
    pub total_cost: i128,
    /// Payoff received for each possible winning outcome `i`.
    pub payoffs: Vec<i128>,
    /// Minimum payoff across all `N` mutually exclusive outcomes.
    pub min_payoff: i128,
    /// Maximum payoff across all `N` outcomes.
    pub max_payoff: i128,
    /// Netted initial margin required: `max(0, total_cost - min_payoff)`.
    pub max_loss: i128,
    /// Capital required on Polymarket (un-netted): `total_cost`.
    pub polymarket_capital: i128,
    /// Freed capital moved to Token-2022 yield vault: `polymarket_capital - max_loss`.
    pub freed_capital: i128,
    /// Capital efficiency multiplier in bps (`10_000` = 1.00x, `310_000` = 31.00x).
    pub efficiency_bps: i128,
    /// Current mark-to-market liquidation value of the portfolio at current prices.
    pub mark_to_market_value: i128,
    /// Unrealized PnL (`mark_to_market_value - total_cost`).
    pub unrealized_pnl: i128,
}

/// User portfolio account state.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PortfolioAccount {
    pub positions: Vec<OutcomeShares>,
    /// Entry cost paid (micro-USDC) when the portfolio was opened/updated.
    pub entry_cost: i128,
    /// Margin collateral locked in the clearinghouse vault (micro-USDC).
    pub locked_collateral: i128,
    /// Freed capital routed to the Token-2022 interest-bearing vault (micro-USDC).
    pub vault_yield_principal: i128,
    /// Accrued Token-2022 yield (micro-USDC).
    pub accrued_yield: i128,
    pub status: PositionStatus,
}

impl PartitionMarket {
    pub fn new(
        yes_prices: Vec<u64>,
        maintenance_bps: u16,
        liquidation_discount_bps: u16,
        yield_apr_bps: u16,
    ) -> Result<Self, EngineError> {
        if yes_prices.is_empty() {
            return Err(EngineError::EmptyMarket);
        }
        let mut sum: i128 = 0;
        for &p in &yes_prices {
            if (p as i128) > SCALE {
                return Err(EngineError::InvalidOutcomePrice);
            }
            sum += p as i128;
        }
        if sum != SCALE {
            return Err(EngineError::InvalidPricesSum);
        }
        Ok(Self {
            yes_prices,
            maintenance_bps,
            liquidation_discount_bps,
            yield_apr_bps,
            winning_outcome: None,
        })
    }

    pub fn update_prices(&mut self, new_yes_prices: Vec<u64>) -> Result<(), EngineError> {
        if self.winning_outcome.is_some() {
            return Err(EngineError::AlreadyResolved);
        }
        if new_yes_prices.len() != self.yes_prices.len() {
            return Err(EngineError::LengthMismatch);
        }
        let mut sum: i128 = 0;
        for &p in &new_yes_prices {
            if (p as i128) > SCALE {
                return Err(EngineError::InvalidOutcomePrice);
            }
            sum += p as i128;
        }
        if sum != SCALE {
            return Err(EngineError::InvalidPricesSum);
        }
        self.yes_prices = new_yes_prices;
        Ok(())
    }

    /// O(N) partition margin calculation:
    ///
    /// - `total_cost = sum_i (yes_i * p_i + no_i * (1 - p_i))`
    /// - If outcome `w` wins: `payoff(w) = yes_w + sum_{j != w} no_j = yes_w + total_no - no_w`
    /// - `max_loss = max(0, total_cost - min_w payoff(w))`
    ///
    /// Notice computing `total_no = sum_j no_j` in one pass and `payoff(w)` in a second pass
    /// runs in strict **O(N)** time and O(1) extra space (excluding the returned vector).
    pub fn evaluate_portfolio(
        &self,
        positions: &[OutcomeShares],
        override_entry_cost: Option<i128>,
    ) -> Result<MarginSummary, EngineError> {
        if positions.len() != self.yes_prices.len() {
            return Err(EngineError::LengthMismatch);
        }

        let mut total_no: i128 = 0;
        let mut mark_cost: i128 = 0;

        for (pos, &yes_price) in positions.iter().zip(self.yes_prices.iter()) {
            let yes = pos.yes_shares as i128;
            let no = pos.no_shares as i128;
            let p = yes_price as i128;
            let no_p = SCALE - p;

            total_no = total_no.checked_add(no).ok_or(EngineError::Overflow)?;
            let leg_cost = (yes * p + no * no_p) / SCALE;
            mark_cost = mark_cost.checked_add(leg_cost).ok_or(EngineError::Overflow)?;
        }

        let total_cost = override_entry_cost.unwrap_or(mark_cost);
        let mut payoffs = Vec::with_capacity(positions.len());
        let mut min_payoff = i128::MAX;
        let mut max_payoff = i128::MIN;

        for pos in positions {
            let payoff = (pos.yes_shares as i128) + total_no - (pos.no_shares as i128);
            if payoff < min_payoff {
                min_payoff = payoff;
            }
            if payoff > max_payoff {
                max_payoff = payoff;
            }
            payoffs.push(payoff);
        }

        let raw_loss = total_cost - min_payoff;
        let max_loss = if raw_loss > 0 { raw_loss } else { 0 };
        let polymarket_capital = total_cost;
        let freed_capital = (polymarket_capital - max_loss).max(0);
        let efficiency_bps = if max_loss > 0 {
            (polymarket_capital * BPS_DENOM) / max_loss
        } else if polymarket_capital > 0 {
            i128::MAX
        } else {
            BPS_DENOM
        };
        let unrealized_pnl = mark_cost - total_cost;

        Ok(MarginSummary {
            total_cost,
            payoffs,
            min_payoff,
            max_payoff,
            max_loss,
            polymarket_capital,
            freed_capital,
            efficiency_bps,
            mark_to_market_value: mark_cost,
            unrealized_pnl,
        })
    }

    /// Open and nett a portfolio by locking only `max_loss` (or user-provided `collateral >= max_loss`)
    /// and routing `freed_capital` into the Token-2022 interest-bearing vault.
    pub fn open_netted_portfolio(
        &self,
        positions: Vec<OutcomeShares>,
        collateral_posted: Option<i128>,
    ) -> Result<(PortfolioAccount, MarginSummary), EngineError> {
        if self.winning_outcome.is_some() {
            return Err(EngineError::AlreadyResolved);
        }
        let summary = self.evaluate_portfolio(&positions, None)?;
        let locked = match collateral_posted {
            Some(c) if c < summary.max_loss => {
                return Err(EngineError::InsufficientCollateral {
                    required: summary.max_loss,
                    provided: c,
                });
            }
            Some(c) => c,
            None => summary.max_loss,
        };

        let account = PortfolioAccount {
            positions,
            entry_cost: summary.total_cost,
            locked_collateral: locked,
            vault_yield_principal: summary.freed_capital,
            accrued_yield: 0,
            status: PositionStatus::Open,
        };
        Ok((account, summary))
    }

    /// Accrue Token-2022 yield on the freed capital over `elapsed_seconds`.
    pub fn accrue_yield(&self, account: &mut PortfolioAccount, elapsed_seconds: i128) {
        if elapsed_seconds <= 0 || account.vault_yield_principal <= 0 {
            return;
        }
        let yield_earned = (account.vault_yield_principal
            * (self.yield_apr_bps as i128)
            * elapsed_seconds)
            / (BPS_DENOM * SECONDS_PER_YEAR);
        account.accrued_yield += yield_earned;
    }

    /// Check per-tick account health after a market price move.
    ///
    /// Because outcome shares settle at `$1.00` at expiry, worst-case settlement loss is
    /// bounded by `entry_cost - min_payoff`. However, on a live mark-to-market basis,
    /// if a trader's mark-to-market equity (`locked_collateral + unrealized_pnl`) drops
    /// below the maintenance margin threshold (`maintenance_bps * max_loss / 10_000`),
    /// the position becomes `Liquidatable`.
    pub fn check_margin_health(&self, account: &mut PortfolioAccount) -> Result<(i128, i128), EngineError> {
        if matches!(account.status, PositionStatus::Liquidated | PositionStatus::Settled) {
            return Ok((account.locked_collateral, 0));
        }
        let summary = self.evaluate_portfolio(&account.positions, Some(account.entry_cost))?;
        let effective_equity = account.locked_collateral + summary.unrealized_pnl;
        let maintenance_req = (summary.max_loss * (self.maintenance_bps as i128)) / BPS_DENOM;

        if effective_equity < maintenance_req {
            account.status = PositionStatus::Liquidatable;
        } else {
            account.status = PositionStatus::Open;
        }
        Ok((effective_equity, maintenance_req))
    }

    /// Execute fixed-discount liquidation when `account.status == PositionStatus::Liquidatable`.
    /// Returns `(liquidator_payout, trader_returned_collateral)`.
    pub fn execute_liquidation(&self, account: &mut PortfolioAccount) -> Result<(i128, i128), EngineError> {
        let (effective_equity, _) = self.check_margin_health(account)?;
        if account.status != PositionStatus::Liquidatable {
            return Err(EngineError::NotLiquidatable);
        }

        let summary = self.evaluate_portfolio(&account.positions, Some(account.entry_cost))?;
        let discount = (summary.max_loss * (self.liquidation_discount_bps as i128)) / BPS_DENOM;
        let liquidator_bonus = discount.min(effective_equity.max(0));
        let trader_remainder = (effective_equity - liquidator_bonus).max(0);

        account.locked_collateral = 0;
        account.status = PositionStatus::Liquidated;
        Ok((liquidator_bonus, trader_remainder))
    }

    /// Admin-resolved outcome settlement (hackathon MVP).
    pub fn resolve(&mut self, winning_outcome: usize) -> Result<(), EngineError> {
        if self.winning_outcome.is_some() {
            return Err(EngineError::AlreadyResolved);
        }
        if winning_outcome >= self.yes_prices.len() {
            return Err(EngineError::InvalidWinningOutcome);
        }
        self.winning_outcome = Some(winning_outcome);
        Ok(())
    }

    /// Redeem payout after resolution: returns `(gross_outcome_payoff, total_redeemable_including_vault)`.
    pub fn redeem(&self, account: &mut PortfolioAccount) -> Result<(i128, i128), EngineError> {
        let winner = self.winning_outcome.ok_or(EngineError::NotResolved)?;
        if account.status == PositionStatus::Liquidated {
            let vault_total = account.vault_yield_principal + account.accrued_yield;
            account.vault_yield_principal = 0;
            account.accrued_yield = 0;
            account.status = PositionStatus::Settled;
            return Ok((0, vault_total));
        }

        let summary = self.evaluate_portfolio(&account.positions, Some(account.entry_cost))?;
        let gross_payoff = summary.payoffs[winner];
        // Trader already locked `locked_collateral` instead of `entry_cost` (saving `entry_cost - locked_collateral`).
        // Net settlement equity from the position = `locked_collateral + gross_payoff - entry_cost`.
        let position_settlement = account.locked_collateral + gross_payoff - account.entry_cost;
        let total_redeemable = position_settlement.max(0) + account.vault_yield_principal + account.accrued_yield;

        account.locked_collateral = 0;
        account.vault_yield_principal = 0;
        account.accrued_yield = 0;
        account.status = PositionStatus::Settled;
        Ok((gross_payoff, total_redeemable))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn nomination_market() -> PartitionMarket {
        // A: $0.30, B: $0.25, C: $0.20, D: $0.15, E: $0.10
        PartitionMarket::new(
            vec![300_000, 250_000, 200_000, 150_000, 100_000],
            8_000, // 80% maintenance margin
            500,   // 5% liquidation discount
            400,   // 4.00% APR Token-2022 yield
        )
        .unwrap()
    }

    #[test]
    fn test_worked_example_31x_efficiency_and_yield() {
        let mut market = nomination_market();
        // 100 NO shares on A, B, C, D; 0 on E. (Each share scaled by SCALE = 1_000_000)
        let positions = vec![
            OutcomeShares { yes_shares: 0, no_shares: 100 * SCALE as u64 },
            OutcomeShares { yes_shares: 0, no_shares: 100 * SCALE as u64 },
            OutcomeShares { yes_shares: 0, no_shares: 100 * SCALE as u64 },
            OutcomeShares { yes_shares: 0, no_shares: 100 * SCALE as u64 },
            OutcomeShares { yes_shares: 0, no_shares: 0 },
        ];

        let (mut account, summary) = market.open_netted_portfolio(positions, None).unwrap();

        assert_eq!(summary.total_cost, 310 * SCALE);
        assert_eq!(summary.polymarket_capital, 310 * SCALE);
        assert_eq!(summary.min_payoff, 300 * SCALE);
        assert_eq!(summary.max_payoff, 400 * SCALE);
        assert_eq!(summary.max_loss, 10 * SCALE);
        assert_eq!(summary.freed_capital, 300 * SCALE);
        assert_eq!(summary.efficiency_bps, 310_000); // 31.00x

        // 6 months (half a year) at 4% APR on $300 = $6.00
        market.accrue_yield(&mut account, SECONDS_PER_YEAR / 2);
        assert_eq!(account.accrued_yield, 6 * SCALE);

        // Solvency proof check: for EVERY outcome i, locked_collateral + payoff(i) >= entry_cost
        for &p_i in &summary.payoffs {
            assert!(account.locked_collateral + p_i >= account.entry_cost);
        }

        // Resolve E (index 4) wins -> gross payoff $400, net position gain $90 + $10 locked = $100,
        // plus $300 freed principal + $6 yield = $406 total redeemed (out of $310 initial total equity!).
        market.resolve(4).unwrap();
        let (gross, total_redeemable) = market.redeem(&mut account).unwrap();
        assert_eq!(gross, 400 * SCALE);
        assert_eq!(total_redeemable, 406 * SCALE);
    }

    #[test]
    fn test_worst_case_outcome_remains_solvent() {
        let mut market = nomination_market();
        let positions = vec![
            OutcomeShares { yes_shares: 0, no_shares: 100 * SCALE as u64 },
            OutcomeShares { yes_shares: 0, no_shares: 100 * SCALE as u64 },
            OutcomeShares { yes_shares: 0, no_shares: 100 * SCALE as u64 },
            OutcomeShares { yes_shares: 0, no_shares: 100 * SCALE as u64 },
            OutcomeShares { yes_shares: 0, no_shares: 0 },
        ];
        let (mut account, _) = market.open_netted_portfolio(positions, None).unwrap();
        // Even if A (index 0) wins, trader loses $10 locked collateral and keeps $300 freed capital -> $300 >= $0.
        market.resolve(0).unwrap();
        let (gross, total_redeemable) = market.redeem(&mut account).unwrap();
        assert_eq!(gross, 300 * SCALE);
        assert_eq!(total_redeemable, 300 * SCALE);
    }

    #[test]
    fn test_price_tick_margin_call_and_liquidation_loop() {
        let mut market = nomination_market();
        let positions = vec![
            OutcomeShares { yes_shares: 0, no_shares: 100 * SCALE as u64 },
            OutcomeShares { yes_shares: 0, no_shares: 100 * SCALE as u64 },
            OutcomeShares { yes_shares: 0, no_shares: 100 * SCALE as u64 },
            OutcomeShares { yes_shares: 0, no_shares: 100 * SCALE as u64 },
            OutcomeShares { yes_shares: 0, no_shares: 0 },
        ];
        let (mut account, _) = market.open_netted_portfolio(positions, None).unwrap();

        // Favorable move: E surges from $0.10 -> $0.15 (A drops $0.30 -> $0.25).
        // Unrealized PnL rises (+$5.00), account stays Open.
        market.update_prices(vec![250_000, 250_000, 200_000, 150_000, 150_000]).unwrap();
        let (equity, maint) = market.check_margin_health(&mut account).unwrap();
        assert_eq!(account.status, PositionStatus::Open);
        assert!(equity > maint);

        // Adverse move: E crashes $0.15 -> $0.05 (A surges $0.25 -> $0.35).
        // NO shares on A..D gain/lose: total NO mark drops from $310 to $305 => PnL = -$5.00.
        // Effective equity = $10 - $5 = $5 < maintenance ($8.00) -> Liquidatable!
        market.update_prices(vec![350_000, 250_000, 200_000, 150_000, 50_000]).unwrap();
        let (equity_bad, maint_bad) = market.check_margin_health(&mut account).unwrap();
        assert_eq!(equity_bad, 5 * SCALE);
        assert_eq!(maint_bad, 8 * SCALE);
        assert_eq!(account.status, PositionStatus::Liquidatable);

        let (liq_bonus, remainder) = market.execute_liquidation(&mut account).unwrap();
        assert_eq!(account.status, PositionStatus::Liquidated);
        assert!(liq_bonus > 0);
        assert!(remainder >= 0);
    }
}
