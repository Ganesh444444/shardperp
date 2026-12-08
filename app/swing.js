// SWINGMARKET — 1s Micro-Volatility Prediction Market (1s ENGINE)

const ASSETS = {
  BTCUSDT: { symbol: 'BTCUSDT', short: 'BTC', step: 10.00, decimals: 2, chopThreshold: 100, startPrice: 46500.00, baseVol: 14.5 },
  ETHUSDT: { symbol: 'ETHUSDT', short: 'ETH', step: 1.00,  decimals: 2, chopThreshold: 100, startPrice: 2400.00,  baseVol: 1.45 },
  SOLUSDT: { symbol: 'SOLUSDT', short: 'SOL', step: 0.05,  decimals: 2, chopThreshold: 100, startPrice: 140.00,   baseVol: 0.075 },
};

const OUTCOMES = {
  UP:   { key: 'UP',   name: 'UP DOMINATES',     color: 'emerald', rule: 'Wins if UP > DOWN and NOT both ≥ 100.' },
  DOWN: { key: 'DOWN', name: 'DOWN DOMINATES',   color: 'rose',    rule: 'Wins if DOWN > UP and NOT both ≥ 100.' },
  CHOP: { key: 'CHOP', name: 'CHOP (BOTH 100+)', color: 'amber',   rule: 'Wins if BOTH UP ≥ 100 AND DOWN ≥ 100.' },
};

const FEE_RATE = 0.02;
const BETTING_SECONDS = 30;
const LIVE_SECONDS = 300;

const state = {
  assetKey: 'BTCUSDT',
  roundNum: 1,
  phase: 'BETTING', // 'BETTING' | 'LIVE' | 'SETTLED'
  phaseTimer: BETTING_SECONDS,
  roundSecondsElapsed: 0,

  feedMode: 'CONNECTING', // 'LIVE' | 'SIMULATED' | 'CONNECTING'
  chaosMode: false,

  wallet: 1000.00,
  initialWallet: 1000.00,

  livePrice: ASSETS.BTCUSDT.startPrice,
  anchorPrice: ASSETS.BTCUSDT.startPrice,
  upMoves: 0,
  downMoves: 0,

  candles: [],
  currentCandle: null,
  auditLogs: [],
  history: [],

  pools: { UP: 1200, DOWN: 1150, CHOP: 950 },
  userStakes: { UP: 0, DOWN: 0, CHOP: 0 },
  selectedOutcome: 'UP',

  simVolState: 1.0,
  lastTickMs: Date.now(),
};

let ws = null;
let wsTimeout = null;
let simTimer = null;
let masterClock = null;
let crowdTimer = null;

const $ = (id) => document.getElementById(id);
const canvas = $('klineCanvas');
const ctx = canvas.getContext('2d');

function fmtMoney(val, dec = 2) {
  return '$' + Number(val).toLocaleString('en-US', {
    minimumFractionDigits: dec,
    maximumFractionDigits: dec,
  });
}

function fmtClock(sec) {
  const s = Math.max(0, Math.floor(sec));
  const m = String(Math.floor(s / 60)).padStart(2, '0');
  const r = String(s % 60).padStart(2, '0');
  return `${m}:${r}`;
}

function fmtUTC(ms) {
  return new Date(ms).toISOString().substring(11, 19);
}

function showToast(title, body, tone = 'neutral') {
  const toneBorder = {
    emerald: 'rgba(16, 185, 129, 0.5)',
    rose: 'rgba(244, 63, 94, 0.5)',
    amber: 'rgba(245, 158, 11, 0.5)',
    neutral: '#3f3f46',
  };
  const el = document.createElement('div');
  el.className = 'toast-item';
  el.style.borderColor = toneBorder[tone] || toneBorder.neutral;
  el.innerHTML = `<div style="font-weight:700;">${title}</div><div class="text-zinc-400" style="font-size:11px;margin-top:3px;">${body}</div>`;
  $('toastContainer').appendChild(el);
  setTimeout(() => el.remove(), 3500);
}

function getPoolStats() {
  const total = state.pools.UP + state.pools.DOWN + state.pools.CHOP;
  const net = total * (1 - FEE_RATE);
  const calc = (key) => {
    const p = state.pools[key];
    const sharePrice = total > 0 ? p / total : 1 / 3;
    const mult = p > 0 ? net / p : 0;
    return { pool: p, sharePrice, mult, pct: total > 0 ? (p / total) * 100 : 33.3 };
  };
  return { total, net, UP: calc('UP'), DOWN: calc('DOWN'), CHOP: calc('CHOP') };
}

function determineWinner() {
  const th = ASSETS[state.assetKey].chopThreshold;
  if (state.upMoves >= th && state.downMoves >= th) return 'CHOP';
  if (state.upMoves > state.downMoves) return 'UP';
  if (state.downMoves > state.upMoves) return 'DOWN';
  return 'TIE';
}

