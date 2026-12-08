import { windowAt, durations, paperDepth, paperPrice } from './crypto-engine.js';
import { connectPredict, disconnectPredict, fundPredict, predictHistory, predictMarket, predictTrade,
  predictWalletAddress, predictWalletChoices } from './predict-ui.js';
const root = document.querySelector('#crypto');
const group = (name, values) => '<div class="cm-group" role="group" aria-label="' + name + '">' +
  values.map(v => `<button data-${name}="${v}">${v}</button>`).join('') + '</div>';
root.innerHTML = `
  <div class="wrap">
    <div class="cm-row">
      <h2>Crypto Up or Down</h2>
      <div class="cm-row">
        <div class="cm-group" aria-label="Trading environment"><button data-environment="paper">Paper</button><button data-environment="devnet">Devnet</button></div>
        <div class="cm-row" id="cmIntervals">${group('asset',['BTC','ETH','SOL'])}${group('frame',['5m','15m','1h'])}</div>
      </div>
    </div>
    <div class="cm-devnet" id="cmDevnet" hidden>
      <div class="cm-row">
        <label>Wallet <select id="cmWalletChoice"></select></label>
        <button data-wallet-action="connect">Connect Wallet</button>
        <button data-wallet-action="disconnect" hidden>Disconnect</button>
        <button data-wallet-action="fund" hidden>Get Devnet mUSDC</button>
        <span id="cmWalletAddress"></span>
      </div>
      <form id="cmMarketSearch" class="cm-row">
        <label>Devnet market <input id="cmSearch" type="search" placeholder="Search title or market address" maxlength="100"></label>
        <button type="submit">Search</button>
        <button type="button" data-catalog-more hidden>More markets</button>
      </form>
      <label class="cm-catalog-label">Select market <select id="cmCatalog"><option value="">PREDICTION BTC 5m/15m</option></select></label>
      <p id="cmMarketTitle" role="status"></p>
    </div>
    <div class="cm-grid">
      <div>
        <div class="cm-row cm-meta"><span id="cmTime"></span><span id="cmStatus"></span></div>
        <div class="cm-row cm-stats">
          <div><small id="cmAsset"></small><strong id="cmSpot"></strong></div>
          <div><small>Price to Beat</small><strong id="cmOpen"></strong></div>
          <div><small>Change</small><strong id="cmDelta"></strong></div>
          <div><small>Time left</small><strong id="cmLeft"></strong></div>
        </div>
        <canvas aria-label="Binance spot price and dashed price to beat" role="img"></canvas>
      </div>
      <div class="cm-ticket">
        <div class="cm-row cm-meta"><span id="cmCashLabel">Portfolio cash</span> <b id="cmCash"></b></div>
        <div class="cm-row">${group('mode',['Buy','Sell'])}
          <label>USD <input id="cmAmount" type="number" value="10" min="0.01" step="0.01"></label>
        </div>
        <div class="cm-actions"><button data-side="UP" disabled></button><button data-side="DOWN" disabled></button></div>
        <div id="cmPreview"></div>
        <div id="cmHeld"></div>
        <p id="cmMessage" role="status"></p>
        <p id="cmLast"></p>
        <p id="cmRules">UP pays $1 if the Binance close is at or above the open. Otherwise DOWN pays $1. Paper quotes only.</p>
      </div>
    </div>
    <div class="cm-workspace" id="cmWorkspace" hidden>
      <section aria-label="Paper orderbook">
        <h3>Paper Orderbook</h3>
        <p>Illustrative depth · Orders fill at the current paper quote if your limit allows.</p>
        <div class="cm-group"><button data-book-side="UP">Trade UP</button><button data-book-side="DOWN">Trade DOWN</button></div>
        <div class="cm-depth-head"><span>PRICE (¢)</span><span>SHARES</span><span>TOTAL ($)</span></div>
        <div id="cmDepth"></div>
      </section>
      <section aria-label="Crypto positions and history">
        <div class="cm-group"><button data-position-tab="active">Active Positions</button><button data-position-tab="settled">Settled History</button></div>
        <div id="cmPositions"></div>
      </section>
    </div>
    <section class="cm-history" aria-label="Trade history">
      <div class="cm-row">
        <h3>Trade History</h3>
        <div class="cm-group" id="cmHistoryTabs">
          <button data-history="paper">Paper fills</button>
          <button data-history="market">Selected market</button>
          <button data-history="wallet">My Devnet trades</button>
          <button data-history-refresh>Refresh</button>
        </div>
      </div>
      <p id="cmHistoryMessage" role="status"></p>
      <div id="cmHistoryRows"></div>
      <button id="cmHistoryMore" data-history-more hidden>Load older transactions</button>
    </section>
  </div>`;

