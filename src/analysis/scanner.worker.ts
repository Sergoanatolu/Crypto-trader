/// <reference lib="webworker" />
import { analyzeMarket, annotateProvisional, replaySignals } from './engine.ts'
import { analysisConfig, frameSeconds, higherFrame, type AnalysisConfig } from './config.ts'
import type { AnalysisInput, Report, ScanMarket, ScanRow } from './types.ts'
import type { Bar } from '../levels.ts'

type Command = { type: 'analyze' | 'replay'; id: number; input: AnalysisInput; config?: AnalysisConfig } | { type: 'start'; markets: ScanMarket[]; frames: string[]; favorites: string[]; config: AnalysisConfig } | { type: 'stop' }
let generation = 0, controller = new AbortController(), lastRequest = 0, cooldownUntil = 0
const cache = new Map<string, { bars: Bar[]; fetchedAt: number }>()
const wait = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  const abort = () => { clearTimeout(timer); signal.removeEventListener('abort', abort); reject(new DOMException('Aborted', 'AbortError')) }
  const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve() }, ms)
  signal.addEventListener('abort', abort, { once: true }); if (signal.aborted) abort()
})
class RateLimit extends Error { until: number; constructor(until: number) { super('Binance rate limit'); this.until = until } }
async function loadBars(symbol: string, frame: string, signal: AbortSignal, cfg: AnalysisConfig): Promise<Bar[]> {
  const key = `${symbol}:${frame}`, seconds = frameSeconds(frame), now = Date.now(), existing = cache.get(key)
  if (existing && Math.floor(existing.fetchedAt / (seconds * 1000)) === Math.floor(now / (seconds * 1000))) return existing.bars
  await wait(Math.max(0, lastRequest + cfg.requestSpacingMs - Date.now(), cooldownUntil - Date.now()), signal)
  lastRequest = Date.now()
  // Refresh the overlapping tail, including the previous unfinished candle.
  const missing = existing ? Math.ceil((now / 1000 - existing.bars.at(-1)!.time) / seconds) + 2 : cfg.history
  const limit = Math.min(499, Math.max(3, missing))
  const response = await fetch(`https://fapi.binance.com/fapi/v1/klines?symbol=${symbol}&interval=${frame.toLowerCase()}&limit=${limit}`, { signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]) })
  if (response.status === 429 || response.status === 418) {
    const retry = response.headers.get('Retry-After'), delay = retry === null ? NaN : Number(retry)
    cooldownUntil = Date.now() + Math.max(60000, Number.isFinite(delay) ? delay * 1000 : Date.parse(retry ?? '') - Date.now() || 300000)
    throw new RateLimit(cooldownUntil)
  }
  if (!response.ok) throw new Error(`Binance HTTP ${response.status}`)
  const raw: unknown = await response.json()
  if (!Array.isArray(raw) || !raw.length || raw.some((r) => !Array.isArray(r) || r.length < 6)) throw new Error('Некоректна відповідь OHLCV')
  const loaded = raw.map((r): Bar => ({ time: Number(r[0]) / 1000, open: Number(r[1]), high: Number(r[2]), low: Number(r[3]), close: Number(r[4]), volume: Number(r[5]) }))
  const bars = [...new Map([...(existing?.bars ?? []), ...loaded].map((b) => [b.time, b])).values()].sort((a, b) => a.time - b.time).slice(-cfg.history)
  cache.delete(key); cache.set(key, { bars, fetchedAt: now })
  if (cache.size > 1200) cache.delete(cache.keys().next().value!)
  return bars
}
async function scan(command: Extract<Command, { type: 'start' }>, token: number) {
  const signal = controller.signal, { config: cfg, frames } = command
  const priority = new Set(command.favorites), quality = new Map<string, number>()
  const transitions = new Map<string, string>()
  const previousRows = new Map<string, ScanRow[]>()
  const reports = new Map<string, { signature: string; report: Report }>()
  let cycle = 0, consecutiveFailures = 0
  while (token === generation) {
    const markets = [...command.markets].sort((a, b) => Number(priority.has(b.symbol)) - Number(priority.has(a.symbol)) || (quality.get(b.symbol) ?? 0) - (quality.get(a.symbol) ?? 0) || b.quoteVolume - a.quoteVolume)
    let completed = 0, failed = 0
    for (const market of markets) for (const frame of frames) {
      if (token !== generation) return
      let report: Report | undefined
      try {
        const bars = await loadBars(market.symbol, frame, signal, cfg), htf = higherFrame(frame)
        let higherBars: Bar[] | undefined, higherError = ''
        try { higherBars = await loadBars(market.symbol, htf, signal, cfg) } catch (error) {
          if (error instanceof RateLimit || signal.aborted) throw error
          higherError = 'Старший ТФ недоступний'
        }
        const decision = (items: Bar[], f: string) => items.filter((b) => (b.time + frameSeconds(f)) * 1000 <= Date.now()).at(-1)
        const lastClosed = decision(bars, frame), higherClosed = decision(higherBars ?? [], htf)
        const key = `${market.symbol}:${frame}`, signature = `${lastClosed?.time}:${lastClosed?.close}:${lastClosed?.volume}:${bars.length}:${higherClosed?.time}`
        const cached = reports.get(key)
        report = cached?.signature === signature ? annotateProvisional(cached.report, bars, Date.now(), cfg) : analyzeMarket({ symbol: market.symbol, frame, bars, higherBars, higherFrame: htf }, cfg)
        reports.delete(key); reports.set(key, { signature, report })
        if (reports.size > 1200) reports.delete(reports.keys().next().value!)
        if (token !== generation) return
        const rows: ScanRow[] = [...report.setups, ...report.provisional].map((s) => ({ ...s, quoteVolume: market.quoteVolume, change: market.change, checkedAt: Date.now() }))
        const currentIds = new Set(rows.filter((r) => r.confirmed).map((r) => r.id))
        const invalidated = report.issues.length ? [] : (previousRows.get(key) ?? []).filter((r) => r.confirmed && r.status !== 'INVALIDATED' && !currentIds.has(r.id)).map((r): ScanRow => ({ ...r, status: 'INVALIDATED', price: bars.at(-1)!.close, updatedAt: Date.now() / 1000, checkedAt: Date.now() }))
        previousRows.set(key, rows.filter((r) => r.confirmed))
        rows.push(...invalidated)
        quality.set(market.symbol, rows[0]?.breakoutScore ?? 0)
        const alerts: ScanRow[] = []
        for (const row of rows.filter((s) => s.confirmed)) {
          const prior = transitions.get(row.id)
          if (prior && prior !== row.status && ['READY', 'BREAKOUT', 'CONFIRMED', 'RETEST'].includes(row.status)) alerts.push(row)
          transitions.set(row.id, row.status)
        }
        // Remove disappeared situations so a new lifecycle can initialize silently.
        const current = new Set(rows.filter((r) => r.confirmed).map((r) => r.id))
        for (const id of transitions.keys()) if (id.startsWith(`${market.symbol}:${frame}:`) && !current.has(id)) transitions.delete(id)
        postMessage({ type: 'result', symbol: market.symbol, frame, report, rows, alerts, warning: higherError })
        consecutiveFailures = 0
      } catch (error) {
        if (signal.aborted || token !== generation) return
        failed++; consecutiveFailures++
        if (error instanceof RateLimit) {
          postMessage({ type: 'cooldown', until: error.until })
          await wait(Math.max(0, error.until - Date.now()), signal)
        } else await wait(Math.min(30000, 1000 * 2 ** Math.min(5, consecutiveFailures)), signal)
        postMessage({ type: 'error', symbol: market.symbol, frame, message: error instanceof Error ? error.message : String(error) })
      }
      completed++
      postMessage({ type: 'progress', completed, total: markets.length * frames.length, failed, cycle, at: Date.now(), symbol: market.symbol, frame, issues: report?.issues ?? [] })
    }
    cycle++
    postMessage({ type: 'cycle', cycle, at: Date.now() })
    await wait(cfg.cyclePauseMs, signal)
  }
}
self.onmessage = (event: MessageEvent<Command>) => {
  const command = event.data
  if (command.type === 'analyze' || command.type === 'replay') {
    try { postMessage({ type: command.type, id: command.id, result: command.type === 'analyze' ? analyzeMarket(command.input, command.config ?? analysisConfig) : replaySignals(command.input, command.config ?? analysisConfig) }) }
    catch (error) { postMessage({ type: 'analysisError', id: command.id, message: String(error) }) }
    return
  }
  generation++; controller.abort(); controller = new AbortController()
  if (command.type === 'start') void scan(command, generation).catch((error) => { if (error?.name !== 'AbortError') postMessage({ type: 'error', message: String(error) }) })
}
