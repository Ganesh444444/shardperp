import test from 'node:test';
import assert from 'node:assert/strict';
import {
  gaussianCopulaJointProb,
  makeUniformCorrelationMatrix,
  choleskyCorrelation,
  buildPayoffTree,
} from './bundles-engine.js';

test('Genz copula matches independent product at rho=0 and macro correlated ~16.96% at rho=0.5', () => {
  const probs = [0.60, 0.40, 0.30];
  const indep = gaussianCopulaJointProb(probs, makeUniformCorrelationMatrix(3, 0.0), 8192);
  assert.ok(Math.abs(indep - 0.072) < 1e-4, `indep=${indep}`);

  const corr = gaussianCopulaJointProb(probs, makeUniformCorrelationMatrix(3, 0.5), 8192);
  assert.ok(Math.abs(corr - 0.169555) < 5e-4, `corr=${corr}`);

  const separateCost = 100 * (0.60 + 0.40 + 0.30);
  const bundleCost = 100 * corr;
  assert.equal(separateCost, 130);
  assert.ok(separateCost / bundleCost > 7.5);
});

test('Rejects non-PSD correlation matrix and builds 2^N payoff tree', () => {
  assert.throws(() => choleskyCorrelation(makeUniformCorrelationMatrix(3, -0.8)));

  const tree = buildPayoffTree(
    [{ label: 'A' }, { label: 'B' }, { label: 'C' }],
    100,
    0.1696
  );
  assert.equal(tree.length, 8);
  assert.equal(tree[0].allYes, true);
  assert.equal(tree[0].payout, 100);
  assert.equal(tree[1].allYes, false);
  assert.equal(tree[1].payout, 0);
});
