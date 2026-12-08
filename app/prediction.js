import { connectPredict, disconnectPredict, fundPredict, predictWalletAddress } from './predict-ui.js';
import { DeterministicStepCounter, fromMicro } from './step-counter.js';
import { subscribe } from './swing-feed.js';
import {
  BUNDLE_CLUSTERS,
  gaussianCopulaJointProb,
  makeUniformCorrelationMatrix,
  buildPayoffTree,
} from './bundles-engine.js';
import {
  SCALE,
  MARKET_PRESETS,
  evaluatePartitionMargin,
  computeYieldMicro,
  computeHealth,
  formatUsd as formatMicroUsd,
} from './engine.js';
const $ = (id) => document.getElementById(id);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const fmtUSD = (v, d = 2) => '$' + Number(v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const fmtClock = (s) => `${String(Math.floor(Math.max(0, s) / 60)).padStart(2, '0')}:${String(Math.max(0, Math.floor(s)) % 60).padStart(2, '0')}`;
const fmtUTC = (ms) => new Date(ms).toISOString().substring(11, 19);
const fmtUTCms = (ms) => new Date(ms).toISOString().substring(11, 23);
const randHex = (len = 64) => '0x' + Array.from({ length: len }, () => Math.floor(Math.random() * 16).toString(16)).join('');

const PALETTE = {
  ink: '#0c0c0c',
  cream: '#f3efe6',
  card: '#efeadd',
  muted: '#6f6a62',
  orange: '#ff4b1f',
  up: '#0d6e3f',
  upFill: 'rgba(13, 110, 63, 0.14)',
  down: '#b82520',
  downFill: 'rgba(184, 37, 32, 0.14)',
  grid: 'rgba(12, 12, 12, 0.10)',
  gridStrong: 'rgba(12, 12, 12, 0.28)',
  strike: 'rgba(12, 12, 12, 0.45)',
};

function copyText(txt, label = 'Copied') {
  const ta = document.createElement('textarea');
  ta.value = txt;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  try {
    document.execCommand('copy');
    toast(label, 'Copied to clipboard.', PALETTE.orange);
  } catch (_) {}
  ta.remove();
}

function toast(title, msg, color = PALETTE.orange) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.style.borderLeftColor = color;
  el.innerHTML = `<div style="font-weight:700;color:#ffffff">${title}</div><div style="color:rgba(243,239,230,0.75);margin-top:2px;">${msg}</div>`;
  $('toastWrap').appendChild(el);
  setTimeout(() => el.remove(), 3200);
}

// ==================== BLACK-SCHOLES NORMAL CDF & SPREAD PRICING ====================
function normCDF(x) {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = 0.3989422804014327 * Math.exp(-0.5 * x * x);
  const p = d * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return x >= 0 ? 1 - p : p;
}

function bsCall(S, K, sigmaT) {
  if (sigmaT <= 1e-6) return Math.max(0, S - K);
  const d1 = (Math.log(S / K) + 0.5 * sigmaT * sigmaT) / sigmaT;
  const d2 = d1 - sigmaT;
  return S * normCDF(d1) - K * normCDF(d2);
}

function getLiveSigmaT() {
  const fracDay = clamp((app.equities?.etSecondsLeft ?? 14400) / 23400, 1e-4, 1);
  return 0.028 * Math.sqrt(fracDay);
}

function priceSpread(spot, kLow, kHigh, strat, sigmaT = getLiveSigmaT()) {
  const W = kHigh - kLow;
  const kMid = (kLow + kHigh) / 2;
  const bullRaw = bsCall(spot, kLow, sigmaT) - bsCall(spot, kHigh, sigmaT);
  const bull = clamp(bullRaw, 0.01, W - 0.01);
  const bear = +(W - bull).toFixed(2);
  const bullFixed = +(W - bear).toFixed(2);
  if (strat === 'BULL') return bullFixed;
  if (strat === 'BEAR') return bear;
  const pinRaw = 2 * (bsCall(spot, kLow, sigmaT) - 2 * bsCall(spot, kMid, sigmaT) + bsCall(spot, kHigh, sigmaT));
  return +clamp(pinRaw, 0.02, W - 0.02).toFixed(2);
}

function spreadPayoffAt(closePx, kLow, kHigh, strat) {
  const W = kHigh - kLow;
  const kMid = (kLow + kHigh) / 2;
  if (strat === 'BULL') return clamp(closePx - kLow, 0, W);
  if (strat === 'BEAR') return clamp(kHigh - closePx, 0, W);
  return Math.max(0, W - 2 * Math.abs(closePx - kMid));
}

// ==================== SOLANA ANCHOR PROGRAM SPECS ====================
const SOL_SPECS = {
  race: `use anchor_lang::prelude::*;

declare_id!("Sw1ngRace1111111111111111111111111111111111");

#[program]
pub mod swing_market_race {
    use super::*;
    pub const FEE_BPS: u16 = 200; // 2% quadratic CLOB fee

    pub fn buy_shares(ctx: Context<BuyShares>, is_up: bool, amount: u64) -> Result<()> {
        let race = &mut ctx.accounts.race;
        require!(!race.settled && amount > 0, SwingErr::InvalidOrder);
        if is_up { race.up_pool += amount; } else { race.dn_pool += amount; }
        Ok(())
    }

    pub fn settle_race(ctx: Context<SettleRace>, winner: u8, sha256_proof: [u8; 32]) -> Result<()> {
        let race = &mut ctx.accounts.race;
        require!(!race.settled, SwingErr::AlreadySettled);
        race.winner = winner;
        race.sha256_proof = sha256_proof;
        race.settled = true;
        Ok(())
    }
}`,
  spread: `use anchor_lang::prelude::*;

declare_id!("C1ockSprd1111111111111111111111111111111111");

/// Zero-Liquidation Daily Linear Option Spreads settled via Pyth Solana Equities
#[program]
pub mod equities_stock_spread {
    use super::*;

    pub fn linear_payoff(close_px: u64, k_low: u64, k_high: u64, strat: u8) -> u64 {
        let w = k_high.saturating_sub(k_low);
        match strat {
            0 => if close_px <= k_low { 0 } else if close_px >= k_high { w } else { close_px - k_low }, // BULL
            1 => if close_px >= k_high { 0 } else if close_px <= k_low { w } else { k_high - close_px }, // BEAR
            _ => {
                let mid = (k_low + k_high) / 2;
                let dist = close_px.abs_diff(mid);
                w.saturating_sub(dist.saturating_mul(2)) // PIN RANGE
            }
        }
    }
}`,
  bundles: `use anchor_lang::prelude::*;
declare_id!("BundLe1111111111111111111111111111111111111");

/// Idea 1: Joint outcome bundle for 2..=5 binary events via Genz MVNCDF
#[program]
pub mod bundles {
    use super::*;
    pub fn create_bundle(
        ctx: Context<CreateBundle>,
        bundle_id: u64,
        cluster_id: u64,
        event_ids: [u64; 5],
        event_count: u8,
        marginal_probs_micro: [u64; 5],
        correlation_matrix: [[f64; 5]; 5],
        initial_bundle_price_micro: u64,
    ) -> Result<()> {
        let n = event_count as usize;
        require!((2..=5).contains(&n), BundlesError::InvalidEventCount);
        validate_marginals_and_bounds(n, &marginal_probs_micro, initial_bundle_price_micro)?;
        validate_psd_matrix(n, &correlation_matrix)?;
        Ok(())
    }
}`,
  netted: `use anchor_lang::prelude::*;
declare_id!("NettEd1111111111111111111111111111111111111");

/// C01: Mutually exclusive partition clearinghouse (max_loss = total_cost - min_payoff)
#[program]
pub mod netted {
    use super::*;
    pub fn create_partition_market(
        ctx: Context<CreatePartitionMarket>,
        market_id: u64,
        title: String,
        outcome_labels: Vec<String>,
        yes_prices: Vec<u64>,
        maintenance_bps: u16,
        liquidation_discount_bps: u16,
        yield_apr_bps: u16,
    ) -> Result<()> {
        require!(outcome_labels.len() >= 2 && outcome_labels.len() <= 8, NettedError::InvalidOutcomeCount);
        validate_partition_prices(&yes_prices)?;
        Ok(())
    }
}`,
};

// ==================== STATIC DATA ====================


const MARKETS = [
  { id: 'btc-100k', cat: 'Crypto', title: 'Bitcoin above $100,000 before Jan 31, 2027?', vol: 4820000, volTxt: '$4.82M', exp: '55d', expSort: 55, trending: 99, optA: 'YES', optB: 'NO', prob: 64, history: [48,51,53,50,56,59,61,58,62,65,63,64], rules: 'Resolves YES if Binance BTC/USDT 1m close reaches $100,000.00+ before Jan 31, 2027 23:59 UTC.' },
  { id: 'nvda-150', cat: 'Stocks', title: 'NVDA closes above $150.00 by Friday 4:00 PM ET?', vol: 3420000, volTxt: '$3.42M', exp: '4d', expSort: 4, trending: 97, optA: 'YES', optB: 'NO', prob: 41, history: [52,50,48,45,44,42,40,39,42,43,40,41], rules: 'Resolves YES per Pyth Equities Oracle official NASDAQ 4:00 PM ET closing print.' },
  { id: 'tsla-430', cat: 'Stocks', title: 'TSLA intraday high exceeds $430.00 this week?', vol: 2890000, volTxt: '$2.89M', exp: '4d', expSort: 4, trending: 94, optA: 'YES', optB: 'NO', prob: 48, history: [42,44,46,45,49,51,50,47,48,49,47,48], rules: 'Resolves YES if official NASDAQ consolidated tape prints $430.00+ during regular hours.' },
  { id: 'eth-etf', cat: 'Crypto', title: 'Ethereum Spot ETF weekly inflows exceed $500M?', vol: 1940000, volTxt: '$1.94M', exp: '4d', expSort: 4, trending: 91, optA: 'YES', optB: 'NO', prob: 42, history: [35,38,41,44,40,39,43,46,45,41,43,42], rules: 'Resolves YES per official Farside Investors US Spot ETH ETF net flow report.' },
  { id: 'nba-cup', cat: 'Sports', title: 'NBA Cup Quarterfinal: Celtics vs. Bucks', vol: 3150000, volTxt: '$3.15M', exp: '6h', expSort: 0.25, trending: 96, optA: 'Celtics', optB: 'Bucks', prob: 61, history: [55,56,58,57,59,60,58,62,61,60,62,61], rules: 'Resolves to official NBA.com game winner including overtime.' },
  { id: 'ucl-rm', cat: 'Sports', title: 'UEFA Champions League: Real Madrid vs. Arsenal', vol: 2710000, volTxt: '$2.71M', exp: '18h', expSort: 0.75, trending: 93, optA: 'Real Madrid', optB: 'Arsenal', prob: 54, history: [50,52,51,53,55,54,52,53,56,55,53,54], rules: 'Resolves to advancing team per official UEFA match report.' },
  { id: 'gpt-next', cat: 'Tech & AI', title: 'OpenAI releases next-gen reasoning model in Dec?', vol: 2290000, volTxt: '$2.29M', exp: '18d', expSort: 18, trending: 95, optA: 'YES', optB: 'NO', prob: 71, history: [54,58,60,63,62,66,68,67,70,72,70,71], rules: 'Resolves YES upon official API or general release announcement on openai.com.' },
  { id: 'us-stable', cat: 'Politics', title: 'US Stablecoin Market Structure Bill passes Senate?', vol: 3340000, volTxt: '$3.34M', exp: '14d', expSort: 14, trending: 92, optA: 'YES', optB: 'NO', prob: 67, history: [55,57,59,61,60,63,65,64,66,68,66,67], rules: 'Resolves YES upon official Senate roll-call passage on Congress.gov.' },
  { id: 'pltr-200', cat: 'Stocks', title: 'Palantir (PLTR) reaches $200.00 before Jan 2027?', vol: 1760000, volTxt: '$1.76M', exp: '24d', expSort: 24, trending: 89, optA: 'YES', optB: 'NO', prob: 38, history: [31,33,35,34,37,39,40,38,37,39,37,38], rules: 'Resolves YES if PLTR trades at or above $200.00 on NASDAQ regular session.' },
];

const STOCKS = {
  NVDA: { name: 'NVIDIA Corp', base: 138.81, open: 150.57, spot: 138.81, changePct: -7.81, marketState: 'CACHED', exchange: 'NasdaqGS', pythFeedId: 'b1073854ed24cbc755dc527418f52b7d271f6cc967bbf8d8129112b18860a593', vol: 0.22, corridors: [[130,140],[135,145],[140,150]] },
  TSLA: { name: 'Tesla Inc', base: 410.65, open: 424.75, spot: 410.65, changePct: -3.32, marketState: 'CACHED', exchange: 'NasdaqGS', pythFeedId: '16dad506d7db8da01c87581c87ca897a012a153557d4d578c3b9c9e1bc0632f1', vol: 0.55, corridors: [[400,410],[405,415],[410,420]] },
  AAPL: { name: 'Apple Inc', base: 345.87, open: 346.84, spot: 345.87, changePct: -0.28, marketState: 'CACHED', exchange: 'NasdaqGS', pythFeedId: '49f6b65cb1de6b10eaf75e7c03ca029c306d0357e91b5311b175084a5ad55688', vol: 0.28, corridors: [[335,345],[340,350],[345,355]] },
  META: { name: 'Meta Platforms', base: 625.70, open: 627.52, spot: 625.70, changePct: -0.29, marketState: 'CACHED', exchange: 'NasdaqGS', pythFeedId: '78a3e3b8e676a8f73c439f5d749737034b139bbbe899ba5775216fba596607fe', vol: 0.60, corridors: [[615,625],[620,630],[625,635]] },
  PLTR: { name: 'Palantir Tech', base: 177.92, open: 181.77, spot: 177.92, changePct: -2.12, marketState: 'CACHED', exchange: 'NasdaqGS', pythFeedId: '11a70634863ddffb71f2b11f2cff29f73f3db8f6d0b78c49f2b5f4ad36e885f0', vol: 0.30, corridors: [[170,180],[175,185],[180,190]] },
};

const ASSETS = {
  BTCUSDT: { short: 'BTC', step: 5.0, dec: 2, start: 46500.0, vol: 14.8 },
  ETHUSDT: { short: 'ETH', step: 2.0, dec: 2, start: 2400.0, vol: 3.0 },
  SOLUSDT: { short: 'SOL', step: 0.10, dec: 2, start: 140.0, vol: 0.15 },
};

const CUP_BOTS = [
  { handle: '@quant_arjun', fav: 'NVDA', trades: 42, winRate: 71.4, pnl: 6840 },
  { handle: '@sol_vortex', fav: 'TSLA', trades: 38, winRate: 65.8, pnl: 5420 },
  { handle: '@delta_maya', fav: 'META', trades: 29, winRate: 72.4, pnl: 4890 },
  { handle: '@pin_wizard', fav: 'AAPL', trades: 51, winRate: 62.7, pnl: 3910 },
  { handle: '@0x_kiran', fav: 'PLTR', trades: 34, winRate: 61.8, pnl: 3250 },
  { handle: '@theta_king', fav: 'NVDA', trades: 27, winRate: 59.3, pnl: 2740 },
  { handle: '@wallst_dev', fav: 'TSLA', trades: 19, winRate: 63.2, pnl: 2110 },
  { handle: '@gamma_flux', fav: 'NVDA', trades: 44, winRate: 54.5, pnl: 1680 },
  { handle: '@equities_pro', fav: 'PLTR', trades: 22, winRate: 54.5, pnl: 1120 },
  { handle: '@base_builder', fav: 'AAPL', trades: 16, winRate: 50.0, pnl: 540 },
];

// ==================== GLOBAL APP STATE ====================
const app = {
  view: 'equities',
  cluster: 'devnet',
  walletAddr: null,
  walletSolBalance: null,
  autoSignOnChain: false,
  hydrated: false,
  cash: 10000.00,
  cryptoDelta: 0,
  cryptoValue: 0,
  startCash: 10000.00,
  txFeed: [],
  eventPositions: [],
  history: [],
  cat: 'All',
  sort: 'trending',
  search: '',
  tdMarket: null,
  tdSide: 'A',

  swing: {
    asset: 'BTCUSDT',
    btcStep: 5.0,
    trackMode: 'anchor',
    target: 100,
    raceNum: 1,
    phase: 'LIVE',
    elapsed: 0,
    safety: 900,
    feedMode: 'CONNECTING',
    price: 46500.0,
    anchor: 46500.0,
    up: 0,
    down: 0,
    pUp: 0.50,
    pDn: 0.50,
    prevPUp: 0.50,
    candles: [],
    liveCandle: null,
    counter: null,
    closeCount: 0,
    lastTickAt: 0,
    lastTradeTs: 0,
    auditDirty: false,
    audits: [],
    selSide: 'UP',
    positions: [],
    lastProof: null,
    speedBumpBusy: false,
  },

  equities: {
    subTab: 'trade',
    ticker: 'NVDA',
    corridorIdx: 1,
    strat: 'BULL',
    hoverX: null,
    settledToday: false,
    positions: [],
    etSecondsLeft: 86400,
    cupSecondsLeft: 6 * 86400 + 14 * 3600 + 22 * 60 + 9,
    xHandle: '@you_testnet',
    joinedCup: false,
    userTrades: 0,
    settledTrades: 0,
    userWins: 0,
  },

  bundles: {
    clusterIdx: 0,
    rho: BUNDLE_CLUSTERS[0].defaultRho,
    clusters: BUNDLE_CLUSTERS.map((c) => ({
      ...c,
      events: c.events.map((ev) => ({ ...ev })),
    })),
    positions: [],
    lastPricing: null,
  },

  netted: {
    presetIdx: 0,
    stressCents: 0,
    positions: MARKET_PRESETS[0].outcomes.map(() => ({ yesShares: 0, noShares: 0 })),
    vaults: [],
  },

  contracts: {
    selectedKey: 'swing_race',
    selectedEvmIdx: 0,
    inventory: null,
    loadedSoName: null,
    loadedSoBytes: null,
    deploying: false,
  },
};


async function sha256Hex(str) {
  try {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
    return '0x' + Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
  } catch (_) {
    return null;
  }
}

// ==================== PILLAR 3: EQUITIES STOCK SPREADS ENGINE ====================
function getActiveCorridor() {
  return STOCKS[app.equities.ticker].corridors[app.equities.corridorIdx];
}

function renderStockTickerStrip() {
  $('stockTickerStrip').innerHTML = Object.keys(STOCKS).map((sym) => {
    const s = STOCKS[sym];
    const chg = ((s.spot - s.open) / s.open) * 100;
    const active = sym === app.equities.ticker;
    const chgCol = active
      ? (chg >= 0 ? '#5ae29a' : '#ff847d')
      : (chg >= 0 ? 'var(--up)' : 'var(--down)');
    return `
      <button class="ticker-card ${active ? 'active' : ''}" data-stock="${sym}" type="button">
        <div style="display:flex;justify-content:space-between;align-items:center;" class="mono">
          <strong style="font-size:13px;">${sym}</strong>
          <span style="font-size:10.5px;color:${chgCol};font-weight:700;">${chg >= 0 ? '+' : ''}${chg.toFixed(2)}%</span>
        </div>
        <div class="mono" style="font-size:17px;font-weight:700;margin-top:5px;">${fmtUSD(s.spot)}</div>
        <div class="tick-sub" style="font-size:11px;color:${active ? 'rgba(243,239,230,0.68)' : 'var(--muted)'};margin-top:2px;">${s.name}</div>
      </button>`;
  }).join('');
}

function renderCorridorStrip() {
  const st = STOCKS[app.equities.ticker];
  $('corridorGrid').innerHTML = st.corridors.map(([kLow, kHigh], idx) => {
    const bullPx = priceSpread(st.spot, kLow, kHigh, 'BULL');
    const bearPx = priceSpread(st.spot, kLow, kHigh, 'BEAR');
    const impProb = ((bullPx / (kHigh - kLow)) * 100).toFixed(0);
    const active = idx === app.equities.corridorIdx;
    return `
      <button class="corridor-card ${active ? 'active' : ''}" data-corr="${idx}" type="button">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:5px;" class="mono">
          <strong style="font-size:12px;">$${kLow} &ndash; $${kHigh}</strong>
          <span style="font-size:10px;color:${active ? 'var(--orange)' : 'var(--muted)'};font-weight:700;">${impProb}% Bull</span>
        </div>
        <div style="display:flex;justify-content:space-between;font-size:11px;" class="mono">
          <span style="color:var(--up);font-weight:700;">BULL ${fmtUSD(bullPx)}</span>
          <span style="color:var(--down);font-weight:700;">BEAR ${fmtUSD(bearPx)}</span>
        </div>
      </button>`;
  }).join('');
}

