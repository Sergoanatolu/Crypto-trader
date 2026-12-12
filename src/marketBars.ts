import { parseKline } from './analysis/runtime.ts'
import { frameSeconds } from './analysis/config.ts'
import type { Bar } from './levels.ts'
import { dayStart, findLevels } from './levels.ts'
import { closeAt, structureFromSeries } from './analysis/weeklyStructure.ts'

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

export async function fetchChartStructure(symbol: string, hours: number, signal: AbortSignal, tickSize?: number) {
  const at = Math.floor(Date.now() / 1000)
  const series: Record<string, Bar[]> = {}
  for (const frame of ['15m', '1H', '4H']) {
    const step = frameSeconds(frame), end = closeAt(at, step), from = end - Math.floor(hours * 3600 / step) * step
    let cursor = end
    const parts: Bar[][] = []
    while (cursor > from) {
      const limit = Math.min(499, Math.ceil((cursor - from) / step))
      const batch = await fetchBars(symbol, frame, signal, cursor * 1000 - 1, limit)
      if (!batch.length || batch[0].time >= cursor) break
      parts.unshift(batch)
      cursor = batch[0].time
      if (batch.length < limit) break
    }
    series[frame] = parts.flat()
  }
  return structureFromSeries(series, at, tickSize, undefined, hours)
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
