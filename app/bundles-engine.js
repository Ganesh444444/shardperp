/**
 * Bundles Gaussian Copula Engine (JS mirror of crates/bundles-engine/src/lib.rs).
 * Uses Genz (1992) separation-of-variables transform + Halton QMC for N = 2..=5.
 */

export const BUNDLE_CLUSTERS = [
  {
    id: 'macro-2027',
    title: 'US Macro Events 2027',
    subtitle: 'Section 1.5 Worked Example · Correlated Fed, CPI & Equity Cluster',
    defaultRho: 0.5,
    events: [
      { id: 101, label: 'Fed cuts rates by June', prob: 0.60, included: true },
      { id: 102, label: 'CPI falls below 3%', prob: 0.40, included: true },
      { id: 103, label: 'S&P 500 up 10%', prob: 0.30, included: true },
      { id: 104, label: '10Y Treasury < 3.75%', prob: 0.45, included: false },
      { id: 105, label: 'Unemployment < 4.5%', prob: 0.55, included: false },
    ],
  },
  {
    id: 'election-2028',
    title: 'US Election Sweep 2028',
    subtitle: 'Coattail Correlation Cluster · White House + Congress',
    defaultRho: 0.6,
    events: [
      { id: 201, label: 'Party wins White House', prob: 0.48, included: true },
      { id: 202, label: 'Party wins Senate', prob: 0.52, included: true },
      { id: 203, label: 'Party wins House', prob: 0.45, included: true },
      { id: 204, label: 'National turnout > 65%', prob: 0.55, included: false },
    ],
  },
  {
    id: 'solana-macro-2027',
    title: 'Crypto & Liquidity 2027',
    subtitle: 'Rates + Digital Assets Correlation Cluster',
    defaultRho: 0.55,
    events: [
      { id: 301, label: 'Fed cuts >= 50 bps', prob: 0.55, included: true },
      { id: 302, label: 'SOL finishes > $300', prob: 0.35, included: true },
      { id: 303, label: 'Stablecoin supply > $300B', prob: 0.50, included: true },
    ],
  },
];

function erfApprox(x) {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * ax);
  const y =
    1 -
    (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t +
      0.254829592) *
      t) *
      Math.exp(-ax * ax);
  return sign * y;
}

export function normCdf(x) {
  if (x <= -10) return 0;
  if (x >= 10) return 1;
  return 0.5 * (1 + erfApprox(x / Math.SQRT2));
}

export function normInv(pIn) {
  const p = Math.min(1 - 1e-12, Math.max(1e-12, pIn));
  const a = [
    -3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2,
    1.383577518672690e2, -3.066479806614716e1, 2.506628277459239e0,
  ];
  const b = [
    -5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2,
    6.680131188771972e1, -1.328068155288572e1,
  ];
  const c = [
    -7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838e0,
    -2.549732539343734e0, 4.374664141464968e0, 2.938163982698783e0,
  ];
  const d = [
    7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996e0,
    3.754408661907416e0,
  ];

  const plow = 0.02425;
  const phigh = 1 - plow;

  if (p < plow) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (
      (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
    );
  }
  if (p <= phigh) {
    const q = p - 0.5;
    const r = q * q;
    return (
      ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) /
      (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1)
    );
  }
  const q = Math.sqrt(-2 * Math.log(1 - p));
  return -(
    (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
    ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
  );
}

export function choleskyCorrelation(corr) {
  const n = corr.length;
  if (n < 2 || n > 5) {
    throw new Error('Bundle must contain between 2 and 5 events.');
  }
  const L = Array.from({ length: n }, () => new Array(n).fill(0));
  for (let i = 0; i < n; i++) {
    if (Math.abs(corr[i][i] - 1) > 1e-6) {
      throw new Error('Correlation matrix diagonal must be 1.0.');
    }
    for (let j = 0; j <= i; j++) {
      const val = corr[i][j];
      if (val < -1 || val > 1 || Number.isNaN(val)) {
        throw new Error('Correlation values must lie in [-1, 1].');
      }
      if (Math.abs(val - corr[j][i]) > 1e-6) {
        throw new Error('Correlation matrix must be symmetric.');
      }
      let sum = 0;
      for (let k = 0; k < j; k++) {
        sum += L[i][k] * L[j][k];
      }
      if (i === j) {
        const diag = corr[i][i] - sum;
        if (diag <= 1e-10) {
          throw new Error('Correlation matrix is not positive definite.');
        }
        L[i][j] = Math.sqrt(diag);
      } else {
        L[i][j] = (corr[i][j] - sum) / L[j][j];
      }
    }
  }
  return L;
}

function halton(idx, base) {
  let f = 1;
  let r = 0;
  let i = idx;
  while (i > 0) {
    f /= base;
    r += f * (i % base);
    i = Math.floor(i / base);
  }
  return r;
}

export function gaussianCopulaJointProb(probs, corr, samples = 4096) {
  const n = probs.length;
  const L = choleskyCorrelation(corr);
  const b = probs.map((p) => normInv(p));
  const primes = [2, 3, 5, 7, 11];

  let total = 0;
  for (let s = 1; s <= samples; s++) {
    let e = normCdf(b[0] / L[0][0]);
    let prod = e;
    const y = new Array(n - 1);

    for (let i = 1; i < n; i++) {
      const u = halton(s, primes[i - 1]);
      const w = Math.min(1 - 1e-12, Math.max(1e-12, u * e));
      y[i - 1] = normInv(w);

      let dot = 0;
      for (let j = 0; j < i; j++) {
        dot += L[i][j] * y[j];
      }
      e = normCdf((b[i] - dot) / L[i][i]);
      prod *= e;
    }
    total += prod;
  }

  const frechetUpper = Math.min(...probs);
  const frechetLower = Math.max(0, probs.reduce((a, c) => a + c, 0) - (n - 1));
  return Math.min(frechetUpper, Math.max(frechetLower, total / samples));
}

export function makeUniformCorrelationMatrix(n, rho) {
  return Array.from({ length: n }, (_, i) =>
    Array.from({ length: n }, (__, j) => (i === j ? 1.0 : rho))
  );
}

export function buildPayoffTree(events, shares, bundlePrice) {
  const n = events.length;
  const totalScenarios = 1 << n;
  const cost = shares * bundlePrice;
  const scenarios = [];

  for (let mask = totalScenarios - 1; mask >= 0; mask--) {
    const outcomes = [];
    let allYes = true;
    for (let i = 0; i < n; i++) {
      const yes = Boolean((mask >> (n - 1 - i)) & 1);
      if (!yes) allYes = false;
      outcomes.push(yes);
    }
    const payout = allYes ? shares : 0;
    scenarios.push({
      outcomes,
      allYes,
      payout,
      netProfit: payout - cost,
    });
  }
  return scenarios;
}

export function formatUsd(val) {
  const sign = val < 0 ? '-' : '';
  return `${sign}$${Math.abs(val).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function formatPct(p) {
  return `${(p * 100).toFixed(2)}%`;
}
