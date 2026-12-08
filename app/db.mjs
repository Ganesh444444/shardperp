import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, 'data');
export const DEFAULT_DB_PATH = path.join(DATA_DIR, 'prediction.db');

function toHexLiteral(value) {
  return `X'${Buffer.from(String(value), 'utf8').toString('hex')}'`;
}

function sqlText(value) {
  return `CAST(${toHexLiteral(value)} AS TEXT)`;
}

export class PredictionDb {
  constructor(dbPath = DEFAULT_DB_PATH) {
    this.dbPath = dbPath;
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.init();
  }

  exec(sql) {
    return execFileSync('sqlite3', [this.dbPath, sql], {
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
    });
  }

  queryJson(sql) {
    const out = execFileSync('sqlite3', ['-json', this.dbPath, sql], {
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
    }).trim();
    return out ? JSON.parse(out) : [];
  }

  init() {
    this.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY,
        cash REAL NOT NULL,
        start_cash REAL NOT NULL,
        wallet_addr TEXT,
        cluster TEXT NOT NULL DEFAULT 'devnet',
        x_handle TEXT NOT NULL DEFAULT '@you_testnet',
        user_trades INTEGER NOT NULL DEFAULT 0,
        settled_trades INTEGER NOT NULL DEFAULT 0,
        user_wins INTEGER NOT NULL DEFAULT 0,
        state_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ledger (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        account_id TEXT NOT NULL,
        pillar TEXT NOT NULL,
        tx_type TEXT NOT NULL,
        signature TEXT NOT NULL,
        cluster TEXT NOT NULL,
        on_chain INTEGER NOT NULL DEFAULT 0,
        detail TEXT NOT NULL,
        amount_txt TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS equities_cache (
        symbol TEXT PRIMARY KEY,
        price REAL NOT NULL,
        prev_close REAL NOT NULL,
        change_pct REAL NOT NULL,
        market_state TEXT NOT NULL,
        exchange TEXT NOT NULL,
        pyth_feed_id TEXT NOT NULL,
        market_time INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS deployed_contracts (
        contract_key TEXT NOT NULL,
        cluster TEXT NOT NULL,
        program_id TEXT NOT NULL,
        deploy_tx TEXT NOT NULL DEFAULT '',
        source_sha256 TEXT NOT NULL DEFAULT '',
        deploy_mode TEXT NOT NULL DEFAULT 'registered',
        deployer TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (contract_key, cluster)
      );
    `);
  }

  getAccount(accountId = 'default') {
    const rows = this.queryJson(
      `SELECT id, cash, start_cash, wallet_addr, cluster, x_handle, user_trades, settled_trades, user_wins, state_json, updated_at
       FROM accounts WHERE id = ${sqlText(accountId)} LIMIT 1;`
    );
    if (!rows.length) {
      const initial = {
        cash: 10000.0,
        startCash: 10000.0,
        walletAddr: null,
        cluster: 'devnet',
        xHandle: '@you_testnet',
        userTrades: 0,
        settledTrades: 0,
        userWins: 0,
        equitiesPositions: [],
        swingPositions: [],
        eventPositions: [],
        bundlesPositions: [],
        nettedVaults: [],
        marketOdds: {},
        history: [],
        txFeed: [],
      };
      this.saveAccount(accountId, initial);
      return initial;
    }
    const row = rows[0];
    let parsed = {};
    try {
      parsed = JSON.parse(row.state_json);
    } catch {
      parsed = {};
    }
    return {
      cash: Number(row.cash),
      startCash: Number(row.start_cash),
      walletAddr: row.wallet_addr || null,
      cluster: row.cluster || 'devnet',
      xHandle: row.x_handle || '@you_testnet',
      userTrades: Number(row.user_trades || 0),
      settledTrades: Number(row.settled_trades || 0),
      userWins: Number(row.user_wins || 0),
      equitiesPositions: parsed.equitiesPositions || [],
      swingPositions: parsed.swingPositions || [],
      eventPositions: parsed.eventPositions || [],
      bundlesPositions: parsed.bundlesPositions || [],
      nettedVaults: parsed.nettedVaults || [],
      marketOdds: parsed.marketOdds || {},
      history: parsed.history || [],
      txFeed: parsed.txFeed || [],
      crypto: parsed.crypto || null,
      updatedAt: Number(row.updated_at || Date.now()),
    };
  }

  saveAccount(accountId = 'default', state) {
    const now = Date.now();
    const stateJson = JSON.stringify({
      equitiesPositions: (state.equitiesPositions || []).slice(0, 100),
      swingPositions: (state.swingPositions || []).slice(0, 100),
      eventPositions: (state.eventPositions || []).slice(0, 100),
      bundlesPositions: (state.bundlesPositions || []).slice(0, 100),
      nettedVaults: (state.nettedVaults || []).slice(0, 100),
      marketOdds: state.marketOdds || {},
      history: (state.history || []).slice(0, 50),
      txFeed: (state.txFeed || []).slice(0, 40),
      crypto: state.crypto || null,
    });
    const cash = Number.isFinite(Number(state.cash)) ? Number(state.cash) : 10000.0;
    const startCash = Number.isFinite(Number(state.startCash)) ? Number(state.startCash) : 10000.0;
    const walletExpr = state.walletAddr ? sqlText(state.walletAddr) : 'NULL';
    const cluster = state.cluster || 'devnet';
    const xHandle = state.xHandle || '@you_testnet';
    const userTrades = Number(state.userTrades || 0) | 0;
    const settledTrades = Number(state.settledTrades || 0) | 0;
    const userWins = Number(state.userWins || 0) | 0;

    this.exec(`
      INSERT INTO accounts (id, cash, start_cash, wallet_addr, cluster, x_handle, user_trades, settled_trades, user_wins, state_json, updated_at)
      VALUES (${sqlText(accountId)}, ${cash}, ${startCash}, ${walletExpr}, ${sqlText(cluster)}, ${sqlText(xHandle)}, ${userTrades}, ${settledTrades}, ${userWins}, ${sqlText(stateJson)}, ${now})
      ON CONFLICT(id) DO UPDATE SET
        cash = excluded.cash,
        start_cash = excluded.start_cash,
        wallet_addr = excluded.wallet_addr,
        cluster = excluded.cluster,
        x_handle = excluded.x_handle,
        user_trades = excluded.user_trades,
        settled_trades = excluded.settled_trades,
        user_wins = excluded.user_wins,
        state_json = excluded.state_json,
        updated_at = excluded.updated_at;
    `);
    return this.getAccount(accountId);
  }

  appendLedger({ accountId = 'default', pillar, txType, signature, cluster, onChain = false, detail, amountTxt }) {
    const now = Date.now();
    this.exec(`
      INSERT INTO ledger (account_id, pillar, tx_type, signature, cluster, on_chain, detail, amount_txt, created_at)
      VALUES (${sqlText(accountId)}, ${sqlText(pillar)}, ${sqlText(txType)}, ${sqlText(signature)}, ${sqlText(cluster)}, ${onChain ? 1 : 0}, ${sqlText(detail)}, ${sqlText(amountTxt)}, ${now});
    `);
  }

  getLedger(accountId = 'default', limit = 30) {
    return this.queryJson(
      `SELECT pillar, tx_type, signature, cluster, on_chain, detail, amount_txt, created_at
       FROM ledger WHERE account_id = ${sqlText(accountId)} ORDER BY id DESC LIMIT ${Number(limit) | 0};`
    );
  }

  saveEquitiesQuotes(quotesMap) {
    const now = Date.now();
    const stmts = Object.entries(quotesMap).map(([sym, q]) => `
      INSERT INTO equities_cache (symbol, price, prev_close, change_pct, market_state, exchange, pyth_feed_id, market_time, updated_at)
      VALUES (${sqlText(sym)}, ${Number(q.spot)}, ${Number(q.open)}, ${Number(q.changePct)}, ${sqlText(q.marketState)}, ${sqlText(q.exchange)}, ${sqlText(q.pythFeedId)}, ${Number(q.marketTime || 0)}, ${now})
      ON CONFLICT(symbol) DO UPDATE SET
        price = excluded.price,
        prev_close = excluded.prev_close,
        change_pct = excluded.change_pct,
        market_state = excluded.market_state,
        exchange = excluded.exchange,
        pyth_feed_id = excluded.pyth_feed_id,
        market_time = excluded.market_time,
        updated_at = excluded.updated_at;
    `).join('\n');
    if (stmts) this.exec(stmts);
  }

  getCachedEquities() {
    return this.queryJson('SELECT * FROM equities_cache ORDER BY symbol ASC;');
  }

  getDeployedContracts() {
    return this.queryJson(
      `SELECT contract_key, cluster, program_id, deploy_tx, source_sha256, deploy_mode, deployer, updated_at
       FROM deployed_contracts ORDER BY updated_at DESC;`
    );
  }

  saveDeployedContract({
    contractKey,
    cluster,
    programId,
    deployTx = '',
    sourceSha256 = '',
    deployMode = 'registered',
    deployer = '',
  }) {
    const now = Date.now();
    this.exec(`
      INSERT INTO deployed_contracts (contract_key, cluster, program_id, deploy_tx, source_sha256, deploy_mode, deployer, updated_at)
      VALUES (${sqlText(contractKey)}, ${sqlText(cluster)}, ${sqlText(programId)}, ${sqlText(deployTx)}, ${sqlText(sourceSha256)}, ${sqlText(deployMode)}, ${sqlText(deployer)}, ${now})
      ON CONFLICT(contract_key, cluster) DO UPDATE SET
        program_id = excluded.program_id,
        deploy_tx = excluded.deploy_tx,
        source_sha256 = excluded.source_sha256,
        deploy_mode = excluded.deploy_mode,
        deployer = excluded.deployer,
        updated_at = excluded.updated_at;
    `);
    return this.getDeployedContracts();
  }
}
