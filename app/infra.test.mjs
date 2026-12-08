import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PredictionDb } from './db.mjs';
import { EquitiesOracle, corridorsForSpot } from './equities.mjs';
import { anchorDiscriminator, extractAnchorInstructions, getContractsInventory, getSolanaStatus, prepareMemoTransaction, CLUSTERS, CONTRACT_CATALOG, PROGRAM_IDS } from './solana.mjs';

test('PredictionDb persists account balances, positions, and ledger entries across instances', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prediction-db-test-'));
  const dbFile = path.join(tmpDir, 'test.db');

  try {
    const db1 = new PredictionDb(dbFile);
    const def = db1.getAccount('user-a');
    assert.equal(def.cash, 10000);

    db1.saveAccount('user-a', {
      ...def,
      cash: 8750.5,
      cluster: 'devnet',
      bundlesPositions: [{ id: 1, clusterTitle: 'Macro', cost: 250 }],
    });
    db1.appendLedger({
      accountId: 'user-a',
      pillar: 'BUNDLE',
      txType: 'BUNDLE',
      signature: 'sig123',
      cluster: 'devnet',
      onChain: false,
      detail: 'Test bundle order',
      amountTxt: '-$250.00',
    });

    const db2 = new PredictionDb(dbFile);
    const reloaded = db2.getAccount('user-a');
    assert.equal(reloaded.cash, 8750.5);
    assert.equal(reloaded.bundlesPositions.length, 1);
    const ledger = db2.getLedger('user-a', 5);
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0].signature, 'sig123');

    const regs = db2.saveDeployedContract({
      contractKey: 'swing_race',
      cluster: 'testnet',
      programId: PROGRAM_IDS.swing_race,
      deployTx: 'txDemo123',
      sourceSha256: 'abc123',
      deployMode: 'registered',
      deployer: 'HWU3CJ',
    });
    assert.equal(regs.length, 1);
    assert.equal(regs[0].contract_key, 'swing_race');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('EquitiesOracle computes centered corridors and refreshes live or cached US quotes', async () => {
  const corridors = corridorsForSpot(138.81);
  assert.deepEqual(corridors, [[130, 140], [135, 145], [140, 150]]);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prediction-eq-test-'));
  const db = new PredictionDb(path.join(tmpDir, 'eq.db'));
  try {
    const oracle = new EquitiesOracle(db);
    const snap = await oracle.refresh(true);
    assert.equal(snap.ok, true);
    assert.ok(snap.quotes.NVDA.spot > 0);
    assert.ok(snap.quotes.TSLA.pythFeedId.length === 64);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Solana RPC module computes valid Anchor discriminators and builds real Devnet transactions', async () => {
  const disc = anchorDiscriminator('create_bundle');
  assert.equal(disc.length, 8);
  assert.ok(CLUSTERS.devnet.rpc.includes('devnet.solana.com'));
  assert.ok(PROGRAM_IDS.memo.startsWith('MemoSq4'));

  const status = await getSolanaStatus('devnet');
  if (status.ok) {
    assert.ok(status.slot > 0);
    assert.ok(status.blockhash.length > 20);
    const tx = await prepareMemoTransaction({
      cluster: 'devnet',
      action: 'BUNDLE',
      payload: { test: true },
    });
    assert.equal(tx.ok, true);
    assert.ok(tx.txBase64.length > 50);
    assert.equal(tx.anchorIx, 'create_bundle');
    assert.equal(tx.anchorDiscriminatorHex.length, 16);
  }

  assert.equal(CONTRACT_CATALOG.length, 4);
  const inv = await getContractsInventory('devnet');
  assert.equal(inv.ok, true);
  assert.equal(inv.contracts.length, 4);
  for (const c of inv.contracts) {
    assert.ok(c.source.length > 500, `${c.key} source present`);
    assert.ok(c.instructions.length >= 4, `${c.key} instructions extracted`);
  }
  assert.equal(inv.evmContracts.length, 3);
  const extracted = extractAnchorInstructions('#[program]\npub mod demo { pub fn init_x() {} pub fn settle_y() {} }');
  assert.deepEqual(extracted.map((x) => x.name), ['init_x', 'settle_y']);
});