const el = name => root.querySelector('#cm' + name);
const money = n => Number.isFinite(n) ? '$' + n.toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2}) : '—';
const localTime = new Intl.DateTimeFormat(undefined,{hour:"numeric",minute:"2-digit",timeZoneName:"short"});
const time = t => new Date(t).toISOString().slice(11,16);
const selection = {asset:'BTC',frame:'5m',mode:'Buy',environment:'paper'};
let walletAddress = null, walletOptions = [], walletBusy = false, headerIdentity = '';
let selectedDevnetMarket = '', catalogOffset = null, catalogRequest, catalogQuery = '';
let historyScope = 'paper', historyCursor, historyRevision = 0, historyLoading = false, historyKey = '', refreshHistory = false;
const isDevnet = () => selection.environment === 'devnet';
const canvas = root.querySelector('canvas');
let bookSide = 'UP', positionTab = 'active', limit = null;
let market, offset = 0, loading = false, trading = false, generation = 0;

function chart() {
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (!w || !h) return;
  const dpr = devicePixelRatio || 1;
  canvas.width = w*dpr;
  canvas.height = h*dpr;
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr,dpr);
  ctx.font = '11px Menlo, monospace';
  ctx.fillStyle = '#aaa69c';
  if (!market?.points.length) {
    ctx.fillText('Waiting for Binance candles…', 8, h/2);
    return;
  }
  const {open,points,start,end,spot} = market;
  const prices = [open ?? points[0][1],...points.map(p => p[1])];
  const high = Math.max(...prices), low = Math.min(...prices);
  const range = Math.max(high-low, .02);
  const edge = w - 100;
  const x = t => 4 + (t-start)/(end-start)*(edge-9);
  const y = p => 18 + (high-p)/range*(h-58);
  for (let i=0; i<=4; i++) {
    const t = start + (end-start)*i/4;
    ctx.fillStyle = '#ffffff17';
    ctx.fillRect(x(t),0,1,h-26);
    ctx.fillStyle = '#aaa69c';
    ctx.textAlign = !i ? 'left' : i===4 ? 'right' : 'center';
    ctx.fillText(new Date(t).toISOString().slice(11,selection.frame==='5m'?19:16),x(t),h-6);
  }
  if (open !== undefined) {
  ctx.strokeStyle = '#ff865e';
  ctx.setLineDash([5,4]);
  ctx.beginPath(); ctx.moveTo(0,y(open)); ctx.lineTo(edge,y(open)); ctx.stroke();
  ctx.setLineDash([]);
  ctx.fillStyle = '#ff936d';
  ctx.fillStyle = '#40271e';
  ctx.fillRect(edge,y(open)-10,100,20);
  ctx.fillStyle = '#ffd1bf';
  ctx.textAlign = 'center';
  ctx.fillText(money(open),edge+50,y(open)+4);
  ctx.fillText('Price to Beat',edge+50,y(open)-14);
  }
  ctx.beginPath();
  ctx.moveTo(x(open === undefined ? points[0][0] : start),y(open ?? points[0][1]));
  for (const [t,p] of points) ctx.lineTo(x(t),y(p));
  ctx.strokeStyle = spot >= (open ?? points[0][1]) ? '#65d59a' : '#ff8479';
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.fillStyle = ctx.strokeStyle;
  ctx.beginPath(); ctx.arc(x(points.at(-1)[0]),y(points.at(-1)[1]),4,0,2*Math.PI); ctx.fill();
}

function live() {
  if (market?.chain) return !!market.prices && (market.chain.state.resolved || Date.now() < market.end);
  const now = Date.now()+offset;
  return market?.prices && now < market.end && now-market.tick < 5000;
}

