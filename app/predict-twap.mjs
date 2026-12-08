export async function twap(end) {
  const start = (end - 60) * 1000;
  const response = await fetch('https://data-api.binance.vision/api/v3/klines?symbol=BTCUSDT&interval=1s&limit=60&startTime=' + start + '&endTime=' + (end * 1000 - 1), {signal: AbortSignal.timeout(8000)});
  if (!response.ok) throw Error('Binance history unavailable');
  const rows = await response.json();
  const prices = rows.map((row, i) => {
    if (row[0] !== start + i * 1000 || !(Number(row[4]) > 0) || !Number.isFinite(Number(row[4]))) throw Error('TWAP has a missing or invalid candle');
    return Number(row[4]);
  });
  if (prices.length !== 60) throw Error('TWAP requires all 60 seconds');
  return prices.reduce((a, b) => a + b, 0) / 60;
}
