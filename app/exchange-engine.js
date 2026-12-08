/**
 * Prediction Market 2.0 Core Exchange Engine (JS runtime mirror of crates/pm-exchange).
 * Powers the live HTTP/SSE backend and automated parity tests.
 */

export const MODULE_TYPE = {
  Binary: 0,
  NegRisk: 1,
  Scalar: 2,
};

export const ORACLE_RAIL = {
  CryptoUpDown: 'Chainlink / Pyth 60s TWAP Stream (Sub-second)',
  SportsMacroSec: 'Official API + zkTLS HTTPS Proof (Minutes)',
  PoliticsSubjective: 'Conflict-Checked Arbitration Committee + Appeals (Hours)',
};

export function packTokenId(marketId, moduleType, outcomeIndex) {
  return ((BigInt(marketId) << 64n) | (BigInt(moduleType) << 56n) | BigInt(outcomeIndex)).toString(16);
}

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

export function normPdf(x) {
  return Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
}

export function normCdf(x) {
  if (x <= -10) return 0;
  if (x >= 10) return 1;
  return 0.5 * (1 + erfApprox(x / Math.SQRT2));
}

export function blackScholesDigitalUp(spot, strikeTwap, annualVol, tauYears) {
  if (spot <= 0 || strikeTwap <= 0) return 0.5;
  if (tauYears <= 1e-12 || annualVol <= 1e-12) {
    return spot > strikeTwap ? 0.99 : spot < strikeTwap ? 0.01 : 0.5;
  }
  const d = Math.log(spot / strikeTwap) / (annualVol * Math.sqrt(tauYears));
  return Math.min(0.99, Math.max(0.01, normCdf(d)));
}

export function computeQuadraticFee(contracts, categoryRate, price, rebateShare = 0.3, creatorBps = 50) {
  const p = Math.min(1, Math.max(0, price));
  const takerFee = Math.max(0, contracts * categoryRate * p * (1 - p));
  const makerRebate = takerFee * Math.min(0.4, Math.max(0, rebateShare));
  const creatorShare = Math.min(takerFee - makerRebate, Math.max(0, (contracts * p * creatorBps) / 10000));
  return {
    takerFee,
    makerFee: 0,
    makerRebate,
    creatorShare,
    protocolNet: Math.max(0, takerFee - makerRebate - creatorShare),
  };
}

export function computeTwap(samples, windowEndMs, windowMs = 60_000) {
  const start = windowEndMs - windowMs;
  const pts = samples
    .filter((s) => s.ts >= start && s.ts <= windowEndMs)
    .sort((a, b) => a.ts - b.ts);
  if (!pts.length) return null;
  if (pts.length === 1) return pts[0].price;

  let weighted = 0;
  let totalDt = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    const dt = pts[i + 1].ts - pts[i].ts;
    if (dt > 0) {
      weighted += pts[i].price * dt;
      totalDt += dt;
    }
  }
  const last = pts[pts.length - 1];
  const tailDt = Math.max(0, windowEndMs - last.ts);
  weighted += last.price * tailDt;
  totalDt += tailDt;
  return totalDt > 0 ? weighted / totalDt : pts[0].price;
}

export class DynamicPmAmmPool {
  constructor(liquidityL = 1000, tau = 1.0) {
    this.liquidityL = liquidityL;
    this.tau = Math.max(1e-4, tau);
    const s = this.liquidityL * Math.sqrt(this.tau);
    const reserve = s * normPdf(0);
    this.xYes = reserve;
    this.yNo = reserve;
  }

  effectiveScale() {
    return this.liquidityL * Math.sqrt(Math.max(1e-4, this.tau));
  }

  yesPrice() {
    const z = (this.yNo - this.xYes) / this.effectiveScale();
    return Math.min(0.999, Math.max(0.001, normCdf(z)));
  }

  invariantResidual() {
    const s = this.effectiveScale();
    const d = this.yNo - this.xYes;
    const z = d / s;
    return d * normCdf(z) + s * normPdf(z) - this.yNo;
  }