function paint() {
  const m = market;
  const p = m?.account.positions[m.key];
  el('Devnet').hidden = !isDevnet();
  el('Intervals').hidden = Boolean(isDevnet() && selectedDevnetMarket);
  canvas.classList.toggle('hidden', Boolean(isDevnet() && selectedDevnetMarket));
  const identity = selection.environment + ':' + (walletAddress || '');
  if (identity !== headerIdentity) {
    headerIdentity = identity;
    window.dispatchEvent(new CustomEvent('predict:crypto-environment', {
      detail: { devnet: isDevnet(), address: walletAddress },
    }));
  }
  el('WalletAddress').textContent = walletAddress ? walletAddress.slice(0, 6) + '…' + walletAddress.slice(-4) : 'Wallet disconnected';
  for (const b of root.querySelectorAll('[data-wallet-action]')) {
    b.hidden = b.dataset.walletAction === 'connect' ? !!walletAddress : !walletAddress;
    b.disabled = walletBusy || trading;
  }
  el('WalletChoice').disabled = !!walletAddress || walletBusy;
  el('Catalog').disabled = trading;
  el('CashLabel').textContent = isDevnet() ? 'Devnet mUSDC' : 'Portfolio cash';
  el('Rules').textContent = isDevnet() && selectedDevnetMarket ?
    'Phase, market title and payout are set by the selected market’s publisher.' : isDevnet() ?
    'PREDICTION BTC · 60-second TWAP at start and expiry. A tie pays YES.' :
    'UP pays $1 if the Binance close is at or above the open. Otherwise DOWN pays $1. Paper quotes only.';
  if (m?.chain?.title) el('MarketTitle').textContent = m.chain.title;
  const sell = selection.mode === 'Sell';
  for (const b of root.querySelectorAll('.cm-group button')) {
    const k = Object.keys(b.dataset)[0];
    b.setAttribute('aria-pressed', selection[k] === b.dataset[k]);
    b.disabled = trading;
  }
  el('Amount').min = isDevnet() ? '0.000001' : '0.01';
  el('Amount').step = el('Amount').min;
  el('Amount').disabled = sell || trading;
  el('Amount').parentElement.hidden = sell;
  const bounds = m?.chain ? m : windowAt(Date.now()+offset,selection.frame);
  el('Time').textContent = localTime.formatRange(new Date(bounds.start),new Date(bounds.end)) +
    ' · Ends ' + time(bounds.end) + ' UTC' + (m?.chain ? '' : ' · Next Window ' + time(bounds.end) + '–' + time(bounds.end + durations[selection.frame]) + ' UTC');
  el('Asset').textContent = m?.chain?.external ? 'Market YES price' : selection.asset+'/USDT';
  el('Spot').textContent = money(m?.chain?.external ? m.prices?.UP : m?.spot);
  el('Open').textContent = money(m?.open);
  const d = m?.spot - m?.open;
  el('Delta').textContent = Number.isFinite(d) ? (d<0?'-':'+')+money(Math.abs(d)) : '—';
  el('Delta').style.color = d<0?'#ff8479':'#65d59a';
  el('Cash').textContent = money(m?.account.cash);
  el('Held').textContent = p ? 'Shares · '+p.UP.toFixed(2)+' UP / '+p.DOWN.toFixed(2)+' DOWN' : 'No shares in this window';
  const last = m?.account.last;
  el('Last').textContent = last ? 'Last settlement · '+last.asset+' '+last.frame+' · '+last.winner+' at '+money(last.close)+' · Paid '+money(last.payout) : '';
  if (m && Object.values(m.account.positions).some(pos=>pos.end<=Date.now()+offset)) el('Last').textContent = 'Confirming final candle…';
  if (m?.chain?.stats) {
    const stats = m.chain.stats;
    el('Last').textContent = 'Recent swaps ' + stats.swaps + ' · Wallets ' + stats.wallets +
      ' · Volume ' + money(Number(stats.volumeMicro)/1e6) + ' · Fees paid ' + money(Number(stats.feesMicro)/1e6) + ' ';
    for (const [index, url] of stats.links.slice(0, 3).entries()) {
      if (index) el('Last').append(' · ');
      appendLink(el('Last'), url, 'Solscan ' + (index + 1));
    }
  }
  renderPaper();
  renderHistory();
  chart();
  clock();
}

