import { readFileSync, writeFileSync } from 'node:fs'
import { fetchBars, fetchHistoricalContext } from '../src/marketBars.ts'
import { analysisConfig } from '../src/analysis/config.ts'
import { hunterDefaults } from '../src/analysis/hunter.ts'
import { evaluateRadar } from '../src/analysis/radarEvaluation.ts'
import { analyzeMarket } from '../src/analysis/engine.ts'
import { levelRejections } from '../src/analysis/qualityControl.ts'
import { PreBreakoutMonitor, radarDefaults } from '../src/analysis/preBreakout.ts'

const input = JSON.parse(readFileSync('docs/validation/historical-evaluation-initial.json'))
const option = (name) => process.argv.find((argument) => argument.startsWith(`--${name}=`))?.split('=').slice(1).join('=')
const symbolOption = option('symbol')?.toUpperCase(), frameOption = option('frame'), until = option('through')
const compare = process.argv.includes('--quality-control')
const earlier = compare ? await import('../artifacts/quality-baseline/src/analysis/radarEvaluation.ts') : undefined
const earlierEngine = compare ? await import('../artifacts/quality-baseline/src/analysis/engine.ts') : undefined
const earlierMonitor = compare ? await import('../artifacts/quality-baseline/src/analysis/preBreakout.ts') : undefined
if (symbolOption && !/^[A-Z0-9]+USDT$/.test(symbolOption)) throw new Error('Use a Binance USDT futures symbol')
if (frameOption && !['5m', '15m'].includes(frameOption)) throw new Error('Use --frame=5m or --frame=15m')
if (until && (!Number.isFinite(Date.parse(until)) || !symbolOption)) throw new Error('Use --symbol with an ISO timestamp in --through')
const panels = symbolOption
  ? (frameOption ? [frameOption] : ['5m', '15m']).map((frame) => ({ symbol: symbolOption, frame,
    sources: input.results.find((row) => row.symbol === symbolOption && row.frame === frame)?.sources ?? input.results.find((row) => row.frame === frame).sources }))
  : input.results.filter(({ frame }) => (frame === '5m' || frame === '15m') && (!frameOption || frame === frameOption))
const signal = AbortSignal.timeout(240000)
const exchange = await fetch('https://fapi.binance.com/fapi/v1/exchangeInfo', { signal })
if (!exchange.ok) throw new Error(`Exchange info ${exchange.status}`)
const exchangeInfo = await exchange.json()
const results = []

for (const panel of panels) {
  const { symbol, frame } = panel
  const duration = (frame === '5m' ? 5 : 15) * 60000
  const end = until ? Math.floor(Date.parse(until) / duration) * duration - 1 : Number(new URL(panel.sources[0]).searchParams.get('endTime'))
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
    const input = { symbol, frame, bars, higherSeries: series, tickSize, hunterPolicy: hunterDefaults }
    const minutes = batches.flat()
    const result = evaluateRadar(input, minutes)
    if (earlier && earlierEngine && earlierMonitor) {
      const old = earlier.evaluateRadar(input, minutes)
      const audit = (analyze, Monitor, limits, legacy) => {
        const monitor = new Monitor(), geometry = new Map(), direction = new Map()
        const result = { levels: 0, qualityLevels: 0, near: 0, compressed: 0, revisions: 0, directionChanges: 0 }
        for (let i = 60; i <= bars.length; i += 9) {
          const last = bars[i - 1], cutoff = last.time * 1000 + duration
          const closed = bars.slice(Math.max(0, i - analysisConfig.history), i)
          const report = analyze({ ...input, bars: closed, earlyTracking: true, now: cutoff }, analysisConfig)
          result.levels += report.levels.length + report.trends.length
          for (const row of report.setups) {
            if (row.level.breakTime !== null) continue
            const id = row.id
            if (direction.has(id) && direction.get(id) !== row.direction) result.directionChanges++
            direction.set(id, row.direction)
            const projection = row.level.projection, center = projection ? row.level.price + (row.level.anchorTime - projection.at) * projection.perSecond : row.level.price
            const key = [center.toPrecision(12), (row.level.high - row.level.low).toPrecision(10), projection?.perSecond.toPrecision(12)].join(':')
            if (geometry.has(id) && geometry.get(id) !== key) result.revisions++
            geometry.set(id, key)
            const good = !levelRejections(row, hunterDefaults, cutoff / 1000, limits.limits.freshContacts, limits.limits.trendTouches, limits.limits.widthATR).length
            result.qualityLevels += Number(good)
            const sample = { ...row, quoteVolume: Number.NaN, checkedAt: cutoff, change: 0, tickSize }
            const value = monitor.observe(sample, { symbol, at: cutoff, price: last.close, source: 'replay' }, undefined, cutoff,
              hunterDefaults, limits)?.observation
            if (!value) continue
            const near = legacy ? (value.distanceATR >= 0 && value.distancePct <= 2 * Math.max(0.6, Math.min(1.5, row.volatilityPct / 0.55))) : value.nearEligible
            if (near) result.near++
            if (legacy ? !value.rejected.some((reason) => ['no-structure', 'pullbacks', 'pullbacks-missing', 'not-approaching', 'direction-swings', 'expanding-volatility'].includes(reason))
              : value.compressionRejected?.length === 0) result.compressed++
          }
        }
        return result
      }
      results.push({ symbol, frame, end, tickSize, unavailable, old: old.versions[1], next: result.versions[1],
        oldAudit: audit(earlierEngine.analyzeMarket, earlierMonitor.PreBreakoutMonitor, earlierMonitor.radarDefaults, true),
        nextAudit: audit(analyzeMarket, PreBreakoutMonitor, radarDefaults, false), validation: result.diagnostics[0].validation })
    } else results.push({ symbol, frame, end, tickSize, unavailable, ...result })
    console.log(symbol, frame, result.versions.map(({ validation }) => `${validation.warnings}/${validation.certainLead1to10}/${validation.references}`).join(' · '))
  } catch (error) {
    results.push({ symbol, frame, end, error: String(error) })
    console.error(symbol, frame, String(error))
  }
}
const filename = compare ? 'quality-control-replay' : symbolOption ? `pre-breakout-${symbolOption}-${frameOption ?? '5m-15m'}`
  : process.argv.includes('--stability') ? 'pre-breakout-stability-replay' : 'pre-breakout-quality-replay'
writeFileSync(`docs/validation/${filename}.json`, JSON.stringify({
  source: 'Binance USD-M futures, original V4 panel end times, 1m replay with 5m/15m structures and closed HTF context',
  versions: compare ? ['Previous Strict Breakout', 'Quality Control Engine'] : ['V4', 'STRICT BREAKOUT MODE', 'Mandatory filters with lower comparison scores'],
  counts: 'Crossing references are episode-specific and may overlap. Lead is a bounded interval; display latency and live-only facts are unavailable.',
  results,
}, null, 2) + '\n')
if (results.some((item) => item.error)) process.exitCode = 1
