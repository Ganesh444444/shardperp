export const durations = { '5m': 300000, '15m': 900000, '1h': 3600000 };

export function windowAt(time, frame) {
  const duration = durations[frame];
  const start = Math.floor(time / duration) * duration;
  return { start, end: start + duration };
}

// Illustrative binary quotes. Use residual time and asset-specific volatility.
export function quotes(asset, open, spot, seconds) {
  const sigma = {BTC: .55, ETH: .75, SOL: .95}[asset];
  const z = Math.log(spot / open) / (sigma * Math.sqrt(Math.max(1, seconds) / 31536000));
  const cents = Math.max(1, Math.min(99, Math.round(100 / (1 + Math.exp(-1.7 * z)))));
  return { UP: cents / 100, DOWN: (100 - cents) / 100 };
}

export function advanceAnchor(race, close, step) {
  // Preserve all eight decimals of Binance spot prices while counting whole steps.
  const scale = 100_000_000;
  const anchor = race.anchor;
  const base = Math.round(anchor * scale);
  const distance = Math.round(close * scale) - base;
  const stride = Math.round(step * scale);
  const k = Math.floor(Math.abs(distance) / stride);
  const dir = k ? (distance > 0 ? 'UP' : 'DOWN') : null;
  if (k) {
    race[dir.toLowerCase()] += k;
    race.anchor = (base + Math.sign(distance) * k * stride) / scale;
  }
  return { diff: distance / scale, dir, k, anchor };
}

export function execute(account, market, order, now) {
  const { side, action, amount, start, version, limit } = order;
  const { key, prices, end, asset, frame, open, tick } = market;
  if (version !== account.version || start !== market.start || now < start || now >= end ||
      !prices || !Number.isFinite(tick) || tick < now - 5000 || !['UP','DOWN'].includes(side)) {
    throw Error('Market changed. Refresh the quote.');
  }
  const price = market.paperBook ? paperPrice(prices[side], action) : prices[side];
  if (limit != null && (!Number.isFinite(limit) || limit <= 0 || limit >= 1 ||
      (action === 'buy' ? price > limit : price < limit))) throw Error('Price moved beyond your limit. No fill.');
  const p = account.positions[key] ?? { asset, frame, open, end, UP: 0, DOWN: 0 };
  let shares, cash;
  if (action === 'buy' && Number.isFinite(amount) && amount >= .01 &&
      amount <= account.cash && +amount.toFixed(2) === amount) {
    account.cash = +(account.cash - amount).toFixed(2);
    shares = amount / price;
    cash = amount;
    p[side] += shares;
    p.cost ??= {};
    p.cost[side] = +((p.cost[side] ?? 0) + amount).toFixed(2);
    account.lastFill = { key, side, price };
  } else if (action === 'sell' && p[side] > 0) {
    shares = p[side];
    cash = +(shares * price).toFixed(2);
    account.cash = +(account.cash + cash).toFixed(2);
    if (p.cost) p.cost[side] = 0;
    account.lastFill = { key, side, price };
    p[side] = 0;
  } else throw Error('Check the amount, available cash or shares.');
  if (p.UP || p.DOWN) account.positions[key] = p;
  else delete account.positions[key];
  (account.fills ??= []).unshift({ key, asset, frame, action, side, price, shares, cash, time: now });
  account.version++;
}

export function resolvePosition(account, key, candle, now) {
  const p = account.positions[key];
  if (!p || now < p.end || candle.t !== p.end - 1000 || !Number.isFinite(candle.c) || candle.c <= 0) return;
  const winner = candle.c >= p.open ? 'UP' : 'DOWN';
  const payout = +p[winner].toFixed(2);
  account.cash = +(account.cash + payout).toFixed(2);
  account.last = { asset: p.asset, frame: p.frame, winner, payout, end: p.end, close: candle.c };
  const cost = +((p.cost?.UP ?? 0) + (p.cost?.DOWN ?? 0)).toFixed(2);
  account.history = [{ ...account.last, key, open: p.open, cost, pnl: +(payout - cost).toFixed(2) },
    ...(account.history ?? [])].slice(0, 200);
  delete account.positions[key];
  account.version++;
}

// Half-cent paper spread keeps both sides tradable even at 1¢ and 99¢.
export function paperPrice(mid, action) {
  return Number((mid + (action === 'sell' ? -.005 : .005)).toFixed(3));
}

export function paperDepth(mid) {
  const levels = action => Array.from({length: 6}, (_, i) => {
    const top = paperPrice(mid, action);
    const step = Math.min(.01, (action === 'sell' ? top : 1 - top) / 6);
    const price = Number((top + (action === 'sell' ? -1 : 1) * i * step).toFixed(4));
    const shares = Math.round((90 + i * 55) * (1 - Math.abs(mid - .5)));
    return {price, shares, total:price * shares};
  });
  return {asks:levels('buy'), bids:levels('sell')};
}