function clock() {
  const now = Date.now()+offset;
  const bounds = market?.chain ? market : windowAt(now,selection.frame);
  const left = Math.max(0,Math.ceil((bounds.end-now)/1000));
  if (!isDevnet() && market && !market.chain && market.start !== bounds.start && !trading) {
    market = null;
    limit = null;
    paint();
    void request();
    return;
  }
  el('Left').textContent = left === null ? '—' : [Math.floor(left/60),left%60].map(n=>String(n).padStart(2,'0')).join(':');
  const ready = live();
  el('Status').textContent = isDevnet() ? 'Solana Devnet' : ready && market.tick ? '● Binance · '+new Date(market.tick).toISOString().slice(11,19) : left===0?'Closing window…':'Awaiting Binance';
  if (market?.chain) {
    const {state, cluster} = market.chain;
    el('Status').textContent = cluster + ' · ' + (state.resolved ? 'Resolved' : 'Liquidity ' + money(state.lEff / 1e6) + ' · YES ' + (state.x / 1e6).toFixed(2) + ' / NO ' + (state.y / 1e6).toFixed(2));
  }
  for (const b of root.querySelectorAll('[data-side]')) {
    const side = b.dataset.side;
    b.setAttribute('aria-pressed',side === bookSide);
    b.disabled = trading || !ready || (isDevnet() && !walletAddress) || (selection.mode==='Sell' && !market.account.positions[market.key]?.[side]);
    if (market?.chain?.state.resolved) {
      b.disabled = trading || !walletAddress || selection.mode !== 'Sell' ||
        (side === 'UP' ? 'yes' : 'no') !== market.chain.state.winner || !market.account.positions[market.key][side];
      b.textContent = 'Claim ' + (side === 'UP' ? 'YES' : 'NO');
      continue;
    }
    const label = (isDevnet() ? side==='UP'?'YES':'NO' : side==='UP'?'▲ UP':'▼ DOWN')+' '+(ready?money(market.chain ? market.prices[side] : paperPrice(market.prices[side],selection.mode.toLowerCase())):'—');
    if (b.textContent !== label) b.textContent = label;
  }
}

function appendLink(target, url, label = 'View on Solscan') {
  const link = document.createElement('a');
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.textContent = label;
  target.append(link);
}

function signed(value) { return (value < 0 ? '-' : '+') + money(Math.abs(value)); }
function pnlText(value, cost) {
  return signed(value) + (cost > 0 ? ' ('+(value >= 0 ? '+' : '')+(value/cost*100).toFixed(1)+'%)' : '');
}
function renderPreview() {
  const prices = market?.prices;
  const quote = prices?.[bookSide];
  const sell = selection.mode === 'Sell';
  const price = market?.chain || !quote ? quote : paperPrice(quote,sell ? 'sell' : 'buy');
  const stake = el('Amount').valueAsNumber;
  const shares = !price ? 0 : sell ? market.account.positions[market.key]?.[bookSide] ?? 0 : stake/price;
  const cost = sell ? market?.account.positions[market.key]?.cost?.[bookSide] : stake;
  if (market?.chain) { el('Preview').textContent = ''; return; }
  el('Preview').textContent = price && shares > 0
    ? bookSide + ' · Avg Price ' + money(price) + ' · Est. Shares ' + shares.toFixed(2) +
      (sell ? ' · Est. Proceeds ' + money(shares*price) : ' · To Win ($1/sh) ' + money(shares)) +
      (cost > 0 ? ' · ' + (sell ? 'Est. PnL ' : 'Potential Profit ') + pnlText((sell ? shares*price : shares) - cost,cost) : '') +
      (limit === null ? '' : ' · Limit ' + (limit*100).toFixed(2) + '¢')
    : '';
}

