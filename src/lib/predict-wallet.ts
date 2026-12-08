import { PublicKey, Transaction, VersionedTransaction, type Connection } from '@solana/web3.js';
import type { Signer } from './pmAmm';

const SIGN = 'solana:signTransaction';
const wallets = new Set<any>();
let watching = false;
let connected: { wallet: any; account: any; cluster: string; unsubscribe?: () => void } | undefined;

function notify() {
  window.dispatchEvent(new Event('predict:wallet-change'));
}

function watch() {
  if (watching) return;
  watching = true;
  const api = Object.freeze({
    register(...registered: any[]) {
      registered.forEach(wallet => wallets.add(wallet));
      notify();
      return () => {
        for (const wallet of registered) wallets.delete(wallet);
        if (connected && registered.includes(connected.wallet)) clear();
        else notify();
      };
    },
  });
  window.addEventListener('wallet-standard:register-wallet', event => {
    const register = (event as CustomEvent).detail;
    if (typeof register === 'function') register(api);
  });
  window.dispatchEvent(new CustomEvent('wallet-standard:app-ready', { detail: api }));
}

function clear() {
  connected?.unsubscribe?.();
  connected = undefined;
  notify();
}

export function walletChoices() {
  watch();
  return [...wallets].filter(wallet => wallet.chains?.some((chain: string) => chain.startsWith('solana:')) &&
    typeof wallet.features?.['standard:connect']?.connect === 'function' &&
    typeof wallet.features?.[SIGN]?.signTransaction === 'function');
}

export async function disconnectBrowserWallet() {
  const wallet = connected?.wallet;
  clear();
  await wallet?.features?.['standard:disconnect']?.disconnect?.();
}

export function browserWalletAddress() {
  return connected?.account.address ?? null;
}

export async function browserWallet(
  connection: Connection, cluster = 'devnet', selected?: any,
): Promise<Signer> {
  if (cluster !== 'devnet') throw Error('Prediction wallet signing requires Solana Devnet.');
  const chain = 'solana:devnet';
  const choices = walletChoices();
  const wallet = selected ?? choices[0];
  if (!wallet || !choices.includes(wallet)) throw Error('Install or unlock a Wallet Standard wallet to connect.');
  if (connected) await disconnectBrowserWallet();
  const { accounts } = await wallet.features['standard:connect'].connect();
  const account = accounts.find((item: any) => item.chains?.includes(chain));
  if (!account) throw Error('Enable Solana Devnet in your wallet’s Developer Settings and reconnect.');
  const key = new PublicKey(account.address);
  const session = { wallet, account, cluster, unsubscribe: undefined as (() => void) | undefined };
  connected = session;
  session.unsubscribe = wallet.features['standard:events']?.on?.('change', ({ accounts: next, chains }: any) => {
    if (connected !== session) return;
    if (chains && !chains.includes(chain) || next && !next.some((entry: any) =>
      entry.address === account.address && entry.chains?.includes(chain))) clear();
  });
  notify();

  async function sign<T extends Transaction | VersionedTransaction>(tx: T): Promise<T> {
    if (connected !== session) throw Error('Wallet disconnected or account changed. Reconnect before trading.');
    const isVersioned = tx instanceof VersionedTransaction;
    const feature = wallet.features[SIGN];
    const version = isVersioned ? tx.version : 'legacy';
    if (!feature.supportedTransactionVersions?.includes(version)) throw Error('Wallet does not support this Solana transaction version.');
    const versioned = isVersioned ? tx : new VersionedTransaction(tx.compileMessage());
    const message = isVersioned ? tx.message.serialize() : tx.serializeMessage();
    const bytes = isVersioned ? tx.serialize() : tx.serialize({ requireAllSignatures: false, verifySignatures: false });
    const { value } = await connection.simulateTransaction(versioned, { commitment: 'confirmed', sigVerify: false });
    if (value.err) {
      const reason = value.logs?.find(line => line.includes('Error Message:'))?.split('Error Message: ').at(-1);
      throw Error('Devnet simulation failed: ' + (reason || JSON.stringify(value.err)));
    }
    if (connected !== session) throw Error('Wallet disconnected or account changed during simulation.');
    const [result] = await feature.signTransaction({ account, chain, transaction: bytes });
    if (connected !== session) throw Error('Wallet disconnected or account changed while signing.');
    if (!result?.signedTransaction) throw Error('Wallet did not sign the transaction.');
    const signed = isVersioned ? VersionedTransaction.deserialize(result.signedTransaction) : Transaction.from(result.signedTransaction);
    const signedMessage = signed instanceof VersionedTransaction ? signed.message.serialize() : signed.serializeMessage();
    if (signedMessage.length !== message.length || signedMessage.some((byte, i) => byte !== message[i])) {
      throw Error('Wallet returned a different transaction.');
    }
    const signature = signed instanceof VersionedTransaction
      ? signed.signatures[signed.message.staticAccountKeys.findIndex(pubkey => pubkey.equals(key))]
      : signed.signatures.find(entry => entry.publicKey.equals(key))?.signature;
    if (!signature?.some(Boolean)) throw Error('Wallet returned an unsigned transaction.');
    return signed as T;
  }

  return { publicKey: key, signTransaction: sign, signAllTransactions: async transactions => {
    const signed = [];
    for (const transaction of transactions) signed.push(await sign(transaction));
    return signed;
  } };
}
