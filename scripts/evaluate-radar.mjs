import { readFileSync, writeFileSync } from 'node:fs'
import { fetchBars, fetchHistoricalContext } from '../src/marketBars.ts'
import { analysisConfig } from '../src/analysis/config.ts'
import { hunterDefaults } from '../src/analysis/hunter.ts'
import { evaluateRadar } from '../src/analysis/radarEvaluation.ts'

const input = JSON.parse(readFileSync('docs/validation/historical-evaluation-initial.json'))
const panels = input.results.filter(({ frame }) => frame === '5m' || frame === '15m')
const signal = AbortSignal.timeout(240000)
const exchange = await fetch('https://fapi.binance.com/fapi/v1/exchangeInfo', { signal })
if (!exchange.ok) throw new Error(`Exchange info ${exchange.status}`)
const exchangeInfo = await exchange.json()
const results = []

for (const panel of panels) {
  const { symbol, frame } = panel
  const end = Number(new URL(panel.sources[0]).searchParams.get('endTime'))
  try {
    const bars = await fetchBars(symbol, frame, signal, end)
    const tickSize = Number(exchangeInfo.symbols.find((item) => item.symbol === symbol)?.filters.find((item) => item.filterType === 'PRICE_FILTER')?.tickSize)
    const { series, unavailable } = await fetchHistoricalContext(symbol, frame, bars, hunterDefaults.higherFrames, analysisConfig.history, signal)
    const batches = []
    let cursor = end
    while (cursor >= bars[0].time * 1000) {
      const batch = await fetchBars(symbol, '1m', signal, cursor, Math.min(1000, Math.floor((cursor - bars[0].time * 1000) / 60000) + 1))
      if (!batch.length || batch[0].time * 1000 > cursor) break
      batches.unshift(batch)
      cursor = batch[0].time * 1000 - 1
    }
    const result = evaluateRadar({ symbol, frame, bars, higherSeries: series, tickSize, hunterPolicy: hunterDefaults }, batches.flat())
    results.push({ symbol, frame, end, tickSize, unavailable, ...result })
    console.log(symbol, frame, result.versions.map(({ validation }) => `${validation.warnings}/${validation.certainLead1to10}/${validation.references}`).join(' · '))
  } catch (error) {
    results.push({ symbol, frame, end, error: String(error) })
    console.error(symbol, frame, String(error))
  }
}
writeFileSync('docs/validation/historical-evaluation-radar-audit.json', JSON.stringify({
  source: 'Binance USD-M futures, original V4 panel end times, 1m replay with 5m/15m structures and closed HTF context',
  versions: ['V4', 'Revised strict radar', 'Revised balanced radar'],
  counts: 'Crossing references are episode-specific and may overlap. Lead is a bounded interval; display latency and live-only facts are unavailable.',
  results,
}, null, 2) + '\n')
if (results.some((item) => item.error)) process.exitCode = 1
