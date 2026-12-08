import { predictionMarkets } from './predict-markets.mjs';
import { twap } from './predict-twap.mjs';
import { cryptoApi, configureCryptoPortfolio } from './binance.mjs';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SwingMarketHub } from './swing-hub.js';
import { lintMarketRules } from './exchange-engine.js';
import { PredictionDb } from './db.mjs';
import { EquitiesOracle } from './equities.mjs';
import {
  CONTRACT_CATALOG,
  getContractsInventory,
  getSolanaStatus,
  prepareMemoTransaction,
  requestTestSolAirdrop,
  verifyProgramOnChain,
} from './solana.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 4173);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.svg': 'image/svg+xml',
};

const SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' wss://data-stream.binance.vision wss://stream.binance.com:9443 https://api.devnet.solana.com https://api.testnet.solana.com https://api.mainnet-beta.solana.com https://pm-amm-devnet.vercel.app; object-src 'none'; frame-ancestors 'none'; base-uri 'self'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
};

const db = new PredictionDb(process.env.PREDICTION_DB_PATH || undefined);
configureCryptoPortfolio(db);
const equitiesOracle = new EquitiesOracle(db);
equitiesOracle.refresh().catch(() => {});
const hub = new SwingMarketHub();
let lastTerminalSyncMs = 0;

// Keep SwingMarketHub live when no /terminal.html tab is actively pushing 1s ticks
setInterval(() => {
  if (Date.now() - lastTerminalSyncMs <= 2500) return;
  const stepVol = hub.asset === 'BTC' ? 18 : hub.asset === 'ETH' ? 1.1 : 0.05;
  const nextSpot = Math.max(1, Number((hub.livePrice + (Math.random() - 0.49) * stepVol).toFixed(2)));
  hub.timeRemaining = hub.timeRemaining <= 1 ? hub.timeframe : hub.timeRemaining - 1;
  hub.recordSpotPrice(nextSpot);
}, 1000);

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1_000_000) reject(new Error('Body too large'));
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(e);
      }
    });
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': MIME['.json'], ...SECURITY_HEADERS });
  res.end(JSON.stringify(data));
}