function flashBox(id, cls) {
  const el = $(id);
  el.classList.remove(cls);
  void el.offsetWidth;
  el.classList.add(cls);
}

function processClosed1sCandle(candle) {
  const cfg = ASSETS[state.assetKey];
  const p = candle.c;
  let creditedDir = null;
  let creditedK = 0;

  if (state.phase === 'LIVE') {
    const diff = p - state.anchorPrice;
    const prevAnchor = state.anchorPrice;

    if (diff >= cfg.step - 1e-9) {
      const k = Math.floor((diff + 1e-9) / cfg.step);
      state.upMoves += k;
      state.anchorPrice = +(state.anchorPrice + k * cfg.step).toFixed(cfg.decimals);
      creditedDir = 'UP';
      creditedK = k;
      flashBox('upStatBox', 'flash-up');
    } else if (diff <= -(cfg.step - 1e-9)) {
      const k = Math.floor((-diff + 1e-9) / cfg.step);
      state.downMoves += k;
      state.anchorPrice = +(state.anchorPrice - k * cfg.step).toFixed(cfg.decimals);
      creditedDir = 'DOWN';
      creditedK = k;
      flashBox('downStatBox', 'flash-down');
    }

    state.roundSecondsElapsed += 1;

    state.auditLogs.unshift({
      time: fmtUTC(candle.t),
      close: p,
      anchor: prevAnchor,
      diff,
      dir: creditedDir,
      k: creditedK,
    });
    if (state.auditLogs.length > 120) state.auditLogs.pop();
  } else if (state.phase === 'BETTING') {
    state.anchorPrice = p;
  }

  candle.closed = true;
  candle.stepDir = creditedDir;
  candle.stepK = creditedK;

  state.candles.push(candle);
  if (state.candles.length > 120) state.candles.shift();
  state.currentCandle = null;

  updateTelemetryUI();
  renderAuditLog();
  drawChart();
}

function stopFeeds() {
  if (ws) {
    ws.onclose = null;
    ws.onerror = null;
    ws.close();
    ws = null;
  }
  clearTimeout(wsTimeout);
  clearInterval(simTimer);
  simTimer = null;
}

function setFeedPill(mode, label) {
  state.feedMode = mode;
  const dot = $('feedDot');
  $('feedText').textContent = label;
  if (mode === 'LIVE') {
    dot.className = 'dot dot-emerald animate-pulse';
  } else if (mode === 'SIMULATED') {
    dot.className = 'dot dot-amber';
  } else {
    dot.className = 'dot dot-amber animate-pulse';
  }
}

function connectBinanceWS(useFallbackUrl = false) {
  stopFeeds();
  const cfg = ASSETS[state.assetKey];
  const stream = `${cfg.symbol.toLowerCase()}@kline_1s`;
  const url = useFallbackUrl
    ? `wss://stream.binance.com:9443/ws/${stream}`
    : `wss://data-stream.binance.vision/ws/${stream}`;

  setFeedPill('CONNECTING', 'CONNECTING 1s...');
  let receivedFirst = false;

  try {
    ws = new WebSocket(url);
  } catch {
    if (!useFallbackUrl) connectBinanceWS(true);
    else startSimulator('WebSocket blocked — using Simulated 1s feed');
    return;
  }

  wsTimeout = setTimeout(() => {
    if (!receivedFirst) {
      if (!useFallbackUrl) connectBinanceWS(true);
      else startSimulator('Binance 1s WS timed out — switched to Simulated 1s');
    }
  }, 4000);

  ws.onmessage = (evt) => {
    try {
      const msg = JSON.parse(evt.data);
      const k = msg.k;
      if (!k) return;

      if (!receivedFirst) {
        receivedFirst = true;
        clearTimeout(wsTimeout);
        setFeedPill('LIVE', 'LIVE BINANCE 1s');
      }

      const o = parseFloat(k.o);
      const h = parseFloat(k.h);
      const l = parseFloat(k.l);
      const c = parseFloat(k.c);
      const t = k.T || Date.now();

      if (state.candles.length === 0 && !state.currentCandle) {
        state.anchorPrice = c;
      }
      state.livePrice = c;
      state.lastTickMs = Date.now();

      const candleObj = { t, o, h, l, c, closed: !!k.x, stepDir: null, stepK: 0 };
      if (k.x) {
        processClosed1sCandle(candleObj);
      } else {
        state.currentCandle = candleObj;
        updateTelemetryUI();
        drawChart();
      }
    } catch {}
  };

  ws.onerror = () => {
    if (!receivedFirst && !useFallbackUrl) {
      connectBinanceWS(true);
    } else if (state.feedMode !== 'SIMULATED') {
      startSimulator('Binance 1s WS error — switched to Simulated 1s');
    }
  };

  ws.onclose = () => {
    if (state.feedMode === 'LIVE') {
      startSimulator('Binance 1s WS closed — switched to Simulated 1s');
    }
  };
}

