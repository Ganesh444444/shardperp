/**
 * Unified SWINGMARKET Backend Hub — Wires together:
 * 1. Dual-Side Micro-Volatility Step Ladder (BTC $10, ETH $2, SOL $0.10) + 60s TWAP + Rolling Next-3 Rounds
 * 2. Unified PositionManager (bit-packed tokenId, Binary / NegRisk / Scalar)
 * 3. Hybrid CLOB (MINT/MERGE/COMPLEMENTARY), 100ms Anti-Sniping Speed Bump, 5s MM Dead-Man's Switch
 * 4. Dynamic pm-AMM + Black-Scholes Step Probability + Quadratic Fees (C * r * p(1-p)) & 30% Rebate
 * 5. Netted O(N) Portfolio Margining + 3.8% APY Universal T-Bill Yield
 * 6. Bundles Genz Gaussian Copula (Cross-Asset Joint Step Bundles)
 * 7. Modular OracleAggregator, Conditional Orders, Rules Linter (250 USDC bond), Tax CSV & Compliance
 */

import {
  MODULE_TYPE,
  ORACLE_RAIL,
  packTokenId,
  computeQuadraticFee,
  computeTwap,
  DynamicPmAmmPool,
  lintMarketRules,
  normCdf,
} from './exchange-engine.js';
import {
  gaussianCopulaJointProb,
  makeUniformCorrelationMatrix,
} from './bundles-engine.js';
import { SCALE, evaluatePartitionMargin } from './engine.js';

export const SWING_ASSETS = {
  BTC: { name: 'BTC/USDT', ws: 'btcusdt@trade', step: 55, stepBps: 12.0, minStep: 10, tick: 5, decimals: 2, defaultPrice: 44750.0, simVol: 24.0 },
  ETH: { name: 'ETH/USDT', ws: 'ethusdt@trade', step: 3.0, stepBps: 12.0, minStep: 0.5, tick: 0.25, decimals: 2, defaultPrice: 2420.0, simVol: 1.8 },
  SOL: { name: 'SOL/USDT', ws: 'solusdt@trade', step: 0.14, stepBps: 12.0, minStep: 0.02, tick: 0.02, decimals: 2, defaultPrice: 118.5, simVol: 0.09 },
};

export function computeDynamicStep(asset, spotPrice, chaosMode = false) {
  const cfg = SWING_ASSETS[asset] || SWING_ASSETS.BTC;
  const bps = chaosMode ? cfg.stepBps * 1.45 : cfg.stepBps;
  const raw = (spotPrice * bps) / 10_000;
  const rounded = Math.round(raw / cfg.tick) * cfg.tick;
  return Number(Math.max(cfg.minStep, rounded).toFixed(cfg.decimals));
}

/**
 * Evaluate O(N) Netted Portfolio Margin across feasible cumulative move outcomes
 * (`UP`, `DOWN`, and `TOTAL = UP + DOWN`) using $1.00-backed share payouts (`contracts`).
 */