const server = http.createServer(async (req, res) => {
  const urlPath = (req.url || '/').split('?')[0];

  try {
    if (urlPath === '/favicon.ico') return res.writeHead(204).end();
    if (urlPath.startsWith('/api/crypto/')) {
      if (urlPath === '/api/crypto/predict' && req.method === 'GET') {
        return sendJson(res, 200, { authority: process.env.PREDICT_AUTHORITY || '', cluster: process.env.PREDICT_CLUSTER || 'devnet' });
      }
      if (urlPath === '/api/crypto/predict-markets' && req.method === 'GET') {
        const { searchParams } = new URL(req.url, 'http://localhost');
        const query = (searchParams.get('q') || '').trim().toLowerCase().slice(0, 100);
        const offset = Number(searchParams.get('offset') || '0');
        if (!Number.isSafeInteger(offset) || offset < 0) return sendJson(res, 400, { error: 'Invalid market offset' });
        try {
          return sendJson(res, 200, await predictionMarkets({ query, offset }));
        } catch {
          return sendJson(res, 503, { error: 'The Devnet market index is unavailable. Retry shortly.' });
        }
      }
      if (urlPath === '/api/crypto/predict-twap' && req.method === 'GET' && process.env.PREDICT_AUTHORITY) {
        const end = Number(new URL(req.url, 'http://localhost').searchParams.get('end'));
        if (!Number.isSafeInteger(end) || end <= 60 || end >= Math.floor(Date.now()/1000)) {
          return sendJson(res, 400, { error: 'Invalid TWAP boundary' });
        }
        return sendJson(res, 200, { price: await twap(end) });
      }
      return sendJson(res, 200, await cryptoApi(req, res, readJsonBody));
    }
    if (urlPath === '/api/equities/quotes' && req.method === 'GET') {
      const reqUrl = new URL(req.url, 'http://localhost');
      const force = reqUrl.searchParams.get('force') === '1';
      return sendJson(res, 200, await equitiesOracle.refresh(force));
    }
    if (urlPath === '/api/solana/status' && req.method === 'GET') {
      const reqUrl = new URL(req.url, 'http://localhost');
      const cluster = reqUrl.searchParams.get('cluster') || 'devnet';
      const wallet = reqUrl.searchParams.get('wallet') || null;
      const overrides = {};
      for (const row of db.getDeployedContracts()) {
        if (row.cluster === cluster) overrides[row.contract_key] = row.program_id;
      }
      return sendJson(res, 200, await getSolanaStatus(cluster, wallet, overrides));
    }
    if (urlPath === '/api/contracts' && req.method === 'GET') {
      const reqUrl = new URL(req.url, 'http://localhost');
      const cluster = reqUrl.searchParams.get('cluster') || 'devnet';
      const wallet = reqUrl.searchParams.get('wallet') || null;
      return sendJson(res, 200, await getContractsInventory(cluster, db, wallet));
    }
    if (urlPath === '/api/contracts/so' && req.method === 'GET') {
      const reqUrl = new URL(req.url, 'http://localhost');
      const key = reqUrl.searchParams.get('key') || '';
      const meta = CONTRACT_CATALOG.find((c) => c.key === key);
      if (!meta) return sendJson(res, 404, { ok: false, error: 'Unknown contract key' });
      const soPath = path.resolve(__dirname, '..', meta.soRel);
      if (!fs.existsSync(soPath)) {
        return sendJson(res, 404, { ok: false, error: `${meta.soRel} not built yet. Run anchor build or pick a local .so file.` });
      }
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', ...SECURITY_HEADERS });
      fs.createReadStream(soPath).pipe(res);
      return;
    }
    if (urlPath === '/api/prediction/state' && req.method === 'GET') {
      const reqUrl = new URL(req.url, 'http://localhost');
      const accountId = reqUrl.searchParams.get('accountId') || 'default';
      return sendJson(res, 200, {
        ok: true,
        dbPath: 'app/data/prediction.db',
        state: db.getAccount(accountId),
        ledger: db.getLedger(accountId, 30),
      });
    }
    if (urlPath === '/api/swing/state' && req.method === 'GET') {
      return sendJson(res, 200, hub.snapshot());
    }

    if (urlPath === '/api/tax.csv' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': MIME['.csv'],
        'Content-Disposition': 'attachment; filename="swingmarket-tax-ledger.csv"',
        ...SECURITY_HEADERS,
      });
      return res.end(hub.exportTaxCsv());
    }

    if (req.method === 'POST') {
      const body = await readJsonBody(req);

      if (urlPath === '/api/prediction/state') {
        const accountId = body.accountId || 'default';
        const saved = db.saveAccount(accountId, { ...body.state, crypto: db.getAccount(accountId).crypto });
        if (body.ledgerEntry) {
          db.appendLedger({ accountId, ...body.ledgerEntry });
        }
        return sendJson(res, 200, { ok: true, state: saved, ledger: db.getLedger(accountId, 30) });
      }

      if (urlPath === '/api/solana/tx/prepare') {
        const built = await prepareMemoTransaction(body);
        return sendJson(res, 200, built);
      }

      if (urlPath === '/api/contracts/register') {
        const cluster = body.cluster === 'testnet' ? 'testnet' : 'devnet';
        const contractKey = String(body.contractKey || '');
        if (!CONTRACT_CATALOG.some((c) => c.key === contractKey)) {
          return sendJson(res, 400, { ok: false, error: 'Invalid contractKey' });
        }
        const check = await verifyProgramOnChain(cluster, body.programId);
        db.saveDeployedContract({
          contractKey,
          cluster,
          programId: check.programId,
          deployTx: String(body.deployTx || ''),
          sourceSha256: String(body.sourceSha256 || ''),
          deployMode: String(body.deployMode || (check.executable ? 'wallet_bpf' : 'registered')),
          deployer: String(body.deployer || ''),
        });
        const inventory = await getContractsInventory(cluster, db, body.deployer || null);
        return sendJson(res, 200, { ok: true, verification: check, inventory });
      }

      if (urlPath === '/api/contracts/airdrop') {
        return sendJson(res, 200, await requestTestSolAirdrop(body.cluster, body.wallet, body.sol || 1));
      }

      if (urlPath === '/api/swing/sync') {
        lastTerminalSyncMs = Date.now();
        hub.syncRoundProgress(body);
        return sendJson(res, 200, { ok: true, state: hub.snapshot() });
      }

      if (urlPath === '/api/swing/terminal-sync') {
        lastTerminalSyncMs = Date.now();
        const assetShort = String(body.assetKey || 'BTCUSDT').replace('USDT', '');
        if (assetShort === 'BTC' || assetShort === 'ETH' || assetShort === 'SOL') {
          hub.asset = assetShort;
        }
        if (typeof body.roundNum === 'number') hub.roundNumber = body.roundNum;
        if (typeof body.phaseTimer === 'number') hub.timeRemaining = body.phaseTimer;
        if (typeof body.anchorPrice === 'number' && hub.upMoves === 0 && hub.downMoves === 0) {
          hub.anchorPrice = body.anchorPrice;
        }
        if (typeof body.livePrice === 'number') {
          hub.recordSpotPrice(body.livePrice);
        }
        if (typeof body.wallet === 'number') hub.wallet = body.wallet;
        return sendJson(res, 200, { ok: true });
      }

      if (urlPath === '/api/swing/order') {
        const result = hub.placeSwingOrder(body);
        return sendJson(res, 200, { ok: true, result, state: hub.snapshot() });
      }

      if (urlPath === '/api/swing/sell') {
        const result = hub.sellPositionEarly(Number(body.positionId));
        return sendJson(res, 200, { ok: true, result, state: hub.snapshot() });
      }

      if (urlPath === '/api/swing/settle' || urlPath === '/api/swing/reset') {
        return sendJson(res, 403, { error: 'Automatic settlement only' });
      }

      if (urlPath === '/api/swing/mm') {
        hub.toggleMmDeadMansSwitch(body.active);
        return sendJson(res, 200, { ok: true, state: hub.snapshot() });
      }

      if (urlPath === '/api/swing/bundle') {
        if (typeof body.rho === 'number') hub.bundleRho = body.rho;
        const result = hub.priceAndBuyBundle({
          rho: hub.bundleRho,
          stake: body.stake ? Number(body.stake) : undefined,
          selectedIndices: body.selectedIndices,
        });
        return sendJson(res, 200, { ok: true, result, state: hub.snapshot() });
      }

      if (urlPath === '/api/swing/scalar') {
        const sPos = hub.buyScalarStepRange(body);
        return sendJson(res, 200, { ok: true, sPos, state: hub.snapshot() });
      }

      if (urlPath === '/api/swing/conditional') {
        const cond = hub.addConditional(body);
        return sendJson(res, 200, { ok: true, cond, state: hub.snapshot() });
      }

      if (urlPath === '/api/swing/creator/lint') {
        return sendJson(res, 200, lintMarketRules(body.title, body.rules, body.sourceUrl));
      }

      if (urlPath === '/api/swing/creator/create') {
        const out = hub.createCustomStepMarket(body);
        return sendJson(res, 200, { ...out, state: hub.snapshot() });
      }

      if (urlPath === '/api/swing/whitelist') {
        hub.whitelistRequests.unshift({
          address: body.address || '0x742d35Cc6634C0532925a3b844Bc454e4438f44e',
          unlockAt: new Date(Date.now() + 48 * 3600 * 1000).toISOString(),
          status: '48h_TIMELOCK_PENDING',
        });
        return sendJson(res, 200, { ok: true, state: hub.snapshot() });
      }

      if (urlPath === '/api/swing/compliance') {
        hub.jurisdictionMode = body.mode || hub.jurisdictionMode;
        return sendJson(res, 200, { ok: true, state: hub.snapshot() });
      }
    }
  } catch (err) {
    return sendJson(res, 400, { ok: false, error: err.message || 'Bad request' });
  }

  // Serve browser IIFE bundle of @solana/web3.js cleanly under strict CSP 'self'
  if (urlPath === '/vendor/solana-web3.min.js' && req.method === 'GET') {
    const bundlePath = path.resolve(__dirname, '../node_modules/@solana/web3.js/lib/index.iife.min.js');
    if (fs.existsSync(bundlePath)) {
      res.writeHead(200, { 'Content-Type': MIME['.js'], ...SECURITY_HEADERS });
      fs.createReadStream(bundlePath).pipe(res);
      return;
    }
  }

  // Static files
  const relPath = ['/', '/crypto', '/crypto/'].includes(urlPath) ? 'index.html' : urlPath.replace(/^\/+/, '');
  const fullPath = path.resolve(__dirname, relPath);

  if (!fullPath.startsWith(__dirname + path.sep) || !MIME[path.extname(fullPath)] || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS });
    res.end('Not found');
    return;
  }

  const ext = path.extname(fullPath);
  res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', ...SECURITY_HEADERS });
  fs.createReadStream(fullPath).pipe(res);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`SWINGMARKET unified engine running at http://127.0.0.1:${PORT}`);
});
