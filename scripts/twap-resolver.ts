import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { engine, solscan, type Signer } from '../src/lib/pmAmm';

import { twap } from '../app/predict-twap.mjs';

async function main() {
  if (!process.env.PREDICT_SIGNER_MODULE) throw Error('Configure PREDICT_SIGNER_MODULE with a custody-backed Anchor wallet');
  const { wallet }: {wallet: Signer} = await import(pathToFileURL(resolve(process.env.PREDICT_SIGNER_MODULE)).href);
  if (!wallet?.publicKey || !wallet.signTransaction) throw Error('Signer module must export wallet');
  const cluster = process.env.PREDICT_CLUSTER || 'devnet';
  const { client, marketsByAuthority } = await engine(cluster, wallet, process.env.PREDICT_RPC);
  const depositUsdc = Number(process.env.PREDICT_SEED_USDC ?? 50);
  if (!Number.isFinite(depositUsdc) || depositUsdc <= 0) throw Error('Invalid seed liquidity');
  while (true) {
    try {
      const markets = (await marketsByAuthority(wallet.publicKey.toBase58())).filter(({ account }) =>
        account.authority.equals(wallet.publicKey) && account.collateralMint.equals(client.collateralMint));
      const now = Math.floor(Date.now() / 1000);
      for (const [frame, durationSecs] of [['5m', 300], ['15m', 900]] as const) {
        const name = 'PREDICTION BTC TWAP ' + frame;
        const matches = markets.filter(({account}) => Buffer.from(account.name).toString().replace(/\0+$/, '') === name);
        for (const {publicKey, account} of matches) {
          if (account.resolved || account.endTs.toNumber() >= now) continue;
          try {
            const [open, close] = await Promise.all([twap(account.startTs.toNumber()), twap(account.endTs.toNumber())]);
            const signature = await client.send.resolveMarket(publicKey, close >= open ? 'yes' : 'no');
            console.log(name, open, close, solscan(signature, cluster));
          } catch (error) { console.error(publicKey.toBase58(), error); }
        }
        if (!matches.some(({account}) => !account.resolved && account.endTs.toNumber() > now)) {
          await twap(now - 2);
          const created = await client.send.createMarket({ name, durationSecs: durationSecs + 5, initialPriceBps: 5000, depositUsdc });
          console.log(name, created.marketPda, solscan(created.signature, cluster));
        }
      }
    } catch (error) { console.error(error); }
    await new Promise(done => setTimeout(done, 15_000));
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
