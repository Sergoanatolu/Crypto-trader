import { enrichSetup, type LiveFacts } from '../market/facts.ts'
import { analyzeMarket, annotateProvisional } from './engine.ts'
import { frameSeconds, higherFrame, type AnalysisConfig } from './config.ts'
import { KlineStreams, mergeBars, parseKline, runtimeConfig } from './runtime.ts'
import type { Bar } from '../levels.ts'
import type { Report, ScanMarket, ScanRow } from './types.ts'
import { SignalLedger, configHash, type SignalEvent, type SignalSnapshot } from './journal.ts'
import { measureOutcome, type SignalOutcome } from './outcomes.ts'
import { sniperStages, type SniperSettings } from './radar.ts'
export type ScanCommand = {
  type: 'start'
  markets: ScanMarket[]
  frames: string[]
  favorites: string[]
  config: AnalysisConfig
  sniper?: SniperSettings
  journal?: { events: SignalEvent[]; snapshots: SignalSnapshot[]; outcomes: SignalOutcome[] }
}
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
  const signalAges = new Map<string, { status: string; time: number; first: number }>()
  const jobs = markets.flatMap((market) => frames.map((frame) => ({ market, frame, key: `${market.symbol}:${frame}` })))
  const lookup = new Map(jobs.map((job) => [job.key, job])), favorites = new Set(command.favorites)
  const keys = [...new Set([[...frames].sort((a, b) => frameSeconds(a) - frameSeconds(b)).flatMap((frame) => markets.map((m) => `${m.symbol}:${frame}`)), jobs.map((j) => `${j.market.symbol}:${higherFrame(j.frame)}`)].flat())]
  let reserved = 0, cooldown = 0, requests = 0, failures = 0, computeMs = 0, cycle = 0, completed = 0, connection = { connected: 0, total: 0, streams: 0, at: 0 }
  const started = Date.now(), coverage = new Set<string>()
  let activeHTTP = 0, dirtyBusy = false, processingLagMs = 0
  const closedAt = new Map<string, number>(), lagSamples: number[] = []
  let bootstrapMs: number | null = null, lastProgress = 0, contextReady = false, closedUpdates = 0
  const ledger = new SignalLedger(), snapshots = new Map<string, SignalSnapshot[]>(), milestones = new Map<string, number>()
  const prefix = `${runtimeConfig.version}:${configHash(cfg)}:`
  ledger.restore(command.journal?.events.filter((event) => event.snapshotId.startsWith(prefix)) ?? [])
  for (const snapshot of command.journal?.snapshots ?? []) {
    if (!snapshot.id.startsWith(prefix)) continue
    const row = snapshot.setup
    const key = `${row.symbol}:${row.frame}`
    if (!lookup.has(key)) continue
    signalAges.set(row.id, { status: row.status, time: row.signalTime, first: snapshot.detectedAt })
    if (started / 1000 - snapshot.detectedAt < 240 * 60 + frameSeconds(row.frame)) {
      const tracked = snapshots.get(key) ?? []
      if (tracked.length < 100) snapshots.set(key, [...tracked, snapshot])
    }
  }
  for (const outcome of command.journal?.outcomes ?? []) {
    if (outcome.snapshotId.startsWith(prefix)) milestones.set(outcome.snapshotId, Math.max(outcome.milestone, milestones.get(outcome.snapshotId) ?? 0))
  }
  const streams = new KlineStreams(keys, (key, bar, closed) => {
    if (signal.aborted) return
    if (!closed) { if (lookup.has(key)) forming.set(key, bar); return }
    const [symbol, frame] = key.split(':')
    closedAt.set(key, Date.now())
    const existing = cache.get(key)
    if (!existing) return
    const merged = mergeBars(existing.bars, [bar], key.split(':')[1], cfg.history)
    cache.set(key, { bars: merged.bars, at: Date.now() }); forming.delete(key)
    if (merged.gap) repair.add(key)
    if (lookup.has(key)) dirty.add(key)
    // A new HTF close affects its dependent lower-timeframe scores too.
    for (const lower of frames) if (higherFrame(lower) === frame) dirty.add(`${symbol}:${lower}`)
  }, (state) => { for (const key of state.repairKeys ?? []) if (cache.has(key)) repair.add(key); connection = state; publish({ type: 'connection', ...state }) })
  streams.start()
  const load = (symbol: string, frame: string): Promise<Bar[]> => {
    const key = `${symbol}:${frame}`, existing = cache.get(key), at = Date.now(), seconds = frameSeconds(frame)
    const healthy = existing && existing.bars.at(-1)!.time >= Math.floor(at / (seconds * 1000)) * seconds - seconds && at - (streams.receivedAt.get(key) ?? 0) < 30000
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
      const requestedAt = Date.now()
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
      // A closed delta can arrive while REST is in flight. Keep the later observation.
      const latest = cache.get(key)
      const parsed = raw.map(parseKline)
      const stillForming = parsed.at(-1)
      if (lookup.has(key) && stillForming && (stillForming.time + seconds) * 1000 > requestedAt
        && stillForming.time > (latest?.bars.at(-1)?.time ?? 0)
        && stillForming.time > (forming.get(key)?.time ?? 0)) forming.set(key, stillForming)
      const incoming = parsed.filter((bar) => (bar.time + seconds) * 1000 <= requestedAt)
      if (!incoming.length && !existing) throw new Error('No closed OHLCV')
      const merged = mergeBars(existing?.bars ?? [], latest !== existing ? mergeBars(incoming, latest?.bars.slice(-1) ?? [], frame, cfg.history).bars : incoming, frame, cfg.history)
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
      const bars = await load(market.symbol, frame)
      if (signal.aborted) return
      const higher = cache.get(`${market.symbol}:${higherFrame(frame)}`)?.bars
      const closed = (items: Bar[], f: string) => {
        const tail = items.at(-1)
        return tail && (tail.time + frameSeconds(f)) * 1000 <= Date.now() ? tail : items.at(-2)
      }
      const fingerprint = (b?: Bar) => b ? `${b.time}:${b.open}:${b.high}:${b.low}:${b.close}:${b.volume}` : ''
      const signature = `${fingerprint(closed(bars, frame))}:${fingerprint(closed(higher ?? [], higherFrame(frame)))}:${bars[0]?.time}`
      const cached = reports.get(key), at = performance.now()
      const received = closedAt.get(key)
      if (received !== undefined) {
        closedAt.delete(key)
        closedUpdates++
        processingLagMs = Date.now() - received
        lagSamples.push(processingLagMs)
        if (lagSamples.length > 1024) lagSamples.shift()
      }
      const live = forming.get(key)
      const currentBars = live && live.time > (bars.at(-1)?.time ?? 0) && (live.time + frameSeconds(frame)) * 1000 > Date.now()
        ? [...bars, live] : bars
      const report = cached?.signature === signature
        ? annotateProvisional(cached.report, currentBars, Date.now(), cfg)
        : analyzeMarket({ symbol: market.symbol, frame, bars: currentBars, higherBars: higher, higherFrame: higherFrame(frame), tickSize: market.tickSize }, cfg)
      computeMs += performance.now() - at
      if (cached?.signature !== signature) report.setups = report.setups.map((setup) => enrichSetup(setup, liveFacts.get(market.symbol), cfg, setup.updatedAt * 1000))
      report.provisional = report.provisional.map((setup) => enrichSetup(setup, liveFacts.get(market.symbol), cfg, Date.now()))
      reports.set(key, { signature, report })
      // Do not publish identical closed snapshots every cycle. Provisional rows
      // get a throttled refresh, never a historical signal event.
      if (cached?.signature === signature && !report.provisional.length && !cached.report.provisional.length) return
      const currentMarket = liveMarkets.get(market.symbol) ?? market
      const rows: ScanRow[] = [...report.setups, ...report.provisional].map((r) => ({ ...r, quoteVolume: currentMarket.quoteVolume, change: currentMarket.change, marketObservedAt: currentMarket.observedAt ?? started, checkedAt: Date.now(), freshUntil: (report.asOf + frameSeconds(frame) * 2) * 1000 + 15000 }))
      for (const row of rows.filter((r) => r.confirmed)) {
        const previous = signalAges.get(row.id)
        row.firstDetectedAt = previous?.first ?? row.updatedAt
        if (previous?.status === row.status) row.signalTime = previous.time
        else signalAges.set(row.id, { status: row.status, time: row.signalTime, first: row.firstDetectedAt })
        if (command.sniper) {
          row.sniperPolicy = command.sniper
          const decision = sniperStages([row], command.sniper, row.checkedAt)
          row.sniperRejection = decision.rejected.get(row.id) ?? null
        }
      }
      const ids = new Set(rows.filter((r) => r.confirmed).map((r) => r.id))
      const invalidated = report.issues.length ? [] : (previousRows.get(key) ?? []).filter((r) => r.confirmed && r.status !== 'INVALIDATED' && !ids.has(r.id)).map((r): ScanRow => ({ ...r, status: 'INVALIDATED', updatedAt: Date.now() / 1000, checkedAt: Date.now() }))
      previousRows.set(key, rows.filter((r) => r.confirmed)); rows.push(...invalidated)
      const alerts: ScanRow[] = []
      for (const row of rows.filter((r) => r.confirmed)) {
        const prior = transitions.get(row.id)
        if (prior?.status !== row.status) {
          const emitted = prior && Date.now() - prior.at >= runtimeConfig.alertCooldownMs
            && ['READY', 'BREAKOUT', 'CONFIRMED', 'RETEST'].includes(row.status)
          if (emitted) alerts.push(row)
          transitions.set(row.id, { status: row.status, at: emitted ? Date.now() : prior?.at ?? 0 })
        }
      }
      if (!report.issues.length) coverage.add(market.symbol)
      const records = ledger.ingest(rows, cfg), tracked = [...(snapshots.get(key) ?? []), ...records.snapshots]
      snapshots.set(key, tracked.filter((s) => Date.now() / 1000 - s.detectedAt < 240 * 60 + frameSeconds(frame)).slice(-100))
      const outcomes = tracked.map((s) => measureOutcome(s, bars)).filter((o) => { if (!o.milestone || (milestones.get(o.snapshotId) ?? 0) >= o.milestone) return false; milestones.set(o.snapshotId, o.milestone); return true })
      publish({ type: 'result', symbol: market.symbol, frame, report: { consolidation: report.consolidation, issues: report.issues }, rows, alerts, config: cfg, records, outcomes })
    } catch (error) {
      if (signal.aborted) return
      failures++; publish({ type: 'error', symbol: market.symbol, frame, message: String(error) })
      await wait(Math.max(0, cooldown - Date.now(), Math.min(30000, 1000 * 2 ** Math.min(5, failures % 6))), signal)
    }
  }
  const progress = (job?: typeof jobs[number], force = false) => {
    const at = Date.now()
    if (!force && at - lastProgress < 100) return
    lastProgress = at
    const sorted = [...lagSamples].sort((a, b) => a - b)
    publish({ type: 'progress', completed, total: jobs.length, failed: failures, cycle, at,
      symbol: job?.market.symbol ?? '', frame: job?.frame ?? '', requests, computeMs, elapsedMs: at - started,
      coveredPairs: coverage.size, totalPairs: markets.length, streamConnected: connection.connected,
      streamTotal: connection.total, cacheEntries: cache.size, processingLagMs, activeHTTP, bootstrapMs, closedUpdates, contextReady,
      lagP50: sorted[Math.floor(sorted.length * 0.5)], lagP95: sorted[Math.floor(sorted.length * 0.95)], queue: dirty.size })
  }
  const drain = setInterval(() => {
    if (dirtyBusy || signal.aborted) return
    const keys = [...dirty].filter((key) => lookup.has(key) && cache.has(key)).slice(0, 60)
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
      bootstrapMs ??= Date.now() - started
      progress(undefined, true)
      // Only candidates with a visible setup need a separate HTF REST bootstrap.
      // Existing HTF scan jobs already populate the same cache.
      const htfJobs = ordered.filter(({ key }) => reports.get(key)?.report.setups.length)
      let htfCursor = 0
      await Promise.all(Array.from({ length: runtimeConfig.concurrency }, async () => {
        while (htfCursor < htfJobs.length && !signal.aborted) {
          const job = htfJobs[htfCursor++]
          try {
            const htf = higherFrame(job.frame)
            const previous = cache.get(`${job.market.symbol}:${htf}`)?.bars
            const next = await load(job.market.symbol, htf)
            if (next !== previous) dirty.add(job.key)
          } catch (error) {
            if (!signal.aborted) publish({ type: 'error', symbol: job.market.symbol, frame: higherFrame(job.frame), message: String(error) })
          }
        }
      }))
      contextReady = true
      const until = Date.now() + cfg.cyclePauseMs
      while (Date.now() < until && !signal.aborted) {
        progress(); await wait(250, signal)
      }
      if (signalAges.size > 20000) {
        const active = new Set([...previousRows.values()].flatMap((rows) => rows.map((row) => row.id)))
        for (const id of signalAges.keys()) if (!active.has(id)) { signalAges.delete(id); transitions.delete(id) }
      }
      if (milestones.size > 20000) {
        const active = new Set([...snapshots.values()].flatMap((rows) => rows.map((row) => row.id)))
        for (const id of milestones.keys()) if (!active.has(id)) milestones.delete(id)
      }
      cycle++
    }
  } finally { clearInterval(drain); streams.stop(); cache.clear(); forming.clear() }
}
