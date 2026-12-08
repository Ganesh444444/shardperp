//! Unified Position Manager (ERC-1155 / SPL bit-packed TokenId):
//! Supports Binary, NegRisk (mutually exclusive N-outcome), and Scalar (linear [L, U]) modules.

use std::collections::HashMap;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum ModuleType {
    Binary = 0,
    NegRisk = 1,
    Scalar = 2,
}

impl ModuleType {
    pub fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::Binary),
            1 => Some(Self::NegRisk),
            2 => Some(Self::Scalar),
            _ => None,
        }
    }
}

/// Bit-packed 128-bit `TokenId`:
/// - bits 64..127: `market_id` (64 bits)
/// - bits 56..63: `module_type` (8 bits)
/// - bits 16..55: reserved (40 bits)
/// - bits 0..15: `outcome_index` (16 bits; e.g., YES=0/NO=1 for Binary, 0..2N-1 for NegRisk, LONG=0/SHORT=1 for Scalar)
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct TokenId(pub u128);

impl TokenId {
    pub fn pack(market_id: u64, module: ModuleType, outcome_index: u16) -> Self {
        let packed = ((market_id as u128) << 64)
            | ((module as u128) << 56)
            | (outcome_index as u128);
        Self(packed)
    }

    pub fn unpack(self) -> (u64, Option<ModuleType>, u16) {
        let market_id = (self.0 >> 64) as u64;
        let module_u8 = ((self.0 >> 56) & 0xff) as u8;
        let outcome_index = (self.0 & 0xffff) as u16;
        (market_id, ModuleType::from_u8(module_u8), outcome_index)
    }
}

#[derive(Clone, Debug)]
pub enum MarketSpec {
    Binary,
    NegRisk { outcome_count: u16 },
    Scalar { lower_bound: f64, upper_bound: f64 },
}

#[derive(Clone, Debug)]
pub struct ManagedMarket {
    pub market_id: u64,
    pub spec: MarketSpec,
    pub vault_usdc: f64,
    pub resolved: bool,
    /// For Binary: 0=YES, 1=NO. For NegRisk: winning candidate index. For Scalar: final price.
    pub settlement_value: Option<f64>,
}

#[derive(Default, Debug)]
pub struct PositionManager {
    pub markets: HashMap<u64, ManagedMarket>,
    /// Balances keyed by `(trader_id, TokenId)`
    pub balances: HashMap<(String, TokenId), f64>,
    /// Native USDC balances per trader
    pub usdc_balances: HashMap<String, f64>,
}

impl PositionManager {
    pub fn deposit_usdc(&mut self, trader: &str, amount: f64) {
        *self.usdc_balances.entry(trader.to_string()).or_insert(0.0) += amount;
    }

    pub fn usdc_of(&self, trader: &str) -> f64 {
        *self.usdc_balances.get(trader).unwrap_or(&0.0)
    }

    pub fn balance_of(&self, trader: &str, token_id: TokenId) -> f64 {
        *self
            .balances
            .get(&(trader.to_string(), token_id))
            .unwrap_or(&0.0)
    }

