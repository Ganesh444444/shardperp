import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { Connection, PublicKey } = require('@solana/web3.js');
const { PmAmmClient } = require('@pm-amm/sdk');
const mint = new PublicKey('3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ');
const client = PmAmmClient.readOnly(new Connection('https://api.devnet.solana.com', 'confirmed'),
  new PublicKey('GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y'), mint);
let cached, pending;

export async function predictionMarkets({ query, offset }) {
  if (!cached || Date.now() - cached.time > 60_000) {
    pending ??= client.accounts.market.all([{ memcmp: { offset: 48, bytes: mint.toBase58() } }]).then(accounts => {
      cached = { time: Date.now(), markets: accounts.map(({ publicKey, account }) => ({
        address: publicKey.toBase58(),
        title: Buffer.from(account.name).toString('utf8').replace(/\0+$/, ''),
        end: account.endTs.toNumber() * 1000,
        resolved: account.resolved,
        liquid: !account.lZero.isZero(),
      })).sort((a, b) => b.end - a.end) };
    }).finally(() => { pending = undefined; });
    await pending;
  }
  const now = Date.now();
  const rows = cached.markets.filter(market => query
    ? market.title.toLowerCase().includes(query) || market.address.toLowerCase() === query
    : !market.resolved && market.liquid && market.end > now);
  return { markets: rows.slice(offset, offset + 20), next: rows.length > offset + 20 ? offset + 20 : null };
}
