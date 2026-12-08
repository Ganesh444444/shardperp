import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SCALE,
  MARKET_PRESETS,
  evaluatePartitionMargin,
  computeYieldMicro,
  computeHealth,
} from './engine.js';

test('2028 nomination worked example gives 31x capital efficiency and $6 yield in 6mo', () => {
  const preset = MARKET_PRESETS[0];
  const prices = preset.outcomes.map((o) => o.yesPrice);
  const summary = evaluatePartitionMargin(prices, preset.demoPositions);

  assert.equal(summary.totalCost, 310 * SCALE);
  assert.equal(summary.polymarketCapital, 310 * SCALE);
  assert.equal(summary.minPayoff, 300 * SCALE);
  assert.equal(summary.maxPayoff, 400 * SCALE);
  assert.equal(summary.maxLoss, 10 * SCALE);
  assert.equal(summary.freedCapital, 300 * SCALE);
  assert.equal(summary.efficiencyRatio, 31);

  const yield6mo = computeYieldMicro(summary.freedCapital, preset.yieldAprBps, 6);
  assert.equal(yield6mo, 6 * SCALE);
});

test('price tick down triggers liquidatable margin call below 80% maintenance', () => {
  const preset = MARKET_PRESETS[0];
  const initPrices = preset.outcomes.map((o) => o.yesPrice);
  const initSummary = evaluatePartitionMargin(initPrices, preset.demoPositions);

  // Adverse tick: Candidate A rises $0.30 -> $0.35, Candidate E drops $0.10 -> $0.05
  const adversePrices = [350_000, 250_000, 200_000, 150_000, 50_000];
  const liveSummary = evaluatePartitionMargin(
    adversePrices,
    preset.demoPositions,
    initSummary.totalCost
  );

  assert.equal(liveSummary.unrealizedPnl, -5 * SCALE);
  const health = computeHealth(initSummary.maxLoss, liveSummary, preset.maintenanceBps);
  assert.equal(health.effectiveEquity, 5 * SCALE);
  assert.equal(health.maintenanceReq, 8 * SCALE);
  assert.equal(health.isLiquidatable, true);
});