  solveYForX(xNew) {
    const s = this.effectiveScale();
    let y = this.yNo;
    for (let i = 0; i < 40; i++) {
      const d = y - xNew;
      const z = d / s;
      const cdf = normCdf(z);
      const f = d * cdf + s * normPdf(z) - y;
      if (Math.abs(f) < 1e-11) break;
      const df = Math.min(-1e-6, cdf - 1);
      y = Math.max(1e-9, y - f / df);
    }
    return y;
  }

  solveXForY(yNew) {
    const s = this.effectiveScale();
    let x = this.xYes;
    for (let i = 0; i < 40; i++) {
      const d = yNew - x;
      const z = d / s;
      const cdf = normCdf(z);
      const f = d * cdf + s * normPdf(z) - yNew;
      if (Math.abs(f) < 1e-11) break;
      const df = Math.min(-1e-6, -cdf);
      x = Math.max(1e-9, x - f / df);
    }
    return x;
  }

  buyYes(shares) {
    if (shares <= 0 || shares > this.xYes * 100) {
      throw new Error('Order size exceeds pm-AMM YES reserve depth');
    }
    let lo = 0;
    let hi = shares;
    for (let i = 0; i < 55; i++) {
      const mid = 0.5 * (lo + hi);
      const xCand = this.xYes - shares + mid;
      if (xCand <= 1e-9) {
        lo = mid;
        continue;
      }
      const yReq = this.solveYForX(xCand);
      if (this.yNo + mid < yReq) lo = mid;
      else hi = mid;
    }
    const cost = 0.5 * (lo + hi);
    this.xYes = this.xYes - shares + cost;
    this.yNo = this.solveYForX(this.xYes);
    return { cost, avgPrice: cost / shares, newYesPrice: this.yesPrice() };
  }

  buyNo(shares) {
    if (shares <= 0 || shares > this.yNo * 100) {
      throw new Error('Order size exceeds pm-AMM NO reserve depth');
    }
    let lo = 0;
    let hi = shares;
    for (let i = 0; i < 55; i++) {
      const mid = 0.5 * (lo + hi);
      const yCand = this.yNo - shares + mid;
      if (yCand <= 1e-9) {
        lo = mid;
        continue;
      }
      const xReq = this.solveXForY(yCand);
      if (this.xYes + mid < xReq) lo = mid;
      else hi = mid;
    }
    const cost = 0.5 * (lo + hi);
    this.yNo = this.yNo - shares + cost;
    this.xYes = this.solveXForY(this.yNo);
    return { cost, avgPrice: cost / shares, newYesPrice: this.yesPrice() };
  }

  advanceTime(newTau) {
    const ratio = Math.sqrt(Math.max(1e-4, newTau) / Math.max(1e-4, this.tau));
    this.xYes *= ratio;
    this.yNo *= ratio;
    this.tau = Math.max(1e-4, newTau);
  }
}

export function lintMarketRules(title, rules, sourceUrl) {
  const warnings = [];
  const lower = (rules || '').toLowerCase();
  if (!title || title.trim().length < 12 || !title.trim().endsWith('?')) {
    warnings.push("Title should be a clear question ending with '?'.");
  }
  if (!lower.includes('utc') && !lower.includes('timestamp')) {
    warnings.push('Resolution rules must specify an exact UTC cutoff timestamp.');
  }
  if (!sourceUrl || !sourceUrl.startsWith('https://')) {
    warnings.push('Resolution source must be a verifiable HTTPS endpoint.');
  }
  for (const term of ['probably', 'likely', 'feels', 'vibes', 'generally']) {
    if (lower.includes(term)) warnings.push(`Ambiguous subjective term detected: "${term}".`);
  }
  return { passed: warnings.length === 0, warnings };
}