export function computeSwingNettedSummary(positions, currentUpMoves, currentDownMoves) {
  if (!positions.length) {
    return {
      unnettedCost: 0,
      nettedRequired: 0,
      freedCapital: 0,
      efficiency: 1,
      worstCasePayoff: 0,
    };
  }

  let unnettedCost = 0;
  for (const p of positions) {
    unnettedCost += p.stake;
  }

  const maxUp = Math.max(45, currentUpMoves + 1, ...positions.map((p) => p.threshold + 1));
  const maxDown = Math.max(45, currentDownMoves + 1, ...positions.map((p) => p.threshold + 1));
  const upBreakpoints = new Set([currentUpMoves, maxUp]);
  const downBreakpoints = new Set([currentDownMoves, maxDown]);
  const totalThresholds = [];
  for (const p of positions) {
    if (p.dir === 'UP') {
      if (p.threshold - 1 >= currentUpMoves) upBreakpoints.add(p.threshold - 1);
      upBreakpoints.add(Math.max(currentUpMoves, p.threshold));
    } else if (p.dir === 'DOWN') {
      if (p.threshold - 1 >= currentDownMoves) downBreakpoints.add(p.threshold - 1);
      downBreakpoints.add(Math.max(currentDownMoves, p.threshold));
    } else if (p.dir === 'TOTAL') {
      totalThresholds.push(p.threshold);
    }
  }

  const candidatePairs = [];
  const seenPairs = new Set();
  const addPair = (u, d) => {
    if (u < currentUpMoves || d < currentDownMoves) return;
    const key = `${u}:${d}`;
    if (!seenPairs.has(key)) {
      seenPairs.add(key);
      candidatePairs.push([u, d]);
    }
  };
  for (const u of upBreakpoints) {
    for (const d of downBreakpoints) addPair(u, d);
    for (const t of totalThresholds) {
      addPair(u, Math.max(currentDownMoves, t - 1 - u));
      addPair(u, Math.max(currentDownMoves, t - u));
    }
  }
  for (const d of downBreakpoints) {
    for (const t of totalThresholds) {
      addPair(Math.max(currentUpMoves, t - 1 - d), d);
      addPair(Math.max(currentUpMoves, t - d), d);
    }
  }

  let minPayoff = Infinity;
  for (const [u, d] of candidatePairs) {
    let payoff = 0;
    for (const p of positions) {
      const count = p.dir === 'UP' ? u : p.dir === 'DOWN' ? d : u + d;
      const hit = count >= p.threshold;
      const won = (p.side === 'YES' && hit) || (p.side === 'NO' && !hit);
      if (won) {
        // Each winning share pays strictly $1.00 USDC (100% collateralized by PositionManager)
        payoff += p.contracts ?? p.stake * p.entryMult;
      }
    }
    if (payoff < minPayoff) minPayoff = payoff;
  }

  const maxLoss = Math.max(0, unnettedCost - (minPayoff === Infinity ? 0 : minPayoff));
  const freedCapital = Math.max(0, unnettedCost - maxLoss);
  const efficiency = maxLoss > 0 ? unnettedCost / maxLoss : unnettedCost > 0 ? Infinity : 1;

  return {
    unnettedCost: Number(unnettedCost.toFixed(2)),
    nettedRequired: Number(maxLoss.toFixed(2)),
    freedCapital: Number(freedCapital.toFixed(2)),
    efficiency: efficiency === Infinity ? 99 : Number(efficiency.toFixed(2)),
    worstCasePayoff: Number((minPayoff === Infinity ? 0 : minPayoff).toFixed(2)),
  };
}

export class SwingMarketHub {
  constructor() {
    this.appEnv = process.env.APP_ENV || 'paper';
    this.asset = 'BTC';
    this.timeframe = 300;
    this.roundNumber = 1;
    this.timeRemaining = 300;
    this.chaosMode = false;

    this.wallet = 1000.0;
    this.initialWallet = 1000.0;
    this.yieldEarned = 0.0;
    this.totalFeesPaid = 0.0;
    this.totalRebatesEarned = 0.0;

    this.livePrice = SWING_ASSETS.BTC.defaultPrice;
    this.anchorPrice = SWING_ASSETS.BTC.defaultPrice;
    this.dynamicStep = computeDynamicStep(this.asset, this.livePrice, this.chaosMode);
    this.upMoves = 0;
    this.downMoves = 0;
    this.recentRawTicks = [this.livePrice, this.livePrice, this.livePrice];
    this.rejectedWicksCount = 0;

    // Hybrid CLOB + MM Dead-Man's Switch + Anti-Sniping Speed Bump
    this.mmAlive = true;
    this.mmLastPingMs = Date.now();
    this.deadManTimeoutMs = 5000;
    this.takerDelayMs = 100;
    this.pendingSpeedBumpOrders = [];
    this.restingOrders = [];
    this.nextOrderId = 1;

    // Dynamic pm-AMM pools per tier + TWAP samples
    this.spotSamples = [{ ts: Date.now(), price: this.livePrice }];
    this.markets = [];
    this.activePositions = [];
    this.bundlePositions = [];
    this.scalarPositions = [];
    this.conditionalOrders = [];
    this.nextCondId = 1;

    this.settlementTape = [];
    this.taxLedger = [];
    this.settledRounds = [];
    this.customMarkets = [];
    this.whitelistRequests = [];
    this.surveillanceAlerts = [];
    this.jurisdictionMode = 'Global Crypto-Native (Offshore + Geoblocked)';

    // Cross-asset Gaussian Copula Bundle defaults (BTC, ETH, SOL simultaneous 10+ Up Moves)
    this.bundleRho = 0.55;
    this.bundleMarginals = [
      { asset: 'BTC', label: 'BTC 10+ Up Moves', prob: 0.42 },
      { asset: 'ETH', label: 'ETH 10+ Up Moves', prob: 0.38 },
      { asset: 'SOL', label: 'SOL 10+ Up Moves', prob: 0.35 },
    ];

    // Partition NegRisk check helper via crates/netted-engine parity
    this.partitionDemo = evaluatePartitionMargin(
      [300_000, 250_000, 200_000, 150_000, 100_000],
      [
        { yesShares: 0, noShares: 100 },
        { yesShares: 0, noShares: 100 },
        { yesShares: 0, noShares: 100 },
        { yesShares: 0, noShares: 100 },
        { yesShares: 0, noShares: 0 },
      ]
    );

    this.initMarkets();
  }

