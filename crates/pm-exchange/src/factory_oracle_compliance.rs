//! Rolling Crypto Factory, Modular OracleAggregator, Universal Yield Vault,
//! Tax CSV Export, Permissionless Market Rules Linter (250 USDC bond), and Compliance/Surveillance.

use std::collections::{HashMap, HashSet};

use crate::math::compute_twap;
use crate::position_manager::{MarketSpec, PositionManager};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CryptoAsset {
    Btc,
    Eth,
    Sol,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RollingInterval {
    Min5 = 300,
    Min15 = 900,
    Hour1 = 3600,
    Hour4 = 14400,
}

#[derive(Clone, Debug)]
pub struct RollingRound {
    pub market_id: u64,
    pub asset: CryptoAsset,
    pub interval: RollingInterval,
    pub open_ts_sec: u64,
    pub close_ts_sec: u64,
    pub open_twap: Option<f64>,
    pub close_twap: Option<f64>,
    pub resolved_up: Option<bool>,
}

/// Programmatic Rolling Factory:
/// Spawns deterministic rounds and pre-creates the next 3 upcoming rounds for MM quoting.
#[derive(Default)]
pub struct RollingCryptoFactory {
    pub next_market_id: u64,
    pub rounds: Vec<RollingRound>,
}

impl RollingCryptoFactory {
    pub fn new(start_market_id: u64) -> Self {
        Self {
            next_market_id: start_market_id,
            rounds: Vec::new(),
        }
    }

    pub fn ensure_upcoming_rounds(
        &mut self,
        pm: &mut PositionManager,
        asset: CryptoAsset,
        interval: RollingInterval,
        now_sec: u64,
        precreate_count: usize,
    ) -> Vec<u64> {
        let step = interval as u64;
        let current_open = (now_sec / step) * step;
        let mut created = Vec::new();

        for k in 0..=precreate_count {
            let open_ts = current_open + (k as u64) * step;
            let close_ts = open_ts + step;
            let exists = self.rounds.iter().any(|r| {
                r.asset == asset && r.interval == interval && r.open_ts_sec == open_ts
            });
            if !exists {
                let id = self.next_market_id;
                self.next_market_id += 1;
                let _ = pm.create_market(id, MarketSpec::Binary);
                self.rounds.push(RollingRound {
                    market_id: id,
                    asset,
                    interval,
                    open_ts_sec: open_ts,
                    close_ts_sec: close_ts,
                    open_twap: None,
                    close_twap: None,
                    resolved_up: None,
                });
                created.push(id);
            }
        }
        created
    }

    /// Settle opening and closing strikes using mandatory 60-second TWAP windows.
    pub fn settle_round_twap(
        &mut self,
        pm: &mut PositionManager,
        market_id: u64,
        spot_samples_ms: &[(u64, f64)],
    ) -> Result<bool, &'static str> {
        let round = self
            .rounds
            .iter_mut()
            .find(|r| r.market_id == market_id)
            .ok_or("round not found")?;

        let open_twap = compute_twap(spot_samples_ms, round.open_ts_sec * 1000, 60_000)
            .ok_or("missing open TWAP samples")?;
        let close_twap = compute_twap(spot_samples_ms, round.close_ts_sec * 1000, 60_000)
            .ok_or("missing close TWAP samples")?;

        let up = close_twap > open_twap;
        round.open_twap = Some(open_twap);
        round.close_twap = Some(close_twap);
        round.resolved_up = Some(up);
        pm.resolve_market(market_id, if up { 1.0 } else { 0.0 })?;
        Ok(up)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MarketCategory {
    CryptoUpDown,
    SportsMacroSec,
    PoliticsSubjective,
}

#[derive(Clone, Debug)]
pub enum OracleProof {
    TwapStream {
        open_twap: f64,
        close_twap: f64,
        signer: String,
    },
    ZkTlsProof {
        source_url: String,
        proof_hash: String,
        outcome_value: f64,
    },
    CommitteeVote {
        arbiter: String,
        outcome_value: f64,
        appeals_window_closed: bool,
    },
}

/// Modular OracleAggregator routing each category to its strongest verification rail.
#[derive(Default)]
pub struct OracleAggregator {
    pub market_categories: HashMap<u64, MarketCategory>,
    pub trusted_committee: HashSet<String>,
    /// Tracks which users hold open positions in a market (conflict-checked against arbitration).
    pub open_position_holders: HashMap<u64, HashSet<String>>,
}

impl OracleAggregator {
    pub fn register_market(&mut self, market_id: u64, category: MarketCategory) {
        self.market_categories.insert(market_id, category);
    }

    pub fn record_position_holder(&mut self, market_id: u64, trader: &str) {
        self.open_position_holders
            .entry(market_id)
            .or_default()
            .insert(trader.to_string());
    }

    pub fn verify_and_resolve(
        &self,
        pm: &mut PositionManager,
        market_id: u64,
        proof: OracleProof,
    ) -> Result<f64, &'static str> {
        let cat = self
            .market_categories
            .get(&market_id)
            .ok_or("market category not registered")?;

        let settled_val = match (cat, proof) {
            (
                MarketCategory::CryptoUpDown,
                OracleProof::TwapStream {
                    open_twap,
                    close_twap,
                    signer,
                },
            ) => {
                if signer.is_empty() || open_twap <= 0.0 || close_twap <= 0.0 {
                    return Err("invalid TWAP stream proof");
                }
                if close_twap > open_twap { 1.0 } else { 0.0 }
            }
            (
                MarketCategory::SportsMacroSec,
                OracleProof::ZkTlsProof {
                    source_url,
                    proof_hash,
                    outcome_value,
                },
            ) => {
                if !source_url.starts_with("https://") || proof_hash.len() < 8 {
                    return Err("invalid zkTLS HTTPS proof");
                }
                outcome_value
            }
            (
                MarketCategory::PoliticsSubjective,
                OracleProof::CommitteeVote {
                    arbiter,
                    outcome_value,
                    appeals_window_closed,
                },
            ) => {
                if !self.trusted_committee.contains(&arbiter) {
                    return Err("arbiter not in vetted committee");
                }
                if self
                    .open_position_holders
                    .get(&market_id)
                    .map_or(false, |set| set.contains(&arbiter))
                {
                    return Err("conflict of interest: arbiter holds position in market");
                }
                if !appeals_window_closed {
                    return Err("appeals window still open");
                }
                outcome_value
            }
            _ => return Err("proof type does not match market category oracle rail"),
        };

        pm.resolve_market(market_id, settled_val)?;
        Ok(settled_val)
    }
}

/// Universal T-Bill Yield Vault (~3.8% APY) across both idle USDC and open position collateral.
pub fn compute_universal_yield(
    idle_usdc: f64,
    open_position_collateral_usdc: f64,
    apy: f64,
    days: f64,
) -> f64 {
    if days <= 0.0 || apy <= 0.0 {
        return 0.0;
    }
    (idle_usdc.max(0.0) + open_position_collateral_usdc.max(0.0)) * apy * (days / 365.0)
}

#[derive(Clone, Debug)]
pub struct TaxLedgerRow {
    pub ts_iso: String,
    pub action: String, // MINT | MERGE | COMPLEMENTARY | REDEEM | FEE | REBATE | YIELD
    pub market_id: u64,
    pub shares: f64,
    pub price_usdc: f64,
    pub cash_delta_usdc: f64,
    pub fee_usdc: f64,
    pub rebate_usdc: f64,
}

pub fn export_tax_csv(rows: &[TaxLedgerRow]) -> String {
    let mut out = String::from("timestamp,action,market_id,shares,price_usdc,cash_delta_usdc,fee_usdc,rebate_usdc\n");
    for r in rows {
        out.push_str(&format!(
            "{},{},{},{:.4},{:.4},{:.4},{:.4},{:.4}\n",
            r.ts_iso, r.action, r.market_id, r.shares, r.price_usdc, r.cash_delta_usdc, r.fee_usdc, r.rebate_usdc
        ));
    }
    out
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LintResult {
    pub passed: bool,
    pub warnings: Vec<String>,
}

/// AI-assisted / deterministic Rules Linter for Permissionless Market Creators (250 USDC bond).
pub fn lint_market_rules(title: &str, resolution_rules: &str, source_url: &str) -> LintResult {
    let mut warnings = Vec::new();
    let lower_rules = resolution_rules.to_lowercase();

    if title.trim().len() < 12 || !title.trim().ends_with('?') {
        warnings.push("Title should be a clear, specific question ending with '?'.".into());
    }
    if !lower_rules.contains("utc") && !lower_rules.contains("timestamp") {
        warnings.push("Resolution rules must specify an exact UTC cutoff date/time.".into());
    }
    if !source_url.starts_with("https://") {
        warnings.push("Resolution source must be a verifiable HTTPS endpoint or oracle feed.".into());
    }
    let subjective_terms = ["probably", "likely", "feels", "vibes", "generally considered"];
    for term in subjective_terms {
        if lower_rules.contains(term) {
            warnings.push(format!("Ambiguous subjective term detected: '{term}'."));
        }
    }
    LintResult {
        passed: warnings.is_empty(),
        warnings,
    }
}

/// 48-hour Withdrawal Whitelist + Geoblocking + Wash-Trading Surveillance.
#[derive(Default)]
pub struct ComplianceGuard {
    pub restricted_jurisdictions: HashSet<String>,
    pub sanctioned_addresses: HashSet<String>,
    /// `(trader, address) -> unlock_ts_sec` (48h = 172_800s timelock)
    pub withdrawal_whitelist: HashMap<(String, String), u64>,
}

impl ComplianceGuard {
    pub fn new_global_crypto_native() -> Self {
        let restricted = ["US", "UK", "IN", "SG", "AU", "DE", "FR"]
            .into_iter()
            .map(String::from)
            .collect();
        Self {
            restricted_jurisdictions: restricted,
            sanctioned_addresses: HashSet::new(),
            withdrawal_whitelist: HashMap::new(),
        }
    }

    pub fn check_access(&self, country_code: &str, wallet: &str) -> Result<(), &'static str> {
        if self.sanctioned_addresses.contains(wallet) {
            return Err("OFAC sanctioned address blocked");
        }
        if self.restricted_jurisdictions.contains(&country_code.to_uppercase()) {
            return Err("Restricted jurisdiction geoblocked");
        }
        Ok(())
    }

    pub fn request_whitelist(&mut self, trader: &str, dest_wallet: &str, now_sec: u64) -> u64 {
        let unlock = now_sec + 48 * 3600;
        self.withdrawal_whitelist
            .insert((trader.to_string(), dest_wallet.to_string()), unlock);
        unlock
    }

    pub fn can_withdraw(&self, trader: &str, dest_wallet: &str, now_sec: u64) -> bool {
        self.withdrawal_whitelist
            .get(&(trader.to_string(), dest_wallet.to_string()))
            .map_or(false, |&unlock| now_sec >= unlock)
    }

    /// Detect potential wash trading (rapid round-trip reversals by same trader within 10s).
    pub fn detect_wash_trade(
        &self,
        recent_trades: &[(String, bool, f64, u64)], // (trader, is_buy, shares, ts_ms)
        trader: &str,
        is_buy: bool,
        shares: f64,
        now_ms: u64,
    ) -> bool {
        recent_trades.iter().any(|(t, prev_buy, prev_shares, ts)| {
            t == trader
                && *prev_buy != is_buy
                && (prev_shares - shares).abs() < 1e-6
                && now_ms.saturating_sub(*ts) <= 10_000
        })
    }
}