export class ExchangeEngine {
  constructor() {
    this.appEnv = process.env.APP_ENV || 'paper';
    this.spotBtc = 92_450.0;
    this.strikeBtc = 92_400.0;
    this.btcVol = 0.55;
    this.roundSecondsRemaining = 240;
    this.takerDelayMs = 100;
    this.deadManTimeoutMs = 5000;
    this.mmHeartbeatActive = true;
    this.mmLastPingMs = Date.now();
    this.yieldApy = 0.038;
    this.nextOrderId = 1;
    this.nextMarketId = 100;
    this.nextCondId = 1;

    this.balances = {
      trader: { usdc: 5000, deposited: 5000, yieldEarned: 14.82, tokens: {} },
      mm_bot: { usdc: 100_000, deposited: 100_000, yieldEarned: 0, tokens: {} },
      arbiter_1: { usdc: 2000, deposited: 2000, yieldEarned: 0, tokens: {} },
    };

    this.spotHistory = [
      { ts: Date.now() - 50_000, price: 92_380 },
      { ts: Date.now() - 25_000, price: 92_410 },
      { ts: Date.now(), price: 92_450 },
    ];

    this.markets = [
      {
        id: 1,
        title: 'BTC 5m Up/Down (Live Round #288)',
        category: 'CryptoUpDown',
        oracleRail: ORACLE_RAIL.CryptoUpDown,
        moduleType: MODULE_TYPE.Binary,
        feeRate: 0.03,
        speedBumpMs: 100,
        outcomes: ['YES (Up)', 'NO (Down)'],
        upcomingRounds: ['#289 (+5m)', '#290 (+10m)', '#291 (+15m)'],
        resolved: false,
        settlementValue: null,
      },
      {
        id: 2,
        title: '2028 Presidential Nominee (NegRisk 10-Way)',
        category: 'SportsMacroSec',
        oracleRail: ORACLE_RAIL.SportsMacroSec,
        moduleType: MODULE_TYPE.NegRisk,
        feeRate: 0.01,
        speedBumpMs: 0,
        outcomes: ['Candidate A', 'Candidate B', 'Candidate C', 'Candidate D', 'Candidate E', 'Candidate F', 'Candidate G', 'Candidate H', 'Candidate I', 'Candidate J'],
        resolved: false,
        settlementValue: null,
      },
      {
        id: 3,
        title: 'BTC Year-End Scalar Range [$80,000 – $120,000]',
        category: 'CryptoUpDown',
        oracleRail: ORACLE_RAIL.CryptoUpDown,
        moduleType: MODULE_TYPE.Scalar,
        scalarLower: 80_000,
        scalarUpper: 120_000,
        feeRate: 0.01,
        speedBumpMs: 0,
        outcomes: ['LONG (Linear)', 'SHORT (Linear)'],
        resolved: false,
        settlementValue: null,
      },
      {
        id: 4,
        title: 'Niche Market: US CPI < 2.5% by Q3 (Dynamic pm-AMM)',
        category: 'SportsMacroSec',
        oracleRail: ORACLE_RAIL.SportsMacroSec,
        moduleType: MODULE_TYPE.Binary,
        isPmAmm: true,
        feeRate: 0.01,
        speedBumpMs: 0,
        outcomes: ['YES', 'NO'],
        resolved: false,
        settlementValue: null,
      },
      {
        id: 5,
        title: 'Subjective Policy Vote: Senate Passes AI Bill? (Arbitration)',
        category: 'PoliticsSubjective',
        oracleRail: ORACLE_RAIL.PoliticsSubjective,
        moduleType: MODULE_TYPE.Binary,
        feeRate: 0.01,
        speedBumpMs: 0,
        outcomes: ['YES', 'NO'],
        resolved: false,
        settlementValue: null,
      },
    ];

    this.pmAmm = new DynamicPmAmmPool(1000, 1.0);
    this.orders = [];
    this.pendingTakers = [];
    this.conditionalOrders = [];
    this.fills = [];
    this.taxLedger = [];
    this.surveillanceAlerts = [];
    this.whitelistRequests = [];
    this.openPositionHolders = { 5: new Set(['arbiter_1']) }; // Demo conflict-of-interest holder on market 5
    this.jurisdictionMode = 'Global Crypto-Native (Offshore + Geoblocked)';

    this.seedInitialOrderBooks();
  }