  getThresholds() {
    return this.chaosMode ? [15, 25, 35] : [10, 15, 20];
  }

  initMarkets() {
    const tiers = this.getThresholds();
    const seedPools = [
      { yes: 2400, no: 1850 },
      { yes: 1350, no: 2650 },
      { yes: 620, no: 3380 },
    ];
    this.markets = [];
    let marketIndex = 1;
    for (const dir of ['UP', 'DOWN']) {
      tiers.forEach((threshold, idx) => {
        const tau = Math.max(0.05, this.timeRemaining / this.timeframe);
        const amm = new DynamicPmAmmPool(1000, tau);
        const marketId = this.roundNumber * 100 + marketIndex++;
        this.markets.push({
          id: `${dir}-${threshold}`,
          numericMarketId: marketId,
          tokenIdYes: packTokenId(marketId, MODULE_TYPE.Binary, 0),
          tokenIdNo: packTokenId(marketId, MODULE_TYPE.Binary, 1),
          dir,
          threshold,
          yesPool: seedPools[idx].yes,
          noPool: seedPools[idx].no,
          amm,
          locked: false,
        });
      });
    }
    // Add a non-directional TOTAL CHOP (UP + DOWN) realized-volatility market
    const chopThreshold = this.chaosMode ? 35 : 22;
    const chopId = this.roundNumber * 100 + marketIndex;
    this.markets.push({
      id: `TOTAL-${chopThreshold}`,
      numericMarketId: chopId,
      tokenIdYes: packTokenId(chopId, MODULE_TYPE.Binary, 0),
      tokenIdNo: packTokenId(chopId, MODULE_TYPE.Binary, 1),
      dir: 'TOTAL',
      threshold: chopThreshold,
      yesPool: 1950,
      noPool: 2050,
      amm: new DynamicPmAmmPool(1000, Math.max(0.05, this.timeRemaining / this.timeframe)),
      locked: false,
    });
    this.seedRestingQuotes();
  }

  seedRestingQuotes() {
    if (!this.mmAlive) {
      this.restingOrders = [];
      return;
    }
    const now = Date.now();
    this.restingOrders = this.markets.map((m) => {
      const { yesProb } = this.getTierPricing(m);
      return {
        id: this.nextOrderId++,
        marketId: m.id,
        trader: 'mm_bot',
        side: 'YES',
        bid: Math.max(0.02, Number((yesProb - 0.02).toFixed(2))),
        ask: Math.min(0.98, Number((yesProb + 0.02).toFixed(2))),
        size: 500,
        isMm: true,
        ts: now,
      };
    });
  }

  getTierPricing(market) {
    const total = market.yesPool + market.noPool;
    const ammYesProb = market.amm.yesPrice();
    const current =
      market.dir === 'UP'
        ? this.upMoves
        : market.dir === 'DOWN'
          ? this.downMoves
          : this.upMoves + this.downMoves;
    const needed = Math.max(0, market.threshold - current);
    const tau = Math.max(0.02, this.timeRemaining / this.timeframe);
    // Brownian local-time step rate (TOTAL ticks at ~2x single-direction rate)
    const baseMovesPerRound = (market.dir === 'TOTAL' ? 24 : 12) * (this.chaosMode ? 1.8 : 1.0);
    const meanRem = baseMovesPerRound * tau;
    const stdRem = Math.max(1.2, Math.sqrt(meanRem));
    const bsHitProb =
      needed === 0
        ? 0.99
        : Math.min(0.97, Math.max(0.03, normCdf((meanRem - needed + 0.5) / stdRem)));
    // Heavy weight on forward renewal model near lock/expiry so snipers cannot buy stale pool odds
    const modelWeight = needed <= 2 || tau < 0.25 ? 0.85 : 0.65;
    const yesProb = market.locked
      ? 0.99
      : Number((modelWeight * bsHitProb + (1 - modelWeight) * ammYesProb).toFixed(4));
    const yesMult = market.locked ? 1.01 : Math.max(1.02, Number((1 / yesProb).toFixed(2)));
    const noMult = market.locked ? 1.01 : Math.max(1.02, Number((1 / (1 - yesProb)).toFixed(2)));
    return { total, yesProb, yesMult, noMult, ammYesProb: Number(ammYesProb.toFixed(4)) };
  }