function renderPaper() {
  const m = market;
  el('Workspace').hidden = isDevnet();
  renderPreview();
  if (isDevnet()) return;
  for (const button of root.querySelectorAll('[data-book-side],[data-position-tab]')) {
    button.setAttribute('aria-pressed', button.dataset.bookSide === bookSide || button.dataset.positionTab === positionTab);
  }
  const mid = m?.prices?.[bookSide];
  if (mid && live()) {
    const {asks,bids} = paperDepth(mid);
    const depth = (rows,side) => rows.map(({price,shares,total}) =>
      '<button class="cm-depth-row '+side+'" data-depth="'+price+'" data-order="'+(side==='ask'?'Buy':'Sell')+
      '" style="--depth:'+(shares/Math.max(...rows.map(row=>row.shares))*100)+'%"><span>'+
      (price*100).toFixed(2)+'¢</span><span>'+shares+'</span><span>'+money(total)+'</span></button>').join('');
    const last = m.account.lastFill;
    el('Depth').innerHTML = depth([...asks].reverse(),'ask')+
      '<div class="cm-spread">Last '+(last?.key === m.key && last.side === bookSide ? money(last.price) : '—')+
      ' · Spread '+((asks[0].price-bids[0].price)*100).toFixed(1)+'¢</div>'+depth(bids,'bid');
  } else el('Depth').textContent = 'Waiting for a fresh quote';
  if (!m?.account) return;
  let value = 0;
  const rows = Object.entries(m.account.positions).flatMap(([key,p]) => ['UP','DOWN'].filter(side => p[side]>0).map(side => {
    const mark = m.marks?.[key]?.[side];
    const bid = mark && paperPrice(mark,'sell');
    const current = bid && bid * p[side];
    const cost = p.cost?.[side] ?? 0;
    value += current || 0;
    const pnl = current === undefined ? null : current - cost;
    return '<article><strong>'+p.asset+' '+p.frame+' · '+localTime.formatRange(new Date(Number(key.split(':')[2])),new Date(p.end))+
      ' · '+side+'</strong><div>Shares '+p[side].toFixed(2)+' · Avg Entry '+money(cost/p[side])+
      ' · Mark Price '+money(mark)+' · Current Value '+money(current)+'</div>'+
      '<div class="'+(pnl === null ? '' : pnl >= 0 ? 'gain':'loss')+'">Unrealized PnL '+(pnl === null ? '—':pnlText(pnl,cost))+'</div>'+
      '<button data-cashout="'+key+'" data-outcome="'+side+'" '+(!bid || trading ? 'disabled':'')+'>Sell / Cash Out</button></article>';
  }));
  window.dispatchEvent(new CustomEvent('prediction-crypto-portfolio',{detail:{delta:m.account.delta,value}}));
  el('Positions').innerHTML = positionTab === 'active' ? rows.join('') || 'No active crypto positions' :
    (m.account.history ?? []).map(p => '<article><strong>'+p.asset+' '+p.frame+' · '+localTime.format(new Date(p.end))+
      ' · '+p.winner+'</strong><div>Price to Beat '+money(p.open)+' · Final Close '+money(p.close)+
      ' · Cost '+money(p.cost)+' · Payout '+money(p.payout)+'</div><div class="'+(p.pnl>=0?'gain':'loss')+
      '">Realized PnL '+pnlText(p.pnl,p.cost)+'</div></article>').join('') || 'No settled crypto positions';
}
el('Amount').addEventListener('input',renderPreview);