function syncEquitiesUI() {
  const ck = app.equities;
  const st = STOCKS[ck.ticker];
  const [kLow, kHigh] = getActiveCorridor();
  const W = kHigh - kLow;
  const chg = ((st.spot - st.open) / st.open) * 100;
  const entryPx = priceSpread(st.spot, kLow, kHigh, ck.strat);
  const stake = Math.max(0, parseFloat($('stockStakeInput').value) || 0);
  const tokens = entryPx > 0 ? stake / entryPx : 0;
  const maxPayout = tokens * W;
  const maxProfit = maxPayout - stake;
  const maxRoi = stake > 0 ? (maxProfit / stake) * 100 : 0;

  let beTxt = '';
  if (ck.strat === 'BULL') beTxt = fmtUSD(kLow + entryPx);
  else if (ck.strat === 'BEAR') beTxt = fmtUSD(kHigh - entryPx);
  else beTxt = `${fmtUSD(kLow + entryPx / 2)} / ${fmtUSD(kHigh - entryPx / 2)}`;

  $('stockChartTitle').textContent = `${ck.ticker} · $${kLow}–$${kHigh} ${ck.strat} ${ck.strat === 'PIN' ? 'RANGE' : 'SPREAD'} LINEAR PAYOFF`;
  if (ck.chartMode !== 'payoff') $('stockChartTitle').textContent = ck.ticker + ' · Intraday Price · ' + st.marketState;
  $('stockSpotHeader').textContent = fmtUSD(st.spot);
  $('stockChgHeader').textContent = `${chg >= 0 ? '+' : ''}${chg.toFixed(2)}%`;
  $('stockChgHeader').style.color = chg >= 0 ? 'var(--up)' : 'var(--down)';

  $('tkCorridor').textContent = `${ck.ticker} $${kLow} – $${kHigh}`;
  $('tkEntryPx').textContent = fmtUSD(entryPx);
  $('tkTokens').textContent = `${tokens.toFixed(2)} tokens`;
  $('tkMaxLoss').textContent = `${fmtUSD(stake)} (Zero Liq)`;
  $('tkMaxPayout').textContent = fmtUSD(maxPayout);
  $('tkBreakEven').textContent = beTxt;
  $('tkMaxProfit').textContent = `+${fmtUSD(maxProfit)} (+${maxRoi.toFixed(1)}%)`;

  const btn = $('buySpreadBtn');
  btn.disabled = ck.settledToday;
  btn.className = `cta-btn ${ck.strat === 'BULL' ? 'up' : ck.strat === 'BEAR' ? 'down' : 'accent'}`;
  btn.textContent = ck.settledToday
    ? 'MARKET CLOSED — CLICK NEXT DAY'
    : `BUY ${ck.strat === 'PIN' ? 'PIN RANGE' : `${ck.strat} SPREAD`} @ ${fmtUSD(entryPx)}`;

  document.querySelectorAll('#stratTabs .strat-tab').forEach((t) => {
    t.className = 'strat-tab';
    if (t.dataset.strat === ck.strat) {
      t.classList.add(ck.strat === 'BULL' ? 'active-bull' : ck.strat === 'BEAR' ? 'active-bear' : 'active-pin');
    }
  });

  renderStockTickerStrip();
  renderCorridorStrip();
  renderStockPositions();

  $('heroNvdaPx').textContent = fmtUSD(STOCKS.NVDA.spot);
  $('heroTslaPx').textContent = fmtUSD(STOCKS.TSLA.spot);
  const nvdaChg = ((STOCKS.NVDA.spot - STOCKS.NVDA.open) / STOCKS.NVDA.open) * 100;
  const tslaChg = ((STOCKS.TSLA.spot - STOCKS.TSLA.open) / STOCKS.TSLA.open) * 100;
  $('heroNvdaChg').textContent = `${nvdaChg >= 0 ? '+' : ''}${nvdaChg.toFixed(2)}% today`;
  $('heroNvdaChg').style.color = nvdaChg >= 0 ? '#5ae29a' : '#ff847d';
  $('heroTslaChg').textContent = `${tslaChg >= 0 ? '+' : ''}${tslaChg.toFixed(2)}% today`;
  $('heroTslaChg').style.color = tslaChg >= 0 ? '#5ae29a' : '#ff847d';

  drawPayoffCanvas();
}

function renderStockPositions() {
  const list = app.equities.positions;
  $('stockPosCount').textContent = `${list.length} open`;
  if (list.length === 0) {
    $('stockPositionsList').innerHTML = `<div class="mono" style="font-size:11px;color:var(--muted);text-align:center;padding:12px;">No open daily spreads. Buy Bull, Bear, or Pin Range above.</div>`;
    return;
  }
  $('stockPositionsList').innerHTML = list.map((p) => {
    const curPx = priceSpread(STOCKS[p.ticker].spot, p.kLow, p.kHigh, p.strat);
    const val = p.tokens * curPx;
    const pnl = val - p.cost;
    const col = p.strat === 'BULL' ? 'var(--up)' : p.strat === 'BEAR' ? 'var(--down)' : 'var(--orange)';
    return `
      <div class="pos-card mono">
        <div style="display:flex;justify-content:space-between;align-items:center;">
          <strong style="font-size:11px;color:${col};">${p.ticker} $${p.kLow}&ndash;$${p.kHigh} ${p.strat}</strong>
          <strong style="font-size:11px;color:${pnl >= 0 ? 'var(--up)' : 'var(--down)'};">${pnl >= 0 ? '+' : ''}${fmtUSD(pnl)}</strong>
        </div>
        <div style="display:flex;justify-content:space-between;align-items:center;">
          <span style="font-size:10px;color:var(--muted);">${p.tokens.toFixed(1)} tok &middot; MTM ${fmtUSD(curPx)}</span>
          <button class="btn-cashout" data-stock-close="${p.id}" type="button">Close Early ${fmtUSD(val)}</button>
        </div>
      </div>`;
  }).join('');
}

function buyStockSpread() {
  const ck = app.equities;
  if (ck.settledToday) return;
  const stake = parseFloat($('stockStakeInput').value);
  if (isNaN(stake) || stake <= 0) return toast('Invalid Stake', 'Enter a positive tUSDC amount.', PALETTE.down);
  if (stake > app.cash) return toast('Insufficient tUSDC', 'Use the +1k tUSDC faucet in the navbar.', PALETTE.down);

  const [kLow, kHigh] = getActiveCorridor();
  const entryPx = priceSpread(STOCKS[ck.ticker].spot, kLow, kHigh, ck.strat);
  const tokens = stake / entryPx;

  app.cash -= stake;
  ck.userTrades += 1;
  ck.positions.unshift({
    id: Date.now(), ticker: ck.ticker, kLow, kHigh, strat: ck.strat, tokens, entryPx, cost: stake,
  });

  logTx('SPREAD', randHex(64), `${ck.ticker} $${kLow}–$${kHigh} ${ck.strat} · ${tokens.toFixed(1)} tok (${fmtUSD(stake)})`);
  app.history.unshift({
    time: fmtUTC(Date.now()),
    detail: `${ck.ticker} $${kLow}–$${kHigh} ${ck.strat} Spread`,
    amount: `-${fmtUSD(stake)}`,
    tone: PALETTE.orange,
  });

  syncEquitiesUI();
  updateWalletAndPortfolio();
  renderCupLeaderboard();
  toast('Spread Minted', `${tokens.toFixed(1)} ${ck.ticker} ${ck.strat} tokens @ ${fmtUSD(entryPx)}.`, PALETTE.up);
}

function closeStockPositionEarly(id) {
  const idx = app.equities.positions.findIndex((p) => p.id === id);
  if (idx === -1) return;
  const p = app.equities.positions[idx];
  const curPx = priceSpread(STOCKS[p.ticker].spot, p.kLow, p.kHigh, p.strat);
  const val = p.tokens * curPx;
  const pnl = val - p.cost;
  app.cash += val;
  app.equities.settledTrades += 1;
  if (pnl > 0) app.equities.userWins += 1;
  app.equities.positions.splice(idx, 1);

  logTx('SELL', randHex(64), `Closed ${p.ticker} ${p.strat} @ ${fmtUSD(curPx)} (${fmtUSD(val)})`);
  app.history.unshift({
    time: fmtUTC(Date.now()),
    detail: `Closed ${p.ticker} ${p.strat} Early`,
    amount: `${pnl >= 0 ? '+' : ''}${fmtUSD(pnl)}`,
    tone: pnl >= 0 ? PALETTE.up : PALETTE.down,
  });

  syncEquitiesUI();
  updateWalletAndPortfolio();
  renderCupLeaderboard();
  toast('Spread Closed Early', `Received ${fmtUSD(val)} (${pnl >= 0 ? '+' : ''}${fmtUSD(pnl)}).`, pnl >= 0 ? PALETTE.up : PALETTE.down);
}

async function closeEquities() {
  const ck = app.equities;
  if (ck.settledToday) return;
  ck.settledToday = true;

  let totalCost = 0;
  let totalPayout = 0;
  let rowsHtml = '';
  ck.positions.forEach((p) => {
    const closePx = STOCKS[p.ticker].spot;
    const unitPay = spreadPayoffAt(closePx, p.kLow, p.kHigh, p.strat);
    const payout = p.tokens * unitPay;
    const pnl = payout - p.cost;
    totalCost += p.cost;
    totalPayout += payout;
    ck.settledTrades += 1;
    if (pnl > 0) ck.userWins += 1;
    rowsHtml += `<div class="sum-row"><span>${p.ticker} $${p.kLow}&ndash;$${p.kHigh} ${p.strat} (Close ${fmtUSD(closePx)})</span><strong style="color:${pnl >= 0 ? 'var(--up)' : 'var(--down)'};">${fmtUSD(unitPay)}/tok &rarr; ${pnl >= 0 ? '+' : ''}${fmtUSD(pnl)}</strong></div>`;
  });

  app.cash += totalPayout;
  const net = totalPayout - totalCost;
  const activeSpot = STOCKS[ck.ticker].spot;
  const hash = await sha256Hex(`PAPER_4PM_ET|${Date.now()}|${ck.ticker}|${activeSpot}|${totalPayout.toFixed(2)}`);

  logTx('SETTLE', randHex(64), `4:00 PM ET Close · Settled ${fmtUSD(totalPayout)} tUSDC`);
  if (totalCost > 0) {
    app.history.unshift({
      time: fmtUTC(Date.now()),
      detail: '4:00 PM ET Spread Settlement',
      amount: `${net >= 0 ? '+' : ''}${fmtUSD(net)}`,
      tone: net >= 0 ? PALETTE.up : PALETTE.down,
    });
  }
  ck.positions = [];

  $('stockSettleClosePx').textContent = `Paper 4:00 PM ${ck.ticker} Close: ${fmtUSD(activeSpot)}`;
  $('stockSettleDetails').innerHTML = (rowsHtml || `<div class="sum-row"><span>No open spreads settled today.</span><span>$0.00</span></div>`) +
    `<div class="sum-row total"><span>Total Settled / Net PnL</span><strong style="color:${net >= 0 ? 'var(--up)' : 'var(--down)'};">${fmtUSD(totalPayout)} (${net >= 0 ? '+' : ''}${fmtUSD(net)})</strong></div>`;
  $('stockSettleHash').textContent = hash;
  $('stockSettleBanner').classList.remove('hidden');

  syncEquitiesUI();
  updateWalletAndPortfolio();
  renderCupLeaderboard();
}

// ==================== INTERACTIVE EDITORIAL LINEAR PAYOFF CANVAS ====================
const payoffCanvas = $('payoffCanvas');
const payCtx = payoffCanvas.getContext('2d');

function resizePayoffCanvas() {
  if (app.view !== 'equities' || app.equities.subTab !== 'trade') return;
  const dpr = window.devicePixelRatio || 1;
  const r = payoffCanvas.parentElement.getBoundingClientRect();
  payoffCanvas.width = r.width * dpr;
  payoffCanvas.height = r.height * dpr;
  payCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
  drawPayoffCanvas();
}

function drawStockIntraday(w, h, stock, low, high, entry, strategy) {
  const ctx = payCtx;
  ctx.clearRect(0,0,w,h);
  const points = stock.points ?? [];
  const breaks = strategy === 'BULL' ? [low + entry] : strategy === 'BEAR'
    ? [high - entry] : [low + entry / 2, high - entry / 2];
  const prices = [low,high,...breaks,...points.map(point => point[1])];
  const bottom = Math.min(...prices) - 2;
  const top = Math.max(...prices) + 2;
  const right = Math.max(40,w-112);
  const floor = h-25;
  const y = price => 34 + (top-price)/(top-bottom)*(floor-34);
  const start = points[0]?.[0] ?? 0;
  const span = Math.max(1,(points.at(-1)?.[0] ?? start)-start);
  const x = time => 8 + (time-start)/span*(right-8);
  const zone = strategy === 'BULL' ? [breaks[0],top] : strategy === 'BEAR' ? [bottom,breaks[0]] : breaks;
  ctx.fillStyle = 'rgba(16,130,76,.13)';
  ctx.fillRect(8,y(zone[1]),right-8,y(zone[0])-y(zone[1]));
  const levels = [[high,'Upper Strike'],[low,'Lower Strike'],...breaks.map(price => [price,'Break-Even'])];
  levels.sort((a,b)=>b[0]-a[0]);
  let labelY = 18;
  ctx.font = '10px Menlo, monospace';
  ctx.textAlign = 'left';
  for (const [price,label] of levels) {
    ctx.strokeStyle = label === 'Break-Even' ? PALETTE.orange : PALETTE.muted;
    ctx.setLineDash([5,4]);
    ctx.beginPath(); ctx.moveTo(8,y(price)); ctx.lineTo(right,y(price)); ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = ctx.strokeStyle;
    labelY = Math.max(y(price),labelY+14);
    ctx.fillText(label + ' ' + fmtUSD(price,0),right+4,Math.min(labelY,h-5));
  }
  if (!points.length) {
    ctx.fillStyle = PALETTE.muted;
    ctx.fillText('Intraday data unavailable',12,h-8);
    return;
  }
  ctx.beginPath();
  points.forEach(([time,price],i) => i ? ctx.lineTo(x(time),y(price)) : ctx.moveTo(x(time),y(price)));
  ctx.strokeStyle = PALETTE.ink;
  ctx.lineWidth = 1.6;
  ctx.stroke();
  ctx.lineTo(x(points.at(-1)[0]),floor);
  ctx.lineTo(x(start),floor);
  ctx.closePath();
  ctx.fillStyle = 'rgba(12,12,12,.07)';
  ctx.fill();
  ctx.fillStyle = PALETTE.muted;
  ctx.fillText(new Date(points.at(-1)[0]).toLocaleString(),8,h-8);
}

$('stockChartMode').addEventListener('click', event => {
  const button = event.target.closest('[data-chart-mode]');
  if (!button) return;
  app.equities.chartMode = button.dataset.chartMode;
  for (const option of $('stockChartMode').querySelectorAll('button')) {
    option.classList.toggle('active',option === button);
    option.setAttribute('aria-pressed',option === button);
  }
  syncEquitiesUI();
});

function drawPayoffCanvas() {
  if (app.view !== 'equities' || app.equities.subTab !== 'trade') return;
  const r = payoffCanvas.parentElement.getBoundingClientRect();
  const w = r.width;
  const h = r.height;
  if (!w || !h) return;

  const ck = app.equities;
  const st = STOCKS[ck.ticker];
  const [kLow, kHigh] = getActiveCorridor();
  const W = kHigh - kLow;
  const entryPx = priceSpread(st.spot, kLow, kHigh, ck.strat);
  const stake = Math.max(1, parseFloat($('stockStakeInput').value) || 100);
  const tokens = stake / entryPx;
  if (ck.chartMode !== 'payoff') return drawStockIntraday(w,h,st,kLow,kHigh,entryPx,ck.strat);

  const minX = kLow - W * 0.65;
  const maxX = kHigh + W * 0.65;
  const maxProfit = tokens * (W - entryPx);
  const maxLoss = -stake;
  const padY = Math.max(maxProfit, stake) * 0.22;
  const minY = maxLoss - padY;
  const maxY = maxProfit + padY;

  const padL = 58;
  const padR = 20;
  const padT = 34;
  const padB = 28;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;
  const toX = (px) => padL + ((px - minX) / (maxX - minX)) * plotW;
  const toY = (pnl) => padT + ((maxY - pnl) / (maxY - minY)) * plotH;
  const zeroY = toY(0);

  payCtx.clearRect(0, 0, w, h);

  // Subtle cream gridlines & editorial monospace labels
  payCtx.strokeStyle = PALETTE.grid;
  payCtx.lineWidth = 1;
  for (let i = 0; i <= 4; i++) {
    const val = maxY - ((maxY - minY) / 4) * i;
    const y = toY(val);
    payCtx.beginPath();
    payCtx.moveTo(padL, y);
    payCtx.lineTo(w - padR, y);
    payCtx.stroke();
    payCtx.fillStyle = PALETTE.muted;
    payCtx.font = '10px "SF Mono", ui-monospace, monospace';
    payCtx.textAlign = 'right';
    payCtx.fillText(`${val < 0 ? '-' : '+'}${Math.abs(val).toFixed(0)}`, padL - 7, y + 3);
  }

  // $0 baseline
  payCtx.strokeStyle = PALETTE.gridStrong;
  payCtx.lineWidth = 1.2;
  payCtx.beginPath();
  payCtx.moveTo(padL, zeroY);
  payCtx.lineTo(w - padR, zeroY);
  payCtx.stroke();

  const steps = 160;
  const pts = [];
  for (let i = 0; i <= steps; i++) {
    const px = minX + (i / steps) * (maxX - minX);
    const pay = spreadPayoffAt(px, kLow, kHigh, ck.strat);
    const pnl = tokens * pay - stake;
    pts.push({ px, pay, pnl, x: toX(px), y: toY(pnl) });
  }

  // Shaded Profit & Loss zones calibrated for cream background
  payCtx.save();
  payCtx.beginPath();
  payCtx.rect(padL, padT, plotW, Math.max(0, zeroY - padT));
  payCtx.clip();
  payCtx.beginPath();
  payCtx.moveTo(pts[0].x, zeroY);
  pts.forEach((p) => payCtx.lineTo(p.x, p.y));
  payCtx.lineTo(pts[pts.length - 1].x, zeroY);
  payCtx.closePath();
  payCtx.fillStyle = PALETTE.upFill;
  payCtx.fill();
  payCtx.restore();

  payCtx.save();
  payCtx.beginPath();
  payCtx.rect(padL, zeroY, plotW, Math.max(0, padT + plotH - zeroY));
  payCtx.clip();
  payCtx.beginPath();
  payCtx.moveTo(pts[0].x, zeroY);
  pts.forEach((p) => payCtx.lineTo(p.x, p.y));
  payCtx.lineTo(pts[pts.length - 1].x, zeroY);
  payCtx.closePath();
  payCtx.fillStyle = PALETTE.downFill;
  payCtx.fill();
  payCtx.restore();

  // Sharp payoff stroke
  payCtx.beginPath();
  pts.forEach((p, i) => { if (i === 0) payCtx.moveTo(p.x, p.y); else payCtx.lineTo(p.x, p.y); });
  payCtx.strokeStyle = ck.strat === 'BULL' ? PALETTE.up : ck.strat === 'BEAR' ? PALETTE.down : PALETTE.orange;
  payCtx.lineWidth = 2.2;
  payCtx.stroke();

  // Strike markers (K_low, K_high)
  [kLow, kHigh].forEach((k) => {
    const x = toX(k);
    payCtx.save();
    payCtx.setLineDash([3, 4]);
    payCtx.strokeStyle = PALETTE.strike;
    payCtx.beginPath();
    payCtx.moveTo(x, padT);
    payCtx.lineTo(x, h - padB);
    payCtx.stroke();
    payCtx.restore();
    payCtx.fillStyle = PALETTE.ink;
    payCtx.font = 'bold 10px "SF Mono", ui-monospace, monospace';
    payCtx.textAlign = 'center';
    payCtx.fillText(`$${k}`, x, h - 10);
  });

  // Live Spot vertical orange line + rectangular tag
  const spotX = clamp(toX(st.spot), padL, w - padR);
  payCtx.save();
  payCtx.setLineDash([5, 4]);
  payCtx.strokeStyle = PALETTE.orange;
  payCtx.lineWidth = 1.6;
  payCtx.beginPath();
  payCtx.moveTo(spotX, padT);
  payCtx.lineTo(spotX, h - padB);
  payCtx.stroke();
  payCtx.restore();
  payCtx.fillStyle = PALETTE.orange;
  payCtx.fillRect(spotX - 31, padT - 19, 62, 17);
  payCtx.fillStyle = '#ffffff';
  payCtx.font = 'bold 10px "SF Mono", ui-monospace, monospace';
  payCtx.textAlign = 'center';
  payCtx.fillText(`$${st.spot.toFixed(2)}`, spotX, padT - 7);

  // Interactive hover crosshair & editorial ink tooltip
  if (ck.hoverX !== null && ck.hoverX >= padL && ck.hoverX <= w - padR) {
    const simClose = minX + ((ck.hoverX - padL) / plotW) * (maxX - minX);
    const unitPay = spreadPayoffAt(simClose, kLow, kHigh, ck.strat);
    const netPnl = tokens * unitPay - stake;
    const roi = (netPnl / stake) * 100;
    const yPt = toY(netPnl);

    payCtx.strokeStyle = PALETTE.ink;
    payCtx.lineWidth = 1;
    payCtx.beginPath();
    payCtx.moveTo(ck.hoverX, padT);
    payCtx.lineTo(ck.hoverX, h - padB);
    payCtx.stroke();
    payCtx.fillStyle = netPnl >= 0 ? PALETTE.up : PALETTE.down;
    payCtx.fillRect(ck.hoverX - 4, yPt - 4, 8, 8);

    const boxW = 172;
    const boxH = 66;
    const bx = ck.hoverX + 12 + boxW > w - padR ? ck.hoverX - boxW - 12 : ck.hoverX + 12;
    const by = clamp(yPt - 33, padT + 4, h - padB - boxH - 4);
    payCtx.fillStyle = PALETTE.ink;
    payCtx.fillRect(bx, by, boxW, boxH);

    payCtx.textAlign = 'left';
    payCtx.font = '10px "SF Mono", ui-monospace, monospace';
    payCtx.fillStyle = 'rgba(243, 239, 230, 0.72)';
    payCtx.fillText(`4PM Close: ${fmtUSD(simClose)}`, bx + 9, by + 17);
    payCtx.fillStyle = PALETTE.cream;
    payCtx.fillText(`Payout/Tok: ${fmtUSD(unitPay)}`, bx + 9, by + 33);
    payCtx.fillStyle = netPnl >= 0 ? '#5ae29a' : '#ff847d';
    payCtx.font = 'bold 10.5px "SF Mono", ui-monospace, monospace';
    payCtx.fillText(`PnL: ${netPnl >= 0 ? '+' : ''}${fmtUSD(netPnl)} (${roi >= 0 ? '+' : ''}${roi.toFixed(0)}%)`, bx + 9, by + 51);
  }
}