function generateSim1sCandle() {
  const cfg = ASSETS[state.assetKey];
  const shock = (Math.random() - 0.48) * 0.35;
  state.simVolState = Math.max(0.55, Math.min(2.6, state.simVolState * 0.88 + 0.12 + shock));
  const volMult = state.chaosMode ? 3.2 : 1.0;
  const sigma = cfg.baseVol * state.simVolState * volMult;

  const randNorm = () => {
    const u1 = Math.max(1e-7, Math.random());
    const u2 = Math.random();
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  };

  const o = state.livePrice;
  let h = o, l = o, p = o;
  for (let i = 0; i < 4; i++) {
    p = Math.max(cfg.step * 2, +(p + randNorm() * (sigma * 0.5)).toFixed(cfg.decimals));
    if (p > h) h = p;
    if (p < l) l = p;
  }
  state.livePrice = p;
  state.lastTickMs = Date.now();
  return { t: Date.now(), o, h, l, c: p, closed: true, stepDir: null, stepK: 0 };
}

function startSimulator(toastMsg = null) {
  stopFeeds();
  setFeedPill('SIMULATED', state.chaosMode ? 'SIMULATED 1s (3x)' : 'SIMULATED 1s');
  if (toastMsg) showToast('Simulator Active', toastMsg, 'amber');

  if (state.candles.length === 0) {
    const prevPhase = state.phase;
    state.phase = 'BETTING';
    for (let i = 0; i < 20; i++) {
      const c = generateSim1sCandle();
      c.t = Date.now() - (20 - i) * 1000;
      state.candles.push(c);
    }
    state.anchorPrice = state.livePrice;
    state.phase = prevPhase;
    drawChart();
  }

  simTimer = setInterval(() => {
    const candle = generateSim1sCandle();
    processClosed1sCandle(candle);
  }, 1000);
}

function startNewRound(increment = true) {
  // Refund unsettled bets if user starts a new round or switches asset during BETTING
  if (state.phase === 'BETTING') {
    const unrefunded = state.userStakes.UP + state.userStakes.DOWN + state.userStakes.CHOP;
    if (unrefunded > 0) {
      state.wallet += unrefunded;
      updateWalletUI();
    }
  }
  if (increment) state.roundNum += 1;
  state.phase = 'BETTING';
  state.phaseTimer = BETTING_SECONDS;
  state.roundSecondsElapsed = 0;
  state.upMoves = 0;
  state.downMoves = 0;
  state.anchorPrice = state.livePrice;
  state.auditLogs = [];

  state.pools = {
    UP: Math.round(900 + Math.random() * 500),
    DOWN: Math.round(900 + Math.random() * 500),
    CHOP: Math.round(700 + Math.random() * 450),
  };
  state.userStakes = { UP: 0, DOWN: 0, CHOP: 0 };

  $('settlementBanner').classList.add('hidden');
  updatePhaseUI();
  updateTelemetryUI();
  renderPoolCards();
  updateBetSlipUI();
  renderAuditLog();
  drawChart();
}

function enterLivePhase() {
  if (state.phase !== 'BETTING') return;
  state.phase = 'LIVE';
  state.phaseTimer = LIVE_SECONDS;
  state.roundSecondsElapsed = 0;
  state.upMoves = 0;
  state.downMoves = 0;
  state.anchorPrice = state.livePrice;
  state.auditLogs = [];

  updatePhaseUI();
  updateTelemetryUI();
  renderPoolCards();
  updateBetSlipUI();
  showToast(`Round #${state.roundNum} LIVE`, `Betting locked. Tracking 1s ${ASSETS[state.assetKey].short} moves for 5:00.`, 'emerald');
}

function fastForward60s() {
  if (state.phase === 'BETTING') {
    enterLivePhase();
    return;
  }
  if (state.phase !== 'LIVE') return;

  const stepsToRun = Math.min(60, state.phaseTimer);
  for (let i = 0; i < stepsToRun; i++) {
    const c = generateSim1sCandle();
    processClosed1sCandle(c);
    state.phaseTimer -= 1;
  }
  updatePhaseUI();
  if (state.phaseTimer <= 0) settleRound();
}

