//! Gaussian Copula Joint Outcome Pricing Engine for Bundles (`IDEA 1`).
//!
//! Computes:
//!   P(A_1 ∧ A_2 ∧ ... ∧ A_N) = Φ_N(Φ⁻¹(p_1), ..., Φ⁻¹(p_N); Σ)
//! for 2 <= N <= 5 binary events using Cholesky decomposition and Genz's
//! separation-of-variables transform integrated via deterministic Halton QMC.

pub const MAX_EVENTS: usize = 5;
pub const MIN_EVENTS: usize = 2;
pub const SCALE: i64 = 1_000_000;

#[derive(Clone, Debug, PartialEq)]
pub enum BundleError {
    InvalidEventCount(usize),
    InvalidProbability(f64),
    DimensionMismatch,
    NonSymmetricMatrix,
    InvalidDiagonal,
    CorrelationOutOfRange(f64),
    NotPositiveDefinite,
    InsufficientShares,
    AlreadyResolved,
    NotResolved,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BundleStatus {
    Active,
    Resolved,
}

#[derive(Clone, Debug)]
pub struct BundleMarket {
    pub id: u64,
    pub cluster_id: u64,
    pub event_ids: Vec<u64>,
    pub marginal_probs: Vec<f64>,
    pub correlation_matrix: Vec<Vec<f64>>,
    pub bundle_price: f64,
    pub total_shares: u64,
    pub status: BundleStatus,
    pub resolved_all_yes: Option<bool>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct BundleComparison {
    pub naive_joint_prob: f64,
    pub correlated_joint_prob: f64,
    pub pricing_gap: f64,
    pub separate_legs_collateral: f64,
    pub bundle_collateral: f64,
    pub max_payout: f64,
    pub capital_efficiency: f64,
}

/// Standard normal CDF Φ(x) using Abramowitz & Stegun 7.1.26 erf approximation
/// (max error < 1.5e-7, zero external dependencies).
pub fn norm_cdf(x: f64) -> f64 {
    if x.is_nan() {
        return f64::NAN;
    }
    if x <= -10.0 {
        return 0.0;
    }
    if x >= 10.0 {
        return 1.0;
    }
    0.5 * (1.0 + erf_approx(x / std::f64::consts::SQRT_2))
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

/// Inverse standard normal CDF Φ⁻¹(p) using Peter Acklam's rational approximation.
pub fn norm_inv(p_in: f64) -> f64 {
    let p = p_in.clamp(1e-12, 1.0 - 1e-12);
    const A: [f64; 6] = [
        -3.969683028665376e+01,
        2.209460984245205e+02,
        -2.759285104469687e+02,
        1.383577518672690e+02,
        -3.066479806614716e+01,
        2.506628277459239e+00,
    ];
    const B: [f64; 5] = [
        -5.447609879822406e+01,
        1.615858368580409e+02,
        -1.556989798598866e+02,
        6.680131188771972e+01,
        -1.328068155288572e+01,
    ];
    const C: [f64; 6] = [
        -7.784894002430293e-03,
        -3.223964580411365e-01,
        -2.400758277161838e+00,
        -2.549732539343734e+00,
        4.374664141464968e+00,
        2.938163982698783e+00,
    ];
    const D: [f64; 4] = [
        7.784695709041462e-03,
        3.224671290700398e-01,
        2.445134137142996e+00,
        3.754408661907416e+00,
    ];

    let plow = 0.02425;
    let phigh = 1.0 - plow;

    if p < plow {
        let q = (-2.0 * p.ln()).sqrt();
        (((((C[0] * q + C[1]) * q + C[2]) * q + C[3]) * q + C[4]) * q + C[5])
            / ((((D[0] * q + D[1]) * q + D[2]) * q + D[3]) * q + 1.0)
    } else if p <= phigh {
        let q = p - 0.5;
        let r = q * q;
        (((((A[0] * r + A[1]) * r + A[2]) * r + A[3]) * r + A[4]) * r + A[5]) * q
            / (((((B[0] * r + B[1]) * r + B[2]) * r + B[3]) * r + B[4]) * r + 1.0)
    } else {
        let q = (-2.0 * (1.0 - p).ln()).sqrt();
        -(((((C[0] * q + C[1]) * q + C[2]) * q + C[3]) * q + C[4]) * q + C[5])
            / ((((D[0] * q + D[1]) * q + D[2]) * q + D[3]) * q + 1.0)
    }
}

/// Validates and computes lower-triangular Cholesky factor `L` such that `Σ = L L^T`.
pub fn cholesky_correlation(corr: &[Vec<f64>]) -> Result<Vec<Vec<f64>>, BundleError> {
    let n = corr.len();
    if !(MIN_EVENTS..=MAX_EVENTS).contains(&n) {
        return Err(BundleError::InvalidEventCount(n));
    }
    for (i, row) in corr.iter().enumerate() {
        if row.len() != n {
            return Err(BundleError::DimensionMismatch);
        }
        if (row[i] - 1.0).abs() > 1e-6 {
            return Err(BundleError::InvalidDiagonal);
        }
        for j in 0..n {
            let val = row[j];
            if !(-1.0..=1.0).contains(&val) || val.is_nan() {
                return Err(BundleError::CorrelationOutOfRange(val));
            }
            if (val - corr[j][i]).abs() > 1e-6 {
                return Err(BundleError::NonSymmetricMatrix);
            }
        }
    }

    let mut l = vec![vec![0.0_f64; n]; n];
    for i in 0..n {
        for j in 0..=i {
            let mut sum = 0.0;
            for k in 0..j {
                sum += l[i][k] * l[j][k];
            }
            if i == j {
                let diag = corr[i][i] - sum;
                if diag <= 1e-10 {
                    return Err(BundleError::NotPositiveDefinite);
                }
                l[i][j] = diag.sqrt();
            } else {
                l[i][j] = (corr[i][j] - sum) / l[j][j];
            }
        }
    }
    Ok(l)
}

fn halton(mut idx: usize, base: usize) -> f64 {
    let mut f = 1.0;
    let mut r = 0.0;
    let b = base as f64;
    while idx > 0 {
        f /= b;
        r += f * ((idx % base) as f64);
        idx /= base;
    }
    r
}

/// Genz's (1992) separation-of-variables numerical integration for the N-dimensional
/// Gaussian copula joint probability `P(X_1 <= b_1, ..., X_N <= b_N)` where `b_i = Φ⁻¹(p_i)`.
pub fn gaussian_copula_joint_prob(
    probs: &[f64],
    corr: &[Vec<f64>],
    samples: usize,
) -> Result<f64, BundleError> {
    let n = probs.len();
    if !(MIN_EVENTS..=MAX_EVENTS).contains(&n) {
        return Err(BundleError::InvalidEventCount(n));
    }
    if corr.len() != n {
        return Err(BundleError::DimensionMismatch);
    }
    for &p in probs {
        if !(0.0..=1.0).contains(&p) || p.is_nan() {
            return Err(BundleError::InvalidProbability(p));
        }
        if p == 0.0 {
            return Ok(0.0);
        }
    }

    let l = cholesky_correlation(corr)?;
    let b: Vec<f64> = probs.iter().map(|&p| norm_inv(p)).collect();
    let primes = [2usize, 3, 5, 7, 11];

    let mut total = 0.0;
    for s in 1..=samples {
        let mut e = norm_cdf(b[0] / l[0][0]);
        let mut prod = e;
        let mut y = [0.0_f64; MAX_EVENTS];

        for i in 1..n {
            let u = halton(s, primes[i - 1]);
            let w = (u * e).clamp(1e-12, 1.0 - 1e-12);
            y[i - 1] = norm_inv(w);

            let mut dot = 0.0;
            for j in 0..i {
                dot += l[i][j] * y[j];
            }
            e = norm_cdf((b[i] - dot) / l[i][i]);
            prod *= e;
        }
        total += prod;
    }

    // Clamp strictly within Fréchet-Hoeffding bounds [max(0, sum(p) - (n-1)), min(p_i)]
    let frechet_upper = probs.iter().copied().fold(1.0_f64, f64::min);
    let frechet_lower = (probs.iter().sum::<f64>() - ((n - 1) as f64)).max(0.0);
    let est = (total / (samples as f64)).clamp(frechet_lower, frechet_upper);
    Ok(est)
}

impl BundleMarket {
    pub fn new(
        id: u64,
        cluster_id: u64,
        event_ids: Vec<u64>,
        marginal_probs: Vec<f64>,
        correlation_matrix: Vec<Vec<f64>>,
    ) -> Result<Self, BundleError> {
        if event_ids.len() != marginal_probs.len() {
            return Err(BundleError::DimensionMismatch);
        }
        let bundle_price = gaussian_copula_joint_prob(&marginal_probs, &correlation_matrix, 8192)?;
        Ok(Self {
            id,
            cluster_id,
            event_ids,
            marginal_probs,
            correlation_matrix,
            bundle_price,
            total_shares: 0,
            status: BundleStatus::Active,
            resolved_all_yes: None,
        })
    }

    pub fn update_correlation(
        &mut self,
        new_marginals: Option<Vec<f64>>,
        new_matrix: Vec<Vec<f64>>,
    ) -> Result<f64, BundleError> {
        if self.status != BundleStatus::Active {
            return Err(BundleError::AlreadyResolved);
        }
        if let Some(m) = new_marginals {
            if m.len() != self.event_ids.len() {
                return Err(BundleError::DimensionMismatch);
            }
            self.marginal_probs = m;
        }
        let price = gaussian_copula_joint_prob(&self.marginal_probs, &new_matrix, 8192)?;
        self.correlation_matrix = new_matrix;
        self.bundle_price = price;
        Ok(price)
    }

    pub fn buy_bundle(&mut self, shares: u64) -> Result<f64, BundleError> {
        if self.status != BundleStatus::Active {
            return Err(BundleError::AlreadyResolved);
        }
        self.total_shares = self.total_shares.saturating_add(shares);
        Ok((shares as f64) * self.bundle_price)
    }

    pub fn sell_bundle(&mut self, shares: u64) -> Result<f64, BundleError> {
        if self.status != BundleStatus::Active {
            return Err(BundleError::AlreadyResolved);
        }
        if shares > self.total_shares {
            return Err(BundleError::InsufficientShares);
        }
        self.total_shares -= shares;
        Ok((shares as f64) * self.bundle_price)
    }

    pub fn resolve_bundle(&mut self, outcomes: &[bool]) -> Result<bool, BundleError> {
        if self.status != BundleStatus::Active {
            return Err(BundleError::AlreadyResolved);
        }
        if outcomes.len() != self.event_ids.len() {
            return Err(BundleError::DimensionMismatch);
        }
        let all_yes = outcomes.iter().all(|&o| o);
        self.status = BundleStatus::Resolved;
        self.resolved_all_yes = Some(all_yes);
        Ok(all_yes)
    }

    pub fn payout_for_shares(&self, shares: u64) -> Result<f64, BundleError> {
        let all_yes = self.resolved_all_yes.ok_or(BundleError::NotResolved)?;
        Ok(if all_yes { shares as f64 } else { 0.0 })
    }

    pub fn compare_joint_vs_separate(&self, shares: u64) -> BundleComparison {
        let naive_joint_prob: f64 = self.marginal_probs.iter().product();
        let correlated_joint_prob = self.bundle_price;
        let separate_legs_collateral: f64 =
            (shares as f64) * self.marginal_probs.iter().sum::<f64>();
        let bundle_collateral = (shares as f64) * correlated_joint_prob;
        let max_payout = shares as f64;
        let capital_efficiency = if bundle_collateral > 0.0 {
            separate_legs_collateral / bundle_collateral
        } else {
            f64::INFINITY
        };

        BundleComparison {
            naive_joint_prob,
            correlated_joint_prob,
            pricing_gap: correlated_joint_prob - naive_joint_prob,
            separate_legs_collateral,
            bundle_collateral,
            max_payout,
            capital_efficiency,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn uniform_corr(n: usize, rho: f64) -> Vec<Vec<f64>> {
        (0..n)
            .map(|i| (0..n).map(|j| if i == j { 1.0 } else { rho }).collect())
            .collect()
    }

    #[test]
    fn test_macro_worked_example_genz_accuracy() {
        let probs = vec![0.60, 0.40, 0.30];

        // Independent: rho = 0 -> 0.60 * 0.40 * 0.30 = 0.0720
        let indep = gaussian_copula_joint_prob(&probs, &uniform_corr(3, 0.0), 8192).unwrap();
        assert!((indep - 0.0720).abs() < 1e-4, "indep={indep}");

        // Correlated: rho = 0.50 pairwise -> ~0.1696 via Genz MVNCDF
        let bundle = BundleMarket::new(1, 1, vec![1, 2, 3], probs.clone(), uniform_corr(3, 0.50))
            .unwrap();
        assert!(
            (bundle.bundle_price - 0.169555).abs() < 5e-4,
            "price={}",
            bundle.bundle_price
        );

        let cmp = bundle.compare_joint_vs_separate(100);
        assert!((cmp.naive_joint_prob - 0.072).abs() < 1e-9);
        assert!((cmp.separate_legs_collateral - 130.0).abs() < 1e-9);
        assert!((cmp.bundle_collateral - 16.9555).abs() < 0.05);
        assert!(cmp.capital_efficiency > 7.5 && cmp.capital_efficiency < 7.8);

        // Near-perfect positive correlation -> min(0.60, 0.40, 0.30) = 0.30
        let pos = gaussian_copula_joint_prob(&probs, &uniform_corr(3, 0.999), 8192).unwrap();
        assert!((pos - 0.30).abs() < 2e-3, "pos={pos}");
    }

    #[test]
    fn test_bivariate_frechet_bounds() {
        let probs = vec![0.60, 0.50];
        // rho = -0.999 -> max(0, 0.6 + 0.5 - 1) = 0.10
        let neg = gaussian_copula_joint_prob(&probs, &uniform_corr(2, -0.999), 8192).unwrap();
        assert!((neg - 0.10).abs() < 2e-3, "neg={neg}");
    }

    #[test]
    fn test_rejects_non_psd_matrix() {
        // Pairwise -0.8 on 3x3 has min eigenvalue 1 - 0.8*2? Wait: 1 + 2*(-0.8) = -0.6 -> NOT PSD!
        let bad = uniform_corr(3, -0.8);
        let err = cholesky_correlation(&bad).unwrap_err();
        assert_eq!(err, BundleError::NotPositiveDefinite);
    }

    #[test]
    fn test_buy_sell_early_exit_and_resolution() {
        let mut bundle = BundleMarket::new(
            7,
            1,
            vec![10, 11, 12],
            vec![0.60, 0.40, 0.30],
            uniform_corr(3, 0.50),
        )
        .unwrap();

        let cost = bundle.buy_bundle(100).unwrap();
        assert!(cost > 16.9 && cost < 17.05);
        assert_eq!(bundle.total_shares, 100);

        // Correlation rises -> bundle price rises -> early exit sell 40 shares at profit
        let new_price = bundle
            .update_correlation(None, uniform_corr(3, 0.70))
            .unwrap();
        assert!(new_price > 0.20);
        let exit_proceeds = bundle.sell_bundle(40).unwrap();
        assert!(exit_proceeds > 40.0 * 0.20);
        assert_eq!(bundle.total_shares, 60);

        // Resolve all YES -> remaining 60 shares pay $60.00
        let won = bundle.resolve_bundle(&[true, true, true]).unwrap();
        assert!(won);
        assert_eq!(bundle.payout_for_shares(60).unwrap(), 60.0);
    }
}
