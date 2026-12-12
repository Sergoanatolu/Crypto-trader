import { writeFileSync } from 'node:fs'
import { analyzeMarket } from '../src/analysis/engine.ts'
import { frameSeconds, analysisConfig } from '../src/analysis/config.ts'
import { edgeAt } from '../src/analysis/hunter.ts'
import { detectorConfig, touchTolerance, touchATRSeries } from '../src/analysis/touches.ts'
import { fetchBars } from '../src/marketBars.ts'

const signal = AbortSignal.timeout(120000)
const symbols = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT']
const frames = ['5m', '15m']
const until = Date.now()
const response = await fetch('https://fapi.binance.com/fapi/v1/exchangeInfo', { signal })
if (!response.ok) throw new Error('Binance ' + response.status)
const exchange = await response.json()
const results = []
for (const symbol of symbols) for (const frame of frames) {
  const step = frameSeconds(frame), cutoff = Math.floor(until / (step * 1000)) * step * 1000
  const bars = await fetchBars(symbol, frame, signal, cutoff - 1)
  const tick = Number(exchange.symbols.find((entry) => entry.symbol === symbol)?.filters.find((item) => item.filterType === 'PRICE_FILTER')?.tickSize)
  if (bars.length < 600 || !(tick > 0)) throw new Error('Insufficient market input')
  const atr = touchATRSeries(bars, analysisConfig.touchATRPeriod)
  const index = new Map(bars.map((bar, i) => [bar.time, i]))
  const geometries = new Map(), evaluated = new Map(), attempts = new Set(), pending = new Set()
  const confirmedTypes = { horizontal: 0, trend: 0, range: 0 }
  let prefixes = 0, geometryChanges = 0, revisionChanges = 0, errors = 0
  for (let end = 240; end <= bars.length; end += 4) {
    const prefix = bars.slice(Math.max(0, end - analysisConfig.history), end), decision = prefix.at(-1).time + step
    const report = analyzeMarket({ symbol, frame, bars: prefix, now: decision * 1000, tickSize: tick, earlyTracking: true })
    prefixes++
    const zones = new Map(report.levels.map((zone) => [zone.id, { zone, type: 'horizontal' }]))
    for (const row of report.setups) zones.set(row.level.id, { zone: row.level, type: row.boundaryType })
    for (const trend of report.trends) {
      const id = frame + ':trend:' + trend.id
      if (!zones.has(id)) zones.set(id, { type: 'trend', zone: { id, price: trend.startPrice, low: trend.startPrice - trend.width,
        high: trend.startPrice + trend.width, originalKind: trend.kind, createdAt: trend.availableAt,
        touchHistory: trend.touchHistory, projection: { at: trend.from, perSecond: trend.slope / step, until: Infinity } } })
    }
    for (const { zone, type } of zones.values()) {
      const history = zone.touchHistory
      if (!history) continue
      const width = (zone.high - zone.low) / 2
      const direction = zone.originalKind === 'high' ? 'LONG' : 'SHORT'
      const center = (at) => edgeAt({ ...zone, projection: zone.projection && { ...zone.projection, until: Infinity } }, direction, at)
        + (direction === 'LONG' ? -width : width)
      const key = zone.id
      const geometry = [zone.price.toPrecision(13), width.toPrecision(10), zone.projection?.perSecond.toPrecision(12)].join(':')
      if (geometries.has(key) && geometries.get(key) !== geometry) geometryChanges++
      geometries.set(key, geometry)
      for (const at of history.attacks) attempts.add(key + ':' + at)
      if (history.pending) pending.add(key + ':' + history.pending.at)
      for (const touch of history.valid) {
        const id = key + ':' + touch.at, position = index.get(touch.at)
        const bar = bars[position], wick = direction === 'LONG' ? bar?.high : bar?.low
        const threshold = Math.min(width, touchTolerance(atr[position], tick, detectorConfig(analysisConfig)))
        if (touch.price !== wick || Math.max(Math.abs(center(touch.at) - touch.price), Math.abs(center(touch.at + step) - touch.price)) > threshold + 1e-8
          || touch.confirmedAt < Math.max(touch.at + 2 * step, zone.createdAt) || touch.confirmedAt > decision
          || touch.reactionATR < analysisConfig.touchReactionATR - 1e-8) errors++
        const signature = [touch.price, touch.confirmedAt].join(':')
        if (evaluated.has(id) && evaluated.get(id) !== signature) revisionChanges++
        if (!evaluated.has(id)) confirmedTypes[type]++
        evaluated.set(id, signature)
      }
    }
  }
  results.push({ symbol, frame, candles: bars.length, prefixes, independentTests: evaluated.size, repeatedAttacks: attempts.size,
    pendingObserved: pending.size, confirmedTypes, geometryChanges, revisionChanges, errors })
  console.log(JSON.stringify(results.at(-1)))
}
writeFileSync('docs/validation/independent-touches.json', JSON.stringify({ source: 'Binance USD-M closed OHLCV', capturedAt: new Date(until).toISOString(), results }, null, 2) + '\n')
if (results.some((row) => row.errors || row.geometryChanges || row.revisionChanges)) process.exitCode = 1
