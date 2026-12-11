import { enrichSetup, type LiveFacts } from '../market/facts.ts'
import { analyzeMarket, annotateProvisional } from './engine.ts'
import { frameSeconds, higherFrame, type AnalysisConfig } from './config.ts'
import { KlineStreams, mergeBars, parseKline, runtimeConfig } from './runtime.ts'
import type { Bar } from '../levels.ts'
import type { Report, ScanMarket, ScanRow } from './types.ts'
import { SignalLedger, type SignalSnapshot } from './journal.ts'
import { measureOutcome } from './outcomes.ts'
export type ScanCommand = { type: 'start'; markets: ScanMarket[]; frames: string[]; favorites: string[]; config: AnalysisConfig }
type Publish = (value: unknown) => void
const wait = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  const abort = () => { clearTimeout(timer); signal.removeEventListener('abort', abort); reject(new DOMException('Aborted', 'AbortError')) }
  const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve() }, ms)
  signal.addEventListener('abort', abort, { once: true }); if (signal.aborted) abort()
})
export async function runSession(command: ScanCommand, signal: AbortSignal, publish: Publish, liveMarkets = new Map(command.markets.map((m) => [m.symbol, m])), liveFacts = new Map<string, LiveFacts>()) {
  const { config: cfg, frames, markets } = command
  const cache = new Map<string, { bars: Bar[]; at: number }>(), reports = new Map<string, { signature: string; report: Report }>()
  const inflight = new Map<string, Promise<Bar[]>>(), forming = new Map<string, Bar>(), dirty = new Set<string>(), repair = new Set<string>()
  const previousRows = new Map<string, ScanRow[]>(), transitions = new Map<string, { status: string; at: number }>()
  const signalAges = new Map<string, { status: string; time: number }>()
  const jobs = markets.flatMap((market) => frames.map((frame) => ({ market, frame, key: `${market.symbol}:${frame}` })))
  const lookup = new Map(jobs.map((job) => [job.key, job])), favorites = new Set(command.favorites)
  const keys = [...new Set([[...frames].sort((a, b) => frameSeconds(a) - frameSeconds(b)).flatMap((frame) => markets.map((m) => `${m.symbol}:${frame}`)), jobs.map((j) => `${j.market.symbol}:${higherFrame(j.frame)}`)].flat())]
  let reserved = 0, cooldown = 0, requests = 0, failures = 0, computeMs = 0, cycle = 0, completed = 0, connection = { connected: 0, total: 0, streams: 0, at: 0 }
  const started = Date.now(), coverage = new Set<string>()
  let activeHTTP = 0, dirtyBusy = false, processingLagMs = 0
  const closedAt = new Map<string, number>()
  const ledger = new SignalLedger(), snapshots = new Map<string, SignalSnapshot[]>(), milestones = new Map<string, number>()
  const streams = new KlineStreams(keys, (key, bar, closed) => {
    if (signal.aborted) return
    if (!closed) { forming.set(key, bar); return }
    closedAt.set(key, Date.now())
    const existing = cache.get(key)
    if (!existing) return
    const merged = mergeBars(existing.bars, [bar], key.split(':')[1], cfg.history)
    cache.set(key, { bars: merged.bars, at: Date.now() }); forming.delete(key)
    if (merged.gap) repair.add(key)
    dirty.add(key)
    // A new HTF close affects its dependent lower-timeframe scores too.
    if (!lookup.has(key)) for (const frame of frames) if (higherFrame(frame) === key.split(':')[1]) dirty.add(`${key.split(':')[0]}:${frame}`)
  }, (state) => { for (const key of state.repairKeys ?? []) if (cache.has(key)) repair.add(key); connection = state; publish({ type: 'connection', ...state }) })
  streams.start()
  const load = (symbol: string, frame: string): Promise<Bar[]> => {
    const key = `${symbol}:${frame}`, existing = cache.get(key), at = Date.now(), seconds = frameSeconds(frame)
    const healthy = at - (streams.receivedAt.get(key) ?? 0) < 30000
    if (existing && !repair.has(key) && (healthy || Math.floor(existing.at / (seconds * 1000)) === Math.floor(at / (seconds * 1000)))) return Promise.resolve(existing.bars)
    const active = inflight.get(key); if (active) return active
    const task = (async () => {
      while (activeHTTP >= runtimeConfig.concurrency) await wait(10, signal)
      signal.throwIfAborted(); activeHTTP++
      try {
      const slot = Math.max(Date.now(), reserved + cfg.requestSpacingMs, cooldown); reserved = slot
      await wait(Math.max(0, slot - Date.now()), signal)
      if (Date.now() < cooldown) await wait(cooldown - Date.now(), signal)
      const missing = existing && !repair.has(key) ? Math.ceil((Date.now() / 1000 - existing.bars.at(-1)!.time) / seconds) + 2 : cfg.history
      requests++
      const response = await fetch(`https://fapi.binance.com/fapi/v1/klines?symbol=${symbol}&interval=${frame.toLowerCase()}&limit=${Math.min(499, Math.max(3, missing))}`, { signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]) })
      const weight = Number(response.headers.get('X-MBX-USED-WEIGHT-1M'))
      if (weight >= 1800) { cooldown = Math.max(cooldown, Math.ceil(Date.now() / 60000) * 60000 + 1000); publish({ type: 'cooldown', until: cooldown }) }
      if ([429, 418].includes(response.status)) {
        const header = response.headers.get('Retry-After'), seconds = header === null ? NaN : Number(header)
        cooldown = Date.now() + Math.max(60000, Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header ?? '') - Date.now() || 300000)
        publish({ type: 'cooldown', until: cooldown }); throw new Error(`Binance ${response.status}; cooldown`)
      }
      if (!response.ok) throw new Error(`Binance HTTP ${response.status}`)
      const raw: unknown = await response.json(); if (!Array.isArray(raw) || !raw.length) throw new Error('Empty OHLCV')
      const merged = mergeBars(existing?.bars ?? [], raw.map(parseKline), frame, cfg.history)
      if (merged.gap) throw new Error('OHLCV gaps remain after repair')
      cache.set(key, { bars: merged.bars, at: Date.now() }); repair.delete(key)
      return merged.bars
      } finally { activeHTTP-- }
    })().finally(() => inflight.delete(key))
    inflight.set(key, task); return task
  }
  const process = async ({ market, frame, key }: typeof jobs[number]) => {
    if (signal.aborted) return
    try {
      const [bars, higher] = await Promise.all([load(market.symbol, frame), load(market.symbol, higherFrame(frame)).catch((error) => { if (signal.aborted || Date.now() < cooldown) throw error; publish({ type: 'error', symbol: market.symbol, frame: higherFrame(frame), message: String(error) }); return undefined })])
      if (signal.aborted) return
      const closed = (items: Bar[], f: string) => items.filter((b) => (b.time + frameSeconds(f)) * 1000 <= Date.now()).at(-1)
      const last = closed(bars, frame), ht = closed(higher ?? [], higherFrame(frame))
      const signature = `${last?.time}:${last?.close}:${last?.volume}:${ht?.time}:${ht?.close}:${ht?.volume}:${bars.length}`
      const cached = reports.get(key), at = performance.now()
      if (closedAt.has(key)) processingLagMs = Date.now() - closedAt.get(key)!
      const currentBars = forming.has(key) ? mergeBars(bars, [forming.get(key)!], frame, cfg.history).bars : bars
      const report = cached?.signature === signature ? annotateProvisional(cached.report, currentBars, Date.now(), cfg) : analyzeMarket({ symbol: market.symbol, frame, bars: currentBars, higherBars: higher, higherFrame: higherFrame(frame) }, cfg)
      computeMs += performance.now() - at
      if (cached?.signature !== signature) report.setups = report.setups.map((setup) => enrichSetup(setup, liveFacts.get(market.symbol), cfg, setup.updatedAt * 1000))
      report.provisional = report.provisional.map((setup) => enrichSetup(setup, liveFacts.get(market.symbol), cfg, Date.now()))
      reports.set(key, { signature, report })
      // Do not publish identical closed snapshots every cycle. Provisional rows
      // get a throttled refresh, never a historical signal event.
      if (cached?.signature === signature && !forming.has(key)) return
      const currentMarket = liveMarkets.get(market.symbol) ?? market
      const rows: ScanRow[] = [...report.setups, ...report.provisional].map((r) => ({ ...r, quoteVolume: currentMarket.quoteVolume, change: currentMarket.change, marketObservedAt: currentMarket.observedAt ?? started, checkedAt: Date.now(), freshUntil: (report.asOf + frameSeconds(frame) * 2) * 1000 }))
      for (const row of rows.filter((r) => r.confirmed)) {
        const previous = signalAges.get(row.id)
        if (previous?.status === row.status) row.signalTime = previous.time
        else signalAges.set(row.id, { status: row.status, time: row.signalTime })
      }
      const ids = new Set(rows.filter((r) => r.confirmed).map((r) => r.id))
      const invalidated = report.issues.length ? [] : (previousRows.get(key) ?? []).filter((r) => r.confirmed && r.status !== 'INVALIDATED' && !ids.has(r.id)).map((r): ScanRow => ({ ...r, status: 'INVALIDATED', updatedAt: Date.now() / 1000, checkedAt: Date.now() }))
      previousRows.set(key, rows.filter((r) => r.confirmed)); rows.push(...invalidated)
      const alerts: ScanRow[] = []
      for (const row of rows.filter((r) => r.confirmed)) {
        const prior = transitions.get(row.id)
        if (prior?.status !== row.status) {
          if (prior && Date.now() - prior.at >= runtimeConfig.alertCooldownMs && ['READY', 'BREAKOUT', 'RETEST'].includes(row.status)) alerts.push(row)
          transitions.set(row.id, { status: row.status, at: Date.now() })
        }
      }
      if (!report.issues.length) coverage.add(market.symbol)
      const records = ledger.ingest(rows, cfg), tracked = [...(snapshots.get(key) ?? []), ...records.snapshots]
      snapshots.set(key, tracked.filter((s) => Date.now() / 1000 - s.detectedAt < 240 * 60 + frameSeconds(frame)).slice(-100))
      const outcomes = tracked.map((s) => measureOutcome(s, bars)).filter((o) => { if (!o.milestone || (milestones.get(o.snapshotId) ?? 0) >= o.milestone) return false; milestones.set(o.snapshotId, o.milestone); return true })
      publish({ type: 'result', symbol: market.symbol, frame, report, rows, alerts, config: cfg, records, outcomes })
    } catch (error) {
      if (signal.aborted) return
      failures++; publish({ type: 'error', symbol: market.symbol, frame, message: String(error) })
      await wait(Math.max(0, cooldown - Date.now(), Math.min(30000, 1000 * 2 ** Math.min(5, failures % 6))), signal)
    }
  }
  const progress = (job?: typeof jobs[number]) => publish({ type: 'progress', completed, total: jobs.length, failed: failures, cycle, at: Date.now(), symbol: job?.market.symbol ?? '', frame: job?.frame ?? '', requests, computeMs, elapsedMs: Date.now() - started, coveredPairs: coverage.size, totalPairs: markets.length, streamConnected: connection.connected, streamTotal: connection.total, cacheEntries: cache.size, processingLagMs, activeHTTP })
  const drain = setInterval(() => {
    if (dirtyBusy || signal.aborted) return
    const keys = [...dirty].filter((key) => lookup.has(key) && cache.has(key) && cache.has(`${key.split(':')[0]}:${higherFrame(key.split(':')[1])}`)).slice(0, 20)
    if (!keys.length) return
    keys.forEach((key) => dirty.delete(key)); dirtyBusy = true
    void (async () => { for (const key of keys) await process(lookup.get(key)!); progress() })().catch((e) => { if (!signal.aborted) publish({ type: 'error', message: String(e) }) }).finally(() => { dirtyBusy = false })
  }, 100)
  try {
    while (!signal.aborted) {
      completed = 0
      // Every job is visited once per round; priority cannot starve the tail.
      const ordered = [...jobs].sort((a, b) => Number(favorites.has(b.market.symbol)) - Number(favorites.has(a.market.symbol)) || (reports.get(b.key)?.report.setups[0]?.breakoutScore ?? 0) - (reports.get(a.key)?.report.setups[0]?.breakoutScore ?? 0))
      let cursor = 0
      await Promise.all(Array.from({ length: runtimeConfig.concurrency }, async () => {
        while (cursor < ordered.length && !signal.aborted) { const job = ordered[cursor++]; await process(job); completed++; progress(job) }
      }))
      publish({ type: 'cycle', cycle: cycle + 1, at: Date.now() })
      const until = Date.now() + cfg.cyclePauseMs
      while (Date.now() < until && !signal.aborted) {
        progress(); await wait(250, signal)
      }
      cycle++
    }
  } finally { clearInterval(drain); streams.stop(); cache.clear(); forming.clear() }
}