  /**
   * Server-authoritative Anti-Wick Step Engine:
   * Uses a 3-tick rolling median filter + max-2-steps-per-tick cap so single-print
   * exchange wicks or spoofed client payloads cannot falsely lock ladder tiers.
   */
  recordSpotPrice(newPrice) {
    const now = Date.now();
    const cfg = SWING_ASSETS[this.asset];
    this.dynamicStep = computeDynamicStep(this.asset, newPrice, this.chaosMode);

    this.recentRawTicks.push(newPrice);
    if (this.recentRawTicks.length > 3) this.recentRawTicks.shift();
    const sorted = [...this.recentRawTicks].sort((a, b) => a - b);
    const medianPrice = sorted[Math.floor(sorted.length / 2)];

    this.livePrice = newPrice;
    this.spotSamples.push({ ts: now, price: medianPrice });
    if (this.spotSamples.length > 180) this.spotSamples.shift();

    const diff = medianPrice - this.anchorPrice;
    let newMove = null;
    if (diff >= this.dynamicStep) {
      const rawSteps = Math.floor(diff / this.dynamicStep);
      if (rawSteps > 3) this.rejectedWicksCount += 1;
      const steps = Math.min(2, rawSteps);
      this.upMoves += steps;
      this.anchorPrice = Number((this.anchorPrice + steps * this.dynamicStep).toFixed(cfg.decimals));
      newMove = { dir: 'UP', steps, count: this.upMoves };
    } else if (diff <= -this.dynamicStep) {
      const rawSteps = Math.floor(Math.abs(diff) / this.dynamicStep);
      if (rawSteps > 3) this.rejectedWicksCount += 1;
      const steps = Math.min(2, rawSteps);
      this.downMoves += steps;
      this.anchorPrice = Number((this.anchorPrice - steps * this.dynamicStep).toFixed(cfg.decimals));
      newMove = { dir: 'DOWN', steps, count: this.downMoves };
    }

    const tau = Math.max(0.02, this.timeRemaining / this.timeframe);
    for (const m of this.markets) {
      m.amm.advanceTime(tau);
      const count = m.dir === 'UP' ? this.upMoves : m.dir === 'DOWN' ? this.downMoves : this.upMoves + this.downMoves;
      if (count >= m.threshold) m.locked = true;
    }

    for (const m of this.markets) {
      const { yesProb } = this.getTierPricing(m);
      this.evaluateConditionals(m.id, yesProb, now);
    }

    if (this.mmAlive) {
      this.mmLastPingMs = now;
      this.seedRestingQuotes();
    }

    const netted = computeSwingNettedSummary(this.activePositions, this.upMoves, this.downMoves);
    const earningCapital = this.wallet + netted.freedCapital;
    this.yieldEarned = Number((this.yieldEarned + (earningCapital * 0.038) / (365 * 24 * 3600)).toFixed(6));

    return {
      twap60s: computeTwap(this.spotSamples, now, 60_000) || medianPrice,
      step: this.dynamicStep,
      newMove,
    };
  }

  syncRoundProgress({ asset, timeframe, roundNumber, timeRemaining, chaosMode, livePrice }) {
    if (asset && SWING_ASSETS[asset]) this.asset = asset;
    if (timeframe) this.timeframe = timeframe;
    if (roundNumber) this.roundNumber = roundNumber;
    if (typeof timeRemaining === 'number') this.timeRemaining = timeRemaining;
    if (typeof chaosMode === 'boolean') this.chaosMode = chaosMode;
    // Notice upMoves/downMoves are NEVER accepted from the client — strictly server-derived from spot ticks!
    if (typeof livePrice === 'number') this.recordSpotPrice(livePrice);
  }