async function request(side, cashout) {
  if (trading || (!side && loading)) return;
  const id = ++generation;
  const {asset,frame,mode} = selection;
  const amount = el('Amount').valueAsNumber;
  if (side) {
    if (isDevnet() && (!walletAddress || !market?.chain)) return;
    if (!cashout && !live()) return;
    if (!cashout && mode==='Buy' && (!el('Amount').checkValidity() || !amount || (market.account.cash !== null && amount>market.account.cash))) {
      el('Message').textContent = 'Enter a valid amount within your available balance.';
      return;
    }
    trading = true;
    paint();
  }
  loading = true;
  try {
    if (side && isDevnet()) {
      const link = await predictTrade(market, mode, side, amount);
      el('Message').textContent = 'Confirmed · ';
      appendLink(el('Message'), link);
      historyKey = '';
      return;
    }
    const chain = isDevnet() ? await predictMarket(asset, frame, mode, selectedDevnetMarket) : null;
    if (generation !== id) return;
    if (chain) {
      const previous = market?.chain?.id === chain.chain.id ? market : null;
      market = { ...chain, points: previous?.points ?? [], spot: previous?.spot, open: previous?.open };
      offset = 0;
      if (chain.chain.external) return;
      const response = await fetch('/api/crypto/ticks?asset=BTC');
      const { rows } = await response.json();
      if (generation !== id) return;
      market.points = rows.filter(row => row.t >= chain.start && row.t < chain.end).map(row => [row.t,row.c]);
      market.spot = market.points.at(-1)?.[1];
      if (!market.open) {
        const reference = await fetch('/api/crypto/predict-twap?end=' + chain.start / 1000);
        if (reference.ok) {
          const {price} = await reference.json();
          if (generation === id) market.open = price;
        }
      }
      return;
    }
    const [tradeAsset,tradeFrame,tradeStart] = cashout ? cashout.split(':') : [asset,frame,market?.start];
    const response = await fetch('/api/crypto/market?asset='+tradeAsset+'&frame='+tradeFrame, {
      signal: AbortSignal.timeout(8000),
      ...(side ? {method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({side,action:cashout?'sell':mode.toLowerCase(),amount,start:Number(tradeStart),version:market.account.version,limit:!cashout && side===bookSide?limit:null})} : {})
    });
    const data = await response.json();
    if (generation !== id) return;
    if (!response.ok) throw Error(data.error);
    if (cashout) {
      market = {...market,account:data.account,marks:data.marks};
      el('Message').textContent = 'Cashed out at ' + money(data.account.lastFill.price);
      return;
    }
    if (market?.key !== data.key) el('Message').textContent = '';
    market = data;
    offset = data.now - Date.now();
    if (side) el('Message').textContent = (mode==='Sell'?'Sold all ':'Bought ')+side+' at '+money(data.account.lastFill.price);
  } catch (error) {
    if (generation !== id) return;
    if (side || !market?.chain) el('Message').textContent = error.message;
    if (market && !side) market.prices = null;
  } finally {
    if (generation === id) {
      trading = loading = false;
      paint();
    }
  }
}

function resetMarket() {
  generation++;
  market = null;
  loading = false;
  historyKey = '';
  paint();
  void request();
}

async function refreshWalletControls() {
  const options = await predictWalletChoices();
  const address = await predictWalletAddress();
  const previousIndex = el('WalletChoice').selectedIndex;
  walletOptions = options;
  if (walletAddress !== address) {
    walletAddress = address;
    historyKey = '';
    if (isDevnet() && !trading) resetMarket();
  }
  el('WalletChoice').replaceChildren(...options.map(wallet => new Option(wallet.name)));
  if (!options.length) el('WalletChoice').add(new Option('No wallet detected'));
  else el('WalletChoice').selectedIndex = Math.max(0, Math.min(previousIndex, options.length - 1));
  paint();
}

async function walletAction(action) {
  walletBusy = true;
  paint();
  el('Message').textContent = '';
  try {
    if (action === 'connect') {
      const choices = await predictWalletChoices();
      await connectPredict(walletOptions[el('WalletChoice').selectedIndex] || choices[0]);
    } else if (action === 'disconnect') await disconnectPredict();
    else {
      appendLink(el('Message'), await fundPredict(), 'View Devnet faucet receipt');
      resetMarket();
    }
  } catch (error) {
    el('Message').textContent = error.message;
  } finally {
    walletBusy = false;
    await refreshWalletControls().catch(error => { el('Message').textContent = error.message; });
  }
}
window.addEventListener('predict:header-wallet', () => {
  if (isDevnet() && !trading && !walletBusy) void walletAction(walletAddress ? 'disconnect' : 'connect');
});
window.addEventListener('predict:wallet-change', () => {
  if (isDevnet() && !walletBusy) void refreshWalletControls().catch(() => {});
});