// ==================== EQUITIES LEADERBOARD ====================
function getTotalEquity() {
  const stockVal = app.equities.positions.reduce((s, p) => s + p.tokens * priceSpread(STOCKS[p.ticker].spot, p.kLow, p.kHigh, p.strat), 0);
  const swingVal = app.swing.positions.reduce((s, p) => s + p.shares * (p.side === 'UP' ? app.swing.pUp : app.swing.pDn), 0);
  const eventVal = app.eventPositions.reduce((s, p) => {
    const m = MARKETS.find((x) => x.id === p.marketId);
    return s + p.shares * (m ? (p.isA ? m.prob : 100 - m.prob) / 100 : p.avgPrice);
  }, 0);
  const bundleVal = app.bundles.positions.reduce((s, p) => s + p.shares * p.entryProb, 0);
  const nettedVal = app.netted.vaults.reduce((s, v) => s + v.lockedMarginMicro / SCALE, 0);
  return app.cash + app.cryptoValue + stockVal + swingVal + eventVal + bundleVal + nettedVal;
}

function renderCupLeaderboard() {
  const eq = getTotalEquity();
  const userPnl = eq - app.startCash;
  const userRoi = (userPnl / app.startCash) * 100;
  const wr = app.equities.settledTrades > 0 ? (app.equities.userWins / app.equities.settledTrades) * 100 : 0;

  const rows = [
    ...CUP_BOTS.map((b) => ({ ...b, roi: (b.pnl / 10000) * 100, isUser: false })),
    { handle: app.equities.xHandle, fav: app.equities.ticker, trades: app.equities.userTrades, winRate: wr, pnl: userPnl, roi: userRoi, isUser: true },
  ].sort((a, b) => b.roi - a.roi);

  const userRank = rows.findIndex((r) => r.isUser) + 1;
  $('cupRank').textContent = `#${userRank}`;
  $('cupEquityRoi').textContent = `${fmtUSD(eq, 0)} (${userRoi >= 0 ? '+' : ''}${userRoi.toFixed(1)}%)`;
  $('cupEquityRoi').style.color = userRoi >= 0 ? 'var(--up)' : 'var(--down)';
  $('cupWinRate').textContent = `${wr.toFixed(1)}%`;

  $('cupLeaderboardBody').innerHTML = rows.map((r, i) => `
    <tr class="${r.isUser ? 'user-row' : ''}">
      <td>#${i + 1}</td>
      <td>${r.handle}${r.isUser ? ' (YOU)' : ''}</td>
      <td>${r.fav}</td>
      <td>${r.trades}</td>
      <td>${r.winRate.toFixed(1)}%</td>
      <td style="color:${r.pnl >= 0 ? 'var(--up)' : 'var(--down)'};">${r.pnl >= 0 ? '+' : ''}${fmtUSD(r.pnl, 0)}</td>
      <td style="text-align:right;color:${r.roi >= 0 ? 'var(--up)' : 'var(--down)'};">${r.roi >= 0 ? '+' : ''}${r.roi.toFixed(1)}%</td>
    </tr>`).join('');
}

// ==================== PILLAR 2: SWING PREDICTION ENGINE ====================
function activeSwingStep() {
  const s = app.swing;
  return s.asset === 'BTCUSDT' ? (s.btcStep || ASSETS.BTCUSDT.step) : ASSETS[s.asset].step;
}

function syncBtcStepUI() {
  const s = app.swing;
  const btcBtn = $('btnAssetBtc');
  if (btcBtn) btcBtn.textContent = `BTC $${s.btcStep}`;
  const grp = $('arenaStepGroup');
  if (grp) {
    grp.classList.toggle('hidden', s.asset !== 'BTCUSDT');
    grp.querySelectorAll('[data-step]').forEach((b) => {
      b.classList.toggle('active', Number(b.dataset.step) === s.btcStep);
    });
  }
}

function computeLiveSharePrices() {
  const s = app.swing;
  const step = activeSwingStep();
  if (s.phase === 'SETTLED') return;
  const f = clamp((s.price - s.anchor) / step, -0.99, 0.99);
  const rUp = Math.max(0.01, (s.target - s.up) - Math.max(0, f));
  const rDn = Math.max(0.01, (s.target - s.down) - Math.max(0, -f));
  const z = (rDn - rUp) / Math.sqrt(rUp + rDn);
  s.prevPUp = s.pUp;
  s.pUp = clamp(1 / (1 + Math.exp(-1.702 * z)), 0.02, 0.98);
  s.pDn = 1 - s.pUp;
}

function scheduleSwingPaint(includeAudit = false) {
  const s = app.swing;
  s.auditDirty = s.auditDirty || includeAudit;
  if (s.paintPending) return;
  s.paintPending = true;
  requestAnimationFrame(() => {
    s.paintPending = false;
    const withAudit = s.auditDirty;
    s.auditDirty = false;
    syncAllSwingViews(withAudit);
  });
}

function ensureStepCounter() {
  const s = app.swing;
  if (!s.counter) {
    s.counter = new DeterministicStepCounter({
      anchorPrice: s.anchor,
      stepSize: activeSwingStep(),
      targetMoves: s.target,
    });
  }
  return s.counter;
}

function processLiveTouch(tick) {
  const s = app.swing;
  if (s.phase === 'SETTLED' || !tick) return;
  const price = Number.isFinite(tick.price) ? tick.price : Number(tick.c);
  if (!Number.isFinite(price) || price <= 0) return;
  const secTs = Math.floor(tick.t / 1000) * 1000;
  if (secTs <= (s.candles.at(-1)?.t ?? -1) || tick.t < s.lastTradeTs) return;
  s.lastTradeTs = tick.t;
  if (!s.liveCandle || s.liveCandle.t !== secTs) {
    const kbar = tick.kline;
    const o = kbar ? kbar.o : (s.candles.at(-1)?.c ?? price);
    s.liveCandle = {
      t: secTs,
      o,
      h: kbar ? kbar.h : Math.max(o, price),
      l: kbar ? kbar.l : Math.min(o, price),
      c: price,
      live: true,
      before: s.anchor,
      after: s.anchor,
    };
  } else {
    s.liveCandle.h = Math.max(s.liveCandle.h, price);
    s.liveCandle.l = Math.min(s.liveCandle.l, price);
    s.liveCandle.c = price;
  }

  s.price = price;
  computeLiveSharePrices();
  scheduleSwingPaint(false);
}

function process1sClose(c) {
  const s = app.swing;
  s.closeCount += 1;
  s.lastTickAt = Date.now();
  if (s.liveCandle && s.liveCandle.t <= c.t) s.liveCandle = null;
  const counter = ensureStepCounter();
  const prevAnchor = s.anchor;
  let res = { up: 0, down: 0 };
  if (s.trackMode === 'candle') {
    if (c.c > c.o) { res.up = 1; s.up += 1; }
    else if (c.c < c.o) { res.down = 1; s.down += 1; }
    s.anchor = c.c;
    if (s.up >= s.target) { counter.settled = true; counter.winner = 'UP'; }
    else if (s.down >= s.target) { counter.settled = true; counter.winner = 'DOWN'; }
  } else {
    res = counter.ingestClosedCandle(c);
    s.up = counter.upMoves;
    s.down = counter.downMoves;
    s.anchor = fromMicro(counter.anchorMicro);
  }
  const stepUp = res.up;
  const stepDn = res.down;
  if (c.t + 999 >= (s.lastTradeTs || 0)) s.price = c.c;
  computeLiveSharePrices();
  const { pUp, pDn } = s;
  if (res.up > 0 || res.down > 0 || (stepUp === 0 && stepDn === 0)) {
    const dir = res.up > 0 ? 'UP' : (res.down > 0 ? 'DOWN' : null);
    const k = res.up > 0 ? res.up : res.down;
    s.audits.unshift({ time: fmtUTC(c.t), close: c.c, anchor: prevAnchor, diff: c.c - prevAnchor, dir, k, pUp, pDn, score: `${s.up}–${s.down}` });
    if (s.audits.length > 200) s.audits.pop();
  }
  const audit = s.trackMode === 'candle' ? { ok: true, missed: 0 } : counter.verifyIntegrity(c);
  if ($('arenaIntegrityBadge')) {
    $('arenaIntegrityBadge').textContent = audit.ok ? 'AUDIT OK' : `AUDIT WARN · ${audit.missed} MISSED`;
    $('arenaIntegrityBadge').style.color = audit.ok ? 'var(--up)' : 'var(--down)';
  }
  s.candles.push({
    ...c,
    before: prevAnchor,
    after: s.anchor,
    stepUp,
    stepDn,
    stepDir: stepUp >= stepDn ? (stepUp ? 'UP' : null) : 'DOWN',
    stepK: Math.max(stepUp, stepDn),
    pUp,
    pDn,
  });
  if (s.candles.length > 85) s.candles.shift();
  if (counter.settled) return settleSwingRace(counter.winner, 'TARGET');
  if (!s.safety) return expireRace();
  scheduleSwingPaint(true);
}

let unsubscribe;
function connectWS(nextRace = false) {
  unsubscribe?.();
  const s = app.swing;
  s.feedMode = 'CONNECTING';
  s.liveCandle = null;
  startNewRace(nextRace);
  unsubscribe = subscribe(s.asset, c => {
    if (s.phase === 'SETTLED') return;
    if (!s.started) {
      s.started = c.t;
      s.anchor = c.o;
    }
    if (c.t >= s.started + 900000) return expireRace();
    s.elapsed = Math.max(s.elapsed, Math.floor((c.t - s.started) / 1000) + 1);
    s.safety = Math.max(0, 900 - s.elapsed);
    process1sClose(c);
  }, mode => {
    s.feedMode = mode;
    $('arenaFeedTxt').textContent = mode === 'STALE' ? 'AWAITING BINANCE' : (mode === 'AGG' ? 'BINANCE AGG · LIVE' : 'BINANCE 1S · ' + mode);
    $('arenaFeedDot').style.color = mode === 'STALE' ? PALETTE.orange : '#5ae29a';
    if (mode === 'STALE') syncAllSwingViews(false);
  }, tick => {
    processLiveTouch(tick);
  });
}

function expireRace() {
  const s = app.swing;
  s.elapsed = 900;
  s.safety = 0;
  settleSwingRace(s.up > s.down ? 'UP' : s.down > s.up ? 'DOWN' : 'TIE', 'SAFETY');
}

function canTradeSwing() {
  const s = app.swing;
  const freshAt = Math.max(s.candles.at(-1)?.t || 0, s.lastTickAt || 0);
  return s.phase === 'LIVE' && s.started && Date.now() < s.started + 900000 &&
    Date.now() - freshAt <= 5000;
}

async function settleSwingRace(winner, reason) {
  const s = app.swing;
  if (s.phase === 'SETTLED') return;
  s.phase = 'SETTLED';
  const closing = s.positions;
  s.positions = [];
  s.pUp = winner === 'UP' ? 1 : winner === 'DOWN' ? 0 : 0.5;
  s.pDn = 1 - s.pUp;
  let totalCost = 0;
  let totalPayout = 0;
  closing.forEach((p) => {
    totalCost += p.cost;
    totalPayout += winner === 'TIE' ? p.cost : (p.side === winner ? p.shares : 0);
  });
  app.cash += totalPayout;
  const net = totalPayout - totalCost;
  syncAllSwingViews(true);
  const proofHash = await auditHash(s);
  const txHash = randHex(64);
  s.lastProof = { proofHash, txHash };
  logTx('SETTLE', txHash, `Race #${s.raceNum} ${winner} Wins`);
  s.positions = [];

  $('settleTitle').textContent = winner === 'UP' ? '▲ UP FIRST WINS ($1.00)' : winner === 'DOWN' ? '▼ DOWN FIRST WINS ($1.00)' : 'EXACT TIE — REFUNDED';
  $('settleTitle').style.color = winner === 'UP' ? 'var(--up)' : winner === 'DOWN' ? 'var(--down)' : 'var(--ink)';
  $('settleElapsed').textContent = `${fmtClock(s.elapsed)} (${reason})`;
  $('settleScore').textContent = `${s.up} UP — ${s.down} DN`;
  $('settlePnl').textContent = totalCost === 0 ? 'No Position' : `${net >= 0 ? '+' : ''}${fmtUSD(net)}`;
  $('settlePnl').style.color = net >= 0 ? 'var(--up)' : 'var(--down)';
  $('settleHash').textContent = proofHash || 'Unavailable';
  $('settleTx').textContent = `Paper reference ${txHash.slice(0, 16)}… · Next race in 5s`;
  $('arenaSettleBanner').classList.remove('hidden');
  setTimeout(() => connectWS(true), 5000);
  syncAllSwingViews(true);
  updateWalletAndPortfolio();
}

function startNewRace(inc = true) {
  const s = app.swing;
  if (inc) s.raceNum += 1;
  s.phase = 'LIVE';
  s.started = 0;
  s.candles = [];
  s.counter = null;
  s.closeCount = 0;
  s.lastTradeTs = 0;
  s.auditDirty = false;
  s.elapsed = 0;
  s.safety = 900;
  s.up = 0;
  s.down = 0;
  s.anchor = s.price;
  s.pUp = 0.50;
  s.pDn = 0.50;
  s.audits = [];
  s.positions = [];
  $('arenaSettleBanner').classList.add('hidden');
  syncAllSwingViews(true);
  updateWalletAndPortfolio();
}

function syncAllSwingViews(includeAudit = false) {
  const s = app.swing;
  const cfg = ASSETS[s.asset];
  const effUp = Math.min(100, s.up / s.target * 100);
  const effDn = Math.min(100, s.down / s.target * 100);

  $('heroBtcPrice').textContent = `${cfg.short} ${fmtUSD(s.price, cfg.dec)}`;
  $('heroTarget').textContent = s.target;
  $('heroUpPx').textContent = `$${s.pUp.toFixed(2)}`;
  $('heroDnPx').textContent = `$${s.pDn.toFixed(2)}`;
  $('heroUpScore').textContent = `${s.up} / ${s.target}`;
  $('heroDnScore').textContent = `${s.down} / ${s.target}`;
  $('heroUpBar').style.width = `${effUp}%`;
  $('heroDnBar').style.width = `${effDn}%`;

  if (app.view !== 'arena') return;

  const step = activeSwingStep();
  $('arenaChartTitle').textContent = s.asset + ' · 1-SECOND CLOSES';
  $('arenaStepBadge').textContent = s.trackMode === 'candle' ? '1S CANDLE MODE' : '±' + fmtUSD(step, cfg.dec) + ' STEP';
  $('arenaRaceNum').textContent = s.raceNum;
  $('arenaSubtitle').textContent = s.trackMode === 'candle'
    ? `First to ${s.target} directional 1s candles`
    : `First to ${s.target} moves (${fmtUSD(step, cfg.dec)} step)`;
  $('arenaPriceEl').textContent = fmtUSD(s.price, cfg.dec);
  $('arenaAnchorEl').textContent = fmtUSD(s.anchor, cfg.dec);
  $('arenaSafetyEl').textContent = fmtClock(s.safety);
  $('headerUpPx').textContent = `$${s.pUp.toFixed(2)}`;
  $('headerDnPx').textContent = `$${s.pDn.toFixed(2)}`;
  const dAnc = s.price - s.anchor;
  $('arenaAnchorDiff').textContent = `${dAnc < 0 ? '-' : '+'}${fmtUSD(Math.abs(dAnc), cfg.dec)}`;
  if ($('arenaBarCounter')) {
    $('arenaBarCounter').textContent = `${s.closeCount} closes${s.elapsed ? ` / ${s.elapsed}s` : ''}`;
  }
  $('arenaStatusPill').className = `status-pill ${s.phase === 'LIVE' ? 'live' : 'settled'}`;
  $('arenaStatusTxt').textContent = `${s.phase === 'LIVE' ? 'LIVE RACE' : 'SETTLED'} · ${fmtClock(s.elapsed)}`;

  $('arenaUpScore').textContent = `${s.up} / ${s.target}`;
  $('arenaDownScore').textContent = `${s.down} / ${s.target}`;
  $('arenaUpPct').textContent = `${effUp.toFixed(1)}%`;
  $('arenaDownPct').textContent = `${effDn.toFixed(1)}%`;
  $('arenaUpBar').style.width = `${effUp}%`;
  $('arenaDownBar').style.width = `${effDn}%`;
  $('arenaUpCard').classList.toggle('near-up', s.phase === 'LIVE' && effUp >= 85);
  $('arenaDownCard').classList.toggle('near-down', s.phase === 'LIVE' && effDn >= 85);

  $('priceUP').textContent = `$${s.pUp.toFixed(2)}`;
  $('priceDOWN').textContent = `$${s.pDn.toFixed(2)}`;
  $('deltaUP').textContent = `${((s.pUp - 0.5) * 100 >= 0 ? '+' : '')}${((s.pUp - 0.5) * 100).toFixed(1)}¢`;
  $('deltaDOWN').textContent = `${((s.pDn - 0.5) * 100 >= 0 ? '+' : '')}${((s.pDn - 0.5) * 100).toFixed(1)}¢`;
  $('multUP').textContent = s.pUp > 0 ? `${((1 / s.pUp) * 0.98).toFixed(2)}x payout` : '0.00x';
  $('multDOWN').textContent = s.pDn > 0 ? `${((1 / s.pDn) * 0.98).toFixed(2)}x payout` : '0.00x';
  $('cardUP').classList.toggle('sel-up', s.selSide === 'UP');
  $('cardDOWN').classList.toggle('sel-down', s.selSide === 'DOWN');

  const stk = Math.max(0, parseFloat($('arenaStakeInput').value) || 0);
  const selPx = s.selSide === 'UP' ? s.pUp : s.pDn;
  const estSh = selPx > 0 ? (stk * 0.98) / selPx : 0;
  $('slipLivePx').textContent = `$${selPx.toFixed(3)}`;
  $('slipShares').textContent = `${estSh.toFixed(2)} sh`;
  $('slipPayout').textContent = fmtUSD(estSh);
  if (!s.speedBumpBusy) {
    const btn = $('arenaBuyBtn');
    btn.disabled = !canTradeSwing();
    btn.className = `cta-btn ${s.selSide === 'UP' ? 'up' : 'down'}`;
    btn.textContent = s.phase === 'SETTLED'
      ? 'RACE SETTLED'
      : !canTradeSwing() ? 'WAITING FOR LIVE PRICE' : `BUY ${s.selSide === 'UP' ? '▲ UP FIRST' : '▼ DOWN FIRST'} @ $${selPx.toFixed(2)}`;
  }

  $('arenaPosCount').textContent = `${s.positions.length} open`;
  $('arenaPositionsList').innerHTML = s.positions.length === 0
    ? `<div class="mono" style="font-size:11px;color:var(--muted);text-align:center;padding:12px;">Buy UP or DOWN shares above to track live Mark-to-Market PnL.</div>`
    : s.positions.map((pos) => {
        const curPx = pos.side === 'UP' ? s.pUp : s.pDn;
        const val = pos.shares * curPx;
        const pnl = val - pos.cost;
        return `
          <div class="pos-card mono">
            <div style="display:flex;justify-content:space-between;">
              <strong style="font-size:11px;color:${pos.side === 'UP' ? 'var(--up)' : 'var(--down)'};">${pos.side} &middot; ${pos.shares.toFixed(1)} sh</strong>
              <strong style="font-size:11px;color:${pnl >= 0 ? 'var(--up)' : 'var(--down)'};">${pnl >= 0 ? '+' : ''}${fmtUSD(pnl)}</strong>
            </div>
            <div style="display:flex;justify-content:space-between;align-items:center;">
              <span style="font-size:10px;color:var(--muted);">Live $${curPx.toFixed(2)}</span>
              <button class="btn-cashout" data-swing-cashout="${pos.id}" type="button">Cash Out ${fmtUSD(val)}</button>
            </div>
          </div>`;
      }).join('');

  if (!s.started) {
    $('arenaPriceEl').textContent = $('arenaAnchorEl').textContent = $('heroBtcPrice').textContent = '—';
    $('arenaStatusTxt').textContent = 'AWAITING FIRST TICK';
  }
  if (includeAudit) {
    $('arenaAuditCount').textContent = `${s.audits.length} ticks`;
    $('arenaAuditBody').innerHTML = s.audits.slice(0, 30).map((r) => `
      <tr>
        <td style="color:var(--muted);">${r.time}</td>
        <td>${fmtUSD(r.close, cfg.dec)}</td>
        <td style="color:var(--orange);">${fmtUSD(r.anchor, cfg.dec)}</td>
        <td style="color:${r.diff > 0 ? 'var(--up)' : r.diff < 0 ? 'var(--down)' : 'var(--muted)'};">${r.diff >= 0 ? '+' : ''}${r.diff.toFixed(cfg.dec)}</td>
        <td style="font-weight:700;color:${r.dir === 'UP' ? 'var(--up)' : r.dir === 'DOWN' ? 'var(--down)' : 'var(--muted)'};">${r.dir ? `${r.dir === 'UP' ? '+' : '-'}${r.k} ${r.dir}` : '—'}</td>
        <td><span style="color:var(--up);">${r.pUp.toFixed(2)}</span>/<span style="color:var(--down);">${r.pDn.toFixed(2)}</span></td>
        <td style="text-align:right;font-weight:700;">${r.score}</td>
      </tr>`).join('');
  }
  drawSyncedCanvases();
}