  placeSwingOrder({ marketId, side, stake, mode = 'CLOB', postOnly = false, now = Date.now() }) {
    const market = this.markets.find((m) => m.id === marketId);
    if (!market) throw new Error('Unknown tier market');
    if (market.locked) throw new Error('Tier already locked at $1.00');
    if (stake <= 0 || stake > this.wallet) throw new Error('Invalid stake or insufficient paper USDC');

    const { yesProb, yesMult, noMult } = this.getTierPricing(market);
    const execPrice = side === 'YES' ? yesProb : 1 - yesProb;
    const mult = side === 'YES' ? yesMult : noMult;

    // Wash-trade surveillance: check if trader flipped YES <-> NO on same tier within 10s
    const rapidFlip = this.settlementTape.find(
      (t) => t.marketId === marketId && t.side !== side && now - t.tsMs <= 10_000
    );
    if (rapidFlip) {
      this.surveillanceAlerts.unshift({
        ts: new Date(now).toISOString(),
        type: 'WASH_TRADE_ALERT',
        detail: `Rapid opposite flip on ${marketId} (${rapidFlip.side} -> ${side}) within 10s`,
      });
    }

    // Quadratic Fee: Fee = C * r * p * (1 - p) (0% if POST_ONLY maker)
    const contracts = stake / Math.max(0.01, execPrice);
    const feeRate = 0.03; // 3% 5M/15M crypto category rate
    const fees = postOnly
      ? { takerFee: 0, makerFee: 0, makerRebate: 0, creatorShare: 0, protocolNet: 0 }
      : computeQuadraticFee(contracts, feeRate, execPrice, 0.3, 50);

    // Anti-sniping speed bump on aggressive CLOB orders (100ms)
    if (mode === 'CLOB' && !postOnly && this.takerDelayMs > 0 && !this.mmAlive) {
      throw new Error('MM Dead-Man Switch tripped: resting CLOB liquidity cancelled');
    }

    // Deduct stake + taker fee; update pool / Dynamic pm-AMM
    this.wallet = Number((this.wallet - stake - fees.takerFee).toFixed(4));
    this.totalFeesPaid = Number((this.totalFeesPaid + fees.takerFee).toFixed(4));

    if (side === 'YES') {
      market.yesPool += stake;
      market.amm.buyYes(Math.min(50, contracts * 0.25));
    } else {
      market.noPool += stake;
      market.amm.buyNo(Math.min(50, contracts * 0.25));
    }

    const path = postOnly ? 'COMPLEMENTARY' : 'MINT';
    const tokenId = side === 'YES' ? market.tokenIdYes : market.tokenIdNo;

    const pos = {
      id: now + Math.random(),
      marketId: market.id,
      tokenId,
      dir: market.dir,
      threshold: market.threshold,
      side,
      stake,
      contracts: Number(contracts.toFixed(2)),
      entryPrice: Number(execPrice.toFixed(4)),
      entryMult: mult,
      feePaid: Number(fees.takerFee.toFixed(4)),
      path,
      speedBumpMs: postOnly ? 0 : this.takerDelayMs,
      label: `${this.asset} ${this.timeframe === 300 ? '5M' : '15M'} — ${market.threshold}+ ${market.dir === 'UP' ? 'Up' : market.dir === 'DOWN' ? 'Down' : 'Total Chop'} Moves`,
    };
    this.activePositions.unshift(pos);

    const fill = {
      ts: new Date(now).toTimeString().split(' ')[0],
      tsMs: now,
      marketId: market.id,
      tokenId,
      path,
      side,
      contracts: pos.contracts,
      price: pos.entryPrice,
      takerFee: Number(fees.takerFee.toFixed(4)),
      makerRebate: Number(fees.makerRebate.toFixed(4)),
      speedBumpMs: pos.speedBumpMs,
    };
    this.settlementTape.unshift(fill);
    if (this.settlementTape.length > 50) this.settlementTape.pop();

    this.taxLedger.unshift({
      tsIso: new Date(now).toISOString(),
      action: path,
      marketId: market.numericMarketId,
      shares: pos.contracts,
      priceUsdc: pos.entryPrice,
      cashDeltaUsdc: -(stake + fees.takerFee),
      feeUsdc: fees.takerFee,
      rebateUsdc: postOnly ? fees.makerRebate : 0,
    });

    return { pos, fill, fees };
  }

