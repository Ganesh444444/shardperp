import { durations, windowAt, quotes, execute, resolvePosition } from './crypto-engine.js';

const feeds = new Map();
let portfolioDb;
export function configureCryptoPortfolio(db) { portfolioDb = db; }
export function cryptoPortfolio() { const { fills, ...book } = portfolio().book; return book; }
const emptyBook = () => ({ delta: 0, positions: {}, version: 0, history: [] });
function saveBook(state, book, previousCash) {
  const {cash, ...record} = book;
  record.delta = +(record.delta + cash - previousCash).toFixed(2);
  portfolioDb.saveAccount('default', { ...state, crypto: record });
  return record;
}
function portfolio() {
  const state = portfolioDb.getAccount('default');
  const book = state.crypto ?? emptyBook();
  return { state, book: { ...book, cash: +(state.cash + book.delta).toFixed(2) } };
}
let nextSettlementScan = 0;
const windows = new Map();

async function candles(asset, interval, params) {
  for (const host of ['data-api.binance.vision', 'api.binance.com']) {
    try {
      const query = new URLSearchParams({symbol: asset + 'USDT', interval, ...params});
      const response = await fetch('https://' + host + '/api/v3/klines?' + query, {
        signal: AbortSignal.timeout(2500)
      });
      if (!response.ok) continue;
      const rows = await response.json();
      return rows.map(([t,o,h,l,c]) => ({ t, o:+o, h:+h, l:+l, c:+c }))
        .filter(row => Object.values(row).every(n => Number.isFinite(n) && n > 0));
    } catch { /* Retry the other public endpoint. */ }
  }
  throw Error('Binance unavailable');
}

// One upstream poll per second per active asset, shared by every browser.
function refresh(asset, feed) {
  if (feed.loading) return feed.loading;
  // Exclude the forming candle even when the response crosses a second boundary.
  const cutoff = Math.floor((Date.now() - 100) / 1000) * 1000;
  feed.loading = candles(asset, '1s', {limit: 90, endTime: cutoff - 1}).then(rows => {
    feed.rows = rows.filter(row => row.t + 1000 <= cutoff);
  }).catch(() => {}).finally(() => { feed.loading = null; });
  return feed.loading;
}

async function recent(asset) {
  if (!feeds.has(asset)) feeds.set(asset, { rows: [] });
  const feed = feeds.get(asset);
  feed.used = Date.now();
  if (!feed.rows.length || feed.rows.at(-1).t < Date.now() - 5000) await refresh(asset, feed);
  return feed.rows;
}

async function history(asset, start, end, interval = '1m') {
  const key = [asset,start,end,interval].join(':');
  if (!windows.has(key)) {
    // Every supported UTC window starts exactly on a Binance minute boundary.
    const pending = candles(asset, interval, {startTime: start, endTime: end - 1, limit: 60})
      .then(rows => {
        if (rows[0]?.t !== start) throw Error('Waiting for opening trade');
        return rows;
      }).catch(error => { windows.delete(key); throw error; });
    windows.set(key, { pending, expires: Math.min(end, Date.now() + 60000) });
  }
  return windows.get(key).pending;
}

const resolving = new Set();
async function settle(key, p) {
  if (resolving.has(key)) return;
  resolving.add(key);
  try {
    const time = p.end - 1000;
    const candle = feeds.get(p.asset)?.rows.find(c => c.t === time)
      ?? (await candles(p.asset, '1s', {startTime: time, endTime: p.end - 1, limit: 1}))[0];
    if (candle && portfolioDb) {
      const {state, book} = portfolio();
      const previousCash = book.cash;
      resolvePosition(book, key, candle, Date.now());
      if (!book.positions[key]) saveBook(state, book, previousCash);
    }
  } catch { /* Leave pending until the final candle is available. */ }
  finally { resolving.delete(key); }
}