const priceCanvas = $('priceCanvas');
const pCtx = priceCanvas.getContext('2d');
const shareCanvas = $('shareCanvas');
const sCtx = shareCanvas.getContext('2d');

function resizeSwingCanvases() {
  if (app.view !== 'arena') return;
  const dpr = window.devicePixelRatio || 1;
  [priceCanvas, shareCanvas].forEach((cv) => {
    const r = cv.parentElement.getBoundingClientRect();
    cv.width = r.width * dpr;
    cv.height = r.height * dpr;
    cv.getContext('2d').setTransform(dpr, 0, 0, dpr, 0, 0);
  });
  drawSyncedCanvases();
}

function drawSyncedCanvases() {
  if (app.view !== 'arena') return;
  const s = app.swing;
  const cfg = ASSETS[s.asset];
  const step = activeSwingStep();
  const padL = 10;
  const padR = 72;
  const {width: pw, height: ph} = priceCanvas.parentElement.getBoundingClientRect();
  const displayBars = s.liveCandle && s.phase === 'LIVE' ? [...s.candles, s.liveCandle] : s.candles;
  // Keep both charts aligned and reserve enough horizontal room for each badge.
  const digits = Math.max(1, ...displayBars.map(b => String(b.stepK || 0).length));
  const slots = Math.max(1, Math.floor((pw - padL - padR) / (16 + digits * 6)));
  const bars = displayBars.slice(-slots);
  if (!bars.length) {
    pCtx.clearRect(0,0,priceCanvas.width,priceCanvas.height);
    sCtx.clearRect(0,0,shareCanvas.width,shareCanvas.height);
    return;
  }
  if (pw && ph) {
    pCtx.clearRect(0, 0, pw, ph);
    let minP = s.anchor - step * 1.5;
    let maxP = s.anchor + step * 1.5;
    for (const b of bars) {
      minP = Math.min(minP, b.l, b.before, b.after);
      maxP = Math.max(maxP, b.h, b.before, b.after);
    }
    const pad = (maxP - minP) * 0.12 || step;
    minP -= pad;
    maxP += pad;
    const padT = 45;
    const padB = 22;
    const plotW = pw - padL - padR;
    const plotH = ph - padT - padB;
    const toY = (v) => padT + ((maxP - v) / (maxP - minP)) * plotH;
    const yLive = toY(s.price);

    pCtx.strokeStyle = PALETTE.grid;
    pCtx.lineWidth = 1;
    for (let i = 0; i <= 4; i++) {
      const y = padT + (plotH / 4) * i;
      pCtx.beginPath();
      pCtx.moveTo(padL, y);
      pCtx.lineTo(pw - padR, y);
      pCtx.stroke();
      if (Math.abs(y - yLive) >= 14) {
        pCtx.fillStyle = PALETTE.muted;
        pCtx.font = '10px "SF Mono", ui-monospace, monospace';
        pCtx.textAlign = 'left';
        pCtx.fillText((maxP - ((maxP - minP) / 4) * i).toFixed(cfg.dec), pw - padR + 6, y + 3);
      }
    }

    // Active +Step / -Step trigger bands around current anchor (live touch triggers instant step)
    const upLevel = s.anchor + step;
    const dnLevel = s.anchor - step;
    const upNeed = Math.max(0, upLevel - s.price);
    const dnNeed = Math.max(0, s.price - dnLevel);
    [
      [upLevel, 'rgba(13, 110, 63, 0.55)', `UP >= ${fmtUSD(upLevel, cfg.dec)} (+${fmtUSD(upNeed, cfg.dec)})`, true],
      [dnLevel, 'rgba(184, 37, 32, 0.55)', `DN <= ${fmtUSD(dnLevel, cfg.dec)} (-${fmtUSD(dnNeed, cfg.dec)})`, false],
    ].forEach(([lvl, col, tag, isUp]) => {
      const yTrig = toY(lvl);
      if (yTrig >= padT && yTrig <= padT + plotH) {
        pCtx.save();
        pCtx.setLineDash([4, 4]);
        pCtx.strokeStyle = col;
        pCtx.beginPath();
        pCtx.moveTo(padL, yTrig);
        pCtx.lineTo(pw - padR, yTrig);
        pCtx.stroke();
        pCtx.restore();
        pCtx.save();
        pCtx.font = 'bold 9.5px "SF Mono", ui-monospace, monospace';
        const tw = Math.ceil(pCtx.measureText(tag).width) + 8;
        const ty = isUp ? Math.max(padT + 11, yTrig - 4) : Math.min(padT + plotH - 4, yTrig + 11);
        pCtx.fillStyle = 'rgba(243, 239, 230, 0.88)';
        pCtx.fillRect(padL + 2, ty - 9, tw, 12);
        pCtx.fillStyle = col;
        pCtx.textAlign = 'left';
        pCtx.fillText(tag, padL + 6, ty);
        pCtx.restore();
      }
    });

    const slotW = plotW / slots;
    const center = i => padL + (i + slots - bars.length + 0.5) * slotW;
    // Change level at each candle's close, to the right of its body.
    pCtx.save();
    pCtx.strokeStyle = PALETTE.orange;
    pCtx.lineWidth = 1.6;
    pCtx.beginPath();
    pCtx.moveTo(padL, toY(bars[0].before));
    bars.forEach((b, i) => {
      const edge = center(i) + slotW * 0.34;
      pCtx.lineTo(edge, toY(b.before));
      pCtx.lineTo(edge, toY(b.after));
    });
    pCtx.lineTo(pw - padR, toY(s.anchor));
    pCtx.stroke();
    pCtx.restore();

    // Live Price rectangular ink tag on right axis
    pCtx.fillStyle = PALETTE.ink;
    pCtx.fillRect(pw - padR + 2, yLive - 9, padR - 4, 18);
    pCtx.fillStyle = PALETTE.cream;
    pCtx.font = 'bold 10px "SF Mono", ui-monospace, monospace';
    pCtx.textAlign = 'left';
    pCtx.fillText(s.price.toFixed(cfg.dec), pw - padR + 6, yLive + 3);

    const bodyW = clamp(slotW * 0.65, 2, 8);
    bars.forEach((b, i) => {
      const x = center(i);
      const col = b.c >= b.o ? PALETTE.up : PALETTE.down;
      pCtx.save();
      if (b.live) pCtx.globalAlpha = 0.55;
      pCtx.strokeStyle = col;
      pCtx.beginPath();
      pCtx.moveTo(x, toY(b.h));
      pCtx.lineTo(x, toY(b.l));
      pCtx.stroke();
      pCtx.fillStyle = col;
      pCtx.fillRect(x - bodyW / 2, Math.min(toY(b.o), toY(b.c)), bodyW, Math.max(1.5, Math.abs(toY(b.c) - toY(b.o))));
      if (i === bars.length - 1) {
        pCtx.setLineDash([2, 2]);
        pCtx.strokeStyle = 'rgba(12, 12, 12, 0.35)';
        pCtx.beginPath();
        pCtx.moveTo(x + bodyW / 2, toY(b.c));
        pCtx.lineTo(pw - padR, toY(b.c));
        pCtx.stroke();
      }
      pCtx.restore();
    });
    pCtx.save();
    pCtx.font = 'bold 10px Menlo, monospace';
    pCtx.textAlign = 'center';
    pCtx.textBaseline = 'middle';
    const drawBadge = (x, y, label, bg) => {
      const width = Math.ceil(pCtx.measureText(label).width) + 6;
      pCtx.fillStyle = bg;
      pCtx.fillRect(x - width / 2, y - 8, width, 16);
      pCtx.fillStyle = '#fff';
      pCtx.fillText(label, x, y + 0.5);
    };
    bars.forEach((b, i) => {
      const upK = b.stepUp ?? (b.stepDir === 'UP' ? b.stepK : 0);
      const dnK = b.stepDn ?? (b.stepDir === 'DOWN' ? b.stepK : 0);
      const net = upK - dnK;
      if (!net) return;
      const x = center(i);
      if (net > 0) drawBadge(x, toY(b.h) - 12, '+' + net, PALETTE.up);
      else drawBadge(x, toY(b.l) + 12, String(net), PALETTE.down);
    });
    pCtx.restore();
  }

  const sr = shareCanvas.parentElement.getBoundingClientRect();
  const sw = sr.width;
  const sh = sr.height;
  if (sw && sh) {
    sCtx.clearRect(0, 0, sw, sh);
    const padT = 18;
    const padB = 10;
    const plotW = sw - padL - padR;
    const plotH = sh - padT - padB;
    const toY = (p) => padT + (1 - p) * plotH;
    [1.0, 0.5, 0.0].forEach((lvl) => {
      const y = toY(lvl);
      sCtx.strokeStyle = lvl === 0.5 ? PALETTE.gridStrong : PALETTE.grid;
      sCtx.beginPath();
      sCtx.moveTo(padL, y);
      sCtx.lineTo(sw - padR, y);
      sCtx.stroke();
      sCtx.fillStyle = PALETTE.muted;
      sCtx.font = '9.5px "SF Mono", ui-monospace, monospace';
      sCtx.textAlign = 'left';
      sCtx.fillText(`$${lvl.toFixed(2)}`, sw - padR + 6, y + 3);
    });
    const slotW = plotW / slots;
    [['pUp', PALETTE.up], ['pDn', PALETTE.down]].forEach(([key, col]) => {
      sCtx.strokeStyle = col;
      sCtx.lineWidth = 2;
      sCtx.beginPath();
      bars.forEach((b, i) => {
        const x = padL + (i + (slots - bars.length) + 0.5) * slotW;
        const y = toY(b[key] ?? 0.5);
        if (i === 0) sCtx.moveTo(x, y);
        else sCtx.lineTo(x, y);
      });
      sCtx.stroke();
    });
  }
}

// ==================== EXPLORE, PORTFOLIO & WEB3 ====================
function renderExploreMarkets() {
  const q = app.search.trim().toLowerCase();
  let list = MARKETS.filter((m) => (app.cat === 'All' || m.cat === app.cat) && (!q || m.title.toLowerCase().includes(q)));
  if (app.sort === 'volume') list.sort((a, b) => b.vol - a.vol);
  else if (app.sort === 'ending') list.sort((a, b) => a.expSort - b.expSort);
  else list.sort((a, b) => b.trending - a.trending);

  $('marketsGrid').innerHTML = list.map((m) => {
    const pA = m.prob;
    const pB = 100 - pA;
    const min = Math.min(...m.history) - 2;
    const max = Math.max(...m.history) + 2;
    const pts = m.history.map((v, i) => `${((i / (m.history.length - 1)) * 90).toFixed(1)},${(26 - ((v - min) / (max - min || 1)) * 26).toFixed(1)}`).join(' ');
    return `
      <article class="m-card" data-card-mid="${m.id}">
        <div>
          <div class="m-card-meta"><span>${m.cat}</span><span>${m.volTxt} Vol &middot; ${m.exp}</span></div>
          <h3>${m.title}</h3>
        </div>
        <div>
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
            <strong class="mono" style="font-size:18px;color:var(--ink);">${pA}% <span style="font-size:11px;color:var(--muted);font-weight:500;">chance</span></strong>
            <svg width="90" height="26" viewBox="0 0 90 26"><polyline fill="none" stroke="#0c0c0c" stroke-width="1.6" points="${pts}"/></svg>
          </div>
          <div class="binary-actions">
            <button class="btn-outcome yes" data-mid="${m.id}" data-side="A" type="button"><span>${m.optA} ${pA}&cent;</span><span>${(100 / pA).toFixed(2)}x</span></button>
            <button class="btn-outcome no" data-mid="${m.id}" data-side="B" type="button"><span>${m.optB} ${pB}&cent;</span><span>${(100 / pB).toFixed(2)}x</span></button>
          </div>
        </div>
      </article>`;
  }).join('');
}

function updateWalletAndPortfolio() {
  $('navWallet').textContent = fmtUSD(app.cash);
  const totalOpen =
    app.equities.positions.length +
    app.swing.positions.length +
    app.eventPositions.length +
    app.bundles.positions.length +
    app.netted.vaults.length;
  $('portfolioBadge').textContent = totalOpen;

  const eq = getTotalEquity();
  const costBasis =
    app.equities.positions.reduce((s, p) => s + p.cost, 0) +
    app.swing.positions.reduce((s, p) => s + p.cost, 0) +
    app.eventPositions.reduce((s, p) => s + p.cost, 0) +
    app.bundles.positions.reduce((s, p) => s + p.cost, 0) +
    app.netted.vaults.reduce((s, v) => s + v.lockedMarginMicro / SCALE, 0);
  const unreal = (eq - app.cash) - costBasis;

  $('portEquity').textContent = fmtUSD(eq);
  $('portCash').textContent = fmtUSD(app.cash);
  $('portUnreal').textContent = `${unreal >= 0 ? '+' : ''}${fmtUSD(unreal)}`;
  $('portUnreal').style.color = unreal >= 0 ? 'var(--up)' : 'var(--down)';

  $('portStockList').innerHTML = app.equities.positions.length === 0
    ? `<div class="mono" style="font-size:11px;color:var(--muted);padding:9px;background:var(--card);border:1px solid var(--line);">No open stock spreads.</div>`
    : app.equities.positions.map((p) => {
        const val = p.tokens * priceSpread(STOCKS[p.ticker].spot, p.kLow, p.kHigh, p.strat);
        const pnl = val - p.cost;
        return `<div class="pos-card mono" style="flex-direction:row;justify-content:space-between;align-items:center;"><div><strong style="font-size:11px;color:var(--orange);">${p.ticker} $${p.kLow}&ndash;$${p.kHigh} ${p.strat}</strong><div style="font-size:10px;color:${pnl >= 0 ? 'var(--up)' : 'var(--down)'};">PnL ${pnl >= 0 ? '+' : ''}${fmtUSD(pnl)}</div></div><button class="btn-cashout" data-stock-close="${p.id}" type="button">Close ${fmtUSD(val)}</button></div>`;
      }).join('');

  $('portSwingList').innerHTML = app.swing.positions.length === 0
    ? `<div class="mono" style="font-size:11px;color:var(--muted);padding:9px;background:var(--card);border:1px solid var(--line);">No open Swing Prediction tickets.</div>`
    : app.swing.positions.map((p) => {
        const val = p.shares * (p.side === 'UP' ? app.swing.pUp : app.swing.pDn);
        return `<div class="pos-card mono" style="flex-direction:row;justify-content:space-between;align-items:center;"><div><strong style="font-size:11px;color:${p.side === 'UP' ? 'var(--up)' : 'var(--down)'};">${p.side} &middot; ${p.shares.toFixed(1)} sh</strong><div style="font-size:10px;color:var(--muted);">Race #${p.raceNum}</div></div><button class="btn-cashout" data-swing-cashout="${p.id}" type="button">Cash Out ${fmtUSD(val)}</button></div>`;
      }).join('');

  $('portEventList').innerHTML = app.eventPositions.length === 0
    ? `<div class="mono" style="font-size:11px;color:var(--muted);padding:9px;background:var(--card);border:1px solid var(--line);">No open event positions.</div>`
    : app.eventPositions.map((p) => `<div class="pos-card mono" style="flex-direction:row;justify-content:space-between;align-items:center;"><div><div style="font-size:11px;">${p.title.slice(0, 32)}...</div><div style="font-size:10px;color:var(--up);">${p.sideLabel} &middot; ${p.shares.toFixed(1)} sh</div></div><button class="btn-cashout" data-event-close="${p.id}" type="button">Cash Out</button></div>`).join('');

  $('portBundleList').innerHTML = app.bundles.positions.length === 0
    ? `<div class="mono" style="font-size:11px;color:var(--muted);padding:9px;background:var(--card);border:1px solid var(--line);">No open Copula bundles.</div>`
    : app.bundles.positions.map((p) => `<div class="pos-card mono" style="flex-direction:row;justify-content:space-between;align-items:center;"><div><strong style="font-size:11px;color:var(--orange);">${p.clusterTitle} (&rho;=${p.rho.toFixed(2)})</strong><div style="font-size:10px;color:var(--muted);">${p.legs.length} legs &middot; ${p.shares.toFixed(1)} sh @ ${(p.entryProb * 100).toFixed(1)}&cent;</div></div><button class="btn-cashout" data-bundle-cashout="${p.id}" type="button">Exit ${fmtUSD(p.cost)}</button></div>`).join('');

  $('portNettedList').innerHTML = app.netted.vaults.length === 0
    ? `<div class="mono" style="font-size:11px;color:var(--muted);padding:9px;background:var(--card);border:1px solid var(--line);">No active Netted partition vaults.</div>`
    : app.netted.vaults.map((v) => `<div class="pos-card mono" style="flex-direction:row;justify-content:space-between;align-items:center;"><div><strong style="font-size:11px;color:var(--up);">${v.title.slice(0, 30)}</strong><div style="font-size:10px;color:var(--muted);">Locked ${formatMicroUsd(v.lockedMarginMicro)} &middot; Saved ${formatMicroUsd(v.freedMicro)}</div></div><button class="btn-cashout" data-netted-release="${v.id}" type="button">Release</button></div>`).join('');

  $('portHistList').innerHTML = app.history.slice(0, 10).map((h) => `
    <div style="display:flex;justify-content:space-between;padding:7px 10px;background:var(--card);border:1px solid var(--line);font-size:10.5px;" class="mono"><span style="color:var(--muted);">${h.detail}</span><strong style="color:${h.tone};">${h.amount}</strong></div>`).join('') || `<div class="mono" style="font-size:11px;color:var(--muted);">No history yet.</div>`;

  if (app.hydrated) persistDbState();
}

function renderTxFeed() {
  $('txFeedCount').textContent = `${app.txFeed.length} entries`;
  $('txFeedList').innerHTML = app.txFeed.map((t, idx) => {
    const solMeta = t.solana ? `<div style="font-size:9.5px;color:var(--ink);margin-top:3px;display:flex;justify-content:space-between;align-items:center;gap:6px;"><span>slot ${t.solana.slot} · ix ${t.solana.anchorIx || 'memo'} · ${t.solana.onChain ? `<a href="https://explorer.solana.com/tx/${t.hash}${t.solana.explorerCluster}" target="_blank" rel="noopener" style="color:var(--up);text-decoration:underline;">Explorer</a>` : `${t.solana.simStatus || 'prepared'}`}</span>${!t.solana.onChain && t.solana.txBase64 ? `<button class="btn-cashout" style="font-size:9px;padding:2px 6px;" data-sign-tx="${idx}" type="button">Sign On-Chain</button>` : ''}</div>` : '';
    return `
      <div style="background:var(--card);border:1px solid var(--line);padding:8px 10px;font-size:10.5px;" class="mono">
        <div style="display:flex;justify-content:space-between;align-items:center;">
          <strong style="color:${t.type === 'SPREAD' || t.type === 'SETTLE' || t.type === 'BUNDLE' ? 'var(--orange)' : 'var(--up)'};">${t.type}</strong>
          <button class="btn-cashout" style="font-size:9px;padding:2px 6px;" data-copy-hash="${t.hash}" type="button">${t.hash.slice(0, 10)}... Copy</button>
        </div>
        <div style="color:var(--muted);margin-top:3px;">${t.detail}</div>
        ${solMeta}
      </div>`;
  }).join('');
}

let dbSaveTimer = null;
function syncCryptoBalance({delta,value = app.cryptoValue}) {
  app.cash = +(app.cash - app.cryptoDelta + delta).toFixed(2);
  app.cryptoDelta = delta;
  app.cryptoValue = value;
  $('navWallet').textContent = fmtUSD(app.cash);
  $('portCash').textContent = fmtUSD(app.cash);
}
window.addEventListener('prediction-crypto-portfolio', event => syncCryptoBalance(event.detail));
setInterval(async () => {
  if (!app.hydrated || app.view === 'crypto' || document.hidden) return;
  try {
    const response = await fetch('/api/crypto/portfolio');
    if (response.ok) syncCryptoBalance(await response.json());
  } catch { /* Keep the last confirmed portfolio balance. */ }
}, 5000);

function persistDbState(ledgerEntry = null) {
  const send = () => {
    const marketOdds = {};
    MARKETS.forEach((m) => { marketOdds[m.id] = { prob: m.prob, history: m.history }; });
    fetch('/api/prediction/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        accountId: 'default',
        state: {
          cash: +(app.cash - app.cryptoDelta).toFixed(2),
          startCash: app.startCash,
          walletAddr: app.walletAddr,
          cluster: app.cluster,
          xHandle: app.equities.xHandle,
          userTrades: app.equities.userTrades,
          settledTrades: app.equities.settledTrades,
          userWins: app.equities.userWins,
          equitiesPositions: app.equities.positions,
          swingPositions: app.swing.positions,
          eventPositions: app.eventPositions,
          bundlesPositions: app.bundles.positions,
          nettedVaults: app.netted.vaults,
          marketOdds,
          history: app.history,
          txFeed: app.txFeed,
        },
        ledgerEntry,
      }),
    }).catch(() => {});
  };
  if (ledgerEntry) {
    clearTimeout(dbSaveTimer);
    return send();
  }
  clearTimeout(dbSaveTimer);
  dbSaveTimer = setTimeout(send, 120);
}

