import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { fetchBars } from '../src/marketBars.ts'
import { analysisConfig, frameSeconds } from '../src/analysis/config.ts'
import { hunterDefaults, scannerHunterDefaults, applyHunter } from '../src/analysis/hunter.ts'
import { evaluateRadar } from '../src/analysis/radarEvaluation.ts'
import { radarDefaults, scannerRadarDefaults } from '../src/analysis/preBreakout.ts'
import { aggregateClosed, closeAt, structureFromSeries, structureWindows } from '../src/analysis/weeklyStructure.ts'

const symbol = process.argv[2] ?? 'BTCUSDT'
if (!/^[A-Z0-9]+USDT$/.test(symbol)) throw new Error('Expected a Binance USDT-M symbol')
const days = [1, 3, 7, 14, 30]
const end = closeAt(process.argv[3] ? Date.parse(process.argv[3]) / 1000 : Date.now() / 1000, 300)
if (!Number.isFinite(end)) throw new Error('Invalid end timestamp')
const from = end - (Math.max(...days) + 8) * 86400
const signal = AbortSignal.timeout(600000)
const api = 'https://fapi.binance.com/fapi/v1/'
const offline = process.argv.includes('--cached')
let tickSize
if (offline) {
  const recorded = JSON.parse(readFileSync(`docs/validation/weekly-structure-${symbol.toLowerCase()}.json`, 'utf8'))
  if (recorded.symbol !== symbol || Date.parse(recorded.through) !== end * 1000) throw new Error('Tick size snapshot mismatch')
  tickSize = recorded.tickSize
} else {
  const response = await fetch(`${api}exchangeInfo`, { signal })
  if (!response.ok) throw new Error(`Exchange information HTTP ${response.status}`)
  const exchange = await response.json()
  tickSize = Number(exchange.symbols.find((row) => row.symbol === symbol)?.filters.find((filter) => filter.filterType === 'PRICE_FILTER')?.tickSize)
}
if (!(tickSize > 0)) throw new Error(`No exchange tick size for ${symbol}`)
mkdirSync('artifacts', { recursive: true })
const cache = `artifacts/structure-${symbol}-${end}.json`
if (!existsSync(cache)) {
  if (offline) throw new Error(`Missing ${cache}`)
  let cursor = end
  const parts = []
  while (cursor > from) {
    const limit = Math.min(499, (cursor - from) / 60)
    const batch = await fetchBars(symbol, '1m', signal, cursor * 1000 - 1, limit)
    if (batch.length !== limit || batch[0].time >= cursor || batch.at(-1).time !== cursor - 60) throw new Error(`Incomplete OHLCV at ${cursor}`)
    parts.unshift(batch)
    cursor = batch[0].time
    if (parts.length % 20 === 0) console.log(`Loaded ${parts.length} Binance pages`)
  }
  writeFileSync(cache, JSON.stringify(parts.flat()))
}
const minutes = JSON.parse(readFileSync(cache, 'utf8'))
if (minutes.length !== (end - from) / 60 || minutes[0].time !== from || minutes.at(-1).time !== end - 60) throw new Error('Incomplete cache')
let funding
if (!offline) try {
  const result = await fetch(`${api}fundingRate?symbol=${symbol}&startTime=${from * 1000}&endTime=${end * 1000 - 1}&limit=1000`, { signal })
  if (result.ok) {
    const rows = await result.json()
    if (Array.isArray(rows) && rows.length > 0 && rows.length < 1000) funding = rows.map((row) => ({ time: row.fundingTime / 1000, rate: Number(row.fundingRate) }))
  }
} catch (error) { console.error('Funding unavailable', String(error)) }
const bars = aggregateClosed(minutes, '5m', end, 38 * 24)
const config = applyHunter(analysisConfig, hunterDefaults)
const contexts = Object.fromEntries(['15m', '1H', '4H'].map((frame) => [frame, aggregateClosed(minutes, frame, end, 38 * 24)]))
const input = { symbol, frame: '5m', bars, tickSize,
  higherSeries: Object.entries(contexts).map(([frame, series]) => ({ frame, bars: series })) }