  seedInitialOrderBooks() {
    const now = Date.now();
    // Seed MM quotes across Binary markets 1 & 5 and Scalar market 3
    const fairUp = blackScholesDigitalUp(
      this.spotBtc,
      this.strikeBtc,
      this.btcVol,
      this.roundSecondsRemaining / 31_536_000
    );
    const bidUp = Math.max(0.02, Math.round((fairUp - 0.02) * 100) / 100);
    const askUp = Math.min(0.98, Math.round((fairUp + 0.02) * 100) / 100);

    // Give MM and trader some initial Binary tokens on Market 1 & 5 so COMPLEMENTARY and MERGE work out of the box
    this.addToken('mm_bot', packTokenId(1, MODULE_TYPE.Binary, 0), 500);
    this.addToken('mm_bot', packTokenId(1, MODULE_TYPE.Binary, 1), 500);
    this.addToken('trader', packTokenId(1, MODULE_TYPE.Binary, 0), 50);
    this.addToken('trader', packTokenId(2, MODULE_TYPE.NegRisk, 1), 40); // 40 NO shares on Candidate A for NegRisk demo

    this.orders = [
      { id: this.nextOrderId++, marketId: 1, trader: 'mm_bot', outcome: 'YES', side: 'BUY', price: bidUp, shares: 250, postOnly: true, isMm: true, ts: now },
      { id: this.nextOrderId++, marketId: 1, trader: 'mm_bot', outcome: 'YES', side: 'SELL', price: askUp, shares: 250, postOnly: true, isMm: true, ts: now },
      { id: this.nextOrderId++, marketId: 1, trader: 'mm_bot', outcome: 'NO', side: 'BUY', price: Number((1 - askUp).toFixed(2)), shares: 200, postOnly: true, isMm: true, ts: now },
      { id: this.nextOrderId++, marketId: 3, trader: 'mm_bot', outcome: 'YES', side: 'BUY', price: 0.30, shares: 200, postOnly: true, isMm: true, ts: now },
      { id: this.nextOrderId++, marketId: 3, trader: 'mm_bot', outcome: 'YES', side: 'SELL', price: 0.34, shares: 200, postOnly: true, isMm: true, ts: now },
      { id: this.nextOrderId++, marketId: 5, trader: 'mm_bot', outcome: 'YES', side: 'BUY', price: 0.44, shares: 200, postOnly: true, isMm: true, ts: now },
      { id: this.nextOrderId++, marketId: 5, trader: 'mm_bot', outcome: 'YES', side: 'SELL', price: 0.48, shares: 200, postOnly: true, isMm: true, ts: now },
    ];
  }

  getToken(trader, tokenId) {
    return this.balances[trader]?.tokens[tokenId] || 0;
  }

  addToken(trader, tokenId, delta) {
    if (!this.balances[trader]) return;
    this.balances[trader].tokens[tokenId] = Math.max(0, (this.balances[trader].tokens[tokenId] || 0) + delta);
  }

  normalizeYesCoord(order) {
    if (order.outcome === 'YES' && order.side === 'BUY') return { isYesBid: true, yesPx: order.price };
    if (order.outcome === 'NO' && order.side === 'SELL') return { isYesBid: true, yesPx: Number((1 - order.price).toFixed(4)) };
    if (order.outcome === 'YES' && order.side === 'SELL') return { isYesBid: false, yesPx: order.price };
    return { isYesBid: false, yesPx: Number((1 - order.price).toFixed(4)) };
  }

  tickSpot(delta = null) {
    const now = Date.now();
    const step = delta !== null ? delta : (Math.random() - 0.49) * 55;
    this.spotBtc = Math.max(82_000, Math.round((this.spotBtc + step) * 100) / 100);
    this.spotHistory.push({ ts: now, price: this.spotBtc });
    if (this.spotHistory.length > 60) this.spotHistory.shift();

    this.roundSecondsRemaining = this.roundSecondsRemaining <= 5 ? 300 : this.roundSecondsRemaining - 5;

    // Refresh MM quotes on BTC 5m market using Black-Scholes digital probability if MM heartbeat is alive
    if (this.mmHeartbeatActive) {
      this.mmLastPingMs = now;
      const fairUp = blackScholesDigitalUp(
        this.spotBtc,
        this.strikeBtc,
        this.btcVol,
        this.roundSecondsRemaining / 31_536_000
      );
      const bidUp = Math.max(0.02, Math.round((fairUp - 0.02) * 100) / 100);
      const askUp = Math.min(0.98, Math.round((fairUp + 0.02) * 100) / 100);
      for (const o of this.orders) {
        if (o.marketId === 1 && o.isMm && o.outcome === 'YES') {
          o.price = o.side === 'BUY' ? bidUp : askUp;
        }
      }
      this.evaluateConditionals(1, fairUp, now);
    } else {
      this.enforceDeadMansSwitch(now);
    }

    // Accrue tiny simulated yield tick across idle cash + open positions
    this.balances.trader.yieldEarned = Number((this.balances.trader.yieldEarned + 0.002).toFixed(4));
    this.flushPendingTakers(now);
  }