async function loadPersistedState() {
  try {
    const res = await fetch('/api/prediction/state?accountId=default');
    const data = await res.json();
    if (!res.ok || !data?.state) return;
    const s = data.state;
    app.cryptoDelta = s.crypto?.delta ?? 0;
    app.cash = (Number.isFinite(s.cash) ? s.cash : 10000) + app.cryptoDelta;
    app.startCash = Number.isFinite(s.startCash) ? s.startCash : 10000;
    app.cluster = s.cluster === 'testnet' ? 'testnet' : 'devnet';
    if ($('networkSelect')) $('networkSelect').value = app.cluster;
    app.equities.xHandle = s.xHandle || '@you_testnet';
    app.equities.userTrades = s.userTrades || 0;
    app.equities.settledTrades = s.settledTrades || 0;
    app.equities.userWins = s.userWins || 0;
    app.equities.positions = s.equitiesPositions || [];
    app.swing.positions = s.swingPositions || [];
    app.eventPositions = s.eventPositions || [];
    app.bundles.positions = s.bundlesPositions || [];
    app.netted.vaults = s.nettedVaults || [];
    app.history = s.history || [];
    app.txFeed = s.txFeed || [];
    if (s.marketOdds) {
      MARKETS.forEach((m) => {
        if (s.marketOdds[m.id]) {
          m.prob = s.marketOdds[m.id].prob;
          m.history = s.marketOdds[m.id].history;
        }
      });
    }
    renderTxFeed();
    renderExploreMarkets();
    syncEquitiesUI();
    syncBundlesUI();
    syncNettedUI();
    renderCupLeaderboard();
  } catch (_) {}
  app.hydrated = true;
  updateWalletAndPortfolio();
}

async function refreshSolanaStatus() {
  try {
    const q = new URLSearchParams({ cluster: app.cluster });
    if (app.walletAddr) q.set('wallet', app.walletAddr);
    const res = await fetch(`/api/solana/status?${q}`);
    const d = await res.json();
    if ($('specChainName')) $('specChainName').textContent = d.clusterName || app.cluster;
    if ($('specClusterTag')) $('specClusterTag').textContent = app.cluster;
    if ($('specSolBal')) {
      app.walletSolBalance = d.walletBalanceSol;
      $('specSolBal').textContent = d.walletBalanceSol === null
        ? '—'
        : `${d.walletBalanceSol.toFixed(4)} SOL`;
      $('specSolBal').style.color = d.walletBalanceSol > 0 ? 'var(--up)' : 'var(--orange)';
    }
    if ($('specSolSlot')) {
      $('specSolSlot').textContent = d.ok
        ? `#${Number(d.slot).toLocaleString()} · bh ${String(d.blockhash).slice(0, 8)}…`
        : (d.error || 'RPC Offline');
    }
    if ($('specBundlesProg')) {
      $('specBundlesProg').textContent = d.programs?.bundles?.deployed
        ? `Deployed (${d.programs.bundles.programId.slice(0, 8)}…)`
        : `Stub ID (${d.programs?.bundles?.programId?.slice(0, 8) || 'BundLe11'}… · undeployed)`;
      $('specBundlesProg').style.color = d.programs?.bundles?.deployed ? 'var(--up)' : 'var(--orange)';
    }
    if ($('specNettedProg')) {
      $('specNettedProg').textContent = d.programs?.netted?.deployed
        ? `Deployed (${d.programs.netted.programId.slice(0, 8)}…)`
        : `Stub ID (${d.programs?.netted?.programId?.slice(0, 8) || 'NettEd11'}… · undeployed)`;
      $('specNettedProg').style.color = d.programs?.netted?.deployed ? 'var(--up)' : 'var(--orange)';
    }
  } catch (_) {}
}

async function refreshEquitiesOracle(force = false) {
  try {
    const res = await fetch(`/api/equities/quotes${force ? '?force=1' : ''}`);
    const data = await res.json();
    if (!res.ok || !data?.quotes) return;
    Object.entries(data.quotes).forEach(([sym, q]) => {
      if (!STOCKS[sym]) return;
      STOCKS[sym].points = q.points ?? [];
      STOCKS[sym].spot = Number(q.spot);
      STOCKS[sym].open = Number(q.open);
      STOCKS[sym].changePct = Number(q.changePct);
      STOCKS[sym].marketState = q.marketState;
      STOCKS[sym].exchange = q.exchange;
      STOCKS[sym].pythFeedId = q.pythFeedId;
      if (Array.isArray(q.corridors) && q.corridors.length === 3) {
        STOCKS[sym].corridors = q.corridors;
      }
    });
    const nvdaState = STOCKS.NVDA?.marketState || 'LIVE';
    if ($('eqOracleStatus')) {
      $('eqOracleStatus').textContent = `${data.source || 'NASDAQ + PYTH'} · ${nvdaState}`;
    }
    if (app.view === 'equities' && app.equities.subTab === 'trade') syncEquitiesUI();
    else {
      $('heroNvdaPx').textContent = fmtUSD(STOCKS.NVDA.spot);
      $('heroTslaPx').textContent = fmtUSD(STOCKS.TSLA.spot);
    }
    if (app.hydrated) updateWalletAndPortfolio();
  } catch (_) {}
}

async function signEntryWithWallet(entry) {
  const provider = window.phantom?.solana || window.solana;
  if (!provider?.signAndSendTransaction || !app.walletAddr) {
    return toast('Connect Phantom', 'Connect a Solana wallet to sign transactions on-chain.', PALETTE.orange);
  }
  if (!window.solanaWeb3?.Transaction) {
    return toast('Web3 Error', 'Solana Web3 transaction codec not loaded.', PALETTE.down);
  }
  try {
    // Rebuild a fresh real @solana/web3.js Transaction with the latest Devnet/Testnet blockhash
    const prep = await fetch('/api/solana/tx/prepare', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        cluster: app.cluster,
        feePayerStr: app.walletAddr,
        action: entry.type,
        payload: { detail: entry.detail.slice(0, 64) },
      }),
    }).then((r) => r.json());
    if (!prep?.ok || !prep.txBase64) throw new Error('Failed to build Solana transaction');
    if (prep.feePayerSol !== undefined && prep.feePayerSol < 0.00001) {
      return toast(
        `0 SOL on ${prep.clusterName}`,
        `Wallet ${app.walletAddr.slice(0, 6)}… needs SOL for gas on ${prep.clusterName}. Fund at faucet.solana.com or keep Paper mode.`,
        PALETTE.orange
      );
    }
    const raw = Uint8Array.from(atob(prep.txBase64), (c) => c.charCodeAt(0));
    const tx = window.solanaWeb3.Transaction.from(raw);
    const sent = await provider.signAndSendTransaction(tx);
    if (sent?.signature) {
      entry.hash = sent.signature;
      entry.solana = {
        slot: prep.slot,
        anchorIx: prep.anchorIx,
        explorerCluster: prep.explorerCluster,
        onChain: true,
        txBase64: prep.txBase64,
        simStatus: 'confirmed via wallet',
      };
      renderTxFeed();
      persistDbState({
        pillar: entry.type,
        txType: `${entry.type}_ONCHAIN`,
        signature: sent.signature,
        cluster: app.cluster,
        onChain: true,
        detail: entry.detail,
        amountTxt: '',
      });
      toast('On-Chain Confirmed', `${sent.signature.slice(0, 10)}… on ${prep.clusterName}`, PALETTE.up);
    }
  } catch (err) {
    toast('Wallet Tx Declined / Failed', err?.message || 'Transaction rejected by wallet or cluster.', PALETTE.down);
  }
}

function logTx(type, hash, detail) {
  const entry = { time: fmtUTC(Date.now()), type, hash, detail, solana: null };
  app.txFeed.unshift(entry);
  if (app.txFeed.length > 30) app.txFeed.pop();
  renderTxFeed();

  // Prepare real Solana Devnet/Testnet transaction & simulation via @solana/web3.js RPC
  fetch('/api/solana/tx/prepare', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      cluster: app.cluster,
      feePayerStr: app.walletAddr,
      action: type,
      payload: { detail: detail.slice(0, 64) },
    }),
  })
    .then((r) => r.json())
    .then(async (txInfo) => {
      if (!txInfo?.ok) return;
      if (txInfo.feePayerSol !== undefined && !txInfo.usedEphemeralPayer) {
        app.walletSolBalance = txInfo.feePayerSol;
      }
      entry.solana = {
        slot: txInfo.slot,
        anchorIx: txInfo.anchorIx,
        explorerCluster: txInfo.explorerCluster,
        onChain: false,
        txBase64: txInfo.txBase64,
        simStatus: txInfo.simulation?.err
          ? (txInfo.feePayerSol === 0 ? '0 SOL on cluster' : String(txInfo.simulation.err))
          : `sim OK (${txInfo.simulation?.unitsConsumed ?? 0} CU)`,
      };
      renderTxFeed();
      persistDbState({
        pillar: type,
        txType: type,
        signature: entry.hash,
        cluster: app.cluster,
        onChain: false,
        detail,
        amountTxt: '',
      });
      // Only trigger automatic wallet extension popups if user explicitly enabled Auto-Sign AND wallet has SOL
      if (app.autoSignOnChain && app.walletAddr && txInfo.feePayerSol >= 0.00001) {
        await signEntryWithWallet(entry);
      }
    })
    .catch(() => {});
}

// ==================== NAVIGATION & EVENT BINDINGS ====================
function switchView(v) {
  app.view = v;
  if (location.hash !== '#' + v) history.replaceState(null, '', '#' + v);
  $('cryptoView').classList.toggle('hidden', v !== 'crypto');
  $('tabCrypto').classList.toggle('active', v === 'crypto');
  document.querySelector('.brand .slash').textContent = '// ' + (v === 'arena' ? 'SWING' : v.toUpperCase());
  $('exploreView').classList.toggle('hidden', v !== 'explore');
  $('arenaView').classList.toggle('hidden', v !== 'arena');
  $('equitiesView').classList.toggle('hidden', v !== 'equities');
  $('bundlesView').classList.toggle('hidden', v !== 'bundles');
  $('nettedView').classList.toggle('hidden', v !== 'netted');
  $('tabExplore').classList.toggle('active', v === 'explore');
  $('tabArena').classList.toggle('active', v === 'arena');
  $('tabEquities').classList.toggle('active', v === 'equities');
  $('tabBundles').classList.toggle('active', v === 'bundles');
  $('tabNetted').classList.toggle('active', v === 'netted');
  if (v === 'arena') { resizeSwingCanvases(); syncAllSwingViews(true); }
  else if (v === 'equities') setTimeout(() => { resizePayoffCanvas(); syncEquitiesUI(); renderCupLeaderboard(); }, 30);
  else if (v === 'bundles') syncBundlesUI();
  else if (v === 'netted') syncNettedUI();
  else renderExploreMarkets();
}

function openDrawer(id) {
  $('drawerBackdrop').classList.add('open');
  $(id).classList.add('open');
}
function closeDrawers() {
  $('drawerBackdrop').classList.remove('open');
  ['tradeDrawer', 'portfolioDrawer', 'specDrawer'].forEach((id) => $(id).classList.remove('open'));
}

$('brandHome').addEventListener('click', () => switchView('explore'));
$('tabExplore').addEventListener('click', () => switchView('explore'));
$('tabCrypto').addEventListener('click', () => switchView('crypto'));
$('tabArena').addEventListener('click', () => switchView('arena'));
$('tabEquities').addEventListener('click', () => switchView('equities'));
$('tabBundles').addEventListener('click', () => switchView('bundles'));
$('tabNetted').addEventListener('click', () => switchView('netted'));
$('launchArenaBtn').addEventListener('click', () => switchView('arena'));
$('launchEquitiesBtn').addEventListener('click', () => switchView('equities'));

$('globalSearch').addEventListener('input', (e) => {
  app.search = e.target.value;
  if (app.view !== 'explore') switchView('explore');
  else renderExploreMarkets();
});

$('faucetBtn').addEventListener('click', async () => {
  try {
    const link = await fundPredict();
    if (link) {
      const anchor = document.createElement('a');
      anchor.href = link;
      anchor.target = '_blank';
      anchor.rel = 'noopener noreferrer';
      anchor.textContent = 'View faucet transaction on Solscan';
      $('txFeedList').prepend(anchor);
      toast('Devnet funds requested', 'See Activity for the Solscan receipt.', PALETTE.up);
      return;
    }
  } catch (error) {
    toast('Faucet unavailable', error.message, PALETTE.orange);
    return;
  }
  app.cash += 1000;
  logTx('FAUCET', randHex(64), 'Added 1,000 paper tUSDC');
  updateWalletAndPortfolio();
  toast('Faucet Confirmed', '+1,000.00 tUSDC added.', PALETTE.up);
});

async function connectSolanaWallet() {
  try {
    if (await predictWalletAddress()) {
      await disconnectPredict();
      app.walletAddr = null;
      updateWalletBtn();
      return;
    }
    app.walletAddr = await connectPredict();
    updateWalletBtn();
  } catch (error) {
    toast('Wallet action failed', error.message, PALETTE.orange);
  }
}
window.addEventListener('predict:wallet-change', () => {
  void predictWalletAddress().then(address => {
    app.walletAddr = address;
    updateWalletBtn();
  }).catch(() => {});
});
function updateWalletBtn() {
  const short = app.walletAddr ? `${app.walletAddr.slice(0, 6)}...${app.walletAddr.slice(-4)}` : '';
  $('connectWalletBtn').textContent = short ? 'Disconnect ' + short : 'Connect Wallet';
  $('connectWalletBtn').classList.toggle('wallet-connected', Boolean(short));
  $('specWalletAddr').textContent = short || 'Disconnected';
  refreshSolanaStatus();
  if (app.view === 'contracts') refreshContractsInventory();
  else syncContractsDashboard();
}
$('connectWalletBtn').addEventListener('click', connectSolanaWallet);
$('specConnectWallet').addEventListener('click', connectSolanaWallet);
$('ctWalletBtn')?.addEventListener('click', connectSolanaWallet);
$('autoSignToggle')?.addEventListener('change', (e) => {
  app.autoSignOnChain = e.target.checked;
  toast(app.autoSignOnChain ? 'Auto-Sign Enabled' : 'Paper Mode Active', app.autoSignOnChain ? 'Funded wallet txs will prompt Phantom/Brave.' : 'Orders simulate cleanly without wallet popups.', PALETTE.orange);
});
$('txFeedList')?.addEventListener('click', (e) => {
  const b = e.target.closest('[data-sign-tx]');
  if (!b) return;
  const entry = app.txFeed[parseInt(b.dataset.signTx, 10)];
  if (entry) signEntryWithWallet(entry);
});
$('networkSelect')?.addEventListener('change', (e) => {
  app.cluster = e.target.value;
  refreshSolanaStatus();
  refreshContractsInventory();
  persistDbState();
  toast('Solana RPC Switched', app.cluster === 'testnet' ? 'Solana Testnet' : 'Solana Devnet', PALETTE.orange);
});
$('specResetDbBtn')?.addEventListener('click', async () => {
  app.cash = 10000 + app.cryptoDelta;
  app.equities.positions = [];
  app.swing.positions = [];
  app.eventPositions = [];
  app.bundles.positions = [];
  app.netted.vaults = [];
  app.equities.userTrades = 0;
  app.equities.settledTrades = 0;
  app.equities.userWins = 0;
  app.history = [];
  app.txFeed = [];
  renderTxFeed();
  syncEquitiesUI();
  syncBundlesUI();
  syncNettedUI();
  renderCupLeaderboard();
  await persistDbState({ pillar: 'ADMIN', txType: 'RESET', signature: randHex(16), cluster: app.cluster, onChain: false, detail: 'Reset SQLite book to $10,000', amountTxt: '$10,000' });
  updateWalletAndPortfolio();
  toast('SQLite Book Reset', 'Cleared positions and restored $10,000.00.', PALETTE.up);
});

$('openSpecBtn').addEventListener('click', () => {
  refreshSolanaStatus();
  openDrawer('specDrawer');
});
$('openPortfolioBtn').addEventListener('click', () => {
  updateWalletAndPortfolio();
  openDrawer('portfolioDrawer');
});
$('drawerBackdrop').addEventListener('click', closeDrawers);
document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', closeDrawers));

$('solCodeEl').textContent = SOL_SPECS.race;
$('abiSwitch').addEventListener('click', (e) => {
  const b = e.target.closest('[data-abi]');
  if (!b) return;
  document.querySelectorAll('#abiSwitch .seg-btn').forEach((x) => x.classList.toggle('active', x === b));
  $('solCodeEl').textContent = SOL_SPECS[b.dataset.abi];
});
$('copySolBtn').addEventListener('click', () => copyText($('solCodeEl').textContent, 'Anchor Program Copied'));

$('subTabTrade').addEventListener('click', () => {
  app.equities.subTab = 'trade';
  $('equitiesTradeSub').classList.remove('hidden');
  $('equitiesCupSub').classList.add('hidden');
  $('subTabTrade').className = 'seg-btn accent-active';
  $('subTabCup').className = 'seg-btn';
  setTimeout(resizePayoffCanvas, 20);
});
$('subTabCup').addEventListener('click', () => {
  app.equities.subTab = 'cup';
  $('equitiesTradeSub').classList.add('hidden');
  $('equitiesCupSub').classList.remove('hidden');
  $('subTabCup').className = 'seg-btn accent-active';
  $('subTabTrade').className = 'seg-btn';
  renderCupLeaderboard();
});

$('stockTickerStrip').addEventListener('click', (e) => {
  const b = e.target.closest('[data-stock]');
  if (!b) return;
  app.equities.ticker = b.dataset.stock;
  app.equities.corridorIdx = 1;
  syncEquitiesUI();
});
$('corridorGrid').addEventListener('click', (e) => {
  const b = e.target.closest('[data-corr]');
  if (!b) return;
  app.equities.corridorIdx = parseInt(b.dataset.corr, 10);
  syncEquitiesUI();
});
$('stratTabs').addEventListener('click', (e) => {
  const b = e.target.closest('[data-strat]');
  if (!b) return;
  app.equities.strat = b.dataset.strat;
  syncEquitiesUI();
});
$('stockStakeInput').addEventListener('input', syncEquitiesUI);
document.querySelectorAll('.stock-chip').forEach((c) => c.addEventListener('click', () => {
  $('stockStakeInput').value = c.dataset.amt;
  syncEquitiesUI();
}));
$('buySpreadBtn').addEventListener('click', buyStockSpread);


payoffCanvas.addEventListener('mousemove', (e) => {
  const rect = payoffCanvas.getBoundingClientRect();
  app.equities.hoverX = e.clientX - rect.left;
  drawPayoffCanvas();
});
payoffCanvas.addEventListener('mouseleave', () => {
  app.equities.hoverX = null;
  drawPayoffCanvas();
});

$('joinCupBtn').addEventListener('click', () => {
  const raw = $('xHandleInput').value.trim();
  if (!/^@?[a-zA-Z0-9_]{1,20}$/.test(raw)) return toast('Enter X Handle', 'Type your @handle to join the leaderboard.', PALETTE.orange);
  app.equities.xHandle = raw.startsWith('@') ? raw : `@${raw}`;
  app.equities.joinedCup = true;
  const code = 'PREDICTION-' + app.equities.xHandle.replace('@', '').slice(0, 4).toUpperCase() + Math.floor(100 + Math.random() * 900);
  $('cupRefCode').textContent = code;
  $('cupRefBox').classList.remove('hidden');
  renderCupLeaderboard();
  toast('Joined leaderboard', `${app.equities.xHandle} is now live on the leaderboard!`, PALETTE.orange);
});
$('copyRefBtn').addEventListener('click', () => copyText(`https://prediction-swing.app/cup?ref=${$('cupRefCode').textContent}`, 'Referral Link Copied'));

