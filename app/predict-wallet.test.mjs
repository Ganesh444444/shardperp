import test from 'node:test';
import assert from 'node:assert/strict';
import { Keypair, SystemProgram, Transaction } from '@solana/web3.js';
import { browserWallet, browserWalletAddress, disconnectBrowserWallet, walletChoices } from '../src/lib/predict-wallet.ts';

test('Prediction gates signing on Devnet simulation and invalidates disconnected wallets', async () => {
  const signer = Keypair.generate();
  const previousWindow = globalThis.window;
  globalThis.window = new EventTarget();
  let disconnected = 0;
  let prompts = 0;
  let shouldFail = true;
  const wallet = {
    chains: ['solana:devnet'],
    features: {
      'standard:connect': { connect: async () => ({
        accounts: [{ address: signer.publicKey.toBase58(), chains: ['solana:devnet'] }],
      }) },
      'standard:disconnect': { disconnect: async () => { disconnected++; } },
      'solana:signTransaction': {
        supportedTransactionVersions: ['legacy'],
        signTransaction: async ({ account, transaction, chain }) => {
          assert.equal(chain, 'solana:devnet');
          assert.equal(account.address, signer.publicKey.toBase58());
          const tx = Transaction.from(transaction);
          tx.partialSign(signer);
          prompts++;
          return [{ signedTransaction: tx.serialize() }];
        },
      },
    },
  };
  window.addEventListener('wallet-standard:app-ready', event => event.detail.register(wallet));
  try {
    assert.deepEqual(walletChoices(), [wallet]);
    const connection = {
      simulateTransaction: async (_, options) => {
        assert.equal(options.commitment, 'confirmed');
        return { value: { err: shouldFail ? 'BlockhashNotFound' : null } };
      },
    };
    const connected = await browserWallet(connection, 'devnet', wallet);
    assert.equal(browserWalletAddress(), signer.publicKey.toBase58());
    const tx = new Transaction({
      feePayer: signer.publicKey, recentBlockhash: Keypair.generate().publicKey.toBase58(),
    }).add(SystemProgram.transfer({ fromPubkey: signer.publicKey, toPubkey: Keypair.generate().publicKey, lamports: 1 }));
    await assert.rejects(connected.signTransaction(tx), /simulation failed/i);
    assert.equal(prompts, 0);
    shouldFail = false;
    assert((await connected.signTransaction(tx)).verifySignatures());
    assert.equal(prompts, 1);
    await disconnectBrowserWallet();
    assert.equal(browserWalletAddress(), null);
    assert.equal(disconnected, 1);
    await assert.rejects(connected.signTransaction(tx), /disconnected/i);
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});
