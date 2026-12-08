//! Quantitative pricing, Dynamic pm-AMM, Black-Scholes digital MM, TWAP, and Quadratic Fee math.

use std::f64::consts::{PI, SQRT_2};

pub fn norm_pdf(x: f64) -> f64 {
    (-0.5 * x * x).exp() / (2.0 * PI).sqrt()
}

pub fn norm_cdf(x: f64) -> f64 {
    if x <= -10.0 {
        return 0.0;
    }
    if x >= 10.0 {
        return 1.0;
    }
    0.5 * (1.0 + erf_approx(x / SQRT_2))
}

fn erf_approx(x: f64) -> f64 {
    let sign = if x < 0.0 { -1.0 } else { 1.0 };
    let ax = x.abs();
    let t = 1.0 / (1.0 + 0.3275911 * ax);
    let y = 1.0
        - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t
            + 0.254829592)
            * t
            * (-ax * ax).exp();
    sign * y
}

/// Black-Scholes digital option probability for 5m/15m crypto binaries:
/// `P(Up) = Φ( ln(S_t / K) / (σ * √τ) )`
/// where `tau_years` is time remaining in years and `annual_vol` is annualized σ.
pub fn black_scholes_digital_up(spot: f64, strike_twap: f64, annual_vol: f64, tau_years: f64) -> f64 {
    if spot <= 0.0 || strike_twap <= 0.0 {
        return 0.5;
    }
    if tau_years <= 1e-12 || annual_vol <= 1e-12 {
        return if spot > strike_twap {
            0.99
        } else if spot < strike_twap {
            0.01
        } else {
            0.50
        };
    }
    let d = (spot / strike_twap).ln() / (annual_vol * tau_years.sqrt());
    norm_cdf(d).clamp(0.01, 0.99)
}

/// 60-second Time-Weighted Average Price (TWAP) from timestamped `(ts_ms, price)` prints.
pub fn compute_twap(samples: &[(u64, f64)], window_end_ms: u64, window_ms: u64) -> Option<f64> {
    if samples.is_empty() || window_ms == 0 {
        return None;
    }
    let window_start = window_end_ms.saturating_sub(window_ms);
    let mut in_window: Vec<(u64, f64)> = samples
        .iter()
        .copied()
        .filter(|&(ts, _)| ts >= window_start && ts <= window_end_ms)
        .collect();
    if in_window.is_empty() {
        return None;
    }
    in_window.sort_by_key(|&(ts, _)| ts);

    if in_window.len() == 1 {
        return Some(in_window[0].1);
    }

    let mut weighted_sum = 0.0;
    let mut total_dt = 0.0;
    for pair in in_window.windows(2) {
        let dt = (pair[1].0 - pair[0].0) as f64;
        if dt > 0.0 {
            weighted_sum += pair[0].1 * dt;
            total_dt += dt;
        }
    }
    // Include final sample up to window_end_ms
    let last = in_window.last().unwrap();
    let tail_dt = (window_end_ms - last.0) as f64;
    if tail_dt > 0.0 {
        weighted_sum += last.1 * tail_dt;
        total_dt += tail_dt;
    }

    if total_dt > 0.0 {
        Some(weighted_sum / total_dt)
    } else {
        let sum: f64 = in_window.iter().map(|x| x.1).sum();
        Some(sum / (in_window.len() as f64))
    }
}

/// Quadratic Probability-Weighted Fee & Rebate Engine:
/// `Fee = C * r * p * (1 - p)`
/// Maker fee = 0%; `rebate_share` (20%-40%, e.g. 0.30) is recycled to maker rebates.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct FeeBreakdown {
    pub taker_fee_usdc: f64,
    pub maker_fee_usdc: f64,
    pub maker_rebate_usdc: f64,
    pub protocol_net_fee_usdc: f64,
    pub creator_share_usdc: f64,
}

