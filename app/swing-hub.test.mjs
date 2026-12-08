import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SwingMarketHub,
  computeSwingNettedSummary,
  computeDynamicStep,
} from './swing-hub.js';

test('SwingMarketHub wires Netted O(N) margining, Genz Bundles, CLOB quadratic fees, and Scalar settlement', () => {
  const hub = new SwingMarketHub();

  // 1. Place two offsetting UP tier positions -> Netted reduces required margin
  const r1 = hub.placeSwingOrder({ marketId: 'UP-10', side: 'YES', stake: 50 });
  const r2 = hub.placeSwingOrder({ marketId: 'UP-20', side: 'NO', stake: 50 });
  assert.equal(r1.fill.path, 'MINT');
  assert.ok(r1.fees.takerFee > 0);
  assert.ok(r2.pos.tokenId.length > 8);

  const netted = computeSwingNettedSummary(hub.activePositions, 0, 0);
  assert.equal(netted.unnettedCost, 100);
  assert.ok(netted.freedCapital > 0 && netted.nettedRequired < 100);

  // 2. Price & buy correlated Genz Joint Bundle
  const b = hub.priceAndBuyBundle({ rho: 0.55, stake: 20 });
  assert.ok(b.correlatedProb > b.naiveProb);
  assert.equal(hub.bundlePositions.length, 1);

  // 3. Buy Scalar [0, 30] step position and settle at 15 UP moves
  hub.buyScalarStepRange({ side: 'LONG', stake: 30, lower: 0, upper: 30 });
  hub.upMoves = 15;
  hub.downMoves = 4;
  const settled = hub.settleRound();
  assert.ok(settled.totalReturned > 0);
  assert.equal(hub.settledRounds.length, 1);

  // 4. Tax CSV includes MINT and REDEEM rows
  const csv = hub.exportTaxCsv();
  assert.ok(csv.includes('MINT') && csv.includes('REDEEM'));
});

test('Anti-wick median filter blocks single outlier spikes and Early Exit MERGE returns USDC', () => {
  const hub = new SwingMarketHub();
  // Dynamic step scales with price regime
  const stepLow = computeDynamicStep('BTC', 44_750, false);
  const stepHigh = computeDynamicStep('BTC', 92_000, false);
  assert.ok(stepHigh > stepLow * 1.8);

  // Single outlier flash-wick (+$500) followed by revert should produce 0 steps because median stays at anchor!
  hub.recordSpotPrice(45_250);
  assert.equal(hub.upMoves, 0);
  hub.recordSpotPrice(44_750);
  assert.equal(hub.upMoves, 0);

  // Sustained move (+$170 vs $55 step => 3 steps total, capped at 2 on first tick + 1 on second)
  hub.recordSpotPrice(44_920);
  assert.equal(hub.upMoves, 2);
  hub.recordSpotPrice(44_920);
  assert.equal(hub.upMoves, 3);

  // Early exit MERGE works before expiry
  const { pos } = hub.placeSwingOrder({ marketId: 'TOTAL-22', side: 'YES', stake: 25 });
  const exit = hub.sellPositionEarly(pos.id);
  assert.equal(exit.fill.path, 'MERGE');
  assert.ok(exit.netProceeds > 0);
  assert.equal(hub.activePositions.length, 0);
  assert.ok(hub.exportTaxCsv().includes('MERGE'));
});

test('computeSwingNettedSummary checks asymmetric TOTAL + UP/DOWN boundary pairs accurately', () => {
  // UP>=10 YES (pays 20 at UP>=10) + TOTAL>=10 NO (pays 20 when UP+DOWN<=9)
  // Symmetric half (5, 5) gives UP=5 (loses UP>=10 YES) and TOTAL=10 (loses TOTAL>=10 NO) -> payoff = 0!
  // Worst case MUST be payoff = 0, so maxLoss = unnettedCost = 20.
  const summary = computeSwingNettedSummary(
    [
      { dir: 'UP', threshold: 10, side: 'YES', stake: 10, contracts: 20 },
      { dir: 'TOTAL', threshold: 10, side: 'NO', stake: 10, contracts: 20 },
    ],
    0,
    0
  );
  assert.equal(summary.worstCasePayoff, 0);
  assert.equal(summary.nettedRequired, 20);
});
