import { mkdirSync, writeFileSync } from 'node:fs'
import { fetchBars } from '../src/marketBars.ts'
import { frameSeconds } from '../src/analysis/config.ts'
import { learnPatterns, learningFrames } from '../src/learning/patterns.ts'
import { outcome, splitExamples, trainModel } from '../src/learning/model.ts'
import { profile } from '../src/learning/research.ts'

const exportPython = process.argv.includes('--python')
const qualityControl = process.argv.includes('--quality-control')
const requested = process.argv.slice(2).filter((item) => item !== '--python' && item !== '--quality-control')
const symbols = requested.length ? requested : ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT']
if (symbols.some((symbol) => !/^[A-Z0-9]{3,30}USDT$/.test(symbol))) throw new Error('Use Binance perpetual USDT symbols')
const signal = AbortSignal.timeout(220000)
const days = 9
const now = Math.floor(Date.now() / 60000) * 60000
const packs = new Map()
const tickResponse = await fetch('https://fapi.binance.com/fapi/v1/exchangeInfo', { signal })
if (!tickResponse.ok) throw new Error('Binance exchangeInfo HTTP ' + tickResponse.status)
const info = await tickResponse.json()
for (const symbol of [...new Set(['BTCUSDT', 'ETHUSDT', ...symbols])]) {
  const tick = Number(info.symbols.find((item) => item.symbol === symbol && item.contractType === 'PERPETUAL')?.filters.find((item) => item.filterType === 'PRICE_FILTER')?.tickSize)
  if (!(tick > 0)) throw new Error('Invalid pair ' + symbol)
  const frames = Object.fromEntries(await Promise.all(learningFrames.map(async (frame) => {
    const step = frameSeconds(frame), cutoff = Math.floor(now / (step * 1000)) * step * 1000
    let remaining = Math.max(180, Math.ceil(days * 86400 / step)), end = cutoff - 1
    const blocks = []
    while (remaining > 0) {
      const bars = await fetchBars(symbol, frame, signal, end, Math.min(499, remaining))
      if (!bars.length) break
      blocks.unshift(bars)
      remaining -= bars.length
      end = bars[0].time * 1000 - 1
    }
    return [frame, blocks.flat().filter((bar) => (bar.time + step) * 1000 <= cutoff)]
  })))
  packs.set(symbol, { frames, tick })
  console.log(symbol, Object.values(frames).map((bars) => bars.length).join('/'))
}
const examples = []
for (const symbol of symbols) {
  const { frames, tick } = packs.get(symbol)
  const rows = [...learnPatterns(symbol, frames, packs.get('BTCUSDT').frames['1m'], packs.get('ETHUSDT').frames['1m'], tick)].flat()
  console.log(symbol, rows.length, 'formations')
  examples.push(...rows)
}
const model = await trainModel(examples, async (stage) => console.log(stage))
if (exportPython) {
  const split = splitExamples(examples.filter((row) => outcome(row, '10') !== null))
  const fields = (rows) => rows.map((row) => ({ features: row.features, y: outcome(row, '10'), symbol: row.symbol, at: row.at }))
  mkdirSync('artifacts', { recursive: true })
  writeFileSync('artifacts/v7-python-input.json', JSON.stringify({ train: fields(split.train), calibration: fields(split.validation), test: fields(split.test), unseen: split.unseen }))
}
const { transform, models, ...evaluation } = model
void transform
mkdirSync('docs/validation', { recursive: true })
writeFileSync(qualityControl ? 'docs/validation/quality-control-learning.json' : 'docs/validation/v7-learning.json', JSON.stringify({ source: 'Binance futures public OHLCV', cutoff: new Date(now).toISOString(), days,
  qualityCounts: examples.reduce((counts, row) => { const key = `${row.quality?.validity ?? 'unknown'}:${row.result ?? 'unknown'}`; counts[key] = (counts[key] ?? 0) + 1; return counts }, {}),
  symbols, examples: examples.length, profile: profile(examples), algorithms: Object.fromEntries(Object.entries(models).map(([head, item]) => [head, item.fit.kind])),
  evaluation }, null, 2) + '\n')
console.log(JSON.stringify({ examples: examples.length, approved: model.approved, tenMinutes: model.metrics['10'], baseline: model.baseline['10']?.brier }))
