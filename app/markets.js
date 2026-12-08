const STORAGE_KEY = 'swing-paper-book-v1';

const MARKETS = [
  {
    id: 'pres-2028',
    category: 'Politics',
    title: 'Who wins the 2028 US presidential election?',
    volume: 18420000,
    ends: '2028-11-07',
    listed: '2026-11-02',
    rules: 'Resolves to the candidate who receives a majority of Electoral College votes. If no majority is reached, the market resolves to the person chosen by the House of Representatives.',
    outcomes: [
      { id: 'dem', name: 'Democratic nominee', price: 0.46 },
      { id: 'gop', name: 'Republican nominee', price: 0.49 },
      { id: 'other', name: 'Other', price: 0.05 },
    ],
  },
  {
    id: 'btc-150',
    category: 'Crypto',
    title: 'Will Bitcoin trade above $150,000 before 2027?',
    volume: 12640000,
    ends: '2026-12-31',
    listed: '2026-08-12',
    yes: 0.34,
    rules: 'Resolves Yes if any BTC-USD print on a major spot exchange is at or above $150,000 before January 1, 2027, 00:00 UTC.',
  },
  {
    id: 'fed-chair',
    category: 'Politics',
    title: 'Will the Senate confirm a new Fed chair before July 2027?',
    volume: 4100000,
    ends: '2027-06-30',
    listed: '2026-10-01',
    yes: 0.55,
    rules: 'Resolves Yes if the US Senate votes to confirm a nominee for Chair of the Federal Reserve who is not the current chair, on or before June 30, 2027.',
  },
  {
    id: 'sol-etf',
    category: 'Crypto',
    title: 'Will the SEC approve a spot Solana ETF before July 2027?',
    volume: 8750000,
    ends: '2027-06-30',
    listed: '2026-09-18',
    yes: 0.48,
    rules: 'Resolves Yes if the SEC issues an approval order for a spot Solana exchange-traded product before July 1, 2027.',
  },
  {
    id: 'ucl-2027',
    category: 'Sports',
    title: 'Who wins the 2026–27 Champions League?',
    volume: 6320000,
    ends: '2027-05-30',
    listed: '2026-09-01',
    rules: 'Resolves to the club that lifts the trophy. If the final is not played, the market voids and shares return at cost.',
    outcomes: [
      { id: 'ars', name: 'Arsenal', price: 0.18 },
      { id: 'rma', name: 'Real Madrid', price: 0.16 },
      { id: 'mci', name: 'Manchester City', price: 0.14 },
      { id: 'field', name: 'Any other club', price: 0.52 },
    ],
  },
  {
    id: 'recession',
    category: 'Macro',
    title: 'Will the NBER date a US recession starting in 2027?',
    volume: 2980000,
    ends: '2028-06-30',
    listed: '2026-06-20',
    yes: 0.28,
    rules: 'Resolves Yes if the NBER Business Cycle Dating Committee identifies a recession whose peak month falls in calendar year 2027.',
  },
  {
    id: 'eth-8000',
    category: 'Crypto',
    title: 'Will Ether trade above $8,000 before 2027?',
    volume: 5410000,
    ends: '2026-12-31',
    listed: '2026-07-04',
    yes: 0.27,
    rules: 'Resolves Yes if any ETH-USD print on a major spot exchange is at or above $8,000 before January 1, 2027, 00:00 UTC.',
  },
  {
    id: 'gold-5000',
    category: 'Macro',
    title: 'Will gold close above $5,000/oz in 2027?',
    volume: 3560000,
    ends: '2027-12-31',
    listed: '2026-11-11',
    yes: 0.44,
    rules: 'Resolves Yes if the LBMA afternoon gold price prints at or above $5,000 per troy ounce on any London business day in 2027.',
  },
  {
    id: 'celtics',
    category: 'Sports',
    title: 'Will the Boston Celtics win the 2027 NBA title?',
    volume: 1890000,
    ends: '2027-06-20',
    listed: '2026-10-22',
    yes: 0.14,
    rules: 'Resolves Yes if the Boston Celtics win the 2027 NBA Finals.',
  },
  {
    id: 'sequel',
    category: 'Culture',
    title: 'Will the highest-grossing 2027 film be a sequel or remake?',
    volume: 980000,
    ends: '2028-01-15',
    listed: '2026-12-01',
    yes: 0.61,
    rules: 'Uses worldwide box office as reported by a major tracker on January 10, 2028. A sequel, prequel, remake, or shared-universe follow-up counts as Yes.',
  },
  {
    id: 'temp',
    category: 'Science',
    title: 'Will 2026 finish as the hottest year on record?',
    volume: 2210000,
    ends: '2027-01-31',
    listed: '2026-01-15',
    yes: 0.63,
    rules: 'Resolves Yes if NASA GISTEMP or NOAA ranks calendar 2026 as the warmest year in its global surface series.',
  },
  {
    id: 'artemis',
    category: 'Science',
    title: 'Will Artemis III land a crew on the Moon before 2028?',
    volume: 1640000,
    ends: '2027-12-31',
    listed: '2026-05-09',
    yes: 0.36,
    rules: 'Resolves Yes if NASA confirms a crewed lunar landing under the Artemis III mission before January 1, 2028.',
  },
  {
    id: 'fed-funds',
    category: 'Macro',
    title: 'Will the fed funds target be below 3% at the end of 2027?',
    volume: 4470000,
    ends: '2027-12-31',
    listed: '2026-08-30',
    yes: 0.38,
    rules: 'Resolves Yes if the upper bound of the Federal Reserve target range is below 3.00% on December 31, 2027.',
  },
  {
    id: 'sb',
    category: 'Sports',
    title: 'Who wins Super Bowl LXI?',
    volume: 7100000,
    ends: '2027-02-14',
    listed: '2026-09-10',
    rules: 'Resolves to the team that wins Super Bowl LXI. Relocations keep the franchise identity.',
    outcomes: [
      { id: 'kc', name: 'Kansas City', price: 0.15 },
      { id: 'phi', name: 'Philadelphia', price: 0.12 },
      { id: 'det', name: 'Detroit', price: 0.09 },
      { id: 'field', name: 'Any other team', price: 0.64 },
    ],
  },
  {
    id: 'uk-election',
    category: 'Politics',
    title: 'Will a UK general election be held before 2028?',
    volume: 1320000,
    ends: '2027-12-31',
    listed: '2026-04-02',
    yes: 0.19,
    rules: 'Resolves Yes if a UK general election polling day occurs on or before December 31, 2027.',
  },
];

