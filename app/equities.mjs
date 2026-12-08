const EQUITIES_CATALOG = {
  NVDA: {
    name: 'NVIDIA Corp',
    fallbackSpot: 138.81,
    fallbackOpen: 150.57,
    pythFeedId: 'b1073854ed24cbc755dc527418f52b7d271f6cc967bbf8d8129112b18860a593',
  },
  TSLA: {
    name: 'Tesla Inc',
    fallbackSpot: 410.65,
    fallbackOpen: 424.75,
    pythFeedId: '16dad506d7db8da01c87581c87ca897a012a153557d4d578c3b9c9e1bc0632f1',
  },
  AAPL: {
    name: 'Apple Inc',
    fallbackSpot: 345.87,
    fallbackOpen: 346.84,
    pythFeedId: '49f6b65cb1de6b10eaf75e7c03ca029c306d0357e91b5311b175084a5ad55688',
  },
  META: {
    name: 'Meta Platforms',
    fallbackSpot: 625.70,
    fallbackOpen: 627.52,
    pythFeedId: '78a3e3b8e676a8f73c439f5d749737034b139bbbe899ba5775216fba596607fe',
  },
  PLTR: {
    name: 'Palantir Tech',
    fallbackSpot: 177.92,
    fallbackOpen: 181.77,
    pythFeedId: '11a70634863ddffb71f2b11f2cff29f73f3db8f6d0b78c49f2b5f4ad36e885f0',
  },
};

export function corridorsForSpot(spot) {
  const step = 5;
  const width = 10;
  const center = Math.round(spot / step) * step;
  return [
    [center - width, center],
    [center - step, center + step],
    [center, center + width],
  ];
}

async function fetchYahooQuote(sym) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${sym}?interval=1m&range=1d`;
  const resp = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0' },
    signal: AbortSignal.timeout(4000),
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const data = await resp.json();
  const result = data?.chart?.result?.[0];
  const meta = result?.meta;
  const closes = result?.indicators?.quote?.[0]?.close ?? [];
  const points = (result?.timestamp ?? []).flatMap((t, i) =>
    Number.isFinite(t) && Number.isFinite(closes[i]) ? [[t * 1000, closes[i]]] : []);
  if (!meta || !Number.isFinite(meta.regularMarketPrice)) {
    throw new Error(`Invalid quote payload for ${sym}`);
  }
  const spot = Number(meta.regularMarketPrice.toFixed(2));
  const open = Number((meta.chartPreviousClose ?? meta.previousClose ?? spot).toFixed(2));
  const changePct = Number(
    (
      Number.isFinite(meta.regularMarketChangePercent)
        ? meta.regularMarketChangePercent
        : open > 0
          ? ((spot - open) / open) * 100
          : 0
    ).toFixed(2)
  );
  const tradingPeriod = meta.currentTradingPeriod?.regular;
  const now = Date.now()/1000;
  const isRegular = tradingPeriod && tradingPeriod.start <= now && now < tradingPeriod.end;
  return {
    spot,
    open,
    changePct,
    points,
    marketState: meta.marketState || (isRegular ? 'REGULAR' : 'CLOSED'),
    exchange: meta.fullExchangeName || meta.exchangeName || 'NASDAQ',
    marketTime: Number(meta.regularMarketTime || Math.floor(Date.now() / 1000)),
  };
}

export class EquitiesOracle {
  constructor(db) {
    this.db = db;
    this.lastFetchMs = 0;
    this.ttlMs = 5000;
    this.inFlight = null;
    this.lastSource = 'CACHE';
    this.quotes = this.seedFromDbOrFallback();
  }

  seedFromDbOrFallback() {
    const cached = {};
    try {
      for (const row of this.db.getCachedEquities()) cached[row.symbol] = row;
    } catch (_) {}
    const out = {};
    for (const [sym, cfg] of Object.entries(EQUITIES_CATALOG)) {
      const c = cached[sym];
      const spot = c ? Number(c.price) : cfg.fallbackSpot;
      const open = c ? Number(c.prev_close) : cfg.fallbackOpen;
      const changePct = c ? Number(c.change_pct) : Number((((spot - open) / open) * 100).toFixed(2));
      out[sym] = {
        name: cfg.name,
        spot,
        open,
        changePct,
        marketState: c?.market_state || 'CACHED',
        exchange: c?.exchange || 'NASDAQ',
        pythFeedId: cfg.pythFeedId,
        marketTime: Number(c?.market_time || 0),
        corridors: corridorsForSpot(spot),
      };
    }
    return out;
  }

  async refresh(force = false) {
    const now = Date.now();
    if (!force && now - this.lastFetchMs < this.ttlMs) return this.snapshot();
    if (this.inFlight) return this.inFlight;

    this.inFlight = (async () => {
      const syms = Object.keys(EQUITIES_CATALOG);
      const settled = await Promise.allSettled(syms.map((s) => fetchYahooQuote(s)));
      let liveCount = 0;
      const updated = {};
      settled.forEach((res, idx) => {
        const sym = syms[idx];
        const cfg = EQUITIES_CATALOG[sym];
        if (res.status === 'fulfilled') {
          liveCount += 1;
          updated[sym] = {
            name: cfg.name,
            ...res.value,
            pythFeedId: cfg.pythFeedId,
            corridors: corridorsForSpot(res.value.spot),
          };
        } else {
          updated[sym] = {
            ...this.quotes[sym],
            marketState: 'CACHED',
          };
        }
      });
      this.quotes = updated;
      this.lastFetchMs = Date.now();
      if (liveCount > 0) {
        this.lastSource = 'LIVE NASDAQ (YAHOO FINANCE) + PYTH FEED MAP';
        try {
          this.db.saveEquitiesQuotes(this.quotes);
        } catch (_) {}
      } else {
        this.lastSource = 'SQLITE CACHE (UPSTREAM OFFLINE)';
      }
      this.inFlight = null;
      return this.snapshot();
    })();

    return this.inFlight;
  }

  snapshot() {
    return {
      ok: true,
      source: this.lastSource,
      fetchedAt: this.lastFetchMs || Date.now(),
      quotes: this.quotes,
    };
  }
}
