let setup;
let wallet;
let reader;
let cache;
let sampled;
const historyPages = new Map();
export function predictConfig() {
  return setup ??= fetch('/api/crypto/predict').then(async response => {
    if (!response.ok) throw Error('PREDICT configuration unavailable');
    const config = await response.json();
    if (config.cluster !== 'devnet') throw Error('Prediction wallet trading is available on Devnet.');
    const sdk = await import('/predict.bundle.js');
    reader = await sdk.engine(config.cluster);
    return { ...config, sdk };
  }).catch(error => {
    setup = null;
    throw error;
  });
}

export async function predictWalletChoices() {
  return (await predictConfig()).sdk.walletChoices();
}

export async function predictWalletAddress() {
  return (await predictConfig()).sdk.browserWalletAddress();
}

export async function connectPredict(selected) {
  const config = await predictConfig();
  wallet = await config.sdk.browserWallet(reader.connection, config.cluster, selected);
  cache = null;
  return wallet.publicKey.toBase58();
}

export async function disconnectPredict() {
  wallet = null;
  cache = null;
  const config = await predictConfig();
  await config.sdk.disconnectBrowserWallet();
}

window.addEventListener('predict:wallet-change', () => {
  cache = null;
  void predictWalletAddress().then(address => {
    if (!address || wallet?.publicKey.toBase58() !== address) wallet = null;
  }).catch(() => {});
});

export async function fundPredict() {
  const config = await predictConfig();
  if (!wallet) throw Error('Connect a Devnet wallet before requesting mUSDC.');
  const result = await config.sdk.faucet(wallet.publicKey, config.cluster);
  cache = null;
  return result.url;
}

export async function predictHistory({ address, scope, before, refresh = false }) {
  const key = [scope, address, before].join(':');
  const entry = historyPages.get(key);
  if (!refresh && entry && (entry.pending || Date.now() - entry.time < (before ? 300_000 : 15_000))) return entry.result;
  const config = await predictConfig();
  const current = { time: Date.now(), pending: true, result: null };
  current.result = config.sdk.tradeHistory(reader.connection, reader.address(address), config.cluster, scope, before)
    .then(page => {
      current.pending = false;
      if (page.unavailable && historyPages.get(key) === current) historyPages.delete(key);
      return page;
    }).catch(error => {
      if (historyPages.get(key) === current) historyPages.delete(key);
      throw error;
    });
  historyPages.set(key, current);
  if (historyPages.size > 40) historyPages.delete(historyPages.keys().next().value);
  return current.result;
}

export async function predictMarket(asset, frame, mode, selectedMarket) {
  const config = await predictConfig();
  const key = [selectedMarket, asset, frame, mode].join(':');
  if (cache?.key === key && Date.now() - cache.at < 6000) return cache.view;
  const sessionWallet = wallet;
  let pda;
  if (selectedMarket) {
    pda = reader.address(selectedMarket);
  } else {
    if (!config.authority) throw Error('No PREDICTION 5m/15m market authority is configured. Select a published Devnet market.');
    if (asset !== 'BTC' || !['5m','15m'].includes(frame)) throw Error('PREDICTION supports BTC 5m and 15m on Devnet.');
    const now = Math.floor(Date.now()/1000);
    const markets = (await reader.marketsByAuthority(config.authority))
      .filter(({account}) => account.authority.toBase58() === config.authority &&
        account.collateralMint.equals(reader.client.collateralMint) &&
        new TextDecoder().decode(Uint8Array.from(account.name)).replace(/\0+$/, '') === 'PREDICTION BTC TWAP ' + frame)
      .sort((a,b) => b.account.endTs.toNumber() - a.account.endTs.toNumber());
    let selected = markets.find(({account}) => !account.resolved && account.endTs.toNumber() > now);
    if (mode === 'Sell' && sessionWallet) {
      for (const candidate of markets.filter(({account}) => account.resolved).slice(0, 6)) {
        const held = await reader.balances(candidate.publicKey, sessionWallet.publicKey);
        if (held[candidate.account.winningSide === 0 ? 1 : 2] > 0) { selected = candidate; break; }
      }
    }
    if (!selected) throw Error('No PREDICTION market is published for this interval.');
    pda = selected.publicKey;
  }
  const state = await reader.read(pda);
  const [cash, up, down] = sessionWallet && sessionWallet === wallet ? await reader.balances(pda, sessionWallet.publicKey) : [null,0,0];
  const id = pda.toBase58();
  const latest = {
    chain: { pda, id, cluster: config.cluster, state, up, down, external: Boolean(selectedMarket),
      title: new TextDecoder().decode(Uint8Array.from(state.account.name)).replace(/\0+$/, '') },
    key: id,
    start: state.account.startTs.toNumber()*1000,
    end: state.account.endTs.toNumber()*1000,
    prices: state.resolved || Date.now() >= state.account.startTs.toNumber() * 1000 && !state.expired && state.lEff > 0 ? { UP:state.price, DOWN:1-state.price } : null,
    account: { cash:cash === null ? null : cash/1e6, positions:{ [id]: { UP:up/1e6, DOWN:down/1e6 } } },
  };
  if (!selectedMarket && (sampled?.id !== id || Date.now() - sampled.at > 60000)) {
    sampled = { id, at:Date.now() };
    config.sdk.useTractionStats(reader.connection,pda,config.cluster,6)
      .then(stats => { if (sampled.id === id) sampled.stats = stats; }).catch(() => {});
  }
  if (sampled?.id === id) latest.chain.stats = sampled.stats;
  if (sessionWallet === wallet) cache = { key, at:Date.now(), view:latest };
  return latest;
}

export async function predictTrade(view, mode, side, amount) {
  const config = await predictConfig();
  if (!wallet) throw Error('Connect a Devnet wallet before trading.');
  const client = await config.sdk.engine(config.cluster, wallet);
  const { pda } = view.chain;
  const state = await client.read(pda);
  let link;
  if (mode === 'Sell' && state.resolved) {
    if ((side === 'UP' ? 'yes' : 'no') !== state.winner) throw Error('Select the winning side');
    link = await client.claim(pda);
  } else if (mode === 'Sell') {
    const [, up, down] = await client.balances(pda, wallet.publicKey);
    link = await client.swap(pda, side === 'UP' ? 'yesToUsdc' : 'noToUsdc', side === 'UP' ? up : down);
  } else {
    const raw = Math.round(amount * 1e6);
    if (!Number.isSafeInteger(raw) || raw / 1e6 !== amount) throw Error('Use at most six decimals');
    link = await client.swap(pda, side === 'UP' ? 'usdcToYes' : 'usdcToNo', raw);
  }
  cache = null;
  historyPages.clear();
  return link;
}