async function fetchCatalog(query, append = false) {
  if (append && catalogRequest) return;
  catalogRequest?.abort();
  const controller = new AbortController();
  catalogRequest = controller;
  el('MarketTitle').textContent = 'Loading Devnet markets…';
  try {
    const params = new URLSearchParams({ q: query, offset: append ? catalogOffset : 0 });
    const response = await fetch('/api/crypto/predict-markets?' + params, { signal: controller.signal });
    const data = await response.json();
    if (catalogRequest !== controller) return;
    if (!response.ok) throw Error(data.error);
    if (!append) {
      const current = el('Catalog').selectedOptions[0];
      el('Catalog').replaceChildren(new Option('PREDICTION BTC 5m/15m', ''));
      if (current?.value && !data.markets.some(row => row.address === current.value)) el('Catalog').append(current);
    }
    for (const row of data.markets) {
      if ([...el('Catalog').options].some(option => option.value === row.address)) continue;
      const status = row.resolved ? 'Resolved' : row.end <= Date.now() ? 'Expired' : 'Open';
      el('Catalog').add(new Option(status + ' · ' + (row.title || row.address), row.address));
    }
    el('Catalog').value = selectedDevnetMarket;
    catalogOffset = data.next;
    catalogQuery = query;
    root.querySelector('[data-catalog-more]').hidden = catalogOffset === null;
    el('MarketTitle').textContent = data.markets.length ? market?.chain?.title ?? '' : 'No Devnet markets match this search.';
  } catch (error) {
    if (!controller.signal.aborted) el('MarketTitle').textContent = error.message;
  } finally { if (catalogRequest === controller) catalogRequest = null; }
}
el('MarketSearch').addEventListener('submit', event => {
  event.preventDefault();
  void fetchCatalog(el('Search').value);
});
el('Catalog').addEventListener('change', () => {
  selectedDevnetMarket = el('Catalog').value;
  el('MarketTitle').textContent = '';
  el('Message').textContent = '';
  resetMarket();
});

function historyRow(text, url) {
  const row = document.createElement('div');
  row.className = 'cm-history-row';
  row.textContent = text;
  if (url) appendLink(row, url, 'Solscan');
  el('HistoryRows').append(row);
}

function renderHistory() {
  for (const button of root.querySelectorAll('[data-history]')) {
    button.setAttribute('aria-pressed', button.dataset.history === historyScope);
  }
  if (historyScope === 'paper') {
    const key = 'paper:' + (isDevnet() ? 'independent' : market?.account?.version ?? 'initial');
    if (historyKey === key) return;
    historyKey = key;
    historyRevision++;
    historyLoading = false;
    historyCursor = undefined;
    el('HistoryRows').replaceChildren();
    el('HistoryMore').hidden = true;
    void loadHistory();
    return;
  }

  const address = historyScope === 'wallet' ? walletAddress : market?.chain?.id || selectedDevnetMarket;
  const key = historyScope + ':' + (address ?? '');
  if (key === historyKey) return;
  historyKey = key;
  historyRevision++;
  historyLoading = false;
  historyCursor = undefined;
  el('HistoryRows').replaceChildren();
  el('HistoryMore').hidden = true;
  if (!address) {
    el('HistoryMessage').textContent = historyScope === 'wallet' ? 'Connect a Devnet wallet to see its trades.'
      : 'Select a Devnet market to see its trades.';
    return;
  }
  void loadHistory(address);
}