  enforceDeadMansSwitch(now = Date.now()) {
    const before = this.orders.length;
    this.orders = this.orders.filter((o) => !o.isMm || (this.mmHeartbeatActive && now - this.mmLastPingMs <= this.deadManTimeoutMs));
    return before - this.orders.length;
  }

  submitOrder({ marketId, trader = 'trader', outcome, side, price, shares, postOnly = false, isMm = false, now = Date.now() }) {
    const m = this.markets.find((x) => x.id === marketId);
    if (!m) throw new Error('Unknown market');
    if (m.resolved) throw new Error('Market already resolved');
    if (shares <= 0 || price <= 0 || price >= 1) throw new Error('Invalid order price or size');

    // Wash-trade surveillance check
    const recentSelf = this.fills.find(
      (f) =>
        f.marketId === marketId &&
        (f.takerTrader === trader || f.makerTrader === trader) &&
        Math.abs(f.shares - shares) < 1e-6 &&
        now - f.ts <= 10_000
    );
    if (recentSelf) {
      this.surveillanceAlerts.unshift({
        ts: new Date(now).toISOString(),
        type: 'WASH_TRADE_WARNING',
        detail: `Rapid round-trip size=${shares} by ${trader} on market #${marketId}`,
      });
    }

    const order = {
      id: this.nextOrderId++,
      marketId,
      trader,
      outcome,
      side,
      price: Number(price.toFixed(4)),
      shares: Number(shares),
      postOnly,
      isMm,
      ts: now,
      eligibleTs: now + (postOnly ? 0 : m.speedBumpMs || 0),
    };

    const crosses = this.findCrossingMaker(order) !== null;
    if (postOnly && crosses) {
      throw new Error('POST_ONLY rejected: would cross resting liquidity');
    }

    if (crosses && order.eligibleTs > now) {
      this.pendingTakers.push(order);
      return { status: 'QUEUED_SPEED_BUMP', orderId: order.id, delayMs: m.speedBumpMs };
    }

    if (crosses) {
      this.matchOrder(order, now);
      return { status: 'MATCHED', orderId: order.id };
    }

    this.orders.push(order);
    return { status: 'RESTING', orderId: order.id };
  }

  cancelOrder(orderId, trader = 'trader') {
    const before = this.orders.length + this.pendingTakers.length;
    this.orders = this.orders.filter((o) => !(o.id === orderId && o.trader === trader));
    this.pendingTakers = this.pendingTakers.filter((o) => !(o.id === orderId && o.trader === trader));
    return this.orders.length + this.pendingTakers.length < before;
  }

  flushPendingTakers(now = Date.now()) {
    const ready = [];
    const wait = [];
    for (const o of this.pendingTakers) {
      if (o.eligibleTs <= now) ready.push(o);
      else wait.push(o);
    }
    this.pendingTakers = wait;
    for (const o of ready) {
      this.matchOrder(o, now);
    }
    return ready.length;
  }

  findCrossingMaker(incoming) {
    const inc = this.normalizeYesCoord(incoming);
    let best = null;
    let bestPx = inc.isYesBid ? Infinity : -Infinity;
    for (const maker of this.orders) {
      if (maker.marketId !== incoming.marketId || maker.shares <= 1e-9 || maker.trader === incoming.trader) continue;
      const mk = this.normalizeYesCoord(maker);
      if (mk.isYesBid === inc.isYesBid) continue;
      const crosses = inc.isYesBid ? inc.yesPx + 1e-9 >= mk.yesPx : mk.yesPx + 1e-9 >= inc.yesPx;
      if (!crosses) continue;
      if ((inc.isYesBid && mk.yesPx < bestPx) || (!inc.isYesBid && mk.yesPx > bestPx)) {
        bestPx = mk.yesPx;
        best = maker;
      }
    }
    return best;
  }

