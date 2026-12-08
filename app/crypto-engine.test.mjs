import test from 'node:test';
import assert from 'node:assert/strict';
import { windowAt, quotes, advanceAnchor, execute, resolvePosition, paperDepth } from './crypto-engine.js';

test('UTC windows roll exactly at their boundaries', () => {
  const time = Date.UTC(2026,11,7,13);
  for (const [frame,minutes] of [['5m',5],['15m',15],['1h',60]]) {
    const end = time + minutes*60000;
    assert.deepEqual(windowAt(end-1,frame),{start:time,end});
    assert.equal(windowAt(end,frame).start,end);
  }
});

test('Moving anchor counts multi-step jumps, keeps remainder and reverses', () => {
  const s = {anchor:48000, up:0, down:0};
  for (const close of [48009.99,48010,48035,48020,47999]) advanceAnchor(s,close,10);
  assert.deepEqual(s,{anchor:48000,up:3,down:3});
  assert.equal(advanceAnchor({anchor:141.1,up:0,down:0},141.4,.1).k,3);
});

test('Quotes are complementary and react to time and distance', () => {
  assert.equal(quotes('BTC',48000,48000,20).UP,.5);
  const q = quotes('BTC',48000,48020,200);
  assert.equal(q.UP+q.DOWN,1);
  assert.ok(q.UP>.5 && q.UP<quotes('BTC',48000,48020,20).UP);
});

test('Paper orders reject stale quotes, duplicate versions and expired windows. Ties pay UP once', () => {
  const a = {cash:100,positions:{},version:0};
  const m = {key:'m',start:0,end:300000,tick:1000,open:100,prices:{UP:.5,DOWN:.5}};
  const buy = {action:'buy',amount:10,side:'UP',start:0,version:0};
  for (const now of [7000,300000]) assert.throws(()=>execute(a,m,buy,now));
  execute(a,m,buy,2500);
  assert.throws(()=>execute(a,m,buy,2500));
  execute(a,m,{...buy,version:1,action:'sell'},2500);
  assert.equal(a.cash,100);
  execute(a,m,{...buy,version:2},2500);
  resolvePosition(a,'m',{t:298000,c:110},300000);
  assert.equal(a.cash,90);
  for(let i=0;i<2;i++) resolvePosition(a,'m',{t:299000,c:100},300000);
  assert.equal(a.cash,110);
  assert.equal(a.last.winner,'UP');
});

test('paper book orders enforce limits and track entry cost and realized payout', () => {
  const account = {cash:100,positions:{},version:0};
  const market = {key:'BTC:5m:0',asset:'BTC',frame:'5m',start:0,end:300000,tick:1000,
    open:100,prices:{UP:.5,DOWN:.5},paperBook:true};
  const order = {side:'UP',action:'buy',amount:10,start:0,version:0,limit:.5};
  assert.throws(()=>execute(account,market,order,2000),/limit/);
  assert.equal(account.cash,100);
  execute(account,market,{...order,limit:.505},2000);
  assert.equal(account.positions[market.key].cost.UP,10);
  assert.equal(account.positions[market.key].UP,10/.505);
  resolvePosition(account,market.key,{t:299000,c:101},300001);
  assert.equal(account.history[0].pnl,9.8);
  for (const mid of [.01,.5,.99]) {
    const {asks,bids} = paperDepth(mid);
    assert.equal(asks.length,6);
    assert.equal(bids.length,6);
    assert.ok(bids.every((row,i)=>row.price>0 && (!i || row.price < bids[i-1].price)));
    assert.ok(asks.every((row,i)=>row.price<1 && (!i || row.price > asks[i-1].price)));
  }
});

test('paper fills retain every buy and sell across markets', async () => {
  const { execute } = await import('./crypto-engine.js');
  const account = { cash: 100, positions: {}, version: 0, history: [] };
  const now = 2000;
  const btc = { key: 'BTC:5m:1000', asset: 'BTC', frame: '5m', start: 1000, end: 301000,
    tick: now, prices: { UP: 0.5, DOWN: 0.5 } };
  execute(account, btc, { action: 'buy', side: 'UP', amount: 10, version: 0, start: 1000 }, now);
  const eth = { ...btc, asset: 'ETH', frame: '15m', key: 'ETH:15m:1000' };
  execute(account, eth, { action: 'buy', side: 'DOWN', amount: 4, version: 1, start: 1000 }, now);
  execute(account, btc, { action: 'sell', side: 'UP', version: 2, start: 1000 }, now);
  assert.deepEqual(account.fills.map(row => [row.asset, row.action, row.shares, row.cash]), [
    ['BTC', 'sell', 20, 10], ['ETH', 'buy', 8, 4], ['BTC', 'buy', 20, 10],
  ]);
});
