import { fetchHistoricalContext } from '../src/marketBars.ts'
import { hunterDefaults } from '../src/analysis/hunter.ts'
import { runBacktest } from '../src/analysis/backtest.ts'
import { parseKline } from '../src/analysis/runtime.ts'
import { frameSeconds, analysisConfig } from '../src/analysis/config.ts'
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs'
const results = []
const release = process.argv.includes('--v4') ? '-v4' : process.argv.includes('--v3') ? '-v3' : ''
const initial = process.argv.includes('--fixed') ? JSON.parse(readFileSync('docs/validation/historical-evaluation-initial.json')).results : []
for (const symbol of ['BTCUSDT', 'ETHUSDT', 'SOLUSDT']) for (const frame of ['5m', '15m']) {
  const now = Date.now(), existing = initial.find((r) => r.symbol === symbol && r.frame === frame)
  const endTime = existing ? Number(new URL(existing.sources[0]).searchParams.get('endTime')) : Math.floor(now / (frameSeconds(frame) * 1000)) * frameSeconds(frame) * 1000 - 1
  const url = `https://fapi.binance.com/fapi/v1/klines?symbol=${symbol}&interval=${frame}&limit=1000&endTime=${endTime}`
  try {
    const response = await fetch(url); if (!response.ok) throw new Error(`OHLCV ${response.status}`)
    const bars = (await response.json()).map(parseKline)
    const fundingURL = `https://fapi.binance.com/fapi/v1/fundingRate?symbol=${symbol}&startTime=${bars[0].time * 1000}&endTime=${endTime}&limit=1000`
    let funding
    try { const response = await fetch(fundingURL); if (response.ok) { const raw = await response.json(); if (raw.length < 1000) funding = raw.map((f) => ({ time: Number(f.fundingTime) / 1000, rate: Number(f.fundingRate) })) } } catch { /* Missing funding stays explicitly unavailable. */ }
    const { series, unavailable } = release === '-v4'
      ? await fetchHistoricalContext(symbol, frame, bars, hunterDefaults.higherFrames, analysisConfig.history, AbortSignal.timeout(30000))
      : { series: [], unavailable: [] }
    const at = performance.now()
    const report = runBacktest(symbol, frame, bars, analysisConfig, undefined, funding, hunterDefaults, series)
    const funded = { ...report, contextUnavailable: unavailable }
    const scores = report.snapshots.map((s) => s.setup.levelScore)
    results.push({ symbol, frame, sources: [url, fundingURL], fetchedAt: new Date(now).toISOString(), ...funded, elapsedMs: performance.now() - at, scoreDistribution: { count: scores.length, atLeast95: scores.filter((s) => s >= 95).length, histogram: Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`${i * 10}-${i === 9 ? 100 : i * 10 + 9}`, scores.filter((s) => s >= i * 10 && (i === 9 ? s <= 100 : s < (i + 1) * 10)).length])) } })
    console.log(`${symbol} ${frame}: n=${report.trades.length}; validation n=${report.validation.count}; ${Math.round(performance.now() - at)}ms`)
  } catch (error) { results.push({ symbol, frame, source: url, error: String(error) }); console.log(`${symbol} ${frame}: ${String(error)}`) }
  await new Promise((resolve) => setTimeout(resolve, 250))
}
mkdirSync('docs/validation', { recursive: true })
mkdirSync('artifacts', { recursive: true })
const payload = { note: 'Descriptive evaluation on six fixed current-survivor datasets. No parameter optimization. Datasets overlap in time; do not sum their net results as a portfolio. Not proof of profitability.', config: analysisConfig, results }
writeFileSync(`artifacts/historical-evaluation${release}-full.json`, JSON.stringify(payload, null, 2))
writeFileSync(`docs/validation/historical-evaluation${release}.json`, JSON.stringify({ ...payload, results: results.map(({ events, snapshots, signalOutcomes, ...result }) => ({ ...result, eventCount: events?.length, snapshotCount: snapshots?.length, outcomeCount: signalOutcomes?.length, horizonSamples: Object.fromEntries([5, 15, 30, 60, 240].map((h) => [h, signalOutcomes?.filter((o) => o.horizonsPct[h] !== null).length])) })) }, null, 2))