  matchOrder(taker, now) {
    const m = this.markets.find((x) => x.id === taker.marketId);
    while (taker.shares > 1e-9) {
      const maker = this.findCrossingMaker(taker);
      if (!maker) break;

      const fillShares = Math.min(taker.shares, maker.shares);
      const yesPx = this.normalizeYesCoord(maker).yesPx;
      const yesTok = packTokenId(m.id, m.moduleType, 0);
      const noTok = packTokenId(m.id, m.moduleType, 1);

      let path = 'COMPLEMENTARY';
      if (maker.side === 'BUY' && taker.side === 'BUY' && maker.outcome !== taker.outcome) {
        path = 'MINT';
        const yesBuyer = maker.outcome === 'YES' ? maker.trader : taker.trader;
        const noBuyer = maker.outcome === 'NO' ? maker.trader : taker.trader;
        this.balances[yesBuyer].usdc -= fillShares * yesPx;
        this.balances[noBuyer].usdc -= fillShares * (1 - yesPx);
        this.addToken(yesBuyer, yesTok, fillShares);
        this.addToken(noBuyer, noTok, fillShares);
      } else if (maker.side === 'SELL' && taker.side === 'SELL' && maker.outcome !== taker.outcome) {
        path = 'MERGE';
        const yesSeller = maker.outcome === 'YES' ? maker.trader : taker.trader;
        const noSeller = maker.outcome === 'NO' ? maker.trader : taker.trader;
        this.addToken(yesSeller, yesTok, -fillShares);
        this.addToken(noSeller, noTok, -fillShares);
        this.balances[yesSeller].usdc += fillShares * yesPx;
        this.balances[noSeller].usdc += fillShares * (1 - yesPx);
      } else {
        const tok = maker.outcome === 'YES' ? yesTok : noTok;
        const px = maker.outcome === 'YES' ? yesPx : 1 - yesPx;
        const seller = maker.side === 'SELL' ? maker.trader : taker.trader;
        const buyer = maker.side === 'BUY' ? maker.trader : taker.trader;
        this.addToken(seller, tok, -fillShares);
        this.addToken(buyer, tok, fillShares);
        this.balances[buyer].usdc -= fillShares * px;
        this.balances[seller].usdc += fillShares * px;
      }

      const fees = computeQuadraticFee(fillShares, m.feeRate, yesPx, 0.3, 50);
      this.balances[taker.trader].usdc -= fees.takerFee;
      this.balances[maker.trader].usdc += fees.makerRebate;

      this.fills.unshift({
        id: this.fills.length + 1,
        marketId: m.id,
        path,
        makerTrader: maker.trader,
        takerTrader: taker.trader,
        shares: fillShares,
        yesPrice: yesPx,
        fees,
        ts: now,
      });

      this.taxLedger.unshift({
        tsIso: new Date(now).toISOString(),
        action: path,
        marketId: m.id,
        shares: fillShares,
        priceUsdc: yesPx,
        cashDeltaUsdc: taker.side === 'BUY' ? -(fillShares * yesPx) : fillShares * yesPx,
        feeUsdc: fees.takerFee,
        rebateUsdc: maker.trader === 'trader' ? fees.makerRebate : 0,
      });

      maker.shares -= fillShares;
      taker.shares -= fillShares;
      this.orders = this.orders.filter((o) => o.shares > 1e-9);
    }

    if (taker.shares > 1e-9) {
      this.orders.push(taker);
    }
  }

