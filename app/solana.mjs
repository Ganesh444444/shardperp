import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
} from '@solana/web3.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

export const CLUSTERS = {
  devnet: {
    name: 'Solana Devnet',
    rpc: 'https://api.devnet.solana.com',
    explorerSuffix: '?cluster=devnet',
  },
  testnet: {
    name: 'Solana Testnet',
    rpc: 'https://api.testnet.solana.com',
    explorerSuffix: '?cluster=testnet',
  },
};

export const CONTRACT_CATALOG = [
  {
    key: 'swing_race',
    name: 'Swing Race Program',
    pillar: 'Swing Prediction',
    stubId: 'Sw1ngRace1111111111111111111111111111111111',
    sourceRel: 'programs/swing_race/src/lib.rs',
    soRel: 'target/deploy/swing_race.so',
    desc: 'Real-time touch step counter, 2% CLOB vault escrow, early cash-out & SHA-256 race settlement.',
  },
  {
    key: 'equities_spread',
    name: 'Equities Stock Spreads',
    pillar: 'Stock Spreads',
    stubId: 'C1ockSprd1111111111111111111111111111111111',
    sourceRel: 'programs/equities_spread/src/lib.rs',
    soRel: 'target/deploy/equities_spread.so',
    desc: 'Zero-liquidation daily US stock Bull, Bear & Pin Range corridors settled via Pyth Equities feed.',
  },
  {
    key: 'bundles',
    name: 'Gaussian Bundles Market',
    pillar: 'Bundles',
    stubId: 'BundLe1111111111111111111111111111111111111',
    sourceRel: 'programs/bundles/src/lib.rs',
    soRel: 'target/deploy/bundles.so',
    desc: 'Joint 2–5 event outcome bundles with Cholesky PSD check & Fréchet-Hoeffding bounds enforcement.',
  },
  {
    key: 'netted',
    name: 'Netted Portfolio Clearinghouse',
    pillar: 'Netted Margin',
    stubId: 'NettEd1111111111111111111111111111111111111',
    sourceRel: 'programs/netted/src/lib.rs',
    soRel: 'target/deploy/netted.so',
    desc: 'O(N) mutual-exclusion partition netting (max_loss = total_cost - min_payoff) & APY vault yield.',
  },
];

// Configured in Anchor.toml (programs/*)
export const PROGRAM_IDS = {
  bundles: 'BundLe1111111111111111111111111111111111111',
  netted: 'NettEd1111111111111111111111111111111111111',
  swing_race: 'Sw1ngRace1111111111111111111111111111111111',
  equities_spread: 'C1ockSprd1111111111111111111111111111111111',
  memo: 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr',
};

const connections = {};
function getConnection(cluster = 'devnet') {
  const cfg = CLUSTERS[cluster] || CLUSTERS.devnet;
  if (!connections[cfg.rpc]) {
    connections[cfg.rpc] = new Connection(cfg.rpc, 'confirmed');
  }
  return { cfg, conn: connections[cfg.rpc] };
}

export function anchorDiscriminator(ixName) {
  return crypto.createHash('sha256').update(`global:${ixName}`).digest().subarray(0, 8);
}

