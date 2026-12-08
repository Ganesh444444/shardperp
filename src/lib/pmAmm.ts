import { Buffer } from 'buffer';
import { AnchorProvider } from '@anchor-lang/core';
import { Connection, PublicKey } from '@solana/web3.js';
import { getAssociatedTokenAddressSync } from '@solana/spl-token';
import type { SwapDirection } from '@pm-amm/sdk';
export { browserWallet, browserWalletAddress, disconnectBrowserWallet, walletChoices } from './predict-wallet';
export { useTractionStats, tradeHistory } from '../hooks/useTractionStats';
export { useStopLoss, watchPredictExit } from '../hooks/useStopLoss';

globalThis.Buffer ??= Buffer;
export const PROGRAM = new PublicKey('GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y');
export const settings = (cluster = 'devnet') => {
  if (!['devnet', 'mainnet-beta'].includes(cluster)) throw Error('Unsupported cluster');
  return {
    cluster,
    rpc: 'https://api.' + cluster + '.solana.com',
    mint: new PublicKey(cluster === 'devnet'
      ? '3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ'
      : 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'),
  };
};
export const solscan = (signature: string, cluster: string) =>
  'https://solscan.io/tx/' + encodeURIComponent(signature) + (cluster === 'devnet' ? '?cluster=devnet' : '');

export type Signer = NonNullable<AnchorProvider['wallet']>;
export async function engine(cluster = 'devnet', wallet?: Signer, rpc?: string) {
  const { mint, rpc: fallback } = settings(cluster);
  const connection = new Connection(rpc || fallback, 'confirmed');
  const [{ PmAmmClient }, { marketState, quoteSwap, minOutput }] = await Promise.all([
    import('@pm-amm/sdk'), import('./predict-quotes'),
  ]);
  const client = wallet
    ? PmAmmClient.fromProvider(new AnchorProvider(connection, wallet, { commitment: 'confirmed', preflightCommitment: 'confirmed' }), PROGRAM, mint)
    : PmAmmClient.readOnly(connection, PROGRAM, mint);
  async function read(pda: PublicKey) {
    const account = await client.fetchMarket(pda);
    if (!account || !account.collateralMint.equals(mint)) throw Error('Market or collateral mismatch');
    return { account, ...marketState(account) };
  }
  async function swap(pda: PublicKey, direction: SwapDirection, amount: number, minOut?: number) {
    if (!Number.isSafeInteger(amount) || amount <= 0) throw Error('Invalid raw swap amount');
    const { account } = await read(pda);
    const floor = Math.max(minOut ?? 0, minOutput(quoteSwap(account, direction, amount)));
    if (!Number.isSafeInteger(floor) || floor <= 0) throw Error('No executable quote');
    return solscan(await client.send.swap(pda, direction, amount, floor), cluster);
  }
  async function balances(pda: PublicKey, owner: PublicKey) {
    const accounts = [mint, client.yesMint(pda), client.noMint(pda)]
      .map(key => getAssociatedTokenAddressSync(key, owner));
    const rows = await connection.getMultipleParsedAccounts(accounts);
    return rows.value.map(row => {
      if (!row) return 0;
      if (!('parsed' in row.data)) throw Error('Unable to read token balance');
      const raw = Number(row.data.parsed.info.tokenAmount.amount);
      if (!Number.isSafeInteger(raw)) throw Error('Balance exceeds supported range');
      return raw;
    });
  }
  const marketsByAuthority = (authority: string) => client.accounts.market.all([
    { dataSize: 443 },
    { memcmp: { offset: 8, bytes: new PublicKey(authority).toBase58() } },
  ]);
  return { client, connection, read, swap, balances, marketsByAuthority, address: (value: string) => new PublicKey(value),
    claim: async (pda: PublicKey) => {
      const state = await read(pda);
      if (!state.resolved) throw Error('Market has not resolved');
      return solscan(await client.send.claimWinnings(pda), cluster);
    },
  };
}

export async function faucet(wallet: PublicKey, cluster: string) {
  if (cluster !== 'devnet') throw Error('Faucet is Devnet only');
  const res = await fetch('https://pm-amm-devnet.vercel.app/api/faucet', {
    method: 'POST', headers: {'content-type': 'application/json'},
    body: JSON.stringify({wallet: wallet.toBase58()}),
  });
  const data = await res.json();
  if (!res.ok || !data.ok) throw Error(data.error || 'PREDICT faucet unavailable');
  return { ...data, url: solscan(data.signature, cluster) };
}