const ui = {
  category: 'All',
  sort: 'volume',
  query: '',
  view: 'board',
  marketId: null,
  side: 'yes',
  outcomeId: null,
  amount: 25,
};

let book = loadBook();


function loadBook() {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || '');
    if (raw && typeof raw.wallet === 'number' && raw.positions) return raw;
  } catch {
    /* fresh book */
  }
  return { wallet: 1000, positions: {} };
}

function saveBook() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(book));
  paintWallet();
}

function isBinary(m) {
  return typeof m.yes === 'number';
}

function priceOf(m, side, outcomeId) {
  if (isBinary(m)) return side === 'yes' ? m.yes : 1 - m.yes;
  const outcome = m.outcomes.find((o) => o.id === (outcomeId || m.outcomes[0].id));
  const p = outcome ? outcome.price : 0.5;
  return side === 'yes' ? p : 1 - p;
}

function leadPrice(m) {
  if (isBinary(m)) return m.yes;
  return Math.max(...m.outcomes.map((o) => o.price));
}

function seriesFor(m) {
  const last = leadPrice(m);
  let x = [...m.id].reduce((s, c) => s + c.charCodeAt(0), 17);
  const out = [];
  let p = Math.min(0.9, Math.max(0.08, last + 0.08));
  for (let i = 0; i < 48; i++) {
    x = (x * 16807) % 2147483647;
    const noise = ((x % 1000) / 1000 - 0.5) * 0.035;
    p = Math.min(0.92, Math.max(0.04, p + noise));
    out.push(p);
  }
  out.push(last);
  return out;
}

function fmtVol(n) {
  if (n >= 1e6) return `$${(n / 1e6).toFixed(n >= 1e7 ? 1 : 2)}M`;
  if (n >= 1e3) return `$${(n / 1e3).toFixed(n >= 1e5 ? 0 : 1)}K`;
  return `$${Math.round(n)}`;
}

function cents(p) {
  return `${Math.round(p * 100)}¢`;
}

function money(n) {
  return n.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
}