export async function getSolanaStatus(cluster = 'devnet', walletStr = null, programOverrides = {}) {
  const { cfg, conn } = getConnection(cluster);
  const effBundles = programOverrides.bundles || PROGRAM_IDS.bundles;
  const effNetted = programOverrides.netted || PROGRAM_IDS.netted;
  const effSwing = programOverrides.swing_race || PROGRAM_IDS.swing_race;
  const effEquities = programOverrides.equities_spread || PROGRAM_IDS.equities_spread;
  try {
    const keys = [
      new PublicKey(effBundles),
      new PublicKey(effNetted),
      new PublicKey(effSwing),
      new PublicKey(effEquities),
      new PublicKey(PROGRAM_IDS.memo),
    ];
    let walletPk = null;
    try {
      if (walletStr) walletPk = new PublicKey(walletStr);
    } catch {}
    const [slot, bh, epoch, acctInfos, balanceLamports] = await Promise.all([
      conn.getSlot('confirmed'),
      conn.getLatestBlockhash('confirmed'),
      conn.getEpochInfo('confirmed'),
      conn.getMultipleAccountsInfo(keys),
      walletPk ? conn.getBalance(walletPk, 'confirmed').catch(() => 0) : Promise.resolve(null),
    ]);
    return {
      ok: true,
      cluster: cluster in CLUSTERS ? cluster : 'devnet',
      clusterName: cfg.name,
      rpc: cfg.rpc,
      slot: Number(slot),
      epoch: Number(epoch.epoch),
      blockhash: bh.blockhash,
      lastValidBlockHeight: Number(bh.lastValidBlockHeight),
      walletBalanceSol: balanceLamports === null ? null : Number(balanceLamports) / 1e9,
      programs: {
        bundles: { programId: effBundles, deployed: Boolean(acctInfos[0]?.executable) },
        netted: { programId: effNetted, deployed: Boolean(acctInfos[1]?.executable) },
        swing_race: { programId: effSwing, deployed: Boolean(acctInfos[2]?.executable) },
        equities_spread: { programId: effEquities, deployed: Boolean(acctInfos[3]?.executable) },
        memo: { programId: PROGRAM_IDS.memo, deployed: Boolean(acctInfos[4]?.executable) },
      },
    };
  } catch (err) {
    return {
      ok: false,
      cluster: cluster in CLUSTERS ? cluster : 'devnet',
      clusterName: cfg.name,
      rpc: cfg.rpc,
      error: err.message || 'Solana RPC unavailable',
      programs: {
        bundles: { programId: effBundles, deployed: false },
        netted: { programId: effNetted, deployed: false },
        swing_race: { programId: effSwing, deployed: false },
        equities_spread: { programId: effEquities, deployed: false },
        memo: { programId: PROGRAM_IDS.memo, deployed: true },
      },
    };
  }
}

