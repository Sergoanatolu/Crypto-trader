import type { Bar } from '../levels.ts'
import { validateBars } from './math.ts'
import { closeAt, structureFromMinutes, structurePadding, type WeeklyStructure } from './weeklyStructure.ts'
import type { AnalysisConfig } from './config.ts'

const pageSize = 499
const fields = 8
const connect = () => new Promise<IDBDatabase>((resolve, reject) => {
  const request = indexedDB.open('crypto-trader-structure', 1)
  request.onupgradeneeded = () => request.result.createObjectStore('minutes')
  request.onsuccess = () => resolve(request.result)
  request.onerror = () => reject(request.error)
})

function read(db: IDBDatabase, symbol: string) {
  return new Promise<Bar[]>((resolve, reject) => {
    const request = db.transaction('minutes').objectStore('minutes').get(symbol)
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const data = request.result as Float64Array | undefined
      const bars: Bar[] = []
      for (let i = 0; data && i < data.length; i += fields) {
        const [time, open, high, low, close, volume, quote, buy] = data.subarray(i, i + fields)
        bars.push({ time, open, high, low, close, volume, quoteVolume: Number.isNaN(quote) ? undefined : quote,
          takerBuyVolume: Number.isNaN(buy) ? undefined : buy })
      }
      resolve(bars)
    }
  })
}

function save(db: IDBDatabase, symbol: string, bars: Bar[]) {
  return new Promise<void>((resolve, reject) => {
    const data = new Float64Array(bars.length * fields)
    bars.forEach((bar, i) => data.set([bar.time, bar.open, bar.high, bar.low, bar.close, bar.volume,
      bar.quoteVolume ?? NaN, bar.takerBuyVolume ?? NaN], i * fields))
    const tx = db.transaction('minutes', 'readwrite')
    tx.oncomplete = () => resolve()
    tx.onabort = () => reject(tx.error)
    tx.objectStore('minutes').put(data, symbol)
  })
}

export function missingMinutes(bars: Bar[], from: number, end: number) {
  let next = from
  for (const { time } of bars) {
    if (time < next) continue
    if (time >= end) break
    if (time > next) return { from: next, end: Math.min(time, next + pageSize * 60) }
    next += 60
  }
  return next < end ? { from: next, end: Math.min(end, next + pageSize * 60) } : undefined
}

// Plan non-overlapping pages. The session REST scheduler continues to
// enforce concurrency, spacing, exchange weight and cooldown for all calls.
export function missingPages(bars: Bar[], from: number, end: number, limit = 3) {
  const pages: { from: number; end: number }[] = []
  for (let next = from; next < end && pages.length < limit;) {
    const page = missingMinutes(bars, next, end)
    if (!page) break
    pages.push(page)
    next = page.end
  }
  return pages
}

export type HistoryCoverage = { pairs: number; complete: number; candles: number; expected: number; errors: number }

export async function runWeeklyHistory(
  markets: { symbol: string; tickSize?: number; listedAt?: number }[], cfg: AnalysisConfig, hours: number, signal: AbortSignal,
  fetchPage: (symbol: string, from: number, end: number) => Promise<Bar[]>,
  takeUpdates: (symbol: string) => Bar[],
  publish: (symbol: string, structure?: WeeklyStructure) => void,
  coverage: (state: HistoryCoverage) => void,
) {
  if (!markets.length) return
  const db = await connect()
  const counts = new Map<string, number>(), complete = new Set<string>(), errors = new Set<string>()
  const due = new Map<string, number>()
  let total = 0, coverageAt = 0, cursor = 0, pendingCoverage = false
  const emitCoverage = () => {
    coverageAt = Date.now()
    coverage({ pairs: counts.size, complete: complete.size, candles: total, expected: markets.length * hours * 60, errors: errors.size })
  }
  try {
    while (!signal.aborted) {
      const now = closeAt(Date.now() / 1000, 60)
      // Keep completed history current during a cold backfill of the rest of the market.
      let market = markets.find(({ symbol }) => complete.has(symbol) && now >= (due.get(symbol) ?? 0))
      if (!market) {
        for (let i = 0; i < markets.length; i++) {
          const next = markets[cursor]
          cursor = (cursor + 1) % markets.length
          if (now >= (due.get(next.symbol) ?? 0)) { market = next; break }
        }
      }
      if (!market) {
        if (pendingCoverage) { emitCoverage(); pendingCoverage = false }
        await new Promise<void>((resolve) => setTimeout(resolve, 1000))
        continue
      }
      {
        const { symbol, tickSize, listedAt } = market
        const end = now
        const windowStart = end - hours * 3600
        const from = Math.max(windowStart - structurePadding, listedAt ? Math.ceil(listedAt / 60) * 60 : 0)
        try {
          const stored = await read(db, symbol)
          signal.throwIfAborted()
          const merge = (...sources: Bar[][]) => [...new Map(sources.flatMap((source) => source
            .filter((bar) => bar.time >= from && bar.time < end && bar.time % 60 === 0 && !validateBars([bar], 60).length)
            .map((bar) => [bar.time, bar]))).values()].sort((a, b) => a.time - b.time)
          let bars = merge(stored, takeUpdates(symbol)), saved = stored
          let noHistory = false
          // Bound the work per visit so a deep backfill cannot block every other market.
          for (let i = 0; i < 8; i++) {
            const gaps = missingPages(bars, from, end)
            if (!gaps.length) break
            const chunks = await Promise.all(gaps.map(async (gap) =>
              (await fetchPage(symbol, gap.from, gap.end)).filter(({ time }) => time >= gap.from && time < gap.end)))
            signal.throwIfAborted()
            const next = merge(bars, ...chunks)
            if (next.length === bars.length) { noHistory = true; break }
            bars = next
            if ((i + 1) % 2 === 0) { await save(db, symbol, bars); saved = bars }
          }
          if (bars.length !== saved.length || bars[0]?.time !== saved[0]?.time || bars.at(-1)?.time !== saved.at(-1)?.time) await save(db, symbol, bars)
          const count = bars.reduce((sum, bar) => sum + Number(bar.time >= windowStart), 0)
          total += count - (counts.get(symbol) ?? 0)
          counts.set(symbol, count)
          const structure = count === hours * 60 ? structureFromMinutes(bars, closeAt(end, 300), tickSize, cfg, hours) : undefined
          if (structure) {
            structure.recentMinutes = bars.slice(-180)
            complete.add(symbol)
          } else complete.delete(symbol)
          publish(symbol, structure)
          errors.delete(symbol)
          due.set(symbol, noHistory ? end + 900 : structure ? closeAt(end, 300) + 300 : end + 60)
        } catch (error) {
          if (signal.aborted) throw error
          errors.add(symbol); complete.delete(symbol); publish(symbol)
          due.set(symbol, end + 120)
        }
        pendingCoverage = true
        if (Date.now() - coverageAt >= 1000) { emitCoverage(); pendingCoverage = false }
      }
    }
  } finally { db.close() }
}
