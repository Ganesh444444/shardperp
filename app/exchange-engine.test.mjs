import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ExchangeEngine,
  DynamicPmAmmPool,
  computeQuadraticFee,
  lintMarketRules,
  MODULE_TYPE,
  packTokenId,
} from './exchange-engine.js';

test('Dynamic pm-AMM invariant holds across swaps and time decay', () => {
  const pool = new DynamicPmAmmPool(1000, 1.0);
  assert.ok(Math.abs(pool.yesPrice() - 0.5) < 1e-6);
  const res = pool.buyYes(100);
  assert.ok(res.cost > 50 && res.newYesPrice > 0.5);
  assert.ok(Math.abs(pool.invariantResidual()) < 1e-6);
  pool.advanceTime(0.25);
  assert.ok(Math.abs(pool.invariantResidual()) < 1e-6);
});

test('Hybrid CLOB 3-path settlement, speed bump, NegRisk conversion, and conflict oracle', () => {
  const ex = new ExchangeEngine();
  // Speed bump queues aggressive taker on Market 1
  const r = ex.submitOrder({
    marketId: 1,
    trader: 'trader',
    outcome: 'YES',
    side: 'BUY',
    price: 0.9,
    shares: 10,
    now: 10_000,
  });
  assert.equal(r.status, 'QUEUED_SPEED_BUMP');
  assert.equal(ex.flushPendingTakers(10_050), 0);
  assert.equal(ex.flushPendingTakers(10_120), 1);
  assert.equal(ex.fills[0].path, 'COMPLEMENTARY');

  // NegRisk conversion: 40 NO_0 -> 40 YES on 9 other candidates
  const minted = ex.convertNegRiskNoToYes(2, 0, 40, 'trader');
  assert.equal(minted.length, 9);
  assert.equal(ex.getToken('trader', packTokenId(2, MODULE_TYPE.NegRisk, 2)), 40);

  // Conflict-checked arbitration rejects arbiter_1
  assert.throws(() => ex.resolveViaOracle(5, { arbiter: 'arbiter_1', value: 1 }));
  const resolved = ex.resolveViaOracle(5, { arbiter: 'arbiter_2', value: 1 });
  assert.equal(resolved.resolved, true);

  // Quadratic fee peaks at p=0.50
  const mid = computeQuadraticFee(100, 0.04, 0.5, 0.3, 50);
  const edge = computeQuadraticFee(100, 0.04, 0.99, 0.3, 50);
  assert.ok(mid.takerFee > edge.takerFee * 20);

  assert.equal(lintMarketRules('Bad', 'probably', 'http://no').passed, false);
});
