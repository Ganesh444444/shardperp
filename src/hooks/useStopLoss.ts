type Trigger = { source: 'share' | 'spot'; condition: 'atOrBelow' | 'atOrAbove'; price: number };
import type { PublicKey } from '@solana/web3.js';
import type { engine } from '../lib/pmAmm';
import { subscribe } from '../../app/swing-feed.js';

export async function watchPredictExit(
  sdk: Awaited<ReturnType<typeof engine>>, pda: PublicKey,
  side: 'yes' | 'no', amount: number, trigger: Trigger,
  onResult: (url: string) => void, onError: (error: unknown) => void,
) {
  const current = await sdk.read(pda);
  const expiry = current.account.endTs.toNumber();
  const rule = useStopLoss(trigger, expiry, () => sdk.swap(pda, side === 'yes' ? 'yesToUsdc' : 'noToUsdc', amount));
  async function check(share: number, spot: number, observedAt: number) {
    try {
      const result = await rule.update({ share, spot, observedAt });
      if (result) { stop(); onResult(result); }
    } catch (error) { stop(); onError(error); }
  }
  let unsubscribe: (() => void) | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let reading = false;
  function stop() {
    rule.cancel();
    unsubscribe?.();
    if (timer) clearInterval(timer);
  }
  if (trigger.source === 'spot') {
    unsubscribe = subscribe('BTCUSDT', candle => void check(NaN, candle.c, candle.t + 1000), () => {});
  } else {
    timer = setInterval(async () => {
      if (reading || document.hidden) return;
      reading = true;
      try {
        const state = await sdk.read(pda);
        if (state.expired || state.resolved) stop();
        else await check(side === 'yes' ? state.price : 1 - state.price, NaN, Date.now());
      } catch (error) { onError(error); }
      finally { reading = false; }
    }, 15000);
  }
  return stop;
}
export function useStopLoss(
  trigger: Trigger, expirySeconds: number, exit: () => Promise<string>,
) {
  if (!Number.isFinite(trigger.price) || trigger.price <= 0) throw Error('Invalid trigger');
  let armed = true;
  return {
    cancel() { armed = false; },
    async update(prices: { share: number; spot: number; observedAt: number }) {
      const now = Date.now();
      if (!armed || expirySeconds * 1000 - now <= 30_000 ||
          Math.abs(now - prices.observedAt) > 5_000) return;
      const price = prices[trigger.source];
      if (!Number.isFinite(price) || price <= 0) return;
      const hit = trigger.condition === 'atOrBelow' ? price <= trigger.price : price >= trigger.price;
      if (!hit) return;
      armed = false;
      // The SDK still calls the connected wallet for approval.
      return exit();
    },
  };
}