function settleRound() {
  if (state.phase === 'SETTLED') return;
  state.phase = 'SETTLED';
  state.phaseTimer = 0;

  const winner = determineWinner();
  const stats = getPoolStats();
  const feeCollected = stats.total * FEE_RATE;
  const userTotalStaked = state.userStakes.UP + state.userStakes.DOWN + state.userStakes.CHOP;

  const userPayout = winner === 'TIE' ? userTotalStaked : state.userStakes[winner] * stats[winner].mult;
  state.wallet += userPayout;
  const userNetPnl = userPayout - userTotalStaked;

  state.history.unshift({
    round: state.roundNum,
    asset: ASSETS[state.assetKey].short,
    up: state.upMoves,
    down: state.downMoves,
    winner,
    userPnl: userTotalStaked > 0 ? userNetPnl : null,
  });

  $('settleRoundNum').textContent = state.roundNum;
  const badge = $('settleWinnerBadge');
  if (winner === 'UP') {
    badge.textContent = 'WINNER: UP DOMINATES';
    badge.className = 'pill-badge pill-emerald';
  } else if (winner === 'DOWN') {
    badge.textContent = 'WINNER: DOWN DOMINATES';
    badge.className = 'pill-badge pill-rose';
  } else if (winner === 'CHOP') {
    badge.textContent = 'WINNER: CHOP (BOTH 100+)';
    badge.className = 'pill-badge pill-amber';
  } else {
    badge.textContent = 'EXACT TIE — FULL REFUND';
    badge.className = 'pill-badge pill-muted';
  }

  $('settleSummaryText').textContent =
    `Final Score: ▲ ${state.upMoves} UP vs ▼ ${state.downMoves} DOWN (Total ${state.upMoves + state.downMoves}) · Shared Pool ${fmtMoney(stats.total)} · 2% Fee ${fmtMoney(feeCollected)}`;

  if (winner === 'TIE') {
    $('settleLosersText').textContent = 'UP and DOWN finished tied under 100 — all user stakes refunded.';
  } else {
    const losers = ['UP', 'DOWN', 'CHOP'].filter((k) => k !== winner);
    const loserPot = stats[losers[0]].pool + stats[losers[1]].pool;
    $('settleLosersText').textContent =
      `Losing pools (${OUTCOMES[losers[0]].name} + ${OUTCOMES[losers[1]].name}) funded ${fmtMoney(loserPot)} to ${OUTCOMES[winner].name} winners @ ${stats[winner].mult.toFixed(2)}x.`;
  }

  const payoutEl = $('settleUserPayout');
  if (userTotalStaked === 0) {
    payoutEl.textContent = 'No Bet Placed';
    payoutEl.className = 'tabular-nums text-zinc-400';
  } else {
    payoutEl.textContent = `${fmtMoney(userPayout)} (${userNetPnl >= 0 ? '+' : ''}${fmtMoney(userNetPnl)})`;
    payoutEl.className = `tabular-nums ${userNetPnl >= 0 ? 'text-emerald' : 'text-rose'}`;
  }

  $('settlementBanner').classList.remove('hidden');
  updateWalletUI();
  updatePhaseUI();
  renderPoolCards();
  updateBetSlipUI();
  renderHistory();
}

function updateWalletUI() {
  $('walletDisplay').textContent = fmtMoney(state.wallet);
  $('slipAvailBal').textContent = fmtMoney(state.wallet);
  const pnl = state.wallet - state.initialWallet;
  const pnlEl = $('pnlDisplay');
  pnlEl.textContent = `${pnl >= 0 ? '+' : ''}${fmtMoney(pnl)}`;
  pnlEl.className = `font-mono tabular-nums ${pnl > 0 ? 'text-emerald' : pnl < 0 ? 'text-rose' : 'text-zinc-400'}`;
}

function updatePhaseUI() {
  $('roundNumHeader').textContent = state.roundNum;
  $('slipRoundNum').textContent = state.roundNum;
  $('phaseTimerDisplay').textContent = fmtClock(state.phaseTimer);

  const badge = $('phaseBadge');
  const slipPill = $('slipPhasePill');
  if (state.phase === 'BETTING') {
    badge.textContent = 'BETTING OPEN';
    badge.className = 'pill-badge pill-emerald';
    slipPill.textContent = 'BETTING OPEN';
    slipPill.className = 'pill-badge pill-emerald';
  } else if (state.phase === 'LIVE') {
    badge.textContent = 'LIVE ROUND (LOCKED)';
    badge.className = 'pill-badge pill-cyan';
    slipPill.textContent = 'BETS LOCKED';
    slipPill.className = 'pill-badge pill-muted';
  } else {
    badge.textContent = 'SETTLED';
    badge.className = 'pill-badge pill-amber';
    slipPill.textContent = 'SETTLED';
    slipPill.className = 'pill-badge pill-amber';
  }
}

