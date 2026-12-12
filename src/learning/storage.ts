import { frameSeconds } from '../analysis/config.ts'
import { fetchBars, MarketRateLimitError } from '../marketBars.ts'
import type { Bar } from '../levels.ts'
import type { LiveFacts } from '../market/facts.ts'
import type { Example, Pattern, Series } from './patterns.ts'
import { learningFrames, upperBound } from './patterns.ts'
import type { Model } from './model.ts'
import type { PaperPolicy, Plan } from './research.ts'

type Stores = 'series' | 'examples' | 'models' | 'market' | 'flow' | 'predictions' | 'settings' | 'paper'
const stores: Stores[] = ['series', 'examples', 'models', 'market', 'flow', 'predictions', 'settings', 'paper']
let database: Promise<IDBDatabase> | undefined
function db() {
  return database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('crypto-trader-learning', 1)
    request.onupgradeneeded = () => { for (const store of stores) request.result.createObjectStore(store) }
    request.onerror = () => { database = undefined; reject(request.error) }
    request.onsuccess = () => resolve(request.result)
  })
}
export async function get<T>(store: Stores, key: string): Promise<T | undefined> {
  const database = await db()
  return new Promise((resolve, reject) => {
    const request = database.transaction(store).objectStore(store).get(key)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}
export async function put<T>(store: Stores, key: string, value: T) {
  const database = await db()
  await new Promise<void>((resolve, reject) => {
    const transaction = database.transaction(store, 'readwrite')
    transaction.objectStore(store).put(value, key)
    transaction.oncomplete = () => resolve()
    transaction.onabort = () => reject(transaction.error)
  })
}
export async function getAll<T>(store: Stores): Promise<T[]> {
  const database = await db()
  return new Promise((resolve, reject) => {
    const request = database.transaction(store).objectStore(store).getAll()
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}
export async function visit<T>(store: Stores, read: (value: T) => void): Promise<void> {
  const database = await db()
  return new Promise((resolve, reject) => {
    const request = database.transaction(store).objectStore(store).openCursor()
    request.onsuccess = () => {
      const cursor = request.result
      if (cursor) { read(cursor.value); cursor.continue() } else resolve()
    }
    request.onerror = () => reject(request.error)
  })
}
export type MarketHistory = { oi: { time: number; value: number }[]; funding: { time: number; rate: number }[]; checked: number }
export type LiveExample = { pattern: Pattern; forecast: Record<string, number>; model?: string; outcome?: Example;
  paper?: { rules: PaperPolicy; plan: Plan }; paperProcessed?: boolean }
export type LearningStats = { candles: number; pairs: number; gaps: number; examples: number; successes: number; failures: number;
  models: Pick<Model, 'id' | 'approved' | 'trainedAt'>[]; bytes: number | null; quota: number | null }

export async function stats(): Promise<LearningStats> {
  const database = await db()
  const series = await new Promise<{ bars: number; key: string; gaps: number }[]>((resolve, reject) => {
    const cursor = database.transaction('series').objectStore('series').openCursor()
    const output: { bars: number; key: string; gaps: number }[] = []
    cursor.onsuccess = () => {
      const item = cursor.result
      if (!item) { resolve(output); return }
      const entry = item.value as Series
      output.push({ bars: entry.bars.length, key: entry.symbol, gaps: entry.gaps })
      item.continue()
    }
    cursor.onerror = () => reject(cursor.error)
  })
  let examples = 0, successes = 0, failures = 0
  const tally = (examplesForPair: Example[]) => {
    examples += examplesForPair.length
    for (const example of examplesForPair) {
      if (example.outcomes.at(-1)?.success != null) successes++
      if (example.outcomes.at(-1)?.falseBreak != null) failures++
    }
  }
  await visit<Example[]>('examples', tally)
  await visit<LiveExample>('predictions', (item) => { if (item.outcome) tally([item.outcome]) })
  const models = (await getAll<Model>('models')).map(({ id, approved, trainedAt }) => ({ id, approved, trainedAt }))
  const storage = await navigator.storage.estimate().catch(() => undefined)
  return { candles: series.reduce((sum, row) => sum + row.bars, 0), pairs: new Set(series.map((row) => row.key)).size,
    gaps: series.reduce((sum, row) => sum + row.gaps, 0), examples, successes, failures,
    models, bytes: storage?.usage ?? null, quota: storage?.quota ?? null }
}
const delay = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  const abort = () => { clearTimeout(timer); reject(signal.reason) }
  const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve() }, ms)
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) abort()
})
export class Collector {
  private until = 0
  private signal: AbortSignal
  private checkpoint: (stage: string) => Promise<void>
  constructor(signal: AbortSignal, checkpoint: (stage: string) => Promise<void>) {
    this.signal = signal; this.checkpoint = checkpoint
  }

  private async request<T>(load: () => Promise<T>): Promise<T> {
    while (true) {
      await this.checkpoint('Завантаження')
      await delay(Math.max(350, this.until - Date.now()), this.signal)
      try { return await load() }
      catch (error) {
        if (!(error instanceof MarketRateLimitError)) throw error
        this.until = Date.now() + error.retryMs
        await this.checkpoint('Ліміт Binance · очікування до ' + new Date(this.until).toLocaleTimeString('uk-UA'))
      }
    }
  }