setInterval(() => {
  const now = Date.now();
  for (const [asset,feed] of feeds) if (now - feed.used < 10000) refresh(asset,feed);
  for (const [key,w] of windows) if (w.expires <= now) windows.delete(key);
  if (portfolioDb && now >= nextSettlementScan) {
    nextSettlementScan = now + 1000;
    try {
      for (const [key,p] of Object.entries(portfolio().book.positions)) {
        if (p.end + 100 <= now) void settle(key,p);
      }
    } catch { /* Retry on the next scan. */ }
  }
}, 1000).unref();

export async function cryptoApi(req, res, readBody) {
  const {searchParams, pathname} = new URL(req.url, 'http://localhost');
  const asset = searchParams.get('asset');
  const frame = searchParams.get('frame');
  res.setHeader('Cache-Control', 'no-store');
  if (pathname === '/api/crypto/portfolio' && req.method === 'GET') return cryptoPortfolio();
  if (pathname === '/api/crypto/fills' && req.method === 'GET') {
    const offset = Number(searchParams.get('offset') || 0);
    if (!Number.isSafeInteger(offset) || offset < 0) throw Error('Invalid trade history offset');
    const fills = portfolio().book.fills ?? [];
    return { fills: fills.slice(offset, offset + 25), next: fills.length > offset + 25 ? offset + 25 : null };
  }
  if (!['BTC','ETH','SOL'].includes(asset)) throw Error('Invalid asset');
  if (pathname === '/api/crypto/ticks' && req.method === 'GET') {
    const rows = await recent(asset);
    const since = Number(searchParams.get('since'));
    const cutoff = Math.floor((Date.now() - 100) / 1000) * 1000;
    const coveredSkip = Number.isSafeInteger(since) && rows[0]?.t <= since && rows.some(row => row.t > since);
    if (!Number.isSafeInteger(since) || since <= 0 || since % 1000 || since >= cutoff ||
        rows.some(row => row.t === since) || coveredSkip) return { rows };
    // A tab can wake up beyond the 90-second cache. Recover up to a full race.
    const endTime = Math.min(cutoff, since + 900000) - 1;
    const missing = await candles(asset, '1s', {startTime: since, endTime, limit: 900}).catch(() => []);
    return { rows: missing.filter(row => row.t + 1000 <= cutoff) };
  }
  if (pathname !== '/api/crypto/market' || !Object.hasOwn(durations, frame)) throw Error('Invalid market');
  const order = req.method === 'POST';
  if (order && (!req.headers['content-type']?.startsWith('application/json') ||
      req.headers.origin !== 'http://' + req.headers.host)) throw Error('Invalid request');
  const body = order ? await readBody(req) : null;
  const {start,end} = windowAt(Date.now(), frame);
  const key = [asset,frame,start].join(':');
  const [rows, minutes, interval] = await Promise.all([recent(asset), history(asset,start,end).catch(() => []), history(asset,start,end,frame).catch(() => [])]);
  const ticks = rows.filter(c => c.t >= start && c.t < end);
  const last = ticks.at(-1);
  const open = interval[0]?.o;
  const now = Date.now();
  const prices = open && last && now < end && now - last.t <= 5000
    ? quotes(asset,open,last.c,(end-now)/1000) : null;
  const market = {asset, frame, key, start, end, open, tick:last?.t, spot:last?.c, prices, paperBook:true};
  const {state, book:account} = portfolio();
  if (order) {
    const previousCash = account.cash;
    execute(account, market, body ?? {}, now);
    account.delta = saveBook(state, account, previousCash).delta;
  }
  const marks = {};
  for (const [id,p] of Object.entries(account.positions)) {
    if (p.end <= now) continue;
    const recentRows = p.asset === asset ? rows : await recent(p.asset);
    const current = recentRows.at(-1);
    if (current && now - current.t <= 5000) marks[id] = quotes(p.asset,p.open,current.c,(p.end-now)/1000);
  }
  const points = minutes.filter(c => c.t < (ticks[0]?.t ?? end)).map(c => [c.t,c.o]);
  points.push(...ticks.map(c => [c.t+999,c.c]));
  const { fills, ...summary } = account;
  return {...market, points, now, account:summary, marks};
}
