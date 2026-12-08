import test from 'node:test';
import assert from 'node:assert/strict';
import { advanceAnchor } from './crypto-engine.js';
import { candleQueue, closedKline, parseAggTrade } from './swing-feed.js';
import { DeterministicStepCounter } from './step-counter.js';

test('one +$32.50 close credits 3 UP, moves the $10 anchor by $30 and carries $2.50', () => {
  const race = {anchor: 47899.52, up: 0, down: 0};
  const close = race.anchor + 32.50;
  const result = advanceAnchor(race, close, 10);
  assert.equal(result.k, 3);
  assert.equal(result.dir, 'UP');
  assert.deepEqual(race, {anchor: 47929.52, up: 3, down: 0});
  assert.equal(close - race.anchor, 2.50);
  advanceAnchor(race, close + 7.50, 10);
  assert.equal(race.up, 4);
});

test('closed candles from socket and relay count once, in order, across gaps and reversals', () => {
  const race = {anchor: 100, up: 0, down: 0};
  const times = [];
  const queue = candleQueue(c => {
    times.push(c.t);
    advanceAnchor(race, c.c, 10);
  });
  function send(t, price, x = true) {
    const k = {s:'BTCUSDT', i:'1s', t, x, o:100, h:140, l:80, c:price};
    queue.push(closedKline(k, 'BTCUSDT'), 'WS');
  }
  send(1000, 140, false);
  send(1000, 140, 'true');
  send(1000, 100);
  send(4000, 100);
  send(3000, 110);
  queue.push({t:4000, o:110, h:110, l:100, c:100}, 'RELAY');
  assert.deepEqual(times, [1000]);
  assert.equal(queue.next, 2000);
  queue.push({t:2000, o:100, h:132.5, l:100, c:132.5}, 'RELAY');
  send(2000, 132.5);
  assert.deepEqual(times, [1000,2000,3000,4000]);
  assert.deepEqual(race, {anchor:100, up:3, down:3});
});

test('SOL counts exact ten-cent steps in both directions, ignoring sub-step movement', () => {
  const race = {anchor: 61.89, up: 0, down: 0};
  for (const close of [61.99, 61.69000001, 61.69, 61.78]) advanceAnchor(race, close, .1);
  assert.deepEqual(race, {anchor:61.69, up:1, down:3});
});

test('BTC counts $5 USDT steps in both directions without missing $5-$9 moves', () => {
  const race = {anchor: 47543.07, up: 0, down: 0};
  advanceAnchor(race, 47550.57, 5); // +$7.50 -> +1 UP, anchor 47548.07
  advanceAnchor(race, 47542.07, 5); // -$6.00 from 47548.07 -> -1 DOWN, anchor 47543.07
  assert.deepEqual(race, {anchor: 47543.07, up: 1, down: 1});
});

test('candleQueue drainThrough unblocks queued closes when an empty Binance second is skipped', () => {
  const race = {anchor: 100, up: 0, down: 0};
  const seen = [];
  const queue = candleQueue(c => {
    seen.push(c.t);
    advanceAnchor(race, c.c, 10);
  });
  queue.push({t: 1000, o: 100, h: 100, l: 100, c: 100}, 'WS');
  queue.push({t: 3000, o: 100, h: 112, l: 100, c: 112}, 'WS');
  queue.push({t: 4000, o: 112, h: 122, l: 112, c: 122}, 'WS');
  assert.deepEqual(seen, [1000]);
  assert.equal(queue.pendingSize, 2);
  assert.equal(queue.maxPending, 4000);
  queue.drainThrough(queue.maxPending);
  assert.deepEqual(seen, [1000, 3000, 4000]);
  assert.equal(queue.pendingSize, 0);
  assert.equal(race.up, 2);
});

test('parseAggTrade and real-time touch scoring credit $2 BTC steps immediately without double counting', () => {
  const trade = parseAggTrade({ e: 'aggTrade', s: 'BTCUSDT', p: '47502.40', T: 1796641881794 }, 'BTCUSDT');
  assert.deepEqual(trade, { t: 1796641881794, price: 47502.4 });
  assert.equal(parseAggTrade({ e: 'aggTrade', s: 'ETHUSDT', p: '2500', T: 1796641881794 }, 'BTCUSDT'), null);

  const race = { anchor: 47500.0, up: 0, down: 0 };
  const touch1 = advanceAnchor(race, trade.price, 2);
  assert.equal(touch1.k, 1);
  assert.equal(touch1.dir, 'UP');
  assert.equal(race.anchor, 47502.0);
  // Subsequent 1s close inside new $2 band does not double-count.
  const closeCheck = advanceAnchor(race, 47501.25, 2);
  assert.equal(closeCheck.k, 0);
  assert.deepEqual(race, { anchor: 47502.0, up: 1, down: 0 });
});

test('DeterministicStepCounter scores single-direction close without double counting and passes verifyIntegrity', () => {
  const counter = new DeterministicStepCounter({ anchorPrice: 47500, stepSize: 2, targetMoves: 50 });
  // Live tick hits +$2.10 -> +1 UP (anchor 47502)
  const t1 = counter.ingestLiveTick(47502.10, 1000);
  assert.deepEqual(t1, { up: 1, down: 0 });
  // Closed candle at 47504.20 -> +1 more UP (anchor 47504), no fake down reversal
  const c1 = counter.ingestClosedCandle({ t: 1000, o: 47500, h: 47504.20, l: 47499.50, c: 47504.20 });
  assert.equal(c1.up, 1);
  assert.equal(c1.down, 0);
  // Duplicate candle timestamp is ignored
  assert.deepEqual(counter.ingestClosedCandle({ t: 1000, o: 47500, h: 47504.20, l: 47499.50, c: 47504.20 }), { up: 0, down: 0 });
  const audit = counter.verifyIntegrity({ o: 47500, h: 47504.20, l: 47499.50, c: 47504.20 });
  assert.equal(audit.ok, true);
  assert.equal(audit.missed, 0);
  assert.equal(audit.upMoves, 2);
  assert.equal(audit.downMoves, 0);
  assert.equal(audit.anchor, 47504);
});
