/**
 * Netted O(N) Partition Margin Engine (JS mirror of crates/netted-engine/src/lib.rs).
 * Uses integer micro-USDC (SCALE = 1_000_000, $1.00 = 1_000_000) for deterministic parity.
 */

export const SCALE = 1_000_000;
export const BPS_DENOM = 10_000;
export const SECONDS_PER_YEAR = 365 * 24 * 60 * 60;

export const MARKET_PRESETS = [
  {
    id: 'dem-2028',
    title: 'Who wins the 2028 Democratic Nomination?',
    subtitle: 'Turn 7 Worked Demo Scenario · 5-Candidate Mutually Exclusive Partition',
    maintenanceBps: 8000,
    liquidationDiscountBps: 500,
    yieldAprBps: 400,
    outcomes: [
      { label: 'Candidate A', yesPrice: 300_000 },
      { label: 'Candidate B', yesPrice: 250_000 },
      { label: 'Candidate C', yesPrice: 200_000 },
      { label: 'Candidate D', yesPrice: 150_000 },
      { label: 'Candidate E', yesPrice: 100_000 },
    ],
    demoPositions: [
      { yesShares: 0, noShares: 100 },
      { yesShares: 0, noShares: 100 },
      { yesShares: 0, noShares: 100 },
      { yesShares: 0, noShares: 100 },
      { yesShares: 0, noShares: 0 },
    ],
    defaultWinnerIndex: 4,
  },
  {
    id: 'ucl-2027',
    title: 'Who wins the Champions League?',
    subtitle: '6-Club Mutually Exclusive Partition',
    maintenanceBps: 8000,
    liquidationDiscountBps: 500,
    yieldAprBps: 400,
    outcomes: [
      { label: 'Real Madrid', yesPrice: 240_000 },
      { label: 'Man City', yesPrice: 220_000 },
      { label: 'Arsenal', yesPrice: 180_000 },
      { label: 'Bayern Munich', yesPrice: 140_000 },
      { label: 'Barcelona', yesPrice: 120_000 },
      { label: 'PSG', yesPrice: 100_000 },
    ],
    demoPositions: [
      { yesShares: 0, noShares: 100 },
      { yesShares: 0, noShares: 100 },
      { yesShares: 0, noShares: 100 },
      { yesShares: 0, noShares: 100 },
      { yesShares: 0, noShares: 100 },
      { yesShares: 0, noShares: 0 },
    ],
    defaultWinnerIndex: 5,
  },
  {
    id: 'midterms-2026',
    title: 'Which party controls Congress after the 2026 Midterms?',
    subtitle: '4-Way Partition (House + Senate Combinations)',
    maintenanceBps: 8000,
    liquidationDiscountBps: 500,
    yieldAprBps: 400,
    outcomes: [
      { label: 'R House / R Senate', yesPrice: 360_000 },
      { label: 'D House / R Senate', yesPrice: 340_000 },
      { label: 'D House / D Senate', yesPrice: 200_000 },
      { label: 'R House / D Senate', yesPrice: 100_000 },
    ],
    demoPositions: [
      { yesShares: 0, noShares: 100 },
      { yesShares: 0, noShares: 100 },
      { yesShares: 0, noShares: 100 },
      { yesShares: 0, noShares: 0 },
    ],
    defaultWinnerIndex: 3,
  },
];

/**
 * Evaluate a partition portfolio in strict O(N) time.
 * Shares in UI are passed as human share counts (e.g. 100 shares = $100 max payout per winning leg).
 * Prices are in micro-USDC (`yesPrice` in 0..=1_000_000).
 * Returns values in micro-USDC.
 */
export function evaluatePartitionMargin(yesPrices, positions, overrideEntryCost = null) {
  if (!yesPrices.length || yesPrices.length !== positions.length) {
    throw new Error('Market outcomes and positions length mismatch.');
  }

  let totalNoMicro = 0;
  let markCostMicro = 0;

  for (let i = 0; i < positions.length; i++) {
    const yesMicro = Math.round((positions[i].yesShares || 0) * SCALE);
    const noMicro = Math.round((positions[i].noShares || 0) * SCALE);
    const p = yesPrices[i];
    const noP = SCALE - p;

    totalNoMicro += noMicro;
    markCostMicro += Math.trunc((yesMicro * p + noMicro * noP) / SCALE);
  }

  const totalCostMicro = overrideEntryCost !== null ? overrideEntryCost : markCostMicro;
  const payoffs = new Array(positions.length);
  let minPayoff = Number.MAX_SAFE_INTEGER;
  let maxPayoff = Number.MIN_SAFE_INTEGER;
  let minIndex = 0;

  for (let i = 0; i < positions.length; i++) {
    const yesMicro = Math.round((positions[i].yesShares || 0) * SCALE);
    const noMicro = Math.round((positions[i].noShares || 0) * SCALE);
    const payoff = yesMicro + totalNoMicro - noMicro;
    payoffs[i] = payoff;
    if (payoff < minPayoff) {
      minPayoff = payoff;
      minIndex = i;
    }
    if (payoff > maxPayoff) {
      maxPayoff = payoff;
    }
  }

  const rawLoss = totalCostMicro - minPayoff;
  const maxLoss = rawLoss > 0 ? rawLoss : 0;
  const polymarketCapital = totalCostMicro;
  const freedCapital = Math.max(0, polymarketCapital - maxLoss);
  const efficiencyRatio =
    maxLoss > 0 ? polymarketCapital / maxLoss : polymarketCapital > 0 ? Infinity : 1;
  const unrealizedPnl = markCostMicro - totalCostMicro;

  return {
    totalCost: totalCostMicro,
    markToMarketValue: markCostMicro,
    unrealizedPnl,
    payoffs,
    minPayoff,
    maxPayoff,
    minOutcomeIndex: minIndex,
    maxLoss,
    polymarketCapital,
    freedCapital,
    efficiencyRatio,
  };
}

export function computeYieldMicro(principalMicro, aprBps, months) {
  if (principalMicro <= 0 || months <= 0) return 0;
  return Math.trunc((principalMicro * aprBps * months) / (BPS_DENOM * 12));
}

export function computeHealth(lockedCollateralMicro, summary, maintenanceBps) {
  const effectiveEquity = lockedCollateralMicro + summary.unrealizedPnl;
  const maintenanceReq = Math.trunc((summary.maxLoss * maintenanceBps) / BPS_DENOM);
  const isLiquidatable = summary.maxLoss > 0 && effectiveEquity < maintenanceReq;
  return {
    effectiveEquity,
    maintenanceReq,
    isLiquidatable,
  };
}

export function formatUsd(micro) {
  const sign = micro < 0 ? '-' : '';
  const abs = Math.abs(micro) / SCALE;
  return `${sign}$${abs.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}