document.body.addEventListener('click', (e) => {
  const sc = e.target.closest('[data-stock-close]');
  if (sc) return closeStockPositionEarly(Number(sc.dataset.stockClose));
  const sw = e.target.closest('[data-swing-cashout]');
  if (sw) {
    if (app.swing.phase !== 'LIVE' || !app.swing.started) return;
    const idx = app.swing.positions.findIndex((p) => p.id === Number(sw.dataset.swingCashout));
    if (idx !== -1) {
      const p = app.swing.positions[idx];
      const val = p.shares * (p.side === 'UP' ? app.swing.pUp : app.swing.pDn);
      app.cash += val;
      app.swing.positions.splice(idx, 1);
      syncAllSwingViews(false);
      updateWalletAndPortfolio();
      toast('Cashed Out', `Received ${fmtUSD(val)}.`, PALETTE.up);
    }
    return;
  }
  const ev = e.target.closest('[data-event-close]');
  if (ev) {
    const idx = app.eventPositions.findIndex((p) => p.id === Number(ev.dataset.eventClose));
    if (idx !== -1) {
      const p = app.eventPositions[idx];
      app.cash += p.cost;
      app.eventPositions.splice(idx, 1);
      updateWalletAndPortfolio();
      toast('Event Closed', `Returned ${fmtUSD(p.cost)}.`, PALETTE.up);
    }
    return;
  }
  const ch = e.target.closest('[data-copy-hash]');
  if (ch) return copyText(ch.dataset.copyHash, 'Paper reference copied');
  const bc = e.target.closest('[data-bundle-cashout]');
  if (bc) {
    const idx = app.bundles.positions.findIndex((p) => p.id === Number(bc.dataset.bundleCashout));
    if (idx !== -1) {
      const p = app.bundles.positions.splice(idx, 1)[0];
      const liveProb = app.bundles.lastPricing && app.bundles.lastPricing.clusterTitle === p.clusterTitle
        ? app.bundles.lastPricing.corrProb
        : p.entryProb;
      const proceeds = +(p.shares * liveProb).toFixed(2);
      const pnl = proceeds - p.cost;
      app.cash += proceeds;
      app.history.unshift({ time: fmtUTC(Date.now()), detail: `Exited Bundle: ${p.clusterTitle}`, amount: `${pnl >= 0 ? '+' : ''}${fmtUSD(pnl)}`, tone: pnl >= 0 ? PALETTE.up : PALETTE.down });
      syncBundlesUI();
      updateWalletAndPortfolio();
      toast('Bundle Exited (MTM)', `Sold ${p.shares.toFixed(1)} sh @ ${(liveProb * 100).toFixed(2)}¢ = ${fmtUSD(proceeds)}.`, pnl >= 0 ? PALETTE.up : PALETTE.down);
    }
    return;
  }
  const bm = e.target.closest('[data-bundle-miss]');
  if (bm) {
    const idx = app.bundles.positions.findIndex((p) => p.id === Number(bm.dataset.bundleMiss));
    if (idx !== -1) {
      const p = app.bundles.positions.splice(idx, 1)[0];
      app.history.unshift({ time: fmtUTC(Date.now()), detail: `Bundle Missed Leg ($0 payout)`, amount: `-${fmtUSD(p.cost)}`, tone: PALETTE.down });
      syncBundlesUI();
      updateWalletAndPortfolio();
      toast('Bundle Missed One Leg', `$0.00 payout (loss -${fmtUSD(p.cost)}).`, PALETTE.down);
    }
    return;
  }
  const bs = e.target.closest('[data-bundle-win]');
  if (bs) {
    const idx = app.bundles.positions.findIndex((p) => p.id === Number(bs.dataset.bundleWin));
    if (idx !== -1) {
      const p = app.bundles.positions.splice(idx, 1)[0];
      const payout = p.shares;
      const pnl = payout - p.cost;
      app.cash += payout;
      app.history.unshift({ time: fmtUTC(Date.now()), detail: 'Bundle All-YES Settled', amount: `+${fmtUSD(pnl)}`, tone: PALETTE.up });
      syncBundlesUI();
      updateWalletAndPortfolio();
      toast('All Legs Resolved YES', `Paid ${fmtUSD(payout)} (+${fmtUSD(pnl)}).`, PALETTE.up);
    }
    return;
  }
  const nr = e.target.closest('[data-netted-release]');
  if (nr) {
    const idx = app.netted.vaults.findIndex((v) => v.id === Number(nr.dataset.nettedRelease));
    if (idx !== -1) {
      const v = app.netted.vaults.splice(idx, 1)[0];
      const ret = v.lockedMarginMicro / SCALE;
      app.cash += ret;
      app.history.unshift({ time: fmtUTC(Date.now()), detail: 'Released Netted Vault', amount: fmtUSD(ret), tone: PALETTE.up });
      syncNettedUI();
      updateWalletAndPortfolio();
      toast('Vault Released', `Returned ${fmtUSD(ret)} locked margin.`, PALETTE.up);
    }
    return;
  }
  const nw = e.target.closest('[data-netted-worst]');
  if (nw) {
    const idx = app.netted.vaults.findIndex((v) => v.id === Number(nw.dataset.nettedWorst));
    if (idx !== -1) {
      const v = app.netted.vaults.splice(idx, 1)[0];
      const settled = v.minPayoffMicro / SCALE;
      const lost = v.lockedMarginMicro / SCALE;
      app.history.unshift({ time: fmtUTC(Date.now()), detail: `Netted Worst-Case (${fmtUSD(settled)} floor)`, amount: `-${fmtUSD(lost)}`, tone: PALETTE.down });
      syncNettedUI();
      updateWalletAndPortfolio();
      toast('Worst-Case Settled', `Payoff floor ${fmtUSD(settled)} covered obligations; ${fmtUSD(lost)} max_loss absorbed ($0.00 returned).`, PALETTE.orange);
    }
    return;
  }
  const nb = e.target.closest('[data-netted-best]');
  if (nb) {
    const idx = app.netted.vaults.findIndex((v) => v.id === Number(nb.dataset.nettedBest));
    if (idx !== -1) {
      const v = app.netted.vaults.splice(idx, 1)[0];
      const maxReturn = ((v.maxPayoffMicro ?? v.minPayoffMicro) - v.minPayoffMicro) / SCALE;
      const locked = v.lockedMarginMicro / SCALE;
      const netPnl = maxReturn - locked;
      app.cash += maxReturn;
      app.history.unshift({ time: fmtUTC(Date.now()), detail: 'Netted Best-Outcome Settled', amount: `${netPnl >= 0 ? '+' : ''}${fmtUSD(netPnl)}`, tone: netPnl >= 0 ? PALETTE.up : PALETTE.down });
      syncNettedUI();
      updateWalletAndPortfolio();
      toast('Best-Case Settled', `Returned ${fmtUSD(maxReturn)} from clearinghouse (net ${netPnl >= 0 ? '+' : ''}${fmtUSD(netPnl)}).`, PALETTE.up);
    }
    return;
  }
});

function canSwitchRace() {
  const s = app.swing;
  if (!s.speedBumpBusy && !s.positions.length && s.phase === 'LIVE') return true;
  toast('Race locked', 'Wait for settlement or cash out your position.', PALETTE.orange);
  return false;
}

$('arenaCoinGroup').addEventListener('click', (e) => {
  const b = e.target.closest('[data-asset]');
  if (!b) return;
  if (!canSwitchRace() || b.dataset.asset === app.swing.asset) return;
  app.swing.asset = b.dataset.asset;
  app.swing.price = ASSETS[app.swing.asset].start;
  app.swing.candles = [];
  document.querySelectorAll('#arenaCoinGroup .seg-btn').forEach((x) => x.classList.toggle('active', x === b));
  syncBtcStepUI();
  connectWS();
});
$('arenaTargetGroup').addEventListener('click', (e) => {
  const b = e.target.closest('[data-target]');
  if (!b) return;
  if (!canSwitchRace() || +b.dataset.target === app.swing.target) return;
  app.swing.target = parseInt(b.dataset.target, 10);
  document.querySelectorAll('#arenaTargetGroup .seg-btn').forEach((x) => x.classList.toggle('active', x === b));
  if (app.swing.asset === 'BTCUSDT') {
    if (app.swing.target === 50 && app.swing.btcStep > 3) {
      app.swing.btcStep = 2.0;
    } else if (app.swing.target !== 50 && app.swing.btcStep < 5) {
      app.swing.btcStep = 5.0;
    }
    ASSETS.BTCUSDT.step = app.swing.btcStep;
    syncBtcStepUI();
  }
  connectWS();
});
$('arenaStepGroup')?.addEventListener('click', (e) => {
  const b = e.target.closest('[data-step]');
  if (!b) return;
  const nextStep = parseFloat(b.dataset.step);
  if (!canSwitchRace() || nextStep === app.swing.btcStep) return;
  app.swing.btcStep = nextStep;
  ASSETS.BTCUSDT.step = nextStep;
  syncBtcStepUI();
  connectWS();
});
$('arenaModeGroup')?.addEventListener('click', (e) => {
  const b = e.target.closest('[data-mode]');
  if (!b) return;
  const nextMode = b.dataset.mode;
  if (!canSwitchRace() || nextMode === app.swing.trackMode) return;
  app.swing.trackMode = nextMode;
  document.querySelectorAll('#arenaModeGroup .seg-btn').forEach((x) => x.classList.toggle('active', x === b));
  connectWS();
});
function auditHash(s) {
  return sha256Hex(JSON.stringify([s.asset, s.target, s.started, s.audits]));
}
$('verifyProofBtn').addEventListener('click', async () => {
  const hash = await auditHash(app.swing);
  const match = hash && hash === app.swing.lastProof?.proofHash;
  toast(match ? 'Local hash matches' : 'Unable to verify', 'Paper race candle log', match ? PALETTE.up : PALETTE.orange);
});
$('cardUP').addEventListener('click', () => { app.swing.selSide = 'UP'; syncAllSwingViews(false); });
$('cardDOWN').addEventListener('click', () => { app.swing.selSide = 'DOWN'; syncAllSwingViews(false); });
$('arenaStakeInput').addEventListener('input', () => syncAllSwingViews(false));
document.querySelectorAll('.arena-chip').forEach((c) => c.addEventListener('click', () => {
  $('arenaStakeInput').value = c.dataset.amt;
  syncAllSwingViews(false);
}));
$('arenaBuyBtn').addEventListener('click', () => {
  const s = app.swing;
  const stk = parseFloat($('arenaStakeInput').value);
  if (!canTradeSwing() || s.speedBumpBusy || isNaN(stk) || stk <= 0 || stk > app.cash) return;
  const side = s.selSide;
  s.speedBumpBusy = true;
  $('arenaBuyBtn').disabled = true;
  $('arenaBuyBtn').textContent = '150MS ANTI-SNIPING...';
  setTimeout(() => {
    s.speedBumpBusy = false;
    if (!canTradeSwing() || stk > app.cash) return syncAllSwingViews(false);
    const px = side === 'UP' ? s.pUp : s.pDn;
    const sh = (stk * 0.98) / px;
    app.cash -= stk;
    s.positions.unshift({ id: Date.now(), raceNum: s.raceNum, side: side, shares: sh, avgPrice: px, cost: stk });
    logTx('BUY', randHex(64), `Swing ${sh.toFixed(1)} ${side} @ $${px.toFixed(2)}`);
    syncAllSwingViews(false);
    updateWalletAndPortfolio();
    toast('Swing Order Filled', `${sh.toFixed(1)} ${side} shares @ $${px.toFixed(2)}.`, PALETTE.up);
  }, 150);
});

$('catPills').addEventListener('click', (e) => {
  const p = e.target.closest('.chip');
  if (!p) return;
  app.cat = p.dataset.cat;
  document.querySelectorAll('#catPills .chip').forEach((x) => x.classList.toggle('on', x === p));
  renderExploreMarkets();
});
$('sortSelect').addEventListener('change', (e) => {
  app.sort = e.target.value;
  renderExploreMarkets();
});
$('marketsGrid').addEventListener('click', (e) => {
  const b = e.target.closest('[data-mid]');
  const c = e.target.closest('[data-card-mid]');
  const m = MARKETS.find((x) => x.id === (b ? b.dataset.mid : c ? c.dataset.cardMid : null));
  if (!m) return;
  app.tdMarket = m;
  app.tdSide = b ? b.dataset.side : 'A';
  $('tdCat').textContent = m.cat;
  $('tdExp').textContent = `Ends ${m.exp}`;
  $('tdTitle').textContent = m.title;
  $('tdRules').textContent = m.rules;
  $('tdOptAName').textContent = m.optA;
  $('tdOptBName').textContent = m.optB;
  const min = Math.min(...m.history) - 3;
  const max = Math.max(...m.history) + 3;
  const pts = m.history.map((v, i) => `${((i / (m.history.length - 1)) * 410).toFixed(1)},${(70 - ((v - min) / (max - min || 1)) * 60).toFixed(1)}`).join(' ');
  $('tdChartBox').innerHTML = `<svg width="100%" height="78" viewBox="0 0 410 78"><polygon fill="rgba(255,75,31,0.18)" points="0,78 ${pts} 410,78"/><polyline fill="none" stroke="#0c0c0c" stroke-width="1.8" points="${pts}"/></svg>`;
  updateTradeDrawer();
  openDrawer('tradeDrawer');
});

function updateTradeDrawer() {
  const m = app.tdMarket;
  if (!m) return;
  const isA = app.tdSide === 'A';
  const px = (isA ? m.prob : 100 - m.prob) / 100;
  const amt = Math.max(0, parseFloat($('tdAmount').value) || 0);
  const sh = amt / px;
  const roi = amt > 0 ? ((sh - amt) / amt) * 100 : 0;
  $('tdOptAPx').textContent = `${m.prob}¢`;
  $('tdOptBPx').textContent = `${100 - m.prob}¢`;
  $('tdOptA').className = `live-trade-card ${isA ? 'sel-up' : ''}`;
  $('tdOptB').className = `live-trade-card ${!isA ? 'sel-down' : ''}`;
  $('tdShares').textContent = sh.toFixed(2);
  $('tdPayout').textContent = `${fmtUSD(sh)} (+${roi.toFixed(1)}%)`;
  $('tdConfirmBtn').className = `cta-btn ${isA ? 'up' : 'down'}`;
}
$('tdOptA').addEventListener('click', () => { app.tdSide = 'A'; updateTradeDrawer(); });
$('tdOptB').addEventListener('click', () => { app.tdSide = 'B'; updateTradeDrawer(); });
$('tdAmount').addEventListener('input', updateTradeDrawer);
document.querySelectorAll('.td-chip').forEach((c) => c.addEventListener('click', () => {
  $('tdAmount').value = c.dataset.amt;
  updateTradeDrawer();
}));
$('tdConfirmBtn').addEventListener('click', () => {
  const m = app.tdMarket;
  const amt = parseFloat($('tdAmount').value);
  if (!m || isNaN(amt) || amt <= 0 || amt > app.cash) return toast('Invalid Order', 'Check stake & tUSDC.', PALETTE.down);
  const isA = app.tdSide === 'A';
  const px = (isA ? m.prob : 100 - m.prob) / 100;
  const sh = amt / px;
  app.cash -= amt;
  app.eventPositions.unshift({ id: Date.now(), marketId: m.id, title: m.title, sideLabel: isA ? m.optA : m.optB, isA, shares: sh, avgPrice: px, cost: amt });
  const impact = Math.max(1, Math.round(amt / 120));
  m.prob = clamp(m.prob + (isA ? impact : -impact), 2, 98);
  m.history.push(m.prob);
  if (m.history.length > 14) m.history.shift();
  logTx('BUY', randHex(64), `Event ${sh.toFixed(1)} ${isA ? m.optA : m.optB} (${fmtUSD(amt)})`);
  renderExploreMarkets();
  updateWalletAndPortfolio();
  closeDrawers();
  toast('Event Order Filled', `${sh.toFixed(1)} shares @ ${(px * 100).toFixed(0)}¢.`, PALETTE.up);
});

