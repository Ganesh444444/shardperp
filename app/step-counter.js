// app/step-counter.js — Deterministic 1e6 micro-USD Moving Anchor Engine + Self-Audit
export const MICRO = 1_000_000;

export function toMicro(price) {
  return Math.round(Number(price) * MICRO);
}

export function fromMicro(micro) {
  return micro / MICRO;
}

export class DeterministicStepCounter {
  constructor({ anchorPrice, stepSize, targetMoves = 100 }) {
    this.stepMicro = toMicro(stepSize);
    this.anchorMicro = toMicro(anchorPrice);
    this.initialAnchorMicro = this.anchorMicro;
    this.targetMoves = targetMoves;
    this.upMoves = 0;
    this.downMoves = 0;
    this.settled = false;
    this.winner = null;
    this.processedCandleTimes = new Set();
    this.events = []; // Exact audit trail for chart badges & on-chain verification
  }

  /**
   * Core integer step check (100% matches Anchor `swing_race` 1e6 math).
   * Returns { up, down } steps credited for this price point.
   */
  applyPriceMicro(priceMicro, ts = Date.now(), source = 'tick') {
    if (this.settled || !Number.isFinite(priceMicro)) return { up: 0, down: 0 };

    const diff = priceMicro - this.anchorMicro;
    let up = 0;
    let down = 0;

    if (diff >= this.stepMicro) {
      up = Math.floor(diff / this.stepMicro);
      this.anchorMicro += up * this.stepMicro;
      this.upMoves += up;
    } else if (diff <= -this.stepMicro) {
      down = Math.floor((-diff) / this.stepMicro);
      this.anchorMicro -= down * this.stepMicro;
      this.downMoves += down;
    }

    if (up > 0 || down > 0) {
      this.events.push({
        ts,
        source,
        price: fromMicro(priceMicro),
        anchorAfter: fromMicro(this.anchorMicro),
        up,
        down,
        scoreUp: this.upMoves,
        scoreDown: this.downMoves,
      });

      if (this.upMoves >= this.targetMoves) {
        this.settled = true;
        this.winner = 'UP';
      } else if (this.downMoves >= this.targetMoves) {
        this.settled = true;
        this.winner = 'DOWN';
      }
    }

    return { up, down };
  }

  /**
   * Live intrasecond tick handler (from Binance @aggTrade or live kline updates).
   */
  ingestLiveTick(price, ts = Date.now()) {
    return this.applyPriceMicro(toMicro(price), ts, 'live');
  }

  /**
   * Canonical 1-second candle reconciliation (from Binance @kline_1s when k.x === true).
   * Evaluates the candle's closing price so each candle scores cleanly in one direction.
   */
  ingestClosedCandle({ t, c }) {
    if (this.processedCandleTimes.has(t)) return { up: 0, down: 0 };
    this.processedCandleTimes.add(t);

    const res = this.applyPriceMicro(toMicro(c), t, 'kline_1s');

    return {
      up: res.up,
      down: res.down,
      anchor: fromMicro(this.anchorMicro),
      upTrigger: fromMicro(this.anchorMicro + this.stepMicro),
      downTrigger: fromMicro(this.anchorMicro - this.stepMicro),
    };
  }

  /**
   * Inbuilt self-audit: verifies current state is consistent with every recorded event.
   * Returns { ok: true, missed: 0, ... } for the UI integrity badge.
   */
  verifyIntegrity(latestCandle) {
    let sumUp = 0;
    let sumDown = 0;
    for (const e of this.events) {
      sumUp += e.up;
      sumDown += e.down;
    }
    const expectedAnchor =
      this.initialAnchorMicro + (sumUp - sumDown) * this.stepMicro;

    let missed = 0;
    if (latestCandle && !this.settled) {
      const cM = toMicro(latestCandle.c);
      if (cM >= this.anchorMicro + this.stepMicro) missed += Math.floor((cM - this.anchorMicro) / this.stepMicro);
      if (cM <= this.anchorMicro - this.stepMicro) missed += Math.floor((this.anchorMicro - cM) / this.stepMicro);
    }

    return {
      ok: sumUp === this.upMoves && sumDown === this.downMoves && expectedAnchor === this.anchorMicro && missed === 0,
      missed,
      upMoves: this.upMoves,
      downMoves: this.downMoves,
      anchor: fromMicro(this.anchorMicro),
      upTrigger: fromMicro(this.anchorMicro + this.stepMicro),
      downTrigger: fromMicro(this.anchorMicro - this.stepMicro),
    };
  }
}