function fmtEnd(iso) {
  return new Date(`${iso}T00:00:00`).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

function spark(values) {
  const w = 88;
  const h = 28;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const pts = values
    .map((v, i) => {
      const x = (i / (values.length - 1)) * w;
      const y = h - ((v - min) / (max - min || 1)) * (h - 4) - 2;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
  return `<svg class="spark" width="88" height="28" viewBox="0 0 88 28" aria-hidden="true"><polyline points="${pts}" /></svg>`;
}

function visibleMarkets() {
  const q = ui.query.trim().toLowerCase();
  let list = MARKETS.filter((m) => (ui.category === 'All' ? true : m.category === ui.category));
  if (q) list = list.filter((m) => m.title.toLowerCase().includes(q) || m.category.toLowerCase().includes(q));
  const ranked = [...list];
  if (ui.sort === 'volume') ranked.sort((a, b) => b.volume - a.volume);
  if (ui.sort === 'ending') ranked.sort((a, b) => a.ends.localeCompare(b.ends));
  if (ui.sort === 'new') ranked.sort((a, b) => b.listed.localeCompare(a.listed));
  return ranked;
}

function posKey(marketId, outcomeId, side) {
  return `${marketId}:${outcomeId || 'bin'}:${side}`;
}

function sharesHeld(marketId, outcomeId, side) {
  return book.positions[posKey(marketId, outcomeId, side)]?.shares || 0;
}

function toast(text) {
  const el = document.getElementById('toast');
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.remove('show'), 2400);
}

let cryptoWallet = { devnet: false, address: null };
window.addEventListener('predict:crypto-environment', event => {
  cryptoWallet = event.detail;
  paintWallet();
});

function paintWallet() {
  const isDevnet = ui.view === 'crypto' && cryptoWallet.devnet;
  document.getElementById('walletBtn').textContent = isDevnet
    ? cryptoWallet.address ? 'Disconnect ' + cryptoWallet.address.slice(0, 6) + '…' : 'Connect Devnet Wallet'
    : `Paper ${money(book.wallet)}`;
  document.getElementById('market-footnote').textContent = isDevnet
    ? 'Solana Devnet · Test mUSDC'
    : 'Paper trading only. Prices on this board are illustrative.';
  const open = Object.values(book.positions).filter((p) => p.shares > 0.0001).length;
  document.getElementById('navBook').textContent = open ? `Portfolio (${open})` : 'Portfolio';
}

function renderGrid() {
  const list = visibleMarkets();
  const grid = document.getElementById('grid');
  document.getElementById('boardMeta').textContent = list.length
    ? `${list.length} market${list.length === 1 ? '' : 's'} · ${fmtVol(list.reduce((s, m) => s + m.volume, 0))} volume`
    : 'Nothing matches that filter.';
  if (!list.length) {
    grid.innerHTML = '<div class="empty">No markets match. Try another category or clear the search.</div>';
    return;
  }
  grid.innerHTML = list.map((m) => {
    const head = `<div class="card-top"><span class="tag">${m.category}</span><span class="vol">${fmtVol(m.volume)} vol</span></div>`;
    const title = `<button type="button" class="card-hit" data-action="open" data-id="${m.id}"><h3>${m.title}</h3>${spark(seriesFor(m))}</button>`;
    if (isBinary(m)) {
      return `<article class="card">${head}${title}<div class="binary">
        <button type="button" class="px yes" data-action="open" data-id="${m.id}" data-side="yes">Yes ${cents(m.yes)}</button>
        <button type="button" class="px no" data-action="open" data-id="${m.id}" data-side="no">No ${cents(1 - m.yes)}</button>
      </div></article>`;
    }
    const rows = m.outcomes.slice(0, 4).map((o) => `<div class="out">
        <div>${o.name}<div class="bar"><span style="width:${Math.round(o.price * 100)}%"></span></div></div>
        <span class="vol">${cents(o.price)}</span>
        <button type="button" class="mini" data-action="open" data-id="${m.id}" data-side="yes" data-outcome="${o.id}">Yes</button>
      </div>`).join('');
    return `<article class="card">${head}${title}<div class="multi">${rows}</div></article>`;
  }).join('');
}

function currentMarket() {
  return MARKETS.find((m) => m.id === ui.marketId) || null;
}

function renderDetail() {
  const root = document.getElementById('detail');
  const m = currentMarket();
  if (ui.view !== 'detail' || !m) {
    root.classList.add('hidden');
    root.innerHTML = '';
    return;
  }
  if (!isBinary(m) && !ui.outcomeId) ui.outcomeId = m.outcomes[0].id;
  const outcome = isBinary(m) ? null : m.outcomes.find((o) => o.id === ui.outcomeId) || m.outcomes[0];
  const price = priceOf(m, ui.side, outcome?.id);
  const shares = ui.amount > 0 && price > 0 ? ui.amount / price : 0;
  const payout = shares;
  const held = sharesHeld(m.id, outcome?.id, ui.side);
  const label = isBinary(m) ? (ui.side === 'yes' ? 'Yes' : 'No') : `${outcome.name} · ${ui.side === 'yes' ? 'Yes' : 'No'}`;
  const outcomePicker = isBinary(m)
    ? ''
    : `<div class="field"><span>Outcome</span><select id="outcomePick">${m.outcomes
        .map((o) => `<option value="${o.id}" ${o.id === outcome.id ? 'selected' : ''}>${o.name} · ${cents(o.price)}</option>`)
        .join('')}</select></div>`;

  root.classList.remove('hidden');
  root.innerHTML = `<div class="detail-wrap">
    <button type="button" class="back" data-action="home">← All markets</button>
    <p class="kicker ink"><i></i> ${m.category} · ends ${fmtEnd(m.ends)}</p>
    <h2>${m.title}</h2>
    <div class="detail-grid">
      <div>
        <div class="chart-card">
          <div class="chance">
            <strong>${Math.round(leadPrice(m) * 100)}%</strong>
            <span>${isBinary(m) ? 'Chance of Yes' : 'Leading outcome'}</span>
          </div>
          <canvas id="chart"></canvas>
        </div>
        <div class="rules">
          <h3>Rules</h3>
          <p>${m.rules}</p>
        </div>
      </div>
      <form class="ticket" id="ticket">
        <h3>Buy ${label}</h3>
        <div class="sides">
          <button type="button" class="side ${ui.side === 'yes' ? 'on' : ''}" data-action="side" data-side="yes">Yes ${cents(priceOf(m, 'yes', outcome?.id))}</button>
          <button type="button" class="side ${ui.side === 'no' ? 'on' : ''}" data-action="side" data-side="no">No ${cents(priceOf(m, 'no', outcome?.id))}</button>
        </div>
        ${outcomePicker}
        <label class="field"><span>Amount</span>
          <input id="amount" inputmode="decimal" value="${ui.amount}" />
        </label>
        <div class="presets">
          <button type="button" data-action="amt" data-amt="10">$10</button>
          <button type="button" data-action="amt" data-amt="25">$25</button>
          <button type="button" data-action="amt" data-amt="50">$50</button>
          <button type="button" data-action="amt" data-amt="100">$100</button>
        </div>
        <div class="payline"><span>Avg price</span><b>${cents(price)}</b></div>
        <div class="payline"><span>Shares</span><b>${shares.toFixed(2)}</b></div>
        <div class="payline"><span>Payout if right</span><b>${money(payout)}</b></div>
        <button class="btn orange" type="submit" ${!(ui.amount > 0 && ui.amount <= book.wallet + 0.001) ? 'disabled' : ''}>Buy ${label}</button>
        <div class="hold">
          <p>You hold <b>${held.toFixed(2)}</b> ${label} shares. Cash ${money(book.wallet)}.</p>
          <button type="button" class="btn ink" data-action="sell" ${held <= 0 ? 'disabled' : ''}>Sell at ${cents(price)}</button>
        </div>
      </form>
    </div>
  </div>`;
  const canvas = document.getElementById('chart');
  requestAnimationFrame(() => drawChart(canvas, seriesFor(m)));
}

function drawChart(canvas, series) {
  if (!canvas) return;
  const dpr = window.devicePixelRatio || 1;
  const width = canvas.clientWidth || 640;
  const height = 260;
  canvas.width = Math.floor(width * dpr);
  canvas.height = Math.floor(height * dpr);
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);
  const min = Math.min(...series) - 0.04;
  const max = Math.max(...series) + 0.04;
  const xAt = (i) => (i / (series.length - 1)) * (width - 16) + 8;
  const yAt = (v) => height - 16 - ((v - min) / (max - min)) * (height - 32);
  ctx.beginPath();
  series.forEach((v, i) => (i ? ctx.lineTo(xAt(i), yAt(v)) : ctx.moveTo(xAt(i), yAt(v))));
  ctx.strokeStyle = '#0c0c0c';
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.lineTo(xAt(series.length - 1), height - 8);
  ctx.lineTo(xAt(0), height - 8);
  ctx.closePath();
  ctx.fillStyle = 'rgba(255, 75, 31, 0.18)';
  ctx.fill();
  const last = series[series.length - 1];
  ctx.fillStyle = '#ff4b1f';
  ctx.fillRect(xAt(series.length - 1) - 4, yAt(last) - 4, 8, 8);
}

function renderPortfolio() {
  const root = document.getElementById('portfolio');
  if (ui.view !== 'portfolio') {
    root.classList.add('hidden');
    return;
  }
  root.classList.remove('hidden');
  const rows = Object.entries(book.positions).filter(([, p]) => p.shares > 0.0001);
  const body = document.getElementById('positions');
  if (!rows.length) {
    body.innerHTML = '<div class="empty">No open positions. Buy Yes or No on a market and it will show up here.</div>';
    return;
  }
  const boardTable = rows.length
    ? `<table class="pos-table"><thead><tr><th>Market</th><th>Side</th><th>Shares</th><th>Avg</th><th>Mark</th><th>Value</th><th></th></tr></thead><tbody>
      ${rows.map(([key, p]) => {
        const m = MARKETS.find((item) => item.id === p.marketId);
        const mark = m ? priceOf(m, p.side, p.outcomeId) : p.avg;
        const value = p.shares * mark;
        return `<tr>
          <td><button type="button" data-action="open" data-id="${p.marketId}" data-side="${p.side}" data-outcome="${p.outcomeId || ''}">${m ? m.title : p.marketId}</button></td>
          <td>${p.label}</td>
          <td>${p.shares.toFixed(2)}</td>
          <td>${cents(p.avg)}</td>
          <td>${cents(mark)}</td>
          <td>${money(value)}</td>
          <td><button type="button" data-action="sell-key" data-key="${key}">Sell</button></td>
        </tr>`;
      }).join('')}
    </tbody></table>`
    : '';
  body.innerHTML = boardTable;
}

function renderView() {
  document.getElementById('board').classList.toggle('hidden', ui.view !== 'board');
  document.getElementById('crypto').classList.toggle('hidden', ui.view !== 'crypto');
  document.getElementById('hero').classList.toggle('hidden', ui.view !== 'board');
  document.getElementById('how').classList.toggle('hidden', ui.view !== 'board');
  document.getElementById('navMarkets').classList.toggle('on', ui.view === 'board' || ui.view === 'detail');
  const cryptoNav = document.getElementById('navCrypto');
  cryptoNav.classList.toggle('on', ui.view === 'crypto');
  if (ui.view === 'crypto') cryptoNav.setAttribute('aria-current', 'page');
  else cryptoNav.removeAttribute('aria-current');
  document.title = ui.view === 'crypto' ? 'Crypto Up or Down — SWING' : 'SWING — Prediction markets';
  document.getElementById('navBook').classList.toggle('on', ui.view === 'portfolio');
}

function buyCurrent() {
  const m = currentMarket();
  if (!m) return;
  const amount = Number(ui.amount);
  if (!Number.isFinite(amount) || amount <= 0) return toast('Enter an amount.');
  if (amount > book.wallet + 0.001) return toast('Not enough paper cash.');
  const outcomeId = isBinary(m) ? null : ui.outcomeId || m.outcomes[0].id;
  const price = priceOf(m, ui.side, outcomeId);
  const shares = amount / price;
  const key = posKey(m.id, outcomeId, ui.side);
  const prev = book.positions[key] || { shares: 0, cost: 0 };
  const nextShares = prev.shares + shares;
  const cost = prev.cost + amount;
  const outcome = outcomeId ? m.outcomes.find((o) => o.id === outcomeId) : null;
  book.positions[key] = {
    marketId: m.id,
    outcomeId,
    side: ui.side,
    label: outcome ? `${outcome.name} ${ui.side === 'yes' ? 'Yes' : 'No'}` : ui.side === 'yes' ? 'Yes' : 'No',
    shares: nextShares,
    cost,
    avg: cost / nextShares,
  };
  book.wallet = Math.round((book.wallet - amount) * 100) / 100;
  saveBook();
  toast(`Bought ${shares.toFixed(2)} shares at ${cents(price)}.`);
  renderDetail();
  renderPortfolio();
}

function sellKey(key) {
  const p = book.positions[key];
  if (!p || p.shares <= 0) return;
  const m = MARKETS.find((item) => item.id === p.marketId);
  const price = m ? priceOf(m, p.side, p.outcomeId) : p.avg;
  const proceeds = p.shares * price;
  book.wallet = Math.round((book.wallet + proceeds) * 100) / 100;
  delete book.positions[key];
  saveBook();
  toast(`Sold for ${money(proceeds)}.`);
  renderDetail();
  renderPortfolio();
}

function renderAll() {
  renderGrid();
  renderDetail();
  renderPortfolio();
  renderView();
  paintWallet();
}

function isCryptoRoute() {
  return ['/crypto', '/crypto/'].includes(window.location.pathname) || window.location.hash === '#crypto';
}

function visitView(view) {
  if (view === 'crypto' && !isCryptoRoute()) history.pushState(null, '', '/crypto');
  if (view !== 'crypto') {
    const entry = view === 'portfolio' ? { view } : null;
    if (isCryptoRoute()) history.pushState(entry, '', '/');
    else history.replaceState(entry, '');
  }
  ui.view = view;
  ui.marketId = null;
  renderAll();
  window.scrollTo({ top: 0, behavior: 'instant' });
}

function renderRoute() {
  if (window.location.hash === '#crypto') history.replaceState(null, '', '/crypto');
  ui.view = isCryptoRoute() ? 'crypto' : history.state?.view === 'portfolio' ? 'portfolio' : 'board';
  ui.marketId = null;
  renderAll();
}

document.body.addEventListener('click', (event) => {
  const el = event.target.closest('[data-action]');
  document.documentElement.dataset.lastAction = el ? el.dataset.action : 'none';
  if (!el) return;
  if (el.tagName === 'A') {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
  }
  const action = el.dataset.action;
  if (action === 'home') {
    visitView('board');
  } else if (action === 'crypto') {
    visitView('crypto');
  } else if (action === 'portfolio') {
    if (el.id === 'walletBtn' && ui.view === 'crypto' && cryptoWallet.devnet) {
      window.dispatchEvent(new Event('predict:header-wallet'));
    } else visitView('portfolio');
  } else if (action === 'filter') {
    ui.category = el.dataset.cat;
    document.querySelectorAll('#cats .chip').forEach((chip) => chip.classList.toggle('on', chip === el));
    renderGrid();
  } else if (action === 'open') {
    ui.view = 'detail';
    ui.marketId = el.dataset.id;
    ui.side = el.dataset.side || 'yes';
    ui.outcomeId = el.dataset.outcome || null;
    renderAll();
  } else if (action === 'side') {
    ui.side = el.dataset.side;
    renderDetail();
  } else if (action === 'amt') {
    ui.amount = Number(el.dataset.amt);
    renderDetail();
  } else if (action === 'sell') {
    const m = currentMarket();
    if (!m) return;
    const outcomeId = isBinary(m) ? null : ui.outcomeId;
    sellKey(posKey(m.id, outcomeId, ui.side));
  } else if (action === 'sell-key') {
    sellKey(el.dataset.key);
  } else if (action === 'reset') {
    book = { wallet: 1000, positions: {} };
    saveBook();
    toast('Paper wallet reset to $1,000.');
    renderPortfolio();
  }
});

document.body.addEventListener('submit', (event) => {
  if (event.target.id !== 'ticket') return;
  event.preventDefault();
  buyCurrent();
});

document.body.addEventListener('input', (event) => {
  if (event.target.id === 'amount') {
    ui.amount = Number(event.target.value);
    const pay = event.target.closest('form')?.querySelectorAll('.payline b');
    const m = currentMarket();
    if (!m || !pay) return;
    const outcomeId = isBinary(m) ? null : ui.outcomeId;
    const price = priceOf(m, ui.side, outcomeId);
    const shares = ui.amount > 0 && price > 0 ? ui.amount / price : 0;
    pay[1].textContent = shares.toFixed(2);
    pay[2].textContent = money(shares);
    event.target.closest('form').querySelector('button[type="submit"]').disabled = !(ui.amount > 0 && ui.amount <= book.wallet + 0.001);
  }
  if (event.target.id === 'q') {
    ui.query = event.target.value;
    if (ui.view !== 'board') visitView('board');
    else renderGrid();
  }
});

document.body.addEventListener('change', (event) => {
  if (event.target.id === 'sort') {
    ui.sort = event.target.value;
    renderGrid();
  }
  if (event.target.id === 'outcomePick') {
    ui.outcomeId = event.target.value;
    renderDetail();
  }
});

window.addEventListener('popstate', renderRoute);
renderRoute();