function updateTelemetryUI() {
  const cfg = ASSETS[state.assetKey];
  $('chartSymbolLabel').textContent = `${cfg.symbol} · 1s`;
  $('stepRuleLabel').textContent = `±${fmtMoney(cfg.step, cfg.decimals)} STEP`;
  $('livePriceEl').textContent = fmtMoney(state.livePrice, cfg.decimals);
  $('anchorPriceEl').textContent = fmtMoney(state.anchorPrice, cfg.decimals);

  const diff = state.livePrice - state.anchorPrice;
  const diffEl = $('anchorDiffEl');
  diffEl.textContent = `Δ ${diff >= 0 ? '+' : ''}${fmtMoney(diff, cfg.decimals)}`;
  diffEl.className = `font-mono tabular-nums ${diff > 0 ? 'text-emerald' : diff < 0 ? 'text-rose' : 'text-zinc-400'}`;

  $('roundClockEl').textContent = state.phase === 'LIVE' ? `${state.phaseTimer}s` : (state.phase === 'BETTING' ? '300s' : '0s');
  $('upCountEl').textContent = state.upMoves;
  $('downCountEl').textContent = state.downMoves;
  $('totalCountEl').textContent = state.upMoves + state.downMoves;
  $('candlesLoggedEl').textContent = `${state.roundSecondsElapsed} / 300`;

  const th = cfg.chopThreshold;
  const upPct = Math.min(100, (state.upMoves / th) * 100);
  const dnPct = Math.min(100, (state.downMoves / th) * 100);
  const chopLocked = state.upMoves >= th && state.downMoves >= th;

  $('upChopText').textContent = `${state.upMoves} / ${th}`;
  $('downChopText').textContent = `${state.downMoves} / ${th}`;
  $('upChopBar').style.width = `${upPct}%`;
  $('downChopBar').style.width = `${dnPct}%`;
  $('upChopBar').className = chopLocked ? 'fill-amber' : 'fill-emerald';
  $('downChopBar').className = chopLocked ? 'fill-amber' : 'fill-rose';

  const lb = $('leadingBadge');
  if (state.phase === 'BETTING') {
    lb.textContent = 'BETTING OPEN';
    lb.className = 'pill-badge pill-muted';
  } else if (chopLocked) {
    lb.textContent = 'CHOP LOCKED (100+ / 100+)';
    lb.className = 'pill-badge pill-amber';
  } else if (state.upMoves > state.downMoves) {
    lb.textContent = `LEADING: UP (+${state.upMoves - state.downMoves})`;
    lb.className = 'pill-badge pill-emerald';
  } else if (state.downMoves > state.upMoves) {
    lb.textContent = `LEADING: DOWN (+${state.downMoves - state.upMoves})`;
    lb.className = 'pill-badge pill-rose';
  } else {
    lb.textContent = 'TIED (0 DIFF)';
    lb.className = 'pill-badge pill-muted';
  }
}

function renderPoolCards() {
  const stats = getPoolStats();
  $('totalPoolDisplay').textContent = fmtMoney(stats.total, 0);

  const styles = {
    UP:   { accent: 'text-emerald', bar: 'fill-emerald', sel: 'sel-up' },
    DOWN: { accent: 'text-rose',    bar: 'fill-rose',    sel: 'sel-down' },
    CHOP: { accent: 'text-amber',   bar: 'fill-amber',   sel: 'sel-chop' },
  };

  $('poolCardsContainer').innerHTML = ['UP', 'DOWN', 'CHOP'].map((key) => {
    const meta = OUTCOMES[key];
    const s = stats[key];
    const st = styles[key];
    const isSelected = state.selectedOutcome === key;
    const myStake = state.userStakes[key];

    return `
      <button data-outcome="${key}" class="pool-card ${isSelected ? st.sel : ''}">
        <div class="row-flex" style="justify-content:space-between;margin-bottom:6px;">
          <span class="font-mono ${st.accent}" style="font-size:12px;font-weight:700;">${meta.name}</span>
          <span class="share-chip tabular-nums">$${s.sharePrice.toFixed(2)}</span>
        </div>
        <p class="text-zinc-400" style="margin:0 0 12px;font-size:11px;line-height:1.35;">${meta.rule}</p>

        <div class="row-flex" style="justify-content:space-between;margin-bottom:8px;">
          <div>
            <span class="lbl-10">Payout</span>
            <span class="font-mono text-white tabular-nums" style="font-size:20px;font-weight:700;">${s.mult.toFixed(2)}x</span>
          </div>
          <div class="text-right">
            <span class="lbl-10">Pool Share</span>
            <span class="font-mono text-zinc-300 tabular-nums" style="font-size:12px;">${fmtMoney(s.pool, 0)} (${s.pct.toFixed(0)}%)</span>
          </div>
        </div>

        <div class="track"><div class="${st.bar}" style="width:${s.pct}%;"></div></div>

        ${myStake > 0 ? `
          <div class="row-flex" style="justify-content:space-between;margin-top:10px;padding-top:8px;border-top:1px solid var(--border-subtle);font-family:var(--mono);font-size:11px;">
            <span class="text-zinc-400">Your Stake</span>
            <span class="text-white tabular-nums" style="font-weight:600;">${fmtMoney(myStake)}</span>
          </div>
        ` : ''}
      </button>
    `;
  }).join('');

  document.querySelectorAll('.pool-card').forEach((card) => {
    card.addEventListener('click', () => {
      state.selectedOutcome = card.dataset.outcome;
      renderPoolCards();
      updateBetSlipUI();
    });
  });
}