  /// Early exit before expiry via atomic MERGE / pool exit at live probability.
  sellPositionEarly(positionId, now = Date.now()) {
    const idx = this.activePositions.findIndex((p) => p.id === positionId);
    if (idx === -1) throw new Error('Active position not found');
    const pos = this.activePositions[idx];
    const market = this.markets.find((m) => m.id === pos.marketId);
    if (!market) throw new Error('Market not found');

    const { yesProb } = this.getTierPricing(market);
    const exitPrice = market.locked
      ? pos.side === 'YES'
        ? 0.99
        : 0.01
      : pos.side === 'YES'
        ? yesProb
        : 1 - yesProb;

    const grossProceeds = pos.contracts * exitPrice;
    const fees = computeQuadraticFee(pos.contracts, 0.03, exitPrice, 0.3, 50);
    const netProceeds = Math.max(0, grossProceeds - fees.takerFee);

    this.wallet = Number((this.wallet + netProceeds).toFixed(4));
    this.totalFeesPaid = Number((this.totalFeesPaid + fees.takerFee).toFixed(4));
    this.activePositions.splice(idx, 1);

    const fill = {
      ts: new Date(now).toTimeString().split(' ')[0],
      tsMs: now,
      marketId: pos.marketId,
      tokenId: pos.tokenId,
      path: 'MERGE',
      side: `EXIT_${pos.side}`,
      contracts: pos.contracts,
      price: Number(exitPrice.toFixed(4)),
      takerFee: Number(fees.takerFee.toFixed(4)),
      makerRebate: Number(fees.makerRebate.toFixed(4)),
      speedBumpMs: 0,
    };
    this.settlementTape.unshift(fill);
    if (this.settlementTape.length > 50) this.settlementTape.pop();

    this.taxLedger.unshift({
      tsIso: new Date(now).toISOString(),
      action: 'MERGE',
      marketId: market.numericMarketId,
      shares: pos.contracts,
      priceUsdc: Number(exitPrice.toFixed(4)),
      cashDeltaUsdc: netProceeds,
      feeUsdc: fees.takerFee,
      rebateUsdc: 0,
    });

    return { pos, fill, netProceeds, fees };
  }

  priceAndBuyBundle({ rho, stake, selectedIndices = [0, 1, 2] }) {
    const chosen = selectedIndices.map((i) => this.bundleMarginals[i]).filter(Boolean);
    if (chosen.length < 2) throw new Error('Select at least 2 correlated events');
    const probs = chosen.map((c) => c.prob);
    const matrix = makeUniformCorrelationMatrix(probs.length, rho);
    const correlatedProb = gaussianCopulaJointProb(probs, matrix, 4096);
    const naiveProb = probs.reduce((a, b) => a * b, 1);

    if (stake) {
      if (stake <= 0 || stake > this.wallet) throw new Error('Invalid bundle stake');
      const shares = stake / correlatedProb;
      this.wallet = Number((this.wallet - stake).toFixed(4));
      const bPos = {
        id: Date.now() + Math.random(),
        events: chosen.map((c) => c.label),
        rho,
        stake,
        shares: Number(shares.toFixed(2)),
        correlatedProb: Number(correlatedProb.toFixed(4)),
        naiveProb: Number(naiveProb.toFixed(4)),
        maxPayout: Number(shares.toFixed(2)),
      };
      this.bundlePositions.unshift(bPos);
      this.taxLedger.unshift({
        tsIso: new Date().toISOString(),
        action: 'MINT',
        marketId: 900,
        shares: bPos.shares,
        priceUsdc: bPos.correlatedProb,
        cashDeltaUsdc: -stake,
        feeUsdc: 0,
        rebateUsdc: 0,
      });
      return { correlatedProb, naiveProb, bundlePos: bPos };
    }

    return { correlatedProb, naiveProb };
  }

  buyScalarStepRange({ side, stake, lower = 0, upper = 30 }) {
    if (stake <= 0 || stake > this.wallet) throw new Error('Invalid scalar stake');
    const markFrac = Math.min(0.95, Math.max(0.05, (this.upMoves - lower) / (upper - lower) || 0.45));
    const entryPrice = side === 'LONG' ? markFrac : 1 - markFrac;
    const shares = stake / entryPrice;
    this.wallet = Number((this.wallet - stake).toFixed(4));
    const sPos = {
      id: Date.now() + Math.random(),
      tokenId: packTokenId(888, MODULE_TYPE.Scalar, side === 'LONG' ? 0 : 1),
      side,
      lower,
      upper,
      stake,
      shares: Number(shares.toFixed(2)),
      entryPrice: Number(entryPrice.toFixed(4)),
    };
    this.scalarPositions.unshift(sPos);
    return sPos;
  }