setInterval(() => {
  const et = new Date().toLocaleTimeString('en-GB', {timeZone:'America/New_York', hourCycle:'h23'});
  const [hour, minute, second] = et.split(':').map(Number);
  const remaining = (16 - hour) * 3600 - minute * 60 - second;
  if (remaining <= 0 && app.equities.etSecondsLeft < 43200 && !app.equities.settledToday) closeEquities();
  if (remaining > 0 && app.equities.settledToday) {
    app.equities.settledToday = false;
    $('stockSettleBanner').classList.add('hidden');
  }
  app.equities.etSecondsLeft = (remaining + 86400) % 86400;
  const h = Math.floor(app.equities.etSecondsLeft / 3600);
  const m = Math.floor((app.equities.etSecondsLeft % 3600) / 60);
  const sc = app.equities.etSecondsLeft % 60;
  $('etCloseCountdown').textContent = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(sc).padStart(2, '0')}`;

  app.equities.cupSecondsLeft = Math.max(0, app.equities.cupSecondsLeft - 1);
  const cd = Math.floor(app.equities.cupSecondsLeft / 86400);
  const ch = Math.floor((app.equities.cupSecondsLeft % 86400) / 3600);
  const cm = Math.floor((app.equities.cupSecondsLeft % 3600) / 60);
  const cs = app.equities.cupSecondsLeft % 60;
  $('cupTimer').textContent = `${String(cd).padStart(2, '0')}d ${String(ch).padStart(2, '0')}:${String(cm).padStart(2, '0')}:${String(cs).padStart(2, '0')}`;

  if (app.swing.phase === 'LIVE' && app.swing.started) {
    app.swing.elapsed = Math.min(900, Math.floor((Date.now() - app.swing.started) / 1000));
    app.swing.safety = Math.max(0, 900 - app.swing.elapsed);
    // Lock orders at expiry but wait for the last closed second before scoring.
    if (!app.swing.safety) {
      $('arenaSafetyEl').textContent = '00:00';
      $('arenaStatusTxt').textContent = 'CONFIRMING FINAL CANDLES';
      $('arenaBuyBtn').disabled = true;
      if (Date.now() - (app.swing.started + 900000) >= 2000) expireRace();
    }
    else if (app.view === 'arena') {
      $('arenaStatusTxt').textContent = `LIVE RACE · ${fmtClock(app.swing.elapsed)}`;
      $('arenaSafetyEl').textContent = fmtClock(app.swing.safety);
    }
  }
}, 1000);

window.addEventListener('resize', () => {
  resizeSwingCanvases();
  resizePayoffCanvas();
});

// ==================== PILLAR 4: BUNDLES (IDEA 1 GAUSSIAN COPULA) ====================
function syncBundlesUI() {
  const bState = app.bundles;
  const cluster = bState.clusters[bState.clusterIdx];
  const activeLegs = cluster.events.filter((ev) => ev.included);
  const stake = Math.max(1, parseFloat($('bundleStakeInput').value) || 100);

  $('bundleClusterGroup').innerHTML = bState.clusters.map((c, idx) => `
    <button class="seg-btn ${idx === bState.clusterIdx ? 'accent-active' : ''}" data-bcluster="${idx}" type="button">${c.title}</button>
  `).join('');

  $('bundleClusterTitle').textContent = cluster.title.toUpperCase();
  $('bundleClusterSub').textContent = cluster.subtitle;
  $('bundleActiveCount').textContent = `${activeLegs.length} / ${cluster.events.length}`;
  $('bundleRhoVal').textContent = `${bState.rho >= 0 ? '+' : ''}${bState.rho.toFixed(2)}`;
  $('bundleRhoSlider').value = bState.rho;

  $('bundleLegsList').innerHTML = cluster.events.map((ev, idx) => `
    <div class="leg-row ${ev.included ? '' : 'off'}">
      <input type="checkbox" data-bleg-toggle="${idx}" ${ev.included ? 'checked' : ''} style="width:16px;height:16px;accent-color:var(--orange);cursor:pointer;" />
      <div>
        <strong style="font-size:13px;">${ev.label}</strong>
        <div class="mono" style="font-size:10px;color:var(--muted);">Marginal probability &Phi;&sup1;(${(ev.prob * 100).toFixed(0)}%)</div>
      </div>
      <input class="range-input" type="range" min="0.05" max="0.95" step="0.01" value="${ev.prob.toFixed(2)}" data-bleg-prob="${idx}" />
      <strong class="mono" style="font-size:13px;min-width:46px;text-align:right;">${(ev.prob * 100).toFixed(0)}%</strong>
    </div>
  `).join('');

  let corrProb = null;
  let naiveProb = 0;
  let errorMsg = null;

  if (activeLegs.length < 2 || activeLegs.length > 5) {
    errorMsg = 'Select 2 to 5 events';
  } else {
    const probs = activeLegs.map((e) => e.prob);
    naiveProb = probs.reduce((acc, p) => acc * p, 1);
    const fLow = Math.max(0, probs.reduce((a, c) => a + c, 0) - (probs.length - 1));
    const fHigh = Math.min(...probs);
    $('bundleFrechetEl').textContent = `[${(fLow * 100).toFixed(1)}%, ${(fHigh * 100).toFixed(1)}%]`;
    try {
      const mat = makeUniformCorrelationMatrix(probs.length, bState.rho);
      corrProb = gaussianCopulaJointProb(probs, mat, 4096);
    } catch (err) {
      errorMsg = err.message || 'Non-PSD correlation matrix';
    }
  }

  const buyBtn = $('buyBundleBtn');
  if (errorMsg || corrProb === null) {
    $('bundleNaiveEl').textContent = '—';
    $('bundleCorrEl').textContent = errorMsg || 'Invalid';
    $('bundleGapEl').textContent = '—';
    $('bundleRoiEl').textContent = '—';
    $('btPrice').textContent = '—';
    $('btNaive').textContent = '—';
    $('btShares').textContent = '0.00 sh';
    $('btPayout').textContent = '$0.00';
    $('bundleTreeBody').innerHTML = `<tr><td colspan="5" style="text-align:center;color:var(--down);padding:14px;">${errorMsg}</td></tr>`;
    buyBtn.disabled = true;
    buyBtn.textContent = errorMsg;
  } else {
    bState.lastPricing = { clusterTitle: cluster.title, legs: activeLegs.map((l) => ({ ...l })), rho: bState.rho, corrProb, naiveProb };
    const gapPp = (corrProb - naiveProb) * 100;
    const roi = 1 / corrProb;
    const shares = stake / corrProb;

    $('bundleNaiveEl').textContent = `${(naiveProb * 100).toFixed(2)}%`;
    $('bundleCorrEl').textContent = `${(corrProb * 100).toFixed(2)}%`;
    $('bundleGapEl').textContent = `${gapPp >= 0 ? '+' : ''}${gapPp.toFixed(2)} pp`;
    $('bundleGapEl').style.color = gapPp >= 0 ? 'var(--up)' : 'var(--down)';
    $('bundleRoiEl').textContent = `${roi.toFixed(2)}x`;

    $('bundleNaiveBar').style.width = `${clamp(naiveProb * 100, 1, 100)}%`;
    $('bundleCorrBar').style.width = `${clamp(corrProb * 100, 1, 100)}%`;
    $('bundleNaiveBarTxt').textContent = `${(naiveProb * 100).toFixed(2)}%`;
    $('bundleCorrBarTxt').textContent = `${(corrProb * 100).toFixed(2)}%`;

    $('btPrice').textContent = `$${corrProb.toFixed(4)}`;
    $('btNaive').textContent = `$${naiveProb.toFixed(4)}`;
    $('btShares').textContent = `${shares.toFixed(2)} sh`;
    $('btPayout').textContent = fmtUSD(shares);

    buyBtn.disabled = false;
    buyBtn.textContent = `BUY JOINT BUNDLE @ ${(corrProb * 100).toFixed(2)}¢`;

    const tree = buildPayoffTree(activeLegs, shares, corrProb);
    $('bundleTreeCount').textContent = `${tree.length} outcomes (2^${activeLegs.length})`;
    $('bundleTreeBody').innerHTML = tree.slice(0, 16).map((row, i) => `
      <tr style="${row.allYes ? 'background:var(--up-soft);' : ''}">
        <td style="color:var(--muted);">#${i + 1}</td>
        <td>${row.outcomes.map((y, idx) => `<span style="color:${y ? 'var(--up)' : 'var(--muted)'};font-weight:${y ? '700' : '400'};">${activeLegs[idx].label.split(' ').slice(0, 2).join(' ')}:${y ? 'Y' : 'N'}</span>`).join(' · ')}</td>
        <td style="font-weight:700;color:${row.allYes ? 'var(--up)' : 'var(--muted)'};">${row.allYes ? 'ALL YES' : 'MISS'}</td>
        <td>${fmtUSD(row.payout)}</td>
        <td style="text-align:right;font-weight:700;color:${row.netProfit >= 0 ? 'var(--up)' : 'var(--down)'};">${row.netProfit >= 0 ? '+' : ''}${fmtUSD(row.netProfit)}</td>
      </tr>`).join('');
  }

  $('bundlePosCount').textContent = `${bState.positions.length} open`;
  $('bundlePositionsList').innerHTML = bState.positions.length === 0
    ? `<div class="mono" style="font-size:11px;color:var(--muted);text-align:center;padding:12px;">No open bundles yet. Adjust correlation &rho; and buy above.</div>`
    : bState.positions.map((p) => `
      <div class="pos-card mono">
        <div style="display:flex;justify-content:space-between;align-items:center;">
          <strong style="font-size:11px;color:var(--orange);">${p.clusterTitle} (&rho;=${p.rho.toFixed(2)})</strong>
          <strong style="font-size:11px;color:var(--up);">Pay ${fmtUSD(p.shares)}</strong>
        </div>
        <div style="font-size:10px;color:var(--muted);">${p.legs.length} legs &middot; ${p.shares.toFixed(1)} sh @ ${(p.entryProb * 100).toFixed(2)}&cent;</div>
        <div style="display:flex;gap:6px;margin-top:4px;flex-wrap:wrap;">
          <button class="btn-cashout" data-bundle-win="${p.id}" type="button">Settle All YES</button>
          <button class="btn-cashout" data-bundle-miss="${p.id}" type="button">Miss ($0)</button>
          <button class="btn-cashout" data-bundle-cashout="${p.id}" type="button">Exit MTM</button>
        </div>
      </div>`).join('');
}

$('bundleClusterGroup').addEventListener('click', (e) => {
  const b = e.target.closest('[data-bcluster]');
  if (!b) return;
  app.bundles.clusterIdx = parseInt(b.dataset.bcluster, 10);
  app.bundles.rho = app.bundles.clusters[app.bundles.clusterIdx].defaultRho;
  syncBundlesUI();
});
$('bundleRhoSlider').addEventListener('input', (e) => {
  app.bundles.rho = parseFloat(e.target.value);
  syncBundlesUI();
});
$('bundleLegsList').addEventListener('change', (e) => {
  const cb = e.target.closest('[data-bleg-toggle]');
  if (!cb) return;
  const idx = parseInt(cb.dataset.blegToggle, 10);
  app.bundles.clusters[app.bundles.clusterIdx].events[idx].included = cb.checked;
  syncBundlesUI();
});
$('bundleLegsList').addEventListener('input', (e) => {
  const sl = e.target.closest('[data-bleg-prob]');
  if (!sl) return;
  const idx = parseInt(sl.dataset.blegProb, 10);
  app.bundles.clusters[app.bundles.clusterIdx].events[idx].prob = parseFloat(sl.value);
  syncBundlesUI();
});
$('bundleStakeInput').addEventListener('input', syncBundlesUI);
document.querySelectorAll('.bundle-chip').forEach((c) => c.addEventListener('click', () => {
  $('bundleStakeInput').value = c.dataset.amt;
  syncBundlesUI();
}));
$('buyBundleBtn').addEventListener('click', () => {
  const pr = app.bundles.lastPricing;
  const stake = parseFloat($('bundleStakeInput').value);
  if (!pr || isNaN(stake) || stake <= 0 || stake > app.cash) {
    return toast('Invalid Bundle Order', 'Check stake amount and tUSDC balance.', PALETTE.down);
  }
  const shares = stake / pr.corrProb;
  app.cash -= stake;
  app.bundles.positions.unshift({
    id: Date.now(),
    clusterTitle: pr.clusterTitle,
    legs: pr.legs,
    rho: pr.rho,
    entryProb: pr.corrProb,
    naiveProb: pr.naiveProb,
    shares,
    cost: stake,
  });
  logTx('BUNDLE', randHex(64), `${pr.clusterTitle} · ${shares.toFixed(1)} sh @ ${(pr.corrProb * 100).toFixed(2)}¢ (ρ=${pr.rho.toFixed(2)})`);
  app.history.unshift({ time: fmtUTC(Date.now()), detail: `Bundle ${pr.clusterTitle}`, amount: `-${fmtUSD(stake)}`, tone: PALETTE.orange });
  fetch('/api/swing/bundle', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ rho: pr.rho, stake }),
  }).catch(() => {});
  syncBundlesUI();
  updateWalletAndPortfolio();
  toast('Bundle Purchased', `${shares.toFixed(1)} joint shares @ ${(pr.corrProb * 100).toFixed(2)}¢.`, PALETTE.orange);
});

// ==================== PILLAR 5: NETTED (C01 O(N) PARTITION MARGINING) ====================
function getStressedPrices(preset, stressCents) {
  const n = preset.outcomes.length;
  const delta = Math.round(stressCents * 10_000);
  const out = preset.outcomes.map((o, idx) => {
    const shift = idx === 0 ? delta : Math.round(-delta / (n - 1));
    return clamp(o.yesPrice + shift, 10_000, 990_000);
  });
  let diff = SCALE - out.reduce((a, b) => a + b, 0);
  for (let pass = 0; pass < n && diff !== 0; pass++) {
    for (let i = n - 1; i >= 0 && diff !== 0; i--) {
      if (diff > 0 && out[i] < 990_000) {
        const add = Math.min(diff, 990_000 - out[i]);
        out[i] += add;
        diff -= add;
      } else if (diff < 0 && out[i] > 10_000) {
        const sub = Math.min(-diff, out[i] - 10_000);
        out[i] -= sub;
        diff += sub;
      }
    }
  }
  return out;
}

function syncNettedUI() {
  const nState = app.netted;
  const preset = MARKET_PRESETS[nState.presetIdx];
  const basePrices = preset.outcomes.map((o) => o.yesPrice);
  const stressedPrices = getStressedPrices(preset, nState.stressCents);

  const entrySummary = evaluatePartitionMargin(basePrices, nState.positions);
  const stressedSummary = evaluatePartitionMargin(stressedPrices, nState.positions, entrySummary.totalCost);
  const health = computeHealth(entrySummary.maxLoss, stressedSummary, preset.maintenanceBps);
  const yield6m = computeYieldMicro(entrySummary.freedCapital, preset.yieldAprBps, 6);
  const yield12m = computeYieldMicro(entrySummary.freedCapital, preset.yieldAprBps, 12);

  $('nettedPresetGroup').innerHTML = MARKET_PRESETS.map((m, idx) => `
    <button class="seg-btn ${idx === nState.presetIdx ? 'accent-active' : ''}" data-npreset="${idx}" type="button">${m.id.toUpperCase()}</button>
  `).join('');

  $('netMarketTitle').textContent = preset.title.toUpperCase();
  $('netMarketSub').textContent = preset.subtitle;
  $('netStressVal').textContent = `${nState.stressCents >= 0 ? '+' : ''}${nState.stressCents}¢`;
  $('netStressSlider').value = nState.stressCents;

  $('netPolyEl').textContent = formatMicroUsd(entrySummary.polymarketCapital);
  $('netMaxLossEl').textContent = formatMicroUsd(entrySummary.maxLoss);
  $('netFreedEl').textContent = formatMicroUsd(entrySummary.freedCapital);
  const effStr = entrySummary.efficiencyRatio === Infinity ? '∞' : `${entrySummary.efficiencyRatio.toFixed(1)}x`;
  $('netEffEl').textContent = `${effStr} / ${formatMicroUsd(yield6m)}`;

  $('ntCost').textContent = formatMicroUsd(entrySummary.totalCost);
  $('ntMinPay').textContent = formatMicroUsd(entrySummary.minPayoff);
  $('ntMargin').textContent = formatMicroUsd(entrySummary.maxLoss);
  $('ntMaint').textContent = formatMicroUsd(health.maintenanceReq);
  $('ntEffEq').textContent = formatMicroUsd(health.effectiveEquity);
  $('ntEffEq').style.color = health.isLiquidatable ? 'var(--down)' : 'var(--up)';
  $('ntYield').textContent = formatMicroUsd(yield12m);

  const badge = $('netHealthBadge');
  badge.textContent = health.isLiquidatable ? 'LIQUIDATABLE (<80%)' : 'SOLVENT (COVERED)';
  badge.style.color = health.isLiquidatable ? 'var(--down)' : 'var(--up)';

  $('netMinOutcomeLabel').textContent = `WORST CASE: ${preset.outcomes[entrySummary.minOutcomeIndex].label.toUpperCase()} (${formatMicroUsd(entrySummary.minPayoff)})`;

  $('netLegsList').innerHTML = preset.outcomes.map((o, idx) => {
    const pos = nState.positions[idx];
    const isWorst = idx === entrySummary.minOutcomeIndex && entrySummary.totalCost > 0;
    const pay = entrySummary.payoffs[idx];
    return `
      <div class="part-row ${isWorst ? 'worst' : ''}">
        <div>
          <strong style="font-size:13px;">${o.label}</strong>
          <div class="mono" style="font-size:10px;color:var(--muted);">YES ${(stressedPrices[idx] / 10_000).toFixed(0)}&cent; &middot; NO ${(100 - stressedPrices[idx] / 10_000).toFixed(0)}&cent;</div>
        </div>
        <div>
          <span class="wallet-label" style="margin-bottom:2px;">YES SH</span>
          <input class="num-mini" type="number" min="0" step="10" value="${pos.yesShares}" data-nleg-yes="${idx}" />
        </div>
        <div>
          <span class="wallet-label" style="margin-bottom:2px;">NO SH</span>
          <input class="num-mini" type="number" min="0" step="10" value="${pos.noShares}" data-nleg-no="${idx}" />
        </div>
        <div class="mono" style="text-align:right;">
          <span class="wallet-label" style="margin-bottom:2px;">IF WINS</span>
          <strong style="color:${isWorst ? 'var(--down)' : 'var(--up)'};">${formatMicroUsd(pay)}</strong>
        </div>
      </div>`;
  }).join('');

  const maxPay = Math.max(1, entrySummary.maxPayoff);
  $('netPayoffBars').innerHTML = preset.outcomes.map((o, idx) => {
    const pay = entrySummary.payoffs[idx];
    const isWorst = idx === entrySummary.minOutcomeIndex;
    const pct = clamp((pay / maxPay) * 100, 0, 100);
    return `
      <div class="payoff-bar-row">
        <span>${o.label}</span>
        <div class="payoff-track"><div class="payoff-fill ${isWorst ? 'worst' : ''}" style="width:${pct}%;"></div></div>
        <strong style="text-align:right;color:${isWorst ? 'var(--down)' : 'var(--up)'};">${formatMicroUsd(pay)}</strong>
      </div>`;
  }).join('');

  const lockBtn = $('lockNettedBtn');
  lockBtn.disabled = entrySummary.totalCost <= 0 || entrySummary.maxLoss / SCALE > app.cash;
  lockBtn.textContent = entrySummary.totalCost <= 0
    ? 'ADD YES OR NO LEGS ABOVE'
    : `LOCK NETTED VAULT (${formatMicroUsd(entrySummary.maxLoss)} MARGIN · SAVES ${formatMicroUsd(entrySummary.freedCapital)})`;

  $('netVaultCount').textContent = `${nState.vaults.length} active`;
  $('netVaultsList').innerHTML = nState.vaults.length === 0
    ? `<div class="mono" style="font-size:11px;color:var(--muted);text-align:center;padding:12px;">Lock a mutually-exclusive partition above to verify O(N) capital savings.</div>`
    : nState.vaults.map((v) => `
      <div class="pos-card mono">
        <div style="display:flex;justify-content:space-between;align-items:center;">
          <strong style="font-size:11px;color:var(--up);">${v.title.slice(0, 34)}</strong>
          <strong style="font-size:11px;color:var(--orange);">Locked ${formatMicroUsd(v.lockedMarginMicro)}</strong>
        </div>
        <div style="font-size:10px;color:var(--muted);">Unnetted ${formatMicroUsd(v.polyCapMicro)} &middot; Saved ${formatMicroUsd(v.freedMicro)} &middot; Floor ${formatMicroUsd(v.minPayoffMicro)}</div>
        <div style="display:flex;gap:6px;margin-top:4px;flex-wrap:wrap;">
          <button class="btn-cashout" data-netted-best="${v.id}" type="button">Settle Winner</button>
          <button class="btn-cashout" data-netted-worst="${v.id}" type="button">Settle Worst-Case</button>
          <button class="btn-cashout" data-netted-release="${v.id}" type="button">Release</button>
        </div>
      </div>`).join('');
}

$('nettedPresetGroup').addEventListener('click', (e) => {
  const b = e.target.closest('[data-npreset]');
  if (!b) return;
  app.netted.presetIdx = parseInt(b.dataset.npreset, 10);
  app.netted.stressCents = 0;
  app.netted.positions = MARKET_PRESETS[app.netted.presetIdx].outcomes.map(() => ({ yesShares: 0, noShares: 0 }));
  syncNettedUI();
});
$('nettedClearBtn').addEventListener('click', () => {
  app.netted.positions = MARKET_PRESETS[app.netted.presetIdx].outcomes.map(() => ({ yesShares: 0, noShares: 0 }));
  syncNettedUI();
});
$('netStressSlider').addEventListener('input', (e) => {
  app.netted.stressCents = parseInt(e.target.value, 10);
  syncNettedUI();
});
$('netLegsList').addEventListener('input', (e) => {
  const y = e.target.closest('[data-nleg-yes]');
  if (y) {
    app.netted.positions[parseInt(y.dataset.nlegYes, 10)].yesShares = Math.max(0, parseFloat(y.value) || 0);
    return syncNettedUI();
  }
  const n = e.target.closest('[data-nleg-no]');
  if (n) {
    app.netted.positions[parseInt(n.dataset.nlegNo, 10)].noShares = Math.max(0, parseFloat(n.value) || 0);
    return syncNettedUI();
  }
});
$('lockNettedBtn').addEventListener('click', () => {
  const preset = MARKET_PRESETS[app.netted.presetIdx];
  const basePrices = preset.outcomes.map((o) => o.yesPrice);
  const summary = evaluatePartitionMargin(basePrices, app.netted.positions);
  const lockUsd = summary.maxLoss / SCALE;
  if (summary.totalCost <= 0 || lockUsd > app.cash) return;
  app.cash -= lockUsd;
  app.netted.vaults.unshift({
    id: Date.now(),
    title: preset.title,
    lockedMarginMicro: summary.maxLoss,
    polyCapMicro: summary.polymarketCapital,
    freedMicro: summary.freedCapital,
    minPayoffMicro: summary.minPayoff,
    maxPayoffMicro: summary.maxPayoff,
  });
  logTx('NETTED', randHex(64), `${preset.id.toUpperCase()} · Locked ${formatMicroUsd(summary.maxLoss)} (Freed ${formatMicroUsd(summary.freedCapital)})`);
  app.history.unshift({ time: fmtUTC(Date.now()), detail: `Netted Vault (${preset.id})`, amount: `-${fmtUSD(lockUsd)}`, tone: PALETTE.up });
  syncNettedUI();
  updateWalletAndPortfolio();
  toast('Netted Vault Locked', `Locked ${formatMicroUsd(summary.maxLoss)} instead of ${formatMicroUsd(summary.polymarketCapital)}.`, PALETTE.up);
});

renderExploreMarkets();
updateWalletAndPortfolio();
resizePayoffCanvas();
syncEquitiesUI();
renderCupLeaderboard();
syncBundlesUI();
syncNettedUI();
loadPersistedState();
refreshEquitiesOracle();
refreshSolanaStatus();
refreshContractsInventory();
setInterval(() => refreshEquitiesOracle(), 5000);
syncBtcStepUI();
connectWS();
function route() {
  const v = location.hash.slice(1);
  switchView(['arena','equities','explore','crypto','bundles','netted'].includes(v) ? v : 'explore');
}
route();
window.addEventListener('hashchange', route);

// ==================== PILLAR 6: CONTRACTS & WALLET DEPLOY DASHBOARD ====================
function appendDeployLog(line) {
  const box = $('ctDeployLog');
  if (!box) return;
  const ts = new Date().toISOString().substring(11, 19);
  box.textContent += `\n[${ts}] ${line}`;
  box.scrollTop = box.scrollHeight;
}

function getSelectedContract() {
  const list = app.contracts.inventory?.contracts || [];
  return list.find((c) => c.key === app.contracts.selectedKey) || list[0] || null;
}

async function refreshContractsInventory() {
  try {
    const q = new URLSearchParams({ cluster: app.cluster });
    if (app.walletAddr) q.set('wallet', app.walletAddr);
    const res = await fetch(`/api/contracts?${q}`);
    const data = await res.json();
    if (!data?.ok) return;
    app.contracts.inventory = data;
    if (typeof data.status?.walletBalanceSol === 'number') {
      app.walletSolBalance = data.status.walletBalanceSol;
    }
    const specKeyMap = { swing_race: 'race', equities_spread: 'spread', bundles: 'bundles', netted: 'netted' };
    for (const c of data.contracts || []) {
      const alias = specKeyMap[c.key];
      if (alias && c.source) SOL_SPECS[alias] = c.source;
    }
    const activeAbi = document.querySelector('#abiSwitch .seg-btn.active')?.dataset?.abi;
    if (activeAbi && $('solCodeEl') && SOL_SPECS[activeAbi]) {
      $('solCodeEl').textContent = SOL_SPECS[activeAbi];
    }
    syncContractsDashboard();
  } catch (_) {}
}

function syncContractsDashboard() {
  if (!$('contractsView')) return;
  const inv = app.contracts.inventory;
  const clusterName = app.cluster === 'testnet' ? 'Solana Testnet' : 'Solana Devnet';
  const shortCluster = app.cluster === 'testnet' ? 'Testnet' : 'Devnet';

  document.querySelectorAll('#ctClusterGroup .seg-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.ctCluster === app.cluster);
  });
  if ($('networkSelect')) $('networkSelect').value = app.cluster;

  const walletTxt = app.walletAddr
    ? `${app.walletAddr.slice(0, 6)}...${app.walletAddr.slice(-4)}`
    : 'Not Connected';
  const solTxt = app.walletAddr && typeof app.walletSolBalance === 'number'
    ? `${app.walletSolBalance.toFixed(4)} SOL`
    : '—';

  if ($('ctWalletBtn')) $('ctWalletBtn').textContent = app.walletAddr ? `Wallet: ${walletTxt}` : 'Connect Phantom / Brave';
  if ($('ctWalletBal')) $('ctWalletBal').textContent = solTxt;
  if ($('ctDeployWallet')) $('ctDeployWallet').textContent = walletTxt;
  if ($('ctDeployBal')) {
    $('ctDeployBal').textContent = solTxt;
    $('ctDeployBal').style.color = app.walletSolBalance > 0 ? 'var(--up)' : 'var(--orange)';
  }
  if ($('ctDeployCluster')) $('ctDeployCluster').textContent = clusterName;
  if ($('ctAttestClusterLabel')) $('ctAttestClusterLabel').textContent = shortCluster;
  if ($('ctClusterLabel')) $('ctClusterLabel').textContent = shortCluster;

  if (!inv) return;
  const contracts = inv.contracts || [];
  const execCount = contracts.filter((c) => c.deployments?.[app.cluster]?.executable).length;
  const soBuiltCount = contracts.filter((c) => c.soBuilt).length;
  if ($('ctProgramCount')) $('ctProgramCount').textContent = `${contracts.length} / ${contracts.length}`;
  if ($('ctExecutableCount')) {
    $('ctExecutableCount').textContent = `${execCount} / ${contracts.length}`;
    $('ctExecutableCount').style.color = execCount > 0 ? 'var(--up)' : 'var(--orange)';
  }
  if ($('ctSoBuiltCount')) $('ctSoBuiltCount').textContent = `${soBuiltCount} / ${contracts.length}`;
  if ($('ctToolchainStatus') && inv.toolchain) {
    const tc = inv.toolchain;
    $('ctToolchainStatus').textContent =
      `cargo ${tc.cargo?.installed ? 'OK' : 'MISSING'} · solana ${tc.solana?.installed ? 'OK' : 'MISSING'} · anchor ${tc.anchor?.installed ? 'OK' : 'MISSING'}`;
  }

  if ($('ctCardsGrid')) {
    $('ctCardsGrid').innerHTML = contracts.map((c) => {
      const dep = c.deployments?.[app.cluster] || {};
      const isSelected = c.key === app.contracts.selectedKey;
      const badgeCls = dep.executable ? 'ct-badge live' : (c.soBuilt ? 'ct-badge warn' : 'ct-badge');
      const badgeTxt = dep.executable
        ? `EXECUTABLE (${shortCluster.toUpperCase()})`
        : (c.soBuilt ? '.SO BUILT · READY' : 'SOURCE READY (.RS)');
      return `
        <button class="contract-card ${isSelected ? 'active' : ''}" data-select-contract="${c.key}" type="button">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
            <span class="mono" style="font-size:10px;color:var(--muted);">${c.pillar}</span>
            <span class="${badgeCls}">${badgeTxt}</span>
          </div>
          <strong style="font-size:15px;letter-spacing:-0.01em;">${c.name}</strong>
          <div class="mono" style="font-size:10px;color:var(--muted);">${dep.programId.slice(0, 12)}… · ${c.instructions.length} ix · ${c.lineCount} lines</div>
        </button>`;
    }).join('');
  }

  const sel = getSelectedContract();
  if (sel) {
    const dep = sel.deployments?.[app.cluster] || {};
    const explorerSuffix = app.cluster === 'testnet' ? '?cluster=testnet' : '?cluster=devnet';
    if ($('ctSelTitle')) $('ctSelTitle').textContent = sel.name.toUpperCase();
    if ($('ctSelPath')) $('ctSelPath').textContent = sel.sourceRel;
    if ($('ctSelSha')) $('ctSelSha').textContent = sel.sourceSha256.slice(0, 24) + '…';
    if ($('ctSelLines')) $('ctSelLines').textContent = `${sel.lineCount} lines`;
    if ($('ctSourceView')) $('ctSourceView').textContent = sel.source;
    if ($('ctIxCount')) $('ctIxCount').textContent = `${sel.instructions.length} instructions`;
    if ($('ctIxBody')) {
      $('ctIxBody').innerHTML = sel.instructions.map((ix) => `
        <tr>
          <td style="font-weight:700;">${ix.name}</td>
          <td style="color:var(--orange);">0x${ix.discriminatorHex}</td>
          <td style="text-align:right;color:var(--muted);">global:${ix.name}</td>
        </tr>`).join('');
    }
    if ($('ctSummaryName')) $('ctSummaryName').textContent = sel.name;
    if ($('ctDeployBadge')) {
      $('ctDeployBadge').textContent = dep.executable ? `EXECUTABLE ON ${shortCluster.toUpperCase()}` : (sel.soBuilt ? '.SO READY TO DEPLOY' : 'ANCHOR SOURCE READY');
      $('ctDeployBadge').style.color = dep.executable ? 'var(--up)' : 'var(--orange)';
    }
    if ($('ctActiveProgId')) $('ctActiveProgId').textContent = `${dep.programId.slice(0, 14)}…${dep.programId.slice(-6)}`;
    if ($('ctOnChainExec')) {
      $('ctOnChainExec').textContent = dep.executable
        ? `Executable on ${shortCluster}`
        : (dep.deployMode === 'memo_attestation'
          ? `Memo Attested (${dep.deployTx?.slice(0, 8)}…) · BPF undeployed`
          : 'Undeployed stub ID');
      $('ctOnChainExec').style.color = dep.executable ? 'var(--up)' : 'var(--orange)';
    }
    if ($('ctRegProgramInput') && document.activeElement !== $('ctRegProgramInput')) {
      $('ctRegProgramInput').value = dep.programId || '';
    }
    if ($('ctExplorerLink')) {
      $('ctExplorerLink').href = dep.deployTx && dep.deployTx.length > 30
        ? `https://explorer.solana.com/tx/${dep.deployTx}${explorerSuffix}`
        : `https://explorer.solana.com/address/${dep.programId}${explorerSuffix}`;
    }
    if ($('ctUseServerSoBtn')) {
      $('ctUseServerSoBtn').disabled = !sel.soBuilt;
      $('ctUseServerSoBtn').textContent = sel.soBuilt ? `Load ${(sel.soBytes / 1024).toFixed(0)} KB .so` : 'No local .so';
    }
    if ($('ctCliCmdEl')) {
      $('ctCliCmdEl').textContent =
`# 1. Build all 4 Anchor contracts & sync real program IDs
anchor build
anchor keys sync
anchor build

# 2. Deploy to ${clusterName} (needs test SOL at https://faucet.solana.com)
solana config set --url ${app.cluster}
anchor deploy --provider.cluster ${app.cluster}

# Or deploy a single program directly:
solana program deploy ${sel.soRel} --url ${app.cluster}`;
    }
  }

  const evms = inv.evmContracts || [];
  if ($('ctEvmSwitch')) {
    $('ctEvmSwitch').innerHTML = evms.map((ev, i) => `
      <button class="seg-btn ${i === app.contracts.selectedEvmIdx ? 'active' : ''}" data-evm-idx="${i}" type="button">${ev.file}</button>`).join('');
  }
  const activeEvm = evms[app.contracts.selectedEvmIdx] || evms[0];
  if (activeEvm) {
    if ($('ctEvmMeta')) $('ctEvmMeta').textContent = `${activeEvm.path} · ${activeEvm.lineCount} lines · sha256 ${activeEvm.sha256.slice(0, 14)}…`;
    if ($('ctEvmSourceView')) $('ctEvmSourceView').textContent = activeEvm.source;
  }
}

