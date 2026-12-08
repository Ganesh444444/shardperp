import type { Connection, PublicKey } from '@solana/web3.js';
import { PROGRAM, solscan } from '../lib/pmAmm';

export async function useTractionStats(connection: Connection, market: PublicKey, cluster: string, limit = 10) {
  const signatures = await connection.getSignaturesForAddress(market, { limit }, 'confirmed');
  const wallets = new Set<string>();
  const links: string[] = [];
  let swaps = 0, volumeMicro = 0n, feesMicro = 0n;
  const { default: bs58 } = await import('bs58');
  const discriminator = '248,198,158,145,225,117,135,200';
  for (const {signature, err} of signatures) {
    if (err) continue;
    const tx = await connection.getParsedTransaction(signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 1 });
    if (!tx?.meta || tx.meta.err) continue;
    tx.transaction.message.instructions.forEach((ix, index) => {
      if (!('data' in ix) || !ix.programId.equals(PROGRAM) || !ix.accounts[1]?.equals(market) ||
          bs58.decode(ix.data).slice(0, 8).join(',') !== discriminator) return;
      wallets.add(ix.accounts[0].toBase58());
      swaps++;
      if (!links.includes(solscan(signature, cluster))) links.push(solscan(signature, cluster));
      const [, , , , , vault, user, , , dao, creator] = ix.accounts.map(a => a.toBase58());
      for (const inner of tx.meta!.innerInstructions?.find(group => group.index === index)?.instructions ?? []) {
        if (!('parsed' in inner) || inner.program !== 'spl-token' ||
            !['transfer', 'transferChecked'].includes(inner.parsed.type)) continue;
        const { source, destination, amount, tokenAmount } = inner.parsed.info;
        const raw = BigInt(amount ?? tokenAmount.amount);
        if (destination === dao || (creator !== PROGRAM.toBase58() && destination === creator)) {
          feesMicro += raw;
          volumeMicro += raw;
        } else if ((source === vault && destination === user) || (source === user && destination === vault)) {
          volumeMicro += raw;
        }
      }
    });
  }
  return { wallets: wallets.size, swaps, volumeMicro, feesMicro, links, sampledSignatures: signatures.length };
}

const TRADE_ACTIONS = ['Buy YES', 'Buy NO', 'Sell YES', 'Sell NO', 'YES → NO', 'NO → YES'];

export async function tradeHistory(connection: Connection, address: PublicKey, cluster: string,
  scope: 'market' | 'wallet', before?: string) {
  const pageSize = 6;
  const signatures = await connection.getSignaturesForAddress(address, { limit: pageSize, before }, 'confirmed');
  const { default: bs58 } = await import('bs58');
  const rows: { signature: string; index: number; market: string; wallet: string; action: string; amount: string;
    timestamp: number | null; url: string }[] = [];
  let unavailable = 0;
  const successful = signatures.filter(row => !row.err);
  for (const row of successful) {
    let tx;
    try {
      tx = await connection.getParsedTransaction(row.signature,
        { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
    } catch { unavailable++; continue; }
    if (!tx) { unavailable++; continue; }
    if (!tx.meta || tx.meta.err) continue;
    const { signature, blockTime } = row;
    const instructions = [...tx.transaction.message.instructions, ...tx.meta.innerInstructions?.flatMap(
      group => group.instructions,
    ) ?? []];
    for (const [index, ix] of instructions.entries()) {
      if (!('data' in ix) || !ix.programId.equals(PROGRAM) || ix.accounts.length < 2) continue;
      const [wallet, market] = ix.accounts;
      if (!(scope === 'market' ? market : wallet).equals(address)) continue;
      const data = bs58.decode(ix.data);
      const discriminator = data.slice(0, 8).join(',');
      const claim = discriminator === '161,215,24,59,14,236,242,221';
      const action = claim ? 'Claim' : discriminator === '248,198,158,145,225,117,135,200' && data.length >= 25
        ? TRADE_ACTIONS[data[8]] : undefined;
      if (!action) continue;
      const raw = claim ? null : new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(9, true);
      const amount = raw === null ? '' : (raw / 1_000_000n).toString() + '.' +
        (raw % 1_000_000n).toString().padStart(6, '0') + (data[8] < 2 ? ' mUSDC in' : ' shares in');
      rows.push({ signature, index, market: market.toBase58(), wallet: wallet.toBase58(), action, amount,
        timestamp: blockTime ?? tx.blockTime ?? null, url: solscan(signature, cluster) });
    }
  }
  return { rows, unavailable, before: signatures.length === pageSize ? signatures.at(-1)?.signature : undefined };
}