  async candles(symbol: string, frame: typeof learningFrames[number], days: number) {
    const key = symbol + ':' + frame
    const step = frameSeconds(frame), now = Math.floor(Date.now() / 1000 / step) * step
    // Higher frames retain sufficient warm-up even for short training ranges.
    const from = now - Math.max(160 * step, Math.ceil(days * 86400 / step) * step)
    const previous = await get<Series>('series', key)
    const cache = new Map<number, Bar>((previous?.bars ?? []).filter((bar) => bar.time >= from && bar.time < now).map((bar) => [bar.time, bar]))
    const ordered = () => [...cache.values()].sort((a, b) => a.time - b.time)
    const gaps = () => {
      const bars = ordered()
      return bars.slice(1).reduce((sum, bar, i) => sum + Math.max(0, (bar.time - bars[i].time) / step - 1), 0)
    }
    const save = () => put<Series>('series', key, { symbol, frame, bars: ordered(), gaps: gaps() })
    const pull = async (end: number, start: number) => {
      if (end < start) return []
      const batch = await this.request(() => fetchBars(symbol, frame, this.signal, (end + step) * 1000 - 1,
        Math.min(499, (end - start) / step + 1)))
      const accepted = batch.filter((bar) => Number.isSafeInteger(bar.time) && bar.time >= start && bar.time <= end
        && bar.time + step <= now && bar.low > 0 && bar.high >= Math.max(bar.open, bar.close, bar.low)
        && bar.low <= Math.min(bar.open, bar.close) && bar.volume >= 0)
      for (const bar of accepted) cache.set(bar.time, bar)
      if (accepted.length) await save()
      return accepted
    }
    const existing = ordered()
    const missing: [number, number][] = []
    if (existing.length === 0) missing.push([from, now - step])
    else {
      missing.push([existing.at(-1)!.time + step, now - step], [from, existing[0].time - step])
      for (let i = 1; i < existing.length; i++) if (existing[i].time - existing[i - 1].time > step) {
        missing.push([existing[i - 1].time + step, existing[i].time - step])
      }
    }
    for (const [start, end] of missing) {
      for (let cursor = end; cursor >= start;) {
        const batch = await pull(cursor, Math.max(start, cursor - 498 * step))
        if (!batch.length) break
        cursor = Math.min(...batch.map((bar) => bar.time)) - step
      }
    }
    await save()
    return cache.size
  }

  private json<T>(path: string) {
    return this.request(async () => {
      const response = await fetch('https://fapi.binance.com' + path, { signal: AbortSignal.any([this.signal, AbortSignal.timeout(12000)]) })
      if (response.status === 429 || response.status === 418) throw new MarketRateLimitError(response.status, response.headers.get('Retry-After'))
      if (!response.ok) throw new Error('Binance HTTP ' + response.status)
      return await response.json() as T
    })
  }

  async financials(symbol: string) {
    const now = Date.now(), previous = await get<MarketHistory>('market', symbol)
    if (previous && now - previous.checked < 3600000) return
    const start = Math.floor((now - 29 * 86400000) / 1000)
    const lastOI = previous?.oi.at(-1)?.time ?? start
    const oi = new Map((previous?.oi ?? []).filter((item) => item.time >= start).map((item) => [item.time, item]))
    // The endpoint retains about a month. Traverse small windows newest-first.
    for (let end = now, count = 0; end > lastOI * 1000 && count < 3; count++) {
      const min = Math.max(lastOI * 1000 + 1, end - 500 * 3600000 + 1)
      const rows = await this.json<{ timestamp: number; sumOpenInterest: string }[]>('/futures/data/openInterestHist?symbol='
        + symbol + '&period=1h&limit=500&startTime=' + min + '&endTime=' + end)
      for (const row of rows) if (Number(row.sumOpenInterest) > 0) oi.set(row.timestamp / 1000, { time: row.timestamp / 1000, value: Number(row.sumOpenInterest) })
      end = min - 1
    }
    const rates = await this.json<{ fundingTime: number; fundingRate: string }[]>('/fapi/v1/fundingRate?symbol='
      + symbol + '&limit=1000&startTime=' + Math.max(start, (previous?.funding.at(-1)?.time ?? start) + 1) * 1000)
    const funding = new Map((previous?.funding ?? []).filter((item) => item.time >= start).map((item) => [item.time, item]))
    for (const item of rates) if (Number.isFinite(Number(item.fundingRate))) {
      funding.set(item.fundingTime / 1000, { time: item.fundingTime / 1000, rate: Number(item.fundingRate) })
    }
    await put<MarketHistory>('market', symbol, { checked: now, oi: [...oi.values()].sort((a, b) => a.time - b.time),
      funding: [...funding.values()].sort((a, b) => a.time - b.time) })
  }
}
export type FlowMinute = { time: number; facts?: LiveFacts; bids?: [number, number][]; asks?: [number, number][];
  trades?: { id: number; time: number; price: number; quantity: number; sell: boolean }[] }
export async function saveFlow(symbol: string, time: number, facts: LiveFacts) {
  const key = symbol + ':' + Math.floor(time / 60000)
  const previous = await get<FlowMinute>('flow', key)
  await put<FlowMinute>('flow', key, { ...previous, time, facts })
}
export const candlesAt = (bars: Bar[], at: number, count: number) => bars.slice(upperBound(bars, at), upperBound(bars, at) + count)