pub fn compute_quadratic_fee(
    contracts: f64,
    category_rate: f64,
    price: f64,
    rebate_share: f64,
    creator_volume_bps: f64,
) -> FeeBreakdown {
    let p = price.clamp(0.0, 1.0);
    let taker_fee = (contracts * category_rate * p * (1.0 - p)).max(0.0);
    let rebate = taker_fee * rebate_share.clamp(0.0, 0.40);
    let creator_cut = (contracts * p * creator_volume_bps / 10_000.0).min(taker_fee - rebate).max(0.0);
    let net = (taker_fee - rebate - creator_cut).max(0.0);
    FeeBreakdown {
        taker_fee_usdc: taker_fee,
        maker_fee_usdc: 0.0,
        maker_rebate_usdc: rebate,
        protocol_net_fee_usdc: net,
        creator_share_usdc: creator_cut,
    }
}

/// Paradigm's Dynamic pm-AMM State & Solver:
/// Invariant: `(y - x) * Φ((y - x) / (L * √τ)) + L * √τ * φ((y - x) / (L * √τ)) - y = 0`
/// where `x` = YES reserve, `y` = NO reserve, `L` = liquidity scale, `τ = T - t` (normalized 0..=1).
#[derive(Clone, Debug, PartialEq)]
pub struct DynamicPmAmm {
    pub x_yes: f64,
    pub y_no: f64,
    pub liquidity_l: f64,
    pub tau: f64,
}

impl DynamicPmAmm {
    /// Initialize a balanced Dynamic pm-AMM pool at 50% probability (`x == y`).
    /// At `x = y`, `(0)*0.5 + L*√τ * φ(0) - y = 0 => x = y = L * √τ / √(2π)`.
    pub fn new_balanced(liquidity_l: f64, tau: f64) -> Self {
        let s = liquidity_l * tau.max(1e-6).sqrt();
        let reserve = s * norm_pdf(0.0);
        Self {
            x_yes: reserve,
            y_no: reserve,
            liquidity_l,
            tau: tau.max(1e-6),
        }
    }

    pub fn effective_scale(&self) -> f64 {
        self.liquidity_l * self.tau.max(1e-6).sqrt()
    }

    /// Current implied YES probability: `p = Φ((y - x) / (L * √τ))`
    pub fn yes_price(&self) -> f64 {
        let z = (self.y_no - self.x_yes) / self.effective_scale();
        norm_cdf(z).clamp(0.001, 0.999)
    }

    pub fn invariant_residual(&self) -> f64 {
        let s = self.effective_scale();
        let d = self.y_no - self.x_yes;
        let z = d / s;
        d * norm_cdf(z) + s * norm_pdf(z) - self.y_no
    }

    /// Given a new YES reserve `x_new` (e.g. trader removes YES or adds YES),
    /// solve for the new NO reserve `y_new` satisfying the pm-AMM invariant via Newton-Raphson.
    fn solve_y_for_x(&self, x_new: f64) -> f64 {
        let s = self.effective_scale();
        let mut y = self.y_no;
        for _ in 0..40 {
            let d = y - x_new;
            let z = d / s;
            let phi_cdf = norm_cdf(z);
            let f = d * phi_cdf + s * norm_pdf(z) - y;
            if f.abs() < 1e-11 {
                break;
            }
            // df/dy = Φ(z) - 1 (since d/dy [d*Φ(d/s) + s*φ(d/s)] = Φ(d/s) + z*φ(z) - z*φ(z) = Φ(z))
            let df = (phi_cdf - 1.0).min(-1e-6);
            y = (y - f / df).max(1e-9);
        }
        y
    }

    /// Given a new NO reserve `y_new`, solve for the new YES reserve `x_new` via Newton-Raphson.
    fn solve_x_for_y(&self, y_new: f64) -> f64 {
        let s = self.effective_scale();
        let mut x = self.x_yes;
        for _ in 0..40 {
            let d = y_new - x;
            let z = d / s;
            let phi_cdf = norm_cdf(z);
            let f = d * phi_cdf + s * norm_pdf(z) - y_new;
            if f.abs() < 1e-11 {
                break;
            }
            // df/dx = -Φ(z)
            let df = (-phi_cdf).min(-1e-6);
            x = (x - f / df).max(1e-9);
        }
        x
    }