  convertNegRiskNoToYes(marketId, outcomeIndex, amount, trader = 'trader') {
    const m = this.markets.find((x) => x.id === marketId);
    if (!m || m.moduleType !== MODULE_TYPE.NegRisk) throw new Error('Not a NegRisk market');
    const noTok = packTokenId(marketId, MODULE_TYPE.NegRisk, outcomeIndex * 2 + 1);
    const held = this.getToken(trader, noTok);
    if (held + 1e-9 < amount) throw new Error('Insufficient NO shares to convert');
    this.addToken(trader, noTok, -amount);
    const minted = [];
    for (let j = 0; j < m.outcomes.length; j++) {
      if (j === outcomeIndex) continue;
      const yesTok = packTokenId(marketId, MODULE_TYPE.NegRisk, j * 2);
      this.addToken(trader, yesTok, amount);
      minted.push(m.outcomes[j]);
    }
    return minted;
  }

  ammSwap(side, shares, trader = 'trader') {
    const res = side === 'YES' ? this.pmAmm.buyYes(shares) : this.pmAmm.buyNo(shares);
    const fees = computeQuadraticFee(shares, 0.01, res.avgPrice, 0.3, 50);
    this.balances[trader].usdc -= res.cost + fees.takerFee;
    const tok = packTokenId(4, MODULE_TYPE.Binary, side === 'YES' ? 0 : 1);
    this.addToken(trader, tok, shares);
    this.taxLedger.unshift({
      tsIso: new Date().toISOString(),
      action: 'MINT',
      marketId: 4,
      shares,
      priceUsdc: res.avgPrice,
      cashDeltaUsdc: -res.cost,
      feeUsdc: fees.takerFee,
      rebateUsdc: 0,
    });
    return { ...res, fees };
  }

  addConditionalOrder({ marketId, type, triggerPrice, trailDelta = 0.05, takeProfitPrice = 0.8, shares, outcome = 'YES', side = 'SELL' }) {
    const cond = {
      id: this.nextCondId++,
      marketId,
      trader: 'trader',
      type,
      outcome,
      side,
      shares,
      triggerPrice,
      trailDelta,
      peakPrice: triggerPrice,
      takeProfitPrice,
      triggered: false,
    };
    this.conditionalOrders.push(cond);
    return cond;
  }

  evaluateConditionals(marketId, currentYesPrice, now = Date.now()) {
    const fired = [];
    for (const c of this.conditionalOrders) {
      if (c.triggered || c.marketId !== marketId) continue;
      const px = c.outcome === 'YES' ? currentYesPrice : 1 - currentYesPrice;
      let hit = false;
      if (c.type === 'STOP_LOSS') hit = px <= c.triggerPrice;
      else if (c.type === 'TAKE_PROFIT') hit = px >= c.triggerPrice;
      else if (c.type === 'TRAILING_STOP') {
        if (px > c.peakPrice) c.peakPrice = px;
        hit = px <= c.peakPrice - c.trailDelta;
      } else if (c.type === 'OCO') {
        hit = px <= c.triggerPrice || px >= c.takeProfitPrice;
      }
      if (hit) {
        c.triggered = true;
        c.triggeredAt = new Date(now).toISOString();
        fired.push(c);
      }
    }
    return fired;
  }

  resolveViaOracle(marketId, { arbiter = 'arbiter_2', value = 1.0, appealsClosed = true, zkProofHash = '0xzk12345678' } = {}) {
    const m = this.markets.find((x) => x.id === marketId);
    if (!m) throw new Error('Unknown market');
    if (m.resolved) throw new Error('Already resolved');

    if (m.category === 'CryptoUpDown') {
      if (m.moduleType === MODULE_TYPE.Scalar) {
        m.settlementValue = value;
      } else {
        const closeTwap = computeTwap(this.spotHistory, Date.now(), 60_000) || this.spotBtc;
        m.settlementValue = closeTwap > this.strikeBtc ? 1 : 0;
      }
    } else if (m.category === 'SportsMacroSec') {
      if (!zkProofHash || zkProofHash.length < 8) throw new Error('Invalid zkTLS HTTPS proof');
      m.settlementValue = value;
    } else {
      if (this.openPositionHolders[marketId]?.has(arbiter)) {
        throw new Error(`Conflict of interest blocked: ${arbiter} holds open position in market #${marketId}`);
      }
      if (!appealsClosed) throw new Error('Appeals window still open');
      m.settlementValue = value;
    }
    m.resolved = true;
    return m;
  }