function updateBetSlipUI() {
  const key = state.selectedOutcome;
  const meta = OUTCOMES[key];
  const stats = getPoolStats();
  const s = stats[key];

  const boxMap = { UP: 'box-sel-up', DOWN: 'box-sel-down', CHOP: 'box-sel-chop' };
  const textMap = { UP: 'text-emerald', DOWN: 'text-rose', CHOP: 'text-amber' };
  const btnMap = { UP: 'cta-up', DOWN: 'cta-down', CHOP: 'cta-chop' };

  $('slipOutcomeBox').className = `box-obsidian ${boxMap[key]}`;
  $('slipOutcomeName').textContent = meta.name;
  $('slipOutcomeName').className = `font-mono ${textMap[key]}`;
  $('slipImpliedPrice').textContent = `$${s.sharePrice.toFixed(2)}`;
  $('slipOutcomeRule').textContent = meta.rule;

  const stake = Math.max(0, parseFloat($('stakeInput').value) || 0);
  const newTotal = stats.total + stake;
  const newOptionPool = s.pool + stake;
  const estMult = newOptionPool > 0 ? (newTotal * (1 - FEE_RATE)) / newOptionPool : 0;
  const estPayout = stake * estMult;
  const estProfit = Math.max(0, estPayout - stake);

  $('slipEstMult').textContent = `${estMult.toFixed(2)}x`;
  $('slipEstPayout').textContent = fmtMoney(estPayout);
  $('slipEstProfit').textContent = `+${fmtMoney(estProfit)}`;

  $('myStakeUP').textContent = fmtMoney(state.userStakes.UP, 0);
  $('myStakeDOWN').textContent = fmtMoney(state.userStakes.DOWN, 0);
  $('myStakeCHOP').textContent = fmtMoney(state.userStakes.CHOP, 0);

  const btn = $('placeBetBtn');
  if (state.phase !== 'BETTING') {
    btn.disabled = true;
    btn.textContent = state.phase === 'LIVE' ? 'BETTING LOCKED (ROUND LIVE)' : 'ROUND SETTLED — START NEW';
    btn.className = 'cta-btn cta-locked';
  } else {
    btn.disabled = false;
    btn.textContent = `PLACE BET ON ${meta.name}`;
    btn.className = `cta-btn ${btnMap[key]}`;
  }
}

function renderAuditLog() {
  $('auditRowCount').textContent = `${state.auditLogs.length} ticks`;
  const cfg = ASSETS[state.assetKey];
  if (state.auditLogs.length === 0) {
    $('auditTableBody').innerHTML = `<tr><td colspan="5" class="text-zinc-500" style="padding:24px;text-align:center;">Waiting for LIVE 1-second closes...</td></tr>`;
    return;
  }
  $('auditTableBody').innerHTML = state.auditLogs.slice(0, 60).map((row) => {
    const creditHtml = row.dir === 'UP'
      ? `<span class="text-emerald" style="font-weight:700;">+${row.k} UP</span>`
      : row.dir === 'DOWN'
      ? `<span class="text-rose" style="font-weight:700;">+${row.k} DN</span>`
      : `<span class="text-zinc-600">—</span>`;
    return `
      <tr>
        <td class="text-zinc-400">${row.time}</td>
        <td class="text-white">${fmtMoney(row.close, cfg.decimals)}</td>
        <td class="text-cyan">${fmtMoney(row.anchor, cfg.decimals)}</td>
        <td class="${row.diff > 0 ? 'text-emerald' : row.diff < 0 ? 'text-rose' : 'text-zinc-500'}">
          ${row.diff >= 0 ? '+' : ''}${row.diff.toFixed(cfg.decimals)}
        </td>
        <td class="text-right">${creditHtml}</td>
      </tr>
    `;
  }).join('');
}

function renderHistory() {
  $('historyCountBadge').textContent = `${state.history.length} settled`;
  if (state.history.length === 0) {
    $('recentRoundsList').innerHTML = `<div class="text-zinc-500" style="text-align:center;padding:16px 0;font-size:11px;">No settled rounds yet.</div>`;
    return;
  }
  $('recentRoundsList').innerHTML = state.history.map((h) => {
    const badgeCls = h.winner === 'UP' ? 'pill-emerald' : h.winner === 'DOWN' ? 'pill-rose' : h.winner === 'CHOP' ? 'pill-amber' : 'pill-muted';
    return `
      <div class="history-row">
        <div class="row-tight">
          <span class="text-zinc-500">#${h.round}</span>
          <span class="text-zinc-300">${h.asset}</span>
          <span class="pill-badge ${badgeCls}">${h.winner}</span>
        </div>
        <div class="row-tight tabular-nums" style="font-size:11px;">
          <span class="text-emerald">&#9650;${h.up}</span>
          <span class="text-rose">&#9660;${h.down}</span>
        </div>
      </div>
    `;
  }).join('');
}