const scope = { from: (end - 30 * 86400) * 1000, windows: days, funding }
const activity = process.argv.includes('--activity')
if (activity && !offline) throw new Error('Use --cached with --activity to preserve the baseline')
if (activity) {
  const archivePath = `docs/validation/activity-counts-${end}.json.gz`
  const archive = existsSync(archivePath)
    ? JSON.parse(gunzipSync(readFileSync(archivePath)).toString('utf8'))[symbol]
    : JSON.parse(readFileSync(`artifacts/verified-trades-${symbol}-${end}.json`, 'utf8'))
  if (!archive) throw new Error(`No trade count series for ${symbol}`)
  if (archive.symbol !== symbol || archive.interval !== 300 || archive.end !== end || archive.start !== end - 31 * 86400
    || archive.counts.length !== 31 * 288 || !archive.counts.every((n) => Number.isSafeInteger(n) && n >= 0)) throw new Error('Invalid trade count archive')
  const sums = [0]
  for (const count of archive.counts) sums.push(sums.at(-1) + count)
  scope.activityAt = (at) => {
    const cutoff = at / 1000, i = (cutoff - minutes[0].time) / 60
    if (at < scope.from || i < 1440) return
    // Bound rolling trades by whole 5m candles. The unclosed candle is never read.
    const k = Math.floor((cutoff - archive.start) / 300)
    const lower = sums[k] - sums[Math.ceil((cutoff - 86400 - archive.start) / 300)]
    const lastClosedDayTrades = sums[k] - sums[k - 288]
    const open = minutes[i - 1440].open
    let high = open, quoteVolume = 0
    for (let j = i - 1440; j < i; j++) {
      high = Math.max(high, minutes[j].high)
      quoteVolume += minutes[j].quoteVolume
    }
    // A complete exchange-wide ranking cannot be reconstructed from two markets.
    return { change: (minutes[i - 1].close - open) / open * 100, peakChange: (high - open) / open * 100,
      quoteVolume, marketObservedAt: at, tradeCount: lower, lastClosedDayTrades }
  }
}
const run = (withStructure) => {
  const start = performance.now()
  let cutoff = 0, snapshot
  let snapshots = 0, validLevels = 0, contacts = 0
  const replay = evaluateRadar({ ...input, includeLevels: activity, structureWindows: withStructure ? structureWindows : undefined }, minutes, analysisConfig,
    activity ? scannerHunterDefaults : hunterDefaults, activity ? [scannerRadarDefaults] : [radarDefaults], { ...scope, weeklyAt: withStructure ? (at) => {
      const next = closeAt(at, 300)
      if (next === cutoff) return snapshot
      cutoff = next
      const observation = Object.fromEntries(Object.entries({ '5m': bars, ...contexts }).map(([frame, series]) => {
        const step = frameSeconds(frame), endAt = closeAt(next, step)
        const start = Math.max(0, Math.round((endAt - series[0].time - 168 * 3600) / step))
        const finish = Math.max(start, Math.round((endAt - series[0].time) / step))
        return [frame, series.slice(start, finish)]
      }))
      snapshot = structureFromSeries(observation, next, tickSize, config)
      if (snapshot) {
        snapshots++
        validLevels += snapshot.levels.length
        contacts += snapshot.levels.reduce((sum, zone) => sum + zone.touches, 0)
      }
      return snapshot
    } : undefined })
  return { computeMs: Math.round(performance.now() - start), snapshots, validLevels, contacts,
    diagnostics: replay.diagnostics[0], windows: replay.versions[1].windows, watches: replay.weeklyWatch,
    breakoutAudit: replay.breakoutAudit }
}
const baseline = offline ? JSON.parse(readFileSync(`docs/validation/weekly-structure-${symbol.toLowerCase()}.json`, 'utf8')).weekly : run(false)
const weekly = run(true)
const report = { symbol, from: new Date(from * 1000).toISOString(), through: new Date(end * 1000).toISOString(),
  candles: minutes.length, tickSize, fundingRows: funding?.length ?? null, api, baseline, weekly }
const output = activity ? `artifacts/activity-${symbol}.json`
  : offline ? `artifacts/replay-weekly-${symbol}.json` : `docs/validation/weekly-structure-${symbol.toLowerCase()}.json`
writeFileSync(output, JSON.stringify(report, null, 2) + '\n')
console.log('Three-touch horizontal watches', weekly.watches.warnings, 'with crossing in 1–10m', weekly.watches.certainLead1to10)
console.table(weekly.windows.map((row, i) => ({ days: row.days, oldWarnings: baseline.windows[i].warnings,
  newWarnings: row.warnings, oldCrossings: baseline.windows[i].references, newCrossings: row.references, early: row.certainLead1to10 })))