    /// Swap USDC collateral to buy `yes_shares` out of the pool (mint complete sets `c`
    /// of YES+NO with USDC, deposit `c` NO into pool to receive `yes_shares` YES).
    /// Equivalently: user deposits `usdc_in` complete sets -> pool receives `usdc_in` NO and
    /// gives out `yes_out` YES so `x_new = x - (yes_out - usdc_in)`, `y_new = y + usdc_in`.
    /// Here we implement direct reserve swap: `buy_yes_with_no_in(no_in)` or `buy_yes_shares(usdc_cost)`!
    /// Returns `(usdc_cost, effective_avg_price, new_yes_price)`.
    pub fn buy_yes(&mut self, yes_shares: f64) -> Result<(f64, f64, f64), &'static str> {
        if yes_shares <= 0.0 {
            return Err("shares must be positive");
        }
        // Binary search USDC cost `c` such that minting `c` YES + `c` NO, adding `c` NO to pool,
        // and withdrawing `(yes_shares - c)` YES satisfies the invariant:
        // x_new = x - yes_shares + c, y_new = y + c.
        let mut lo = 0.0_f64;
        let mut hi = yes_shares;
        for _ in 0..60 {
            let mid = 0.5 * (lo + hi);
            let x_cand = self.x_yes - yes_shares + mid;
            if x_cand <= 1e-9 {
                lo = mid;
                continue;
            }
            let y_req = self.solve_y_for_x(x_cand);
            let y_supplied = self.y_no + mid;
            if y_supplied < y_req {
                lo = mid;
            } else {
                hi = mid;
            }
        }
        let cost = 0.5 * (lo + hi);
        self.x_yes = self.x_yes - yes_shares + cost;
        self.y_no = self.solve_y_for_x(self.x_yes);
        Ok((cost, cost / yes_shares, self.yes_price()))
    }

    /// Buy `no_shares` using USDC collateral (mint `c` complete sets, add `c` YES to pool,
    /// withdraw `no_shares - c` NO).
    pub fn buy_no(&mut self, no_shares: f64) -> Result<(f64, f64, f64), &'static str> {
        if no_shares <= 0.0 {
            return Err("shares must be positive");
        }
        let mut lo = 0.0_f64;
        let mut hi = no_shares;
        for _ in 0..60 {
            let mid = 0.5 * (lo + hi);
            let y_cand = self.y_no - no_shares + mid;
            if y_cand <= 1e-9 {
                lo = mid;
                continue;
            }
            let x_req = self.solve_x_for_y(y_cand);
            let x_supplied = self.x_yes + mid;
            if x_supplied < x_req {
                lo = mid;
            } else {
                hi = mid;
            }
        }
        let cost = 0.5 * (lo + hi);
        self.y_no = self.y_no - no_shares + cost;
        self.x_yes = self.solve_x_for_y(self.y_no);
        Ok((cost, cost / no_shares, self.yes_price()))
    }

    /// Re-scale liquidity reserves as time to expiry `tau` shrinks (`L * √τ`), keeping price invariant.
    pub fn advance_time(&mut self, new_tau: f64) {
        let ratio = (new_tau.max(1e-6) / self.tau.max(1e-6)).sqrt();
        self.x_yes *= ratio;
        self.y_no *= ratio;
        self.tau = new_tau.max(1e-6);
    }

    /// Expected Loss-Versus-Rebalancing `E[LVR_t] = V_0 / (2 * T)` (constant over time).
    pub fn expected_lvr_rate(&self, initial_value_v0: f64, total_horizon_t: f64) -> f64 {
        if total_horizon_t <= 0.0 {
            return 0.0;
        }
        initial_value_v0 / (2.0 * total_horizon_t)
    }
}