    pub fn create_market(&mut self, market_id: u64, spec: MarketSpec) -> Result<(), &'static str> {
        if self.markets.contains_key(&market_id) {
            return Err("market already exists");
        }
        if let MarketSpec::NegRisk { outcome_count } = spec {
            if outcome_count < 2 {
                return Err("NegRisk requires >= 2 outcomes");
            }
        }
        if let MarketSpec::Scalar {
            lower_bound,
            upper_bound,
        } = spec
        {
            if upper_bound <= lower_bound {
                return Err("Scalar upper bound must exceed lower bound");
            }
        }
        self.markets.insert(
            market_id,
            ManagedMarket {
                market_id,
                spec,
                vault_usdc: 0.0,
                resolved: false,
                settlement_value: None,
            },
        );
        Ok(())
    }

    /// Mint 1 YES + 1 NO (or 1 LONG + 1 SHORT for Scalar) per $1.00 native USDC collateral.
    pub fn split_binary_or_scalar(
        &mut self,
        trader: &str,
        market_id: u64,
        shares: f64,
    ) -> Result<(TokenId, TokenId), &'static str> {
        if shares <= 0.0 || self.usdc_of(trader) < shares {
            return Err("insufficient USDC or invalid shares");
        }
        let module = match &self.markets.get(&market_id).ok_or("unknown market")?.spec {
            MarketSpec::Binary => ModuleType::Binary,
            MarketSpec::Scalar { .. } => ModuleType::Scalar,
            MarketSpec::NegRisk { .. } => return Err("use NegRisk operations for NegRisk markets"),
        };

        *self.usdc_balances.get_mut(trader).unwrap() -= shares;
        self.markets.get_mut(&market_id).unwrap().vault_usdc += shares;

        let t0 = TokenId::pack(market_id, module, 0);
        let t1 = TokenId::pack(market_id, module, 1);
        *self.balances.entry((trader.to_string(), t0)).or_insert(0.0) += shares;
        *self.balances.entry((trader.to_string(), t1)).or_insert(0.0) += shares;
        Ok((t0, t1))
    }

    /// NegRisk Module: Convert `amount` NO shares of `outcome_index` into `amount` YES shares
    /// on every OTHER `(N - 1)` mutually exclusive outcome!
    /// (Because in an N-candidate partition, `NO_k = sum_{j != k} YES_j`, unlocking up to ~9.5x capital efficiency.)
    pub fn convert_negrisk_no_to_yes(
        &mut self,
        trader: &str,
        market_id: u64,
        outcome_index: u16,
        amount: f64,
    ) -> Result<Vec<TokenId>, &'static str> {
        let outcome_count = match &self.markets.get(&market_id).ok_or("unknown market")?.spec {
            MarketSpec::NegRisk { outcome_count } => *outcome_count,
            _ => return Err("not a NegRisk market"),
        };
        if outcome_index >= outcome_count || amount <= 0.0 {
            return Err("invalid outcome index or amount");
        }

        // NegRisk outcome encoding: YES_i = 2*i, NO_i = 2*i + 1
        let no_token = TokenId::pack(market_id, ModuleType::NegRisk, outcome_index * 2 + 1);
        let held = self.balance_of(trader, no_token);
        if held + 1e-9 < amount {
            return Err("insufficient NO shares for NegRisk conversion");
        }
        *self
            .balances
            .entry((trader.to_string(), no_token))
            .or_insert(0.0) = (held - amount).max(0.0);

        let mut minted_yes = Vec::with_capacity((outcome_count - 1) as usize);
        for j in 0..outcome_count {
            if j == outcome_index {
                continue;
            }
            let yes_j = TokenId::pack(market_id, ModuleType::NegRisk, j * 2);
            *self
                .balances
                .entry((trader.to_string(), yes_j))
                .or_insert(0.0) += amount;
            minted_yes.push(yes_j);
        }
        Ok(minted_yes)
    }

    /// Mint 1 YES + 1 NO for a specific NegRisk outcome `outcome_index` using `$1.00` USDC.
    pub fn split_negrisk_pair(
        &mut self,
        trader: &str,
        market_id: u64,
        outcome_index: u16,
        shares: f64,
    ) -> Result<(TokenId, TokenId), &'static str> {
        let outcome_count = match &self.markets.get(&market_id).ok_or("unknown market")?.spec {
            MarketSpec::NegRisk { outcome_count } => *outcome_count,
            _ => return Err("not a NegRisk market"),
        };
        if outcome_index >= outcome_count || shares <= 0.0 || self.usdc_of(trader) < shares {
            return Err("invalid NegRisk split");
        }
        *self.usdc_balances.get_mut(trader).unwrap() -= shares;
        self.markets.get_mut(&market_id).unwrap().vault_usdc += shares;

        let yes_tok = TokenId::pack(market_id, ModuleType::NegRisk, outcome_index * 2);
        let no_tok = TokenId::pack(market_id, ModuleType::NegRisk, outcome_index * 2 + 1);
        *self
            .balances
            .entry((trader.to_string(), yes_tok))
            .or_insert(0.0) += shares;
        *self
            .balances
            .entry((trader.to_string(), no_tok))
            .or_insert(0.0) += shares;
        Ok((yes_tok, no_tok))
    }

    /// Resolve Binary (value 1.0 = YES, 0.0 = NO), NegRisk (winning outcome index),
    /// or Scalar (final settled underlying price).
    pub fn resolve_market(&mut self, market_id: u64, value: f64) -> Result<(), &'static str> {
        let m = self.markets.get_mut(&market_id).ok_or("unknown market")?;
        if m.resolved {
            return Err("already resolved");
        }
        m.resolved = true;
        m.settlement_value = Some(value);
        Ok(())
    }

    /// Compute payout per share for a given `TokenId` after resolution.
    pub fn settlement_payout_per_share(&self, token_id: TokenId) -> Result<f64, &'static str> {
        let (market_id, module_opt, outcome_idx) = token_id.unpack();
        let module = module_opt.ok_or("invalid module")?;
        let m = self.markets.get(&market_id).ok_or("unknown market")?;
        let val = m.settlement_value.ok_or("not resolved")?;

        match (&m.spec, module) {
            (MarketSpec::Binary, ModuleType::Binary) => {
                let yes_won = val >= 0.5;
                Ok(match outcome_idx {
                    0 => if yes_won { 1.0 } else { 0.0 },
                    1 => if yes_won { 0.0 } else { 1.0 },
                    _ => 0.0,
                })
            }
            (
                MarketSpec::Scalar {
                    lower_bound,
                    upper_bound,
                },
                ModuleType::Scalar,
            ) => {
                let long_pay = ((val - lower_bound) / (upper_bound - lower_bound)).clamp(0.0, 1.0);
                Ok(match outcome_idx {
                    0 => long_pay,
                    1 => 1.0 - long_pay,
                    _ => 0.0,
                })
            }
            (MarketSpec::NegRisk { .. }, ModuleType::NegRisk) => {
                let winner = val.round() as u16;
                let cand = outcome_idx / 2;
                let is_no = outcome_idx % 2 == 1;
                if is_no {
                    Ok(if cand != winner { 1.0 } else { 0.0 })
                } else {
                    Ok(if cand == winner { 1.0 } else { 0.0 })
                }
            }
            _ => Err("module mismatch"),
        }
    }

    /// Redeem all shares of `token_id` held by `trader` after market resolution.
    pub fn redeem(&mut self, trader: &str, token_id: TokenId) -> Result<f64, &'static str> {
        let per_share = self.settlement_payout_per_share(token_id)?;
        let shares = self.balance_of(trader, token_id);
        if shares <= 0.0 {
            return Ok(0.0);
        }
        let payout = shares * per_share;
        self.balances.insert((trader.to_string(), token_id), 0.0);
        let (market_id, _, _) = token_id.unpack();
        if let Some(m) = self.markets.get_mut(&market_id) {
            m.vault_usdc = (m.vault_usdc - payout).max(0.0);
        }
        self.deposit_usdc(trader, payout);
        Ok(payout)
    }
}
