import { readFileSync } from 'node:fs'
import { analysisConfig } from '../src/analysis/config.ts'
import { analyzeMarket } from '../src/analysis/engine.ts'
import { edgeAt, scannerHunterDefaults } from '../src/analysis/hunter.ts'
import { forecastMotion, upcomingBreakout } from '../src/analysis/breakoutForecast.ts'
import { aggregateClosed, structureFromFive, structureWindows } from '../src/analysis/weeklyStructure.ts'

// Run offline on a cached minute archive. The feature only sees bars closed
// at the prediction time. We score the first alert per level, not every refresh.
const [symbol = 'BTCUSDT', path = 'artifacts/structure-BTCUSDT-1796860800.json', tick = '0.1', days = '2'] = process.argv.slice(2)
const minutes = JSON.parse(readFileSync(path, 'utf8'))
const tickSize = Number(tick)
const horizon = Number(days)
if (!(tickSize > 0 && horizon > 0) || minutes.length < 11520
  || minutes.some((bar, i) => i && bar.time !== minutes[i - 1].time + 60)) throw Error('Expected continuous 1m archive, tick size and days')
const end = minutes.at(-1).time + 60
const bars = aggregateClosed(minutes, '5m', end, 24 * 240)
const minTime = end - horizon * 86400
const models = new Set()
const stats = { symbol, days: horizon, scans: 0, forecasts: 0, inBand: 0, in10To180: 0, tooSoon: 0, noCloseCross: 0, bands: {} }
const sample = []
for (let i = 2016; i < bars.length; i++) {
  const at = bars[i - 1].time + 300
  if (at < minTime || at + 10800 > end) continue
  const history = bars.slice(i - 2016, i)
  const weekly = structureFromFive(history, at, tickSize, analysisConfig)
  if (!weekly) continue
  const recent = history.slice(-analysisConfig.history)
  const report = analyzeMarket({ symbol, bars: recent, frame: '5m', tickSize,
    weekly, structureWindows, hunterPolicy: scannerHunterDefaults, earlyTracking: true, includeLevels: true,
  }, analysisConfig)
  stats.scans++
  // The UI picks one level per direction. Sort and score exactly one new
  // candidate per direction per scan, without counting refreshes again.
  const rows = report.setups.filter(row => row.levelScore >= scannerHunterDefaults.minNearQuality).flatMap(row => {
    row.forecastMotion = forecastMotion(row, recent, at)
    const forecast = upcomingBreakout(row, at * 1000)
    return forecast ? [{ row, forecast }] : []
  }).sort((a,b) => a.forecast.minutes - b.forecast.minutes || b.row.levelScore - a.row.levelScore)
  const directions = new Set()
  for (const {row, forecast} of rows) {
    if (directions.has(row.direction)) continue
    directions.add(row.direction)
    const id = row.id
    if (models.has(id)) continue
    models.add(id)
    const offset = Math.round((at - minutes[0].time) / 60)
    const hit = minutes.slice(offset, offset + 180).find(bar => bar.time + 60 <= (row.level.projection?.until ?? Infinity)
      && (row.direction === 'LONG' ? bar.close > edgeAt(row.level, row.direction, bar.time + 60)
        : bar.close < edgeAt(row.level, row.direction, bar.time + 60)))
    const elapsed = hit ? (hit.time + 60 - at) / 60 : null
    stats.forecasts++
    const band = stats.bands[forecast.from + '-' + forecast.to] ??= { total: 0, matches: 0 }
    band.total++
    if (elapsed === null) stats.noCloseCross++
    else if (elapsed < 10) stats.tooSoon++
    else { stats.in10To180++; if (elapsed >= forecast.from && elapsed <= forecast.to) { stats.inBand++; band.matches++ } }
    if (sample.length < 5) sample.push({ at: new Date(at*1000).toISOString(), direction: row.direction, band: [forecast.from, forecast.to], elapsed })
  }
}
console.log(JSON.stringify({ ...stats, sample, outcome: 'first 1m close beyond the level; not a profitability test' }, null, 2))