export function extractAnchorInstructions(sourceText) {
  const progIdx = sourceText.indexOf('#[program]');
  const slice = progIdx >= 0 ? sourceText.slice(progIdx) : sourceText;
  const modMatch = slice.match(/pub\s+mod\s+\w+\s*\{/);
  if (!modMatch) return [];
  let depth = 0;
  let body = '';
  const start = slice.indexOf('{', modMatch.index);
  for (let i = start; i < slice.length; i++) {
    const ch = slice[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        body = slice.slice(start, i + 1);
        break;
      }
    }
  }
  const results = [];
  const fnRe = /pub\s+fn\s+([a-zA-Z0-9_]+)\s*\(/g;
  let m;
  while ((m = fnRe.exec(body)) !== null) {
    const name = m[1];
    results.push({
      name,
      discriminatorHex: anchorDiscriminator(name).toString('hex'),
    });
  }
  return results;
}

export function detectSolanaToolchain() {
  const home = process.env.HOME || '';
  const extraPaths = [
    path.join(home, '.local/share/solana/install/active_release/bin'),
    path.join(home, '.avm/bin'),
    path.join(home, '.cargo/bin'),
    process.env.PATH || '',
  ].filter(Boolean);
  const env = { ...process.env, PATH: extraPaths.join(path.delimiter) };
  const probe = (bin) => {
    try {
      const out = execFileSync('which', [bin], { env, encoding: 'utf8' }).trim();
      return { installed: Boolean(out), path: out || null };
    } catch {
      return { installed: false, path: null };
    }
  };
  return {
    cargo: probe('cargo'),
    rustc: probe('rustc'),
    solana: probe('solana'),
    anchor: probe('anchor'),
    cargoBuildSbf: probe('cargo-build-sbf'),
  };
}

export async function verifyProgramOnChain(cluster = 'devnet', programIdStr) {
  const { cfg, conn } = getConnection(cluster);
  const pk = new PublicKey(programIdStr);
  const info = await conn.getAccountInfo(pk, 'confirmed');
  return {
    ok: true,
    cluster: cluster in CLUSTERS ? cluster : 'devnet',
    clusterName: cfg.name,
    programId: pk.toBase58(),
    exists: Boolean(info),
    executable: Boolean(info?.executable),
    owner: info?.owner?.toBase58?.() || null,
    lamports: Number(info?.lamports ?? 0),
    dataLen: Number(info?.data?.length ?? 0),
    explorerUrl: `https://explorer.solana.com/address/${pk.toBase58()}${cfg.explorerSuffix}`,
  };
}

export async function requestTestSolAirdrop(cluster = 'devnet', walletStr, sol = 1) {
  const { cfg, conn } = getConnection(cluster);
  try {
    const pk = new PublicKey(walletStr);
    const sig = await conn.requestAirdrop(pk, Math.round(Number(sol) * 1e9));
    return {
      ok: true,
      cluster: cluster in CLUSTERS ? cluster : 'devnet',
      clusterName: cfg.name,
      signature: sig,
      explorerUrl: `https://explorer.solana.com/tx/${sig}${cfg.explorerSuffix}`,
    };
  } catch (err) {
    return {
      ok: false,
      cluster: cluster in CLUSTERS ? cluster : 'devnet',
      clusterName: cfg.name,
      error: err.message || 'Airdrop request failed or rate-limited',
      faucetUrl: 'https://faucet.solana.com',
    };
  }
}

export async function getContractsInventory(cluster = 'devnet', db = null, walletStr = null) {
  const savedRows = db ? db.getDeployedContracts() : [];
  const overridesFor = (targetCluster) => {
    const map = {};
    for (const row of savedRows) {
      if (row.cluster === targetCluster) map[row.contract_key] = row.program_id;
    }
    return map;
  };
  const [devStatus, testStatus] = await Promise.all([
    getSolanaStatus('devnet', cluster === 'devnet' ? walletStr : null, overridesFor('devnet')),
    getSolanaStatus('testnet', cluster === 'testnet' ? walletStr : null, overridesFor('testnet')),
  ]);

  const contracts = CONTRACT_CATALOG.map((meta) => {
    const srcAbs = path.join(ROOT_DIR, meta.sourceRel);
    const soAbs = path.join(ROOT_DIR, meta.soRel);
    const source = fs.existsSync(srcAbs) ? fs.readFileSync(srcAbs, 'utf8') : '';
    const sourceSha256 = crypto.createHash('sha256').update(source).digest('hex');
    const soExists = fs.existsSync(soAbs);
    const soSize = soExists ? fs.statSync(soAbs).size : 0;
    const savedDev = savedRows.find((r) => r.contract_key === meta.key && r.cluster === 'devnet') || null;
    const savedTest = savedRows.find((r) => r.contract_key === meta.key && r.cluster === 'testnet') || null;

    return {
      ...meta,
      lineCount: source ? source.split('\n').length : 0,
      sourceSha256,
      source,
      instructions: extractAnchorInstructions(source),
      soBuilt: soExists && soSize > 0,
      soBytes: soSize,
      deployments: {
        devnet: {
          programId: savedDev?.program_id || meta.stubId,
          executable: Boolean(devStatus.programs?.[meta.key]?.deployed),
          deployTx: savedDev?.deploy_tx || '',
          deployMode: savedDev?.deploy_mode || (meta.stubId ? 'stub' : 'unregistered'),
          deployer: savedDev?.deployer || '',
          updatedAt: savedDev?.updated_at || null,
        },
        testnet: {
          programId: savedTest?.program_id || meta.stubId,
          executable: Boolean(testStatus.programs?.[meta.key]?.deployed),
          deployTx: savedTest?.deploy_tx || '',
          deployMode: savedTest?.deploy_mode || (meta.stubId ? 'stub' : 'unregistered'),
          deployer: savedTest?.deployer || '',
          updatedAt: savedTest?.updated_at || null,
        },
      },
    };
  });

  const evmDir = path.join(ROOT_DIR, 'contracts');
  const evmContracts = fs.existsSync(evmDir)
    ? fs
        .readdirSync(evmDir)
        .filter((f) => f.endsWith('.sol'))
        .sort()
        .map((file) => {
          const source = fs.readFileSync(path.join(evmDir, file), 'utf8');
          return {
            file,
            path: `contracts/${file}`,
            lineCount: source.split('\n').length,
            sha256: crypto.createHash('sha256').update(source).digest('hex'),
            source,
          };
        })
    : [];

  return {
    ok: true,
    cluster: cluster in CLUSTERS ? cluster : 'devnet',
    status: cluster === 'testnet' ? testStatus : devStatus,
    clusters: { devnet: devStatus, testnet: testStatus },
    toolchain: detectSolanaToolchain(),
    contracts,
    evmContracts,
  };
}

export async function prepareMemoTransaction({
  cluster = 'devnet',
  feePayerStr = null,
  action = 'ORDER',
  payload = {},
}) {
  const { cfg, conn } = getConnection(cluster);
  let feePayer;
  let usedEphemeralPayer = false;
  try {
    feePayer = feePayerStr ? new PublicKey(feePayerStr) : null;
  } catch {
    feePayer = null;
  }
  if (!feePayer) {
    feePayer = (await Keypair.generate()).publicKey;
    usedEphemeralPayer = true;
  }

  const latest = await conn.getLatestBlockhash('confirmed');
  const [slotRaw, balanceLamports] = await Promise.all([
    conn.getSlot('confirmed'),
    !usedEphemeralPayer ? conn.getBalance(feePayer, 'confirmed').catch(() => 0) : Promise.resolve(0),
  ]);
  const slot = Number(slotRaw);
  const feePayerSol = Number(balanceLamports) / 1e9;
  const memoBody = JSON.stringify({
    app: 'PREDICTION_SWING',
    action,
    ...payload,
    slot,
  });

  const tx = new Transaction();
  tx.feePayer = feePayer;
  tx.recentBlockhash = latest.blockhash;
  tx.lastValidBlockHeight = Number(latest.lastValidBlockHeight);

  // Always include real SPL Memo v2 instruction (executable on Solana Devnet & Testnet)
  tx.add(
    new TransactionInstruction({
      programId: new PublicKey(PROGRAM_IDS.memo),
      keys: [{ pubkey: feePayer, isSigner: true, isWritable: false }],
      data: Buffer.from(memoBody, 'utf8'),
    })
  );

  // Also pre-compute the Anchor 8-byte instruction discriminator corresponding to the user action
  const ixName =
    action === 'BUNDLE'
      ? 'create_bundle'
      : action === 'NETTED'
        ? 'open_netted_portfolio'
        : action === 'SPREAD'
          ? 'claim_linear_payout'
          : action === 'ATTEST_CONTRACT'
            ? 'register_contract'
            : 'buy_shares';
  const discriminatorHex = anchorDiscriminator(ixName).toString('hex');

  const rawTx = await tx.serialize({ requireAllSignatures: false, verifySignatures: false });
  const txBase64 = Buffer.from(rawTx).toString('base64');

  let simulation = null;
  try {
    const sim = await conn.simulateTransaction(tx, undefined, false);
    simulation = {
      attempted: true,
      err: sim.value?.err ? JSON.parse(JSON.stringify(sim.value.err, (_, v) => (typeof v === 'bigint' ? Number(v) : v))) : null,
      unitsConsumed: Number(sim.value?.unitsConsumed ?? 0),
      logs: sim.value?.logs || [],
    };
  } catch (err) {
    simulation = {
      attempted: true,
      err: err.message || 'Simulation failed',
      unitsConsumed: 0,
      logs: [],
    };
  }

  return {
    ok: true,
    cluster: cluster in CLUSTERS ? cluster : 'devnet',
    clusterName: cfg.name,
    explorerCluster: cfg.explorerSuffix,
    feePayer: feePayer.toBase58(),
    feePayerSol,
    usedEphemeralPayer,
    slot,
    blockhash: latest.blockhash,
    memoBody,
    anchorIx: ixName,
    anchorDiscriminatorHex: discriminatorHex,
    txBase64,
    simulation,
  };
}