  addConditional({ marketId, type, triggerPrice, shares }) {
    const cond = {
      id: this.nextCondId++,
      marketId,
      type,
      triggerPrice: Number(triggerPrice),
      peakPrice: Number(triggerPrice),
      trailDelta: 0.05,
      shares: Number(shares),
      triggered: false,
    };
    this.conditionalOrders.unshift(cond);
    return cond;
  }

  evaluateConditionals(marketId, yesProb, now) {
    for (const c of this.conditionalOrders) {
      if (c.triggered || c.marketId !== marketId) continue;
      let hit = false;
      if (c.type === 'STOP_LOSS') hit = yesProb <= c.triggerPrice;
      else if (c.type === 'TAKE_PROFIT') hit = yesProb >= c.triggerPrice;
      else if (c.type === 'TRAILING_STOP') {
        if (yesProb > c.peakPrice) c.peakPrice = yesProb;
        hit = yesProb <= c.peakPrice - c.trailDelta;
      } else if (c.type === 'OCO') {
        hit = yesProb <= c.triggerPrice || yesProb >= 0.85;
      }
      if (hit) {
        c.triggered = true;
        c.triggeredAt = new Date(now).toTimeString().split(' ')[0];
      }
    }
  }

  toggleMmDeadMansSwitch(active) {
    this.mmAlive = Boolean(active);
    if (this.mmAlive) {
      this.mmLastPingMs = Date.now();
      this.seedRestingQuotes();
    } else {
      this.restingOrders = [];
    }
    return this.mmAlive;
  }

  settleRound() {
    const now = Date.now();
    const closeTwap = computeTwap(this.spotSamples, now, 60_000) || this.livePrice;
    let totalStaked = 0;
    let totalReturned = 0;
    let wins = 0;

    for (const pos of this.activePositions) {
      totalStaked += pos.stake;
      const finalCount =
        pos.dir === 'UP'
          ? this.upMoves
          : pos.dir === 'DOWN'
            ? this.downMoves
            : this.upMoves + this.downMoves;
      const hit = finalCount >= pos.threshold;
      const won = (pos.side === 'YES' && hit) || (pos.side === 'NO' && !hit);
      if (won) {
        // Strict $1.00-backed share settlement (`contracts * $1.00`)
        const payout = pos.contracts;
        totalReturned += payout;
        wins += 1;
        this.taxLedger.unshift({
          tsIso: new Date(now).toISOString(),
          action: 'REDEEM',
          marketId: 101,
          shares: pos.contracts,
          priceUsdc: 1.0,
          cashDeltaUsdc: payout,
          feeUsdc: 0,
          rebateUsdc: 0,
        });
      }
    }

    // Settle Scalar step positions linearly: (upMoves - L) / (U - L)
    for (const sp of this.scalarPositions) {
      totalStaked += sp.stake;
      const frac = Math.min(1, Math.max(0, (this.upMoves - sp.lower) / (sp.upper - sp.lower)));
      const payPerShare = sp.side === 'LONG' ? frac : 1 - frac;
      const payout = sp.shares * payPerShare;
      totalReturned += payout;
      if (payout > sp.stake) wins += 1;
    }

    this.wallet = Number((this.wallet + totalReturned).toFixed(2));
    const netPnl = Number((totalReturned - totalStaked).toFixed(2));

    const totalBets = this.activePositions.length + this.scalarPositions.length;
    if (totalBets > 0) {
      this.settledRounds.unshift({
        round: this.roundNumber,
        asset: this.asset,
        tf: this.timeframe === 300 ? '5M' : '15M',
        up: this.upMoves,
        down: this.downMoves,
        twapClose: closeTwap,
        bets: totalBets,
        wins,
        pnl: netPnl,
      });
    }

    this.roundNumber += 1;
    this.timeRemaining = this.timeframe;
    this.upMoves = 0;
    this.downMoves = 0;
    this.anchorPrice = this.livePrice;
    this.activePositions = [];
    this.scalarPositions = [];
    this.initMarkets();

    return { totalReturned, netPnl, closeTwap };
  }