async function loadHistory(explicitAddress) {
  const address = explicitAddress ?? (historyScope === 'wallet' ? walletAddress : market?.chain?.id || selectedDevnetMarket);
  if ((!address && historyScope !== 'paper') || historyLoading) return;
  const revision = historyRevision;
  historyLoading = true;
  el('HistoryMore').disabled = true;
  el('HistoryMessage').textContent = historyScope === 'paper' ? 'Loading paper fills…' : 'Loading confirmed Devnet transactions…';
  try {
    if (historyScope === 'paper') {
      const response = await fetch('/api/crypto/fills?offset=' + (historyCursor ?? 0));
      const data = await response.json();
      if (revision !== historyRevision) return;
      if (!response.ok) throw Error(data.error || 'Paper fills unavailable');
      historyCursor = data.next;
      el('HistoryMore').hidden = historyCursor == null;
      for (const fill of data.fills) historyRow([
        new Date(fill.time).toLocaleString(), fill.asset + ' ' + fill.frame,
        fill.action.toUpperCase() + ' ' + fill.side, fill.shares.toFixed(2) + ' shares', money(fill.cash),
      ].join(' · '));
      el('HistoryMessage').textContent = data.fills.length ? 'Saved paper fills across all crypto markets.'
        : 'No more saved paper fills.';
      return;
    }
    const refresh = refreshHistory;
    refreshHistory = false;
    const data = await predictHistory({ address, scope: historyScope, before: historyCursor, refresh });
    if (revision !== historyRevision) return;
    historyCursor = data.before;
    el('HistoryMore').hidden = !historyCursor;
    for (const row of data.rows) historyRow([
      row.timestamp ? new Date(row.timestamp * 1000).toLocaleString() : 'Time unavailable',
      row.action, row.amount, historyScope === 'wallet' ? 'Market ' + row.market : 'Wallet ' + row.wallet,
    ].filter(Boolean).join(' · '), row.url);
    el('HistoryMessage').textContent = data.unavailable ? data.unavailable + ' transaction details unavailable in this page.'
      : data.rows.length ? '' : historyCursor ? 'No swaps or claims in this page. Check older transactions.' : 'No more swaps or claims.';
  } catch (error) {
    if (revision !== historyRevision) return;
    el('HistoryMessage').textContent = error.message || 'History unavailable.';
    el('HistoryMore').hidden = false;
  } finally {
    if (revision === historyRevision) {
      historyLoading = false;
      el('HistoryMore').disabled = false;
    }
  }
}

root.addEventListener('click', e => {
  const b = e.target.closest('button');
  if (!b || trading) return;
  if (b.dataset.history) { historyScope = b.dataset.history; renderHistory(); return; }
  if (b.hasAttribute('data-history-more')) return void loadHistory();
  if (b.hasAttribute('data-history-refresh')) {
    refreshHistory = historyScope !== 'paper';
    historyKey = '';
    renderHistory();
    return;
  }
  if (b.dataset.walletAction) return void walletAction(b.dataset.walletAction);
  if (b.hasAttribute('data-catalog-more')) return void fetchCatalog(catalogQuery, true);
  if (b.dataset.environment) {
    if (selection.environment === b.dataset.environment) return;
    selection.environment = b.dataset.environment;
    historyScope = isDevnet() ? 'market' : 'paper';
    selection.mode = 'Buy';
    limit = null;
    el('Message').textContent = '';
    resetMarket();
    if (isDevnet()) {
      void refreshWalletControls().catch(error => { el('Message').textContent = error.message; });
      void fetchCatalog('');
    }
    return;
  }
  if (b.dataset.cashout) return request(b.dataset.outcome,b.dataset.cashout);
  if (b.dataset.bookSide) { bookSide = b.dataset.bookSide; limit = null; paint(); return; }
  if (b.dataset.positionTab) { positionTab = b.dataset.positionTab; renderPaper(); return; }
  if (b.dataset.depth) {
    selection.mode = b.dataset.order;
    limit = Number(b.dataset.depth);
    el('Message').textContent = bookSide + ' limit set at ' + (limit*100).toFixed(2) + '¢';
    paint();
    return;
  }
  if (b.dataset.side) {
    if (bookSide !== b.dataset.side) { bookSide = b.dataset.side; limit = null; }
    return request(b.dataset.side);
  }
  limit = null;
  const key = Object.keys(b.dataset)[0];
  if (!Object.hasOwn(selection, key)) return;
  if (selection[key] === b.dataset[key]) return;
  selection[key] = b.dataset[key];
  el('Message').textContent = '';
  if (key !== 'mode') {
    selection.mode = 'Buy';
    resetMarket();
  } else {
    paint();
    if (isDevnet()) void request();
  }
});
new ResizeObserver(() => {
  chart();
  if (root.offsetWidth && !live()) request();
}).observe(canvas);
paint();
setInterval(clock,200);
let lastPoll = 0;
setInterval(() => {
  if (!root.offsetWidth || isDevnet() && Date.now() - lastPoll < 6000) return;
  lastPoll = Date.now();
  void request();
},1000);
window.addEventListener('pageshow', () => { if (root.offsetWidth) request(); });
