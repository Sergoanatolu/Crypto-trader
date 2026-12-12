import { parseKline } from './analysis/runtime.ts'
import { frameSeconds } from './analysis/config.ts'
import type { Bar } from './levels.ts'
import { dayStart, findLevels } from './levels.ts'
import { closeAt, structureFromFive } from './analysis/weeklyStructure.ts'
import type { AnalysisConfig } from './analysis/config.ts'

export async function fetchHuntLevels(symbol: string, signal: AbortSignal, loader = fetchBars) {
  const cutoff = dayStart()
  const groups = []
  for (const [frame, seconds] of [['5M', 300], ['1H', 3600], ['4H', 14400]] as const) {
    const bars = await loader(symbol, frame, signal, cutoff - 1)
    groups.push({ frame, levels: findLevels(bars.filter((bar) => (bar.time + seconds) * 1000 <= cutoff)).map((level) => ({ ...level, sourceFrame: frame })) })
  }
  return groups
}

export class MarketRateLimitError extends Error {
  retryMs: number
  constructor(status: number, retryAfter: string | null) {
    super(`Binance: ${status}`)
    const seconds = Number(retryAfter)
    const until = Date.parse(retryAfter ?? '') - Date.now()
    this.retryMs = Math.max(300000, Number.isFinite(seconds) ? seconds * 1000 : Number.isFinite(until) ? until : 0)
  }
}

export async function fetchBars(symbol: string, frame: string, signal: AbortSignal, end?: number, limit = 1000): Promise<Bar[]> {
  const response = await fetch(`https://fapi.binance.com/fapi/v1/klines?symbol=${symbol}&interval=${frame.toLowerCase()}&limit=${limit}${end === undefined ? '' : `&endTime=${end}`}`, { signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]) })
  if (response.status === 429 || response.status === 418) throw new MarketRateLimitError(response.status, response.headers.get('Retry-After'))
  if (!response.ok) throw new Error(`Binance: ${response.status}`)
  const rows: unknown = await response.json()
  if (!Array.isArray(rows)) throw new Error('Invalid candles')
  return rows.map(parseKline)
}

export async function fetchChartStructure(symbol: string, hours: number, signal: AbortSignal, tickSize?: number, cfg?: AnalysisConfig) {
  const at = closeAt(Date.now() / 1000, 300)
  const from = closeAt(at, 14400) - hours * 3600
  let cursor = at
  const parts: Bar[][] = []
  while (cursor > from) {
    const limit = Math.min(499, (cursor - from) / 300)
    const batch = await fetchBars(symbol, '5m', signal, cursor * 1000 - 1, limit)
    if (!batch.length || batch[0].time >= cursor) break
    parts.unshift(batch)
    cursor = batch[0].time
    if (batch.length < limit) break
  }
  return structureFromFive(parts.flat(), at, tickSize, cfg, hours)
}

export async function fetchHistoricalContext(symbol: string, frame: string, bars: Bar[], contexts: string[], warmup: number, signal: AbortSignal) {
  const series: { frame: string; bars: Bar[] }[] = []
  const unavailable: string[] = []
  if (!bars.length) return { series, unavailable }
  const end = (bars.at(-1)!.time + frameSeconds(frame)) * 1000 - 1
  for (const higher of contexts) {
    if (frameSeconds(higher) <= frameSeconds(frame)) continue
    const start = bars[0].time - frameSeconds(higher) * warmup
    let cursor = end
    try {
      const history: Bar[][] = []
      while (cursor / 1000 >= start) {
        const limit = Math.min(1000, Math.ceil((cursor / 1000 - start) / frameSeconds(higher)) + 1)
        const batch = await fetchBars(symbol, higher, signal, cursor, limit)
        if (!batch.length || batch[0].time * 1000 > cursor) break
        history.unshift(batch)
        cursor = batch[0].time * 1000 - 1
        if (batch.length < limit) break
      }
      const candles = history.flat()
      if (candles.length) series.push({ frame: higher, bars: candles })
      else unavailable.push(higher)
    } catch (error) {
      signal.throwIfAborted()
      unavailable.push(higher)
      if (error instanceof MarketRateLimitError) break
    }
  }
  return { series, unavailable }
}