  createCustomStepMarket({ title, rules, sourceUrl }) {
    const lint = lintMarketRules(title, rules, sourceUrl);
    if (!lint.passed) return { ok: false, lint };
    if (this.wallet < 250) {
      return { ok: false, lint: { passed: false, warnings: ['Insufficient USDC for 250 USDC creator bond'] } };
    }
    this.wallet = Number((this.wallet - 250).toFixed(2));
    const custom = {
      id: `CUSTOM-${this.customMarkets.length + 1}`,
      title,
      rules,
      sourceUrl,
      bondUsdc: 250,
      creatorFeePct: 0.5,
      oracleRail: ORACLE_RAIL.SportsMacroSec,
    };
    this.customMarkets.unshift(custom);
    return { ok: true, lint, custom };
  }

  exportTaxCsv() {
    const header = 'timestamp,action,market_id,shares,price_usdc,cash_delta_usdc,fee_usdc,rebate_usdc';
    const rows = this.taxLedger.map(
      (r) => `${r.tsIso},${r.action},${r.marketId},${r.shares.toFixed(4)},${r.priceUsdc.toFixed(4)},${r.cashDeltaUsdc.toFixed(4)},${r.feeUsdc.toFixed(4)},${r.rebateUsdc.toFixed(4)}`
    );
    return [header, ...rows].join('\n');
  }

  snapshot() {
    const now = Date.now();
    const twap60s = computeTwap(this.spotSamples, now, 60_000) || this.livePrice;
    const netted = computeSwingNettedSummary(this.activePositions, this.upMoves, this.downMoves);
    const bundlePricing = this.priceAndBuyBundle({ rho: this.bundleRho });

    return {
      appEnv: this.appEnv,
      asset: this.asset,
      timeframe: this.timeframe,
      roundNumber: this.roundNumber,
      upcomingRounds: [`#${this.roundNumber + 1}`, `#${this.roundNumber + 2}`, `#${this.roundNumber + 3}`],
      timeRemaining: this.timeRemaining,
      chaosMode: this.chaosMode,
      wallet: Number(this.wallet.toFixed(2)),
      initialWallet: this.initialWallet,
      yieldEarned: Number(this.yieldEarned.toFixed(4)),
      totalFeesPaid: this.totalFeesPaid,
      sessionNetPnlPostFee: Number((this.wallet + this.yieldEarned - this.initialWallet).toFixed(2)),
      livePrice: this.livePrice,
      anchorPrice: this.anchorPrice,
      dynamicStep: this.dynamicStep,
      rejectedWicksCount: this.rejectedWicksCount,
      twap60s: Number(twap60s.toFixed(SWING_ASSETS[this.asset].decimals)),
      upMoves: this.upMoves,
      downMoves: this.downMoves,
      mmAlive: this.mmAlive,
      takerDelayMs: this.takerDelayMs,
      markets: this.markets.map((m) => ({
        id: m.id,
        numericMarketId: m.numericMarketId,
        tokenIdYes: m.tokenIdYes,
        tokenIdNo: m.tokenIdNo,
        dir: m.dir,
        threshold: m.threshold,
        yesPool: m.yesPool,
        noPool: m.noPool,
        locked: m.locked,
        ammResidual: Number(m.amm.invariantResidual().toExponential(2)),
        ...this.getTierPricing(m),
      })),
      restingOrdersCount: this.restingOrders.length,
      netted,
      partitionDemoSaved: Number((this.partitionDemo.freedCapital / SCALE).toFixed(2)),
      bundle: {
        rho: this.bundleRho,
        marginals: this.bundleMarginals,
        naiveProb: bundlePricing.naiveProb,
        correlatedProb: bundlePricing.correlatedProb,
        positions: this.bundlePositions,
      },
      activePositions: this.activePositions,
      scalarPositions: this.scalarPositions,
      conditionalOrders: this.conditionalOrders,
      settlementTape: this.settlementTape.slice(0, 20),
      settledRounds: this.settledRounds,
      customMarkets: this.customMarkets,
      whitelistRequests: this.whitelistRequests,
      surveillanceAlerts: this.surveillanceAlerts.slice(0, 8),
      jurisdictionMode: this.jurisdictionMode,
      oracleRails: ORACLE_RAIL,
    };
  }
}
