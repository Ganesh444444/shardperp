export function closedKline(k, symbol) {
  if (k?.x !== true || k.s !== symbol || (k.i && k.i !== '1s')) return null;
  return {t: k.t, o: +k.o, h: +k.h, l: +k.l, c: +k.c};
}

export function parseAggTrade(msg, symbol) {
  if (!msg || msg.e !== 'aggTrade' || msg.s !== symbol) return null;
  const price = +msg.p;
  const t = Number(msg.T || msg.E || 0);
  if (!Number.isFinite(price) || price <= 0 || !Number.isSafeInteger(t) || t <= 0) return null;
  return { t, price };
}

// Both transports must pass the same timestamp gate, including backfilled rows.
export function candleQueue(emit) {
  let last = null;
  const pending = new Map();
  return {
    get next() { return last === null ? null : last + 1000; },
    get gap() { return pending.size > 0; },
    get pendingSize() { return pending.size; },
    get maxPending() { return pending.size ? Math.max(...pending.keys()) : null; },
    // Skip empty zero-volume Binance seconds once REST history confirms newer candles exist.
    drainThrough(limitTs) {
      if (last === null || !Number.isSafeInteger(limitTs)) return;
      while (last < limitTs && pending.size > 0) {
        last += 1000;
        const entry = pending.get(last);
        if (entry) {
          pending.delete(last);
          emit(entry.c, entry.source);
        }
      }
    },
    push(c, source) {
      if (!c || !Number.isSafeInteger(c.t) || c.t % 1000 !== 0 ||
          ![c.o,c.h,c.l,c.c].every(n => Number.isFinite(n) && n > 0) ||
          c.t <= last || pending.has(c.t)) return;
      if (last === null) last = c.t - 1000;
      if (c.t > last + 900000) return;
      pending.set(c.t, {c, source});
      while (pending.has(last + 1000)) {
        last += 1000;
        const entry = pending.get(last);
        pending.delete(last);
        emit(entry.c, entry.source);
      }
    }
  };
}

export function subscribe(symbol, onClose, status, onLiveTick) {
  let stopped = false;
  let socket, timeout, retry, tradeSocket, tradeTimeout, tradeRetry;
  let polling = false, last = 0, lastSocket = 0, lastTrade = 0;
  const stream = symbol.toLowerCase() + '@kline_1s';
  const tradeStream = symbol.toLowerCase() + '@aggTrade';
  const hosts = ['data-stream.binance.vision', 'stream.binance.com:9443'];

  const queue = candleQueue((c, source) => {
    last = c.t;
    const liveAge = Date.now() - Math.max(last, lastTrade);
    status(liveAge <= 5000 ? (lastTrade && Date.now() - lastTrade <= 5000 ? `${source}+AGG` : source) : 'STALE');
    onClose(c);
  });

  function accept(c, source) {
    if (stopped || !c || c.t > Date.now() + 2500 || (!last && Date.now() - c.t > 5000)) return;
    queue.push(c, source);
    if (queue.gap && source === 'WS') relay();
  }

  async function relay() {
    if (polling || stopped) return;
    polling = true;
    try {
      const expectedNext = queue.next;
      const since = expectedNext === null ? '' : '&since=' + expectedNext;
      const response = await fetch('/api/crypto/ticks?asset=' + symbol.slice(0,-4) + since,
        {signal: AbortSignal.timeout(6000)});
      const {rows} = await response.json();
      for (const c of last ? rows : rows.slice(-1)) accept(c,'RELAY');
      // Only skip seconds absent from otherwise newer REST history.
      if (expectedNext !== null && !rows.some(r => r.t === expectedNext)) {
        if (rows.some(r => r.t > expectedNext)) {
          queue.drainThrough(Math.max(...rows.map(r => r.t)));
        
        }
      }
    } catch { /* The watchdog retries if the relay is offline. */ }
    finally { polling = false; }
  }

  function connect(index) {
    if (stopped) return;
    function fail() {
      clearTimeout(timeout);
      if (socket) {
        socket.onerror = socket.onclose = socket.onmessage = null;
        socket.close();
        socket = null;
      }
      if (!index) connect(1);
      else retry = setTimeout(() => connect(0), 30000);
    }
    try { socket = new WebSocket('wss://' + hosts[index] + '/ws/' + stream); }
    catch { fail(); return; }
    socket.onclose = socket.onerror = fail;
    timeout = setTimeout(fail, 4500);
    socket.onmessage = event => {
      let k;
      try { k = JSON.parse(event.data).k; } catch { return; }
      if (k && k.x === false && k.s === symbol && (!k.i || k.i === '1s') && onLiveTick) {
        onLiveTick({ t: k.t, price: +k.c, kline: { t: k.t, o: +k.o, h: +k.h, l: +k.l, c: +k.c }, source: 'KLINE' });
      }
      const candle = closedKline(k, symbol);
      if (!candle) return;
      clearTimeout(timeout);
      timeout = setTimeout(fail, 4500);
      lastSocket = Date.now();
      accept(candle, 'WS');
    };
  }

  function connectTrades(index) {
    if (stopped || !onLiveTick) return;
    function failTrade() {
      clearTimeout(tradeTimeout);
      if (tradeSocket) {
        tradeSocket.onerror = tradeSocket.onclose = tradeSocket.onmessage = null;
        tradeSocket.close();
        tradeSocket = null;
      }
      if (!index) connectTrades(1);
      else tradeRetry = setTimeout(() => connectTrades(0), 15000);
    }
    try { tradeSocket = new WebSocket('wss://' + hosts[index] + '/ws/' + tradeStream); }
    catch { failTrade(); return; }
    tradeSocket.onclose = tradeSocket.onerror = failTrade;
    tradeTimeout = setTimeout(failTrade, 12000);
    tradeSocket.onmessage = event => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      const trade = parseAggTrade(msg, symbol);
      if (!trade) return;
      clearTimeout(tradeTimeout);
      tradeTimeout = setTimeout(failTrade, 12000);
      const firstTrade = lastTrade === 0;
      lastTrade = Date.now();
      if (firstTrade || Date.now() - last > 5000) status('AGG');
      onLiveTick({ t: trade.t, price: trade.price, source: 'AGG' });
    };
  }

  connect(0);
  connectTrades(0);
  relay();
  const watchdog = setInterval(() => {
    if (queue.gap || Date.now() - lastSocket > 1800 || Date.now() - last > 4000) relay();
    if (Date.now() - Math.max(last, lastTrade) > 5000) status('STALE');
  }, 1000);
  return () => {
    stopped = true;
    clearInterval(watchdog);
    clearTimeout(retry);
    clearTimeout(timeout);
    clearTimeout(tradeRetry);
    clearTimeout(tradeTimeout);
    if (socket) {
      socket.onerror = socket.onclose = socket.onmessage = null;
      socket.close();
    }
    if (tradeSocket) {
      tradeSocket.onerror = tradeSocket.onclose = tradeSocket.onmessage = null;
      tradeSocket.close();
    }
  };
}