function resizeCanvas() {
  const rect = canvas.parentElement.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  canvas.width = rect.width * dpr;
  canvas.height = rect.height * dpr;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  drawChart();
}

function drawChart() {
  const rect = canvas.parentElement.getBoundingClientRect();
  const w = rect.width;
  const h = rect.height;
  const cfg = ASSETS[state.assetKey];
  ctx.clearRect(0, 0, w, h);

  const bars = state.currentCandle ? [...state.candles, state.currentCandle] : state.candles;
  if (bars.length === 0) return;

  let minP = state.anchorPrice - cfg.step * 1.6;
  let maxP = state.anchorPrice + cfg.step * 1.6;
  bars.forEach((b) => {
    if (b.l < minP) minP = b.l;
    if (b.h > maxP) maxP = b.h;
  });
  const pad = (maxP - minP) * 0.12 || cfg.step;
  minP -= pad;
  maxP += pad;

  const padL = 10, padR = 72, padT = 30, padB = 18;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;
  const toY = (val) => padT + ((maxP - val) / (maxP - minP)) * plotH;
  const yLive = toY(state.livePrice);

  ctx.strokeStyle = 'rgba(39, 39, 42, 0.55)';
  ctx.lineWidth = 1;
  for (let i = 0; i <= 4; i++) {
    const y = padT + (plotH / 4) * i;
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(w - padR, y);
    ctx.stroke();

    if (Math.abs(y - yLive) >= 14) {
      const val = maxP - ((maxP - minP) / 4) * i;
      ctx.fillStyle = '#71717a';
      ctx.font = '10px monospace';
      ctx.textAlign = 'left';
      ctx.fillText(val.toFixed(cfg.decimals), w - padR + 6, y + 3);
    }
  }

  const yUp = toY(state.anchorPrice + cfg.step);
  const yDn = toY(state.anchorPrice - cfg.step);
  ctx.save();
  ctx.setLineDash([3, 4]);
  ctx.strokeStyle = 'rgba(16, 185, 129, 0.35)';
  ctx.beginPath(); ctx.moveTo(padL, yUp); ctx.lineTo(w - padR, yUp); ctx.stroke();
  ctx.strokeStyle = 'rgba(244, 63, 94, 0.35)';
  ctx.beginPath(); ctx.moveTo(padL, yDn); ctx.lineTo(w - padR, yDn); ctx.stroke();
  ctx.restore();

  const yAnc = toY(state.anchorPrice);
  ctx.save();
  ctx.setLineDash([5, 5]);
  ctx.strokeStyle = 'rgba(103, 232, 249, 0.85)';
  ctx.lineWidth = 1.25;
  ctx.beginPath(); ctx.moveTo(padL, yAnc); ctx.lineTo(w - padR, yAnc); ctx.stroke();
  ctx.restore();

  const maxSlots = Math.max(40, bars.length);
  const slotW = plotW / maxSlots;
  const bodyW = Math.max(2, Math.min(8, slotW * 0.65));

  bars.forEach((b, idx) => {
    const xCenter = padL + (idx + (maxSlots - bars.length) + 0.5) * slotW;
    const isUp = b.c >= b.o;
    const color = isUp ? '#10b981' : '#f43f5e';

    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(xCenter, toY(b.h));
    ctx.lineTo(xCenter, toY(b.l));
    ctx.stroke();

    const yO = toY(b.o);
    const yC = toY(b.c);
    const top = Math.min(yO, yC);
    const bodyH = Math.max(1.5, Math.abs(yC - yO));
    ctx.fillStyle = color;
    ctx.fillRect(xCenter - bodyW / 2, top, bodyW, bodyH);

    if (b.stepDir && b.stepK > 0) {
      ctx.fillStyle = b.stepDir === 'UP' ? '#10b981' : '#f43f5e';
      ctx.font = 'bold 9px monospace';
      ctx.textAlign = 'center';
      const badgeY = b.stepDir === 'UP' ? toY(b.h) - 5 : toY(b.l) + 11;
      ctx.fillText(`+${b.stepK}`, xCenter, badgeY);
    }
  });

  ctx.save();
  ctx.setLineDash([2, 2]);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.35)';
  ctx.beginPath(); ctx.moveTo(padL, yLive); ctx.lineTo(w - padR, yLive); ctx.stroke();
  ctx.restore();

  ctx.fillStyle = '#fafafa';
  ctx.fillRect(w - padR + 2, yLive - 8, padR - 4, 16);
  ctx.fillStyle = '#09090b';
  ctx.font = 'bold 10px monospace';
  ctx.textAlign = 'left';
  ctx.fillText(state.livePrice.toFixed(cfg.decimals), w - padR + 5, yLive + 3.5);
}