  createPermissionlessMarket({ title, rules, sourceUrl, bondUsdc = 250 }) {
    const lint = lintMarketRules(title, rules, sourceUrl);
    if (!lint.passed) return { ok: false, lint };
    if (this.balances.trader.usdc < bondUsdc) {
      return { ok: false, lint: { passed: false, warnings: ['Insufficient USDC for 250 USDC bond'] } };
    }
    this.balances.trader.usdc -= bondUsdc;
    const id = this.nextMarketId++;
    this.markets.push({
      id,
      title,
      category: 'SportsMacroSec',
      oracleRail: ORACLE_RAIL.SportsMacroSec,
      moduleType: MODULE_TYPE.Binary,
      feeRate: 0.01,
      speedBumpMs: 0,
      outcomes: ['YES', 'NO'],
      creatorBondUsdc: bondUsdc,
      creatorFeeSharePct: 0.5,
      resolved: false,
      settlementValue: null,
    });
    return { ok: true, marketId: id, lint };
  }

  exportTaxCsv() {
    const header = 'timestamp,action,market_id,shares,price_usdc,cash_delta_usdc,fee_usdc,rebate_usdc';
    const lines = this.taxLedger.map(
      (r) => `${r.tsIso},${r.action},${r.marketId},${r.shares.toFixed(4)},${r.priceUsdc.toFixed(4)},${r.cashDeltaUsdc.toFixed(4)},${r.feeUsdc.toFixed(4)},${r.rebateUsdc.toFixed(4)}`
    );
    return [header, ...lines].join('\n');
  }

  snapshot() {
    const fairUp = blackScholesDigitalUp(
      this.spotBtc,
      this.strikeBtc,
      this.btcVol,
      this.roundSecondsRemaining / 31_536_000
    );
    const twap60 = computeTwap(this.spotHistory, Date.now(), 60_000) || this.spotBtc;
    const t = this.balances.trader;
    // Post-fee, deposit-adjusted Net PnL
    const totalFeesPaid = this.fills
      .filter((f) => f.takerTrader === 'trader')
      .reduce((acc, f) => acc + f.fees.takerFee, 0);
    const tokenMarkValue = Object.entries(t.tokens).reduce((acc, [tid, qty]) => acc + qty * 0.5, 0);
    const netPnlPostFee = t.usdc + tokenMarkValue + t.yieldEarned - t.deposited;

    return {
      appEnv: this.appEnv,
      jurisdictionMode: this.jurisdictionMode,
      spotBtc: this.spotBtc,
      strikeBtc: this.strikeBtc,
      twap60s: Number(twap60.toFixed(2)),
      fairUpProb: Number(fairUp.toFixed(4)),
      roundSecondsRemaining: this.roundSecondsRemaining,
      mmHeartbeatActive: this.mmHeartbeatActive,
      mmAlive: this.mmHeartbeatActive && Date.now() - this.mmLastPingMs <= this.deadManTimeoutMs,
      yieldApy: this.yieldApy,
      trader: {
        usdc: Number(t.usdc.toFixed(2)),
        deposited: t.deposited,
        yieldEarned: Number(t.yieldEarned.toFixed(4)),
        totalFeesPaid: Number(totalFeesPaid.toFixed(4)),
        netPnlPostFee: Number(netPnlPostFee.toFixed(2)),
        tokens: t.tokens,
      },
      markets: this.markets,
      pmAmm: {
        yesPrice: Number(this.pmAmm.yesPrice().toFixed(4)),
        tau: this.pmAmm.tau,
        xYes: Number(this.pmAmm.xYes.toFixed(2)),
        yNo: Number(this.pmAmm.yNo.toFixed(2)),
        residual: this.pmAmm.invariantResidual(),
      },
      orders: this.orders,
      pendingTakersCount: this.pendingTakers.length,
      conditionalOrders: this.conditionalOrders,
      fills: this.fills.slice(0, 15),
      surveillanceAlerts: this.surveillanceAlerts.slice(0, 10),
      whitelistRequests: this.whitelistRequests,
    };
  }
}