async function deployCompiledSoWithWallet() {
  const sel = getSelectedContract();
  if (!sel) return;
  const provider = window.phantom?.solana || window.solana;
  if (!provider?.signAndSendTransaction || !app.walletAddr) {
    return toast('Connect Wallet', 'Connect Phantom or Brave wallet first to deploy on-chain.', PALETTE.orange);
  }
  const web3 = window.solanaWeb3;
  if (!web3?.LoaderV3Program || !web3?.SystemProgram || !web3?.Keypair) {
    return toast('Web3 Missing', 'Browser Solana Web3 LoaderV3 library unavailable.', PALETTE.down);
  }

  let elf = app.contracts.loadedSoBytes;
  if (!elf && sel.soBuilt) {
    appendDeployLog(`Fetching ${sel.soRel} from local server...`);
    const resp = await fetch(`/api/contracts/so?key=${sel.key}`);
    if (resp.ok) {
      elf = new Uint8Array(await resp.arrayBuffer());
      app.contracts.loadedSoBytes = elf;
      app.contracts.loadedSoName = `${sel.key}.so`;
    }
  }
  if (!elf || elf.length < 64) {
    appendDeployLog(`No compiled .so binary loaded for ${sel.key}. Build with 'anchor build' or select a .so file.`);
    return toast('Compiled .so Required', 'Run "anchor build" or pick a compiled .so binary first.', PALETTE.orange);
  }
  if (!(elf[0] === 0x7f && elf[1] === 0x45 && elf[2] === 0x4c && elf[3] === 0x46)) {
    appendDeployLog(`Invalid binary header: expected ELF executable (.so), got [${elf.slice(0, 4).join(', ')}].`);
    return toast('Invalid .so ELF', 'Selected file is not a compiled Solana BPF ELF (.so) binary.', PALETTE.down);
  }

  const rpcUrl = app.cluster === 'testnet' ? 'https://api.testnet.solana.com' : 'https://api.devnet.solana.com';
  const conn = new web3.Connection(rpcUrl, 'confirmed');
  const payerPk = new web3.PublicKey(app.walletAddr);
  app.contracts.deploying = true;

  try {
    appendDeployLog(`Checking wallet balance & rent exemption on ${app.cluster}...`);
    const bufferSpace = 37 + elf.length;
    const programSpace = 36;
    const [balRaw, bufRentRaw, progRentRaw, dataRentRaw] = await Promise.all([
      conn.getBalance(payerPk),
      conn.getMinimumBalanceForRentExemption(bufferSpace),
      conn.getMinimumBalanceForRentExemption(programSpace),
      conn.getMinimumBalanceForRentExemption(45 + elf.length),
    ]);
    const balLamports = Number(balRaw);
    const bufferRent = Number(bufRentRaw);
    const progRent = Number(progRentRaw);
    const programDataRent = Number(dataRentRaw);
    const neededLamports = bufferRent + progRent + programDataRent + 2_000_000;
    const neededSol = neededLamports / 1e9;
    const balSol = balLamports / 1e9;
    if (balLamports < neededLamports) {
      appendDeployLog(`Insufficient SOL on ${app.cluster}: have ${balSol.toFixed(4)} SOL, need ~${neededSol.toFixed(4)} SOL for program rent.`);
      return toast('Insufficient Test SOL', `Need ~${neededSol.toFixed(3)} SOL on ${app.cluster} (have ${balSol.toFixed(4)} SOL). Fund at faucet.solana.com.`, PALETTE.orange);
    }

    const [bufferKp, programKp] = await Promise.all([
      web3.Keypair.generate(),
      web3.Keypair.generate(),
    ]);
    const [programDataPk] = web3.PublicKey.findProgramAddressSync([programKp.publicKey.toBytes()], web3.LoaderV3Program.programId);

    appendDeployLog(`Program ID: ${programKp.publicKey.toBase58()} · Buffer: ${bufferKp.publicKey.toBase58()}`);
    let bh = await conn.getLatestBlockhash('confirmed');
    const initTx = new web3.Transaction({ feePayer: payerPk, recentBlockhash: bh.blockhash });
    initTx.add(
      web3.SystemProgram.createAccount({
        fromPubkey: payerPk,
        newAccountPubkey: bufferKp.publicKey,
        lamports: bufferRent,
        space: bufferSpace,
        programId: web3.LoaderV3Program.programId,
      }),
      web3.LoaderV3Program.initializeBuffer({
        sourceAccount: bufferKp.publicKey,
        bufferAuthority: payerPk,
      })
    );
    initTx.partialSign(bufferKp);
    const initSent = await provider.signAndSendTransaction(initTx);
    appendDeployLog(`InitializeBuffer tx sent: ${initSent.signature}`);
    await conn.confirmTransaction(initSent.signature, 'confirmed');

    const chunkSize = 850;
    const totalChunks = Math.ceil(elf.length / chunkSize);
    for (let i = 0; i < totalChunks; i++) {
      const offset = i * chunkSize;
      const chunk = elf.slice(offset, Math.min(elf.length, offset + chunkSize));
      bh = await conn.getLatestBlockhash('confirmed');
      const writeTx = new web3.Transaction({ feePayer: payerPk, recentBlockhash: bh.blockhash });
      writeTx.add(web3.LoaderV3Program.write({
        bufferAccount: bufferKp.publicKey,
        bufferAuthority: payerPk,
        offset,
        bytes: chunk,
      }));
      const wSent = await provider.signAndSendTransaction(writeTx);
      if (i === 0 || (i + 1) % 25 === 0 || i === totalChunks - 1) {
        appendDeployLog(`Uploaded chunk ${i + 1}/${totalChunks} (${Math.round(((i + 1) / totalChunks) * 100)}%)`);
      }
      await conn.confirmTransaction(wSent.signature, 'confirmed');
    }

    bh = await conn.getLatestBlockhash('confirmed');
    const deployTx = new web3.Transaction({ feePayer: payerPk, recentBlockhash: bh.blockhash });
    deployTx.add(
      web3.SystemProgram.createAccount({
        fromPubkey: payerPk,
        newAccountPubkey: programKp.publicKey,
        lamports: progRent,
        space: programSpace,
        programId: web3.LoaderV3Program.programId,
      }),
      web3.LoaderV3Program.deployWithMaxDataLen({
        payerAccount: payerPk,
        programDataAccount: programDataPk,
        programAccount: programKp.publicKey,
        bufferAccount: bufferKp.publicKey,
        authority: payerPk,
        maxDataLen: elf.length,
      })
    );
    deployTx.partialSign(programKp);
    const finalSent = await provider.signAndSendTransaction(deployTx);
    appendDeployLog(`DeployWithMaxDataLen tx confirmed: ${finalSent.signature}`);
    await conn.confirmTransaction(finalSent.signature, 'confirmed');

    const reg = await fetch('/api/contracts/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contractKey: sel.key,
        cluster: app.cluster,
        programId: programKp.publicKey.toBase58(),
        deployTx: finalSent.signature,
        sourceSha256: sel.sourceSha256,
        deployMode: 'wallet_bpf',
        deployer: app.walletAddr,
      }),
    }).then((r) => r.json());
    if (reg?.inventory) app.contracts.inventory = reg.inventory;
    syncContractsDashboard();
    refreshSolanaStatus();
    toast('Contract Deployed On-Chain', `${sel.name} @ ${programKp.publicKey.toBase58().slice(0, 8)}…`, PALETTE.up);
  } catch (err) {
    appendDeployLog(`Deploy error: ${err?.message || 'Wallet rejected or RPC failure'}`);
    toast('Deploy Failed', err?.message || 'Transaction declined or failed.', PALETTE.down);
  } finally {
    app.contracts.deploying = false;
  }
}

async function attestContractWithWallet() {
  const sel = getSelectedContract();
  if (!sel) return;
  const provider = window.phantom?.solana || window.solana;
  if (!provider?.signAndSendTransaction || !app.walletAddr) {
    return toast('Connect Wallet', 'Connect Phantom or Brave wallet first to sign on-chain.', PALETTE.orange);
  }
  if (!window.solanaWeb3?.Transaction) {
    return toast('Web3 Missing', 'Solana Web3 transaction codec not loaded.', PALETTE.down);
  }
  try {
    appendDeployLog(`Preparing SPL Memo v2 attestation for ${sel.key} (sha256 ${sel.sourceSha256.slice(0, 12)}…) on ${app.cluster}...`);
    const prep = await fetch('/api/solana/tx/prepare', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        cluster: app.cluster,
        feePayerStr: app.walletAddr,
        action: 'ATTEST_CONTRACT',
        payload: {
          contract: sel.key,
          sha256: sel.sourceSha256.slice(0, 24),
        },
      }),
    }).then((r) => r.json());
    if (!prep?.ok || !prep.txBase64) throw new Error('Failed to build attestation transaction');
    if (prep.feePayerSol < 0.00001) {
      appendDeployLog(`0 SOL on ${prep.clusterName}. Request SOL from faucet.solana.com before signing.`);
      return toast(`0 SOL on ${prep.clusterName}`, `Fund ${app.walletAddr.slice(0, 6)}… at faucet.solana.com to send attestation tx.`, PALETTE.orange);
    }
    const raw = Uint8Array.from(atob(prep.txBase64), (c) => c.charCodeAt(0));
    const tx = window.solanaWeb3.Transaction.from(raw);
    const sent = await provider.signAndSendTransaction(tx);
    if (sent?.signature) {
      appendDeployLog(`Attestation confirmed on ${prep.clusterName}: ${sent.signature}`);
      const depId = sel.deployments?.[app.cluster]?.programId || sel.stubId;
      const reg = await fetch('/api/contracts/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contractKey: sel.key,
          cluster: app.cluster,
          programId: depId,
          deployTx: sent.signature,
          sourceSha256: sel.sourceSha256,
          deployMode: 'memo_attestation',
          deployer: app.walletAddr,
        }),
      }).then((r) => r.json());
      if (reg?.inventory) app.contracts.inventory = reg.inventory;
      syncContractsDashboard();
      toast('Source Hash Attested', `${sent.signature.slice(0, 10)}… on ${prep.clusterName}`, PALETTE.up);
    }
  } catch (err) {
    appendDeployLog(`Attestation error: ${err?.message || 'Declined'}`);
    toast('Wallet Tx Declined', err?.message || 'Transaction declined.', PALETTE.down);
  }
}

$('ctClusterGroup')?.addEventListener('click', (e) => {
  const b = e.target.closest('[data-ct-cluster]');
  if (!b) return;
  app.cluster = b.dataset.ctCluster;
  refreshSolanaStatus();
  refreshContractsInventory();
  persistDbState();
  toast('Cluster Switched', app.cluster === 'testnet' ? 'Solana Testnet' : 'Solana Devnet', PALETTE.orange);
});
$('ctRefreshBtn')?.addEventListener('click', () => {
  refreshContractsInventory();
  appendDeployLog(`Refreshed RPC & program verification on ${app.cluster}.`);
});
$('ctAirdropBtn')?.addEventListener('click', async () => {
  if (!app.walletAddr) return toast('Connect Wallet', 'Connect Phantom or Brave first.', PALETTE.orange);
  appendDeployLog(`Requesting 1 SOL airdrop on ${app.cluster} for ${app.walletAddr}...`);
  const res = await fetch('/api/contracts/airdrop', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cluster: app.cluster, wallet: app.walletAddr, sol: 1 }),
  }).then((r) => r.json()).catch((e) => ({ ok: false, error: e.message }));
  if (res.ok) {
    appendDeployLog(`Airdrop tx: ${res.signature}`);
    refreshContractsInventory();
    toast('Airdrop Requested', res.signature.slice(0, 12) + '…', PALETTE.up);
  } else {
    appendDeployLog(`RPC airdrop unavailable: ${res.error}. Use https://faucet.solana.com`);
    toast('Use Faucet Website', 'Devnet/Testnet RPC airdrop is rate-limited; use faucet.solana.com.', PALETTE.orange);
  }
});
$('ctCardsGrid')?.addEventListener('click', (e) => {
  const card = e.target.closest('[data-select-contract]');
  if (!card) return;
  app.contracts.selectedKey = card.dataset.selectContract;
  syncContractsDashboard();
});
$('ctEvmSwitch')?.addEventListener('click', (e) => {
  const b = e.target.closest('[data-evm-idx]');
  if (!b) return;
  app.contracts.selectedEvmIdx = parseInt(b.dataset.evmIdx, 10) || 0;
  syncContractsDashboard();
});
$('ctCopySourceBtn')?.addEventListener('click', () => {
  const sel = getSelectedContract();
  if (sel) copyText(sel.source, `${sel.name} Copied`);
});
$('ctDownloadSourceBtn')?.addEventListener('click', () => {
  const sel = getSelectedContract();
  if (!sel) return;
  const blob = new Blob([sel.source], { type: 'text/plain;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${sel.key}.rs`;
  a.click();
  URL.revokeObjectURL(a.href);
});
$('ctCopyEvmBtn')?.addEventListener('click', () => {
  copyText($('ctEvmSourceView')?.textContent || '', 'Solidity Contract Copied');
});
$('ctCopyCliBtn')?.addEventListener('click', () => {
  copyText($('ctCliCmdEl')?.textContent || '', 'Anchor Deploy Commands Copied');
});
$('ctSoInput')?.addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  const bytes = new Uint8Array(await file.arrayBuffer());
  app.contracts.loadedSoBytes = bytes;
  app.contracts.loadedSoName = file.name;
  const isElf = bytes.length >= 4 && bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46;
  if ($('ctSoMeta')) {
    $('ctSoMeta').textContent = `${file.name} · ${(bytes.length / 1024).toFixed(1)} KB (${isElf ? 'valid ELF .so' : 'warning: not ELF binary'})`;
    $('ctSoMeta').style.color = isElf ? 'var(--up)' : 'var(--down)';
  }
  appendDeployLog(`Loaded local binary ${file.name} (${bytes.length} bytes, ELF=${isElf}).`);
});
$('ctUseServerSoBtn')?.addEventListener('click', async () => {
  const sel = getSelectedContract();
  if (!sel) return;
  const resp = await fetch(`/api/contracts/so?key=${sel.key}`);
  if (!resp.ok) {
    const err = await resp.json().catch(() => ({}));
    appendDeployLog(err.error || `${sel.soRel} not compiled locally yet.`);
    return toast('Not Built Yet', err.error || 'Run anchor build first.', PALETTE.orange);
  }
  const bytes = new Uint8Array(await resp.arrayBuffer());
  app.contracts.loadedSoBytes = bytes;
  app.contracts.loadedSoName = `${sel.key}.so`;
  if ($('ctSoMeta')) {
    $('ctSoMeta').textContent = `Loaded ${sel.soRel} · ${(bytes.length / 1024).toFixed(1)} KB`;
    $('ctSoMeta').style.color = 'var(--up)';
  }
  appendDeployLog(`Loaded server artifact ${sel.soRel} (${bytes.length} bytes).`);
});
$('ctDeployWalletBtn')?.addEventListener('click', deployCompiledSoWithWallet);
$('ctAttestBtn')?.addEventListener('click', attestContractWithWallet);
$('ctRegSaveBtn')?.addEventListener('click', async () => {
  const sel = getSelectedContract();
  if (!sel) return;
  const programId = $('ctRegProgramInput')?.value?.trim();
  if (!programId) return toast('Enter Program ID', 'Paste a valid Solana Base58 Program ID.', PALETTE.orange);
  try {
    appendDeployLog(`Verifying ${programId} on ${app.cluster}...`);
    const res = await fetch('/api/contracts/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contractKey: sel.key,
        cluster: app.cluster,
        programId,
        sourceSha256: sel.sourceSha256,
        deployMode: 'registered',
        deployer: app.walletAddr || '',
      }),
    }).then((r) => r.json());
    if (!res?.ok) throw new Error(res?.error || 'Verification failed');
    if (res.inventory) app.contracts.inventory = res.inventory;
    syncContractsDashboard();
    refreshSolanaStatus();
    const v = res.verification;
    appendDeployLog(`Verified ${v.programId} on ${v.cluster}: exists=${v.exists}, executable=${v.executable}, lamports=${v.lamports}`);
    toast(v.executable ? 'Program Executable On-Chain' : 'Program ID Saved', `${v.programId.slice(0, 10)}… · executable=${v.executable}`, v.executable ? PALETTE.up : PALETTE.orange);
  } catch (err) {
    appendDeployLog(`Verification error: ${err?.message || 'Invalid Program ID'}`);
    toast('Invalid Program ID', err?.message || 'Check Base58 address and cluster.', PALETTE.down);
  }
});