// Event Listeners
document.querySelectorAll('.asset-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const next = btn.dataset.asset;
    if (next === state.assetKey) return;
    state.assetKey = next;
    state.livePrice = ASSETS[next].startPrice;
    state.candles = [];
    state.currentCandle = null;

    document.querySelectorAll('.asset-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.asset === next);
    });

    startNewRound(false);
    if (state.chaosMode) startSimulator();
    else connectBinanceWS(false);
  });
});

$('feedToggleBtn').addEventListener('click', () => {
  if (state.feedMode === 'LIVE') {
    startSimulator('Switched to Simulated 1s feed');
  } else {
    state.chaosMode = false;
    $('chaosBtn').classList.remove('chaos-on');
    connectBinanceWS(false);
  }
});

$('chaosBtn').addEventListener('click', () => {
  state.chaosMode = !state.chaosMode;
  $('chaosBtn').classList.toggle('chaos-on', state.chaosMode);
  if (state.chaosMode) {
    startSimulator('CHAOS MODE (3x VOL) active — watch UP & DOWN race to 100+!');
  } else {
    startSimulator('Normal 1s volatility restored.');
  }
});

$('resetWalletBtn').addEventListener('click', () => {
  state.wallet = state.initialWallet;
  updateWalletUI();
  showToast('Wallet Reset', 'Paper wallet restored to $1,000.00.', 'neutral');
});

$('btnStartLive').addEventListener('click', enterLivePhase);
$('btnFastForward').addEventListener('click', fastForward60s);
$('btnSettleNow').addEventListener('click', settleRound);
$('btnNewRound').addEventListener('click', () => startNewRound(true));
$('bannerNewRoundBtn').addEventListener('click', () => startNewRound(true));

document.querySelectorAll('.stake-chip').forEach((chip) => {
  chip.addEventListener('click', () => {
    const val = chip.dataset.stake;
    $('stakeInput').value = val === 'MAX' ? Math.floor(state.wallet) : val;
    updateBetSlipUI();
  });
});

$('stakeInput').addEventListener('input', updateBetSlipUI);

$('placeBetBtn').addEventListener('click', () => {
  if (state.phase !== 'BETTING') return;
  const stake = parseFloat($('stakeInput').value);
  if (isNaN(stake) || stake <= 0) {
    showToast('Invalid Stake', 'Enter an amount greater than $0.', 'rose');
    return;
  }
  if (stake > state.wallet) {
    showToast('Insufficient Balance', 'Stake exceeds your paper wallet.', 'rose');
    return;
  }

  const key = state.selectedOutcome;
  state.wallet -= stake;
  state.pools[key] += stake;
  state.userStakes[key] += stake;

  updateWalletUI();
  renderPoolCards();
  updateBetSlipUI();
  showToast('Bet Placed', `${fmtMoney(stake)} on ${OUTCOMES[key].name}`, OUTCOMES[key].color);
});

function syncTerminalToServer() {
  fetch('/api/swing/terminal-sync', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      assetKey: state.assetKey,
      roundNum: state.roundNum,
      phaseTimer: state.phaseTimer,
      livePrice: state.livePrice,
      anchorPrice: state.anchorPrice,
      upMoves: state.upMoves,
      downMoves: state.downMoves,
      wallet: state.wallet,
    }),
  }).catch(() => {});
}

function startMasterClocks() {
  masterClock = setInterval(() => {
    const elapsedSec = ((Date.now() - state.lastTickMs) / 1000).toFixed(1);
    $('barPulseEl').textContent = `1s tick: ${elapsedSec}s`;

    if (state.phase === 'BETTING' || state.phase === 'LIVE') {
      state.phaseTimer -= 1;
      if (state.phaseTimer <= 0) {
        if (state.phase === 'BETTING') enterLivePhase();
        else if (state.phase === 'LIVE') settleRound();
      } else {
        updatePhaseUI();
        $('roundClockEl').textContent = state.phase === 'LIVE' ? `${state.phaseTimer}s` : '300s';
      }
    }
    syncTerminalToServer();
  }, 1000);

  crowdTimer = setInterval(() => {
    if (state.phase !== 'BETTING') return;
    const keys = ['UP', 'DOWN', 'CHOP'];
    const pick = keys[Math.floor(Math.random() * keys.length)];
    state.pools[pick] += Math.round(25 + Math.random() * 140);
    renderPoolCards();
    updateBetSlipUI();
  }, 1400);
}

window.addEventListener('resize', resizeCanvas);

updateWalletUI();
startNewRound(false);
resizeCanvas();
startMasterClocks();
connectBinanceWS(false);
