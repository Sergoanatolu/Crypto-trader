import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { decodeHunter, distanceToBoundary, edgeAt, hunterDefaults, hunterModes, hunterPolicyKey, qualifies, type HunterMode } from './analysis/hunter'
import { analysisConfig, scanFrames } from './analysis/config'
import { appendRecords, readRecords, type SignalEvent, type SignalSnapshot } from './analysis/journal'
import type { SignalOutcome } from './analysis/outcomes'
import { topSetups } from './analysis/runtime'
import { decodeScannerSettings } from './analysis/scannerSettings'
import type { Direction, ScanMarket, ScanRow, Status } from './analysis/types'
import { capturedFacts, type LiveFacts } from './market/facts'
import { SetupDiagnostics } from './SetupDiagnostics'
import { MarketList } from './MarketList'
import { useSavedState } from './useSavedState'
import { formatPrice } from './prices'

type Progress = {
  type: 'progress'; completed: number; total: number; failed: number; coveredPairs: number; totalPairs: number
  bootstrapMs: number | null; lagP50?: number; lagP95?: number; hotLagP95?: number
  processingLagMs: number; requests: number; queue: number; closedUpdates: number; contextReady: boolean
  streamConnected: number; streamTotal: number; watchCount: number; hotCount: number
}
type Result = {
  type: 'result'; symbol: string; frame: string; rows: ScanRow[]; alerts: ScanRow[]
  records: { snapshots: SignalSnapshot[]; events: SignalEvent[] }; outcomes: SignalOutcome[]; issues?: string[]
}
type WorkerMessage = Progress | Result | { type: 'error'; message: string } | { type: 'cooldown'; until: number }
const alertStages: Status[] = ['APPROACHING', 'READY', 'BREAKOUT', 'CONFIRMED', 'RETEST', 'FALSE_BREAKOUT']
const alertDefaults = { stages: alertStages, direction: 'ALL' as 'ALL' | Direction, minimum: 0, sound: false, enabled: false }
function decodeAlerts(value: unknown) {
  const saved = value && typeof value === 'object' ? value as Partial<typeof alertDefaults> : {}
  return { stages: Array.isArray(saved.stages) ? alertStages.filter((stage) => saved.stages!.includes(stage)) : alertStages,
    direction: saved.direction === 'LONG' || saved.direction === 'SHORT' ? saved.direction : 'ALL' as const,
    minimum: typeof saved.minimum === 'number' && Number.isFinite(saved.minimum) ? Math.min(100, Math.max(0, saved.minimum)) : 0,
    sound: saved.sound === true, enabled: saved.enabled === true }
}
const stageScore = (row: ScanRow) => row.status === 'BREAKOUT' || row.status === 'CONFIRMED' || row.status === 'RETEST'
  ? row.confirmationScore : row.setupScore
const modeLabels: Record<HunterMode, string> = {
  'NEAR LEVEL': 'Біля рівня',
  READY: 'Готові',
  BREAKOUT: 'Пробої',
  RETEST: 'Ретести',
}
const labels = {
  minVolume: 'Обсяг за 24 год, USDT', minTouches: 'Незалежні дотики', distancePct: 'Макс. відстань, %',
  levelScore: 'Якість рівня для READY', compression: 'Підтиснення для горизонтальних і похилих',
  rangeScore: 'Якість діапазону', readiness: 'Готовність', rvol: 'RVOL підтвердження', freeSpace: 'Вільний простір, %',
  falseBars: 'Вікно хибного пробою, свічок', activeBars: 'Строк пробою, свічок',
  minTrendGeometry: 'Мін. точність похилої межі', minNearQuality: 'Якість рівня для моніторингу',
  confirmations: 'Закриття для підтвердження', bufferATR: 'Буфер підтвердження, ATR',
}

export function BreakoutScanner({ markets, visible, connection, marketError, onSelect, selectedSymbol, onSelectMarket, children }: {
  markets: (ScanMarket & { name?: string })[]; visible: boolean; connection: string; marketError: string
  onSelect: (row: ScanRow) => void; children: ReactNode
  selectedSymbol: string; onSelectMarket: (symbol: string) => void
}) {
  const [policy, setPolicy, storageError] = useSavedState(hunterPolicyKey, hunterDefaults, decodeHunter)
  const [draft, setDraft] = useState(policy)
  const [legacy] = useSavedState('vanta-scanner-v2', decodeScannerSettings(null), decodeScannerSettings)
  const [geometry, setGeometry] = useSavedState('breakout-hunter-geometry-v4', legacy.config, (value) => decodeScannerSettings({ config: value }).config)
  const [geometryDraft, setGeometryDraft] = useState(geometry)
  const [watch, setWatch] = useSavedState<string[]>('breakout-hunter-watch-v4', [], (value) => Array.isArray(value) ? value.filter((id) => typeof id === 'string') : [])
  const [alertPolicy, setAlertPolicy] = useSavedState('breakout-hunter-alerts-v4', alertDefaults, decodeAlerts)
  const [mode, setMode] = useState<HunterMode>('READY')
  const [listMode, setListMode] = useState<'markets' | 'signals'>('markets')
  const [direction, setDirection] = useState<'ALL' | Direction>('ALL')
  const [query, setQuery] = useState('')
  const [running, setRunning] = useState(false)
  const [progress, setProgress] = useState<Progress | null>(null)
  const [error, setError] = useState('')
  const [cooldown, setCooldown] = useState(0)
  const [now, setNow] = useState(Date.now)
  const [entries, setEntries] = useState<Record<string, ScanRow[]>>({})
  const [selected, setSelected] = useState<ScanRow | null>(null)
  const [notice, setNotice] = useState<ScanRow | null>(null)
  const [scroll, setScroll] = useState(0)
  const [configuring, setConfiguring] = useState(false)
  const worker = useRef<Worker | null>(null), audio = useRef<AudioContext | null>(null)
  const latest = useRef({ markets, policy, geometry, alertPolicy, watch })
  useEffect(() => { latest.current = { markets, policy, geometry, alertPolicy, watch } }, [markets, policy, geometry, alertPolicy, watch])
  useEffect(() => {
    const instance = new Worker(new URL('./analysis/scanner.worker.ts', import.meta.url), { type: 'module' })
    worker.current = instance
    for (const facts of capturedFacts()) instance.postMessage({ type: 'facts', facts })
    const factsListener = (event: Event) => instance.postMessage({ type: 'facts', facts: (event as CustomEvent<LiveFacts>).detail })
    window.addEventListener('breakout-market-facts', factsListener)
    const pending = new Map<string, ScanRow[]>()
    const snapshots: SignalSnapshot[] = [], events: SignalEvent[] = [], outcomes: SignalOutcome[] = []
    let metrics: Progress | null = null
    const flush = () => {
      if (pending.size) { const batch = Object.fromEntries(pending); pending.clear(); setEntries((previous) => ({ ...previous, ...batch })) }
      if (metrics) { setProgress(metrics); metrics = null }
      if (snapshots.length || events.length || outcomes.length) {
        void Promise.all([appendRecords('signals', snapshots.splice(0)), appendRecords('events', events.splice(0)),
          appendRecords('outcomes', outcomes.splice(0))]).catch((issue) => setError(String(issue)))
      }
    }
    const aggregate = setInterval(flush, 100), clock = setInterval(() => setNow(Date.now()), 1000)
    instance.onmessage = ({ data }: MessageEvent<WorkerMessage>) => {
      if (data.type === 'progress') { metrics = data; return }
      if (data.type === 'cooldown') { setCooldown(data.until); return }
      if (data.type === 'error') { setError(data.message); return }
      if (data.type !== 'result') return
      const { symbol, frame, records } = data
      pending.set(`${symbol}:${frame}`, data.rows)
      snapshots.push(...records.snapshots); events.push(...records.events); outcomes.push(...data.outcomes)
      const prefs = latest.current.alertPolicy
      const alert = data.alerts.find((row) => (prefs.enabled || latest.current.watch.includes(row.id))
        && prefs.stages.includes(row.status) && (prefs.direction === 'ALL' || prefs.direction === row.direction)
        && (!prefs.minimum || (stageScore(row) ?? -1) >= prefs.minimum))
      if (!alert) return
      setNotice(alert)
      if (prefs.sound && audio.current?.state === 'running') {
        const context = audio.current, oscillator = context.createOscillator(), gain = context.createGain()
        gain.gain.value = 0.06; oscillator.connect(gain); gain.connect(context.destination)
        oscillator.frequency.value = 660; oscillator.start(); oscillator.stop(context.currentTime + 0.12)
      }
    }
    instance.onerror = (event) => { setError(event.message); setRunning(false) }
    return () => {
      window.removeEventListener('breakout-market-facts', factsListener)
      clearInterval(aggregate); clearInterval(clock); flush(); instance.terminate(); worker.current = null
      void audio.current?.close(); audio.current = null
    }
  }, [])
  useEffect(() => { worker.current?.postMessage({ type: 'markets', markets }) }, [markets])
  useEffect(() => { worker.current?.postMessage({ type: 'watch', ids: watch }) }, [watch])
  const symbols = markets.map((market) => market.symbol).sort().join(',')
  const configKey = JSON.stringify({ policy, geometry })
  useEffect(() => {
    if (!running || !symbols) return
    let cancelled = false
    const start = (events: SignalEvent[] = [], snapshots: SignalSnapshot[] = [], outcomes: SignalOutcome[] = []) => {
      if (cancelled) return
      setProgress(null); setError(''); setEntries({}); setCooldown(0)
      const saved = latest.current
      worker.current?.postMessage({ type: 'start', markets: saved.markets, frames: saved.policy.frames,
        favorites: [], config: saved.geometry, hunter: saved.policy, watched: saved.watch, journal: { events, snapshots, outcomes } })
    }
    void Promise.all([readRecords<SignalEvent>('events', 5000), readRecords<SignalSnapshot>('signals', 5000),
      readRecords<SignalOutcome>('outcomes', 5000)]).then(([events, snapshots, outcomes]) => start(events, snapshots, outcomes))
      .catch((issue) => { if (!cancelled) { setError(String(issue)); start() } })
    return () => { cancelled = true; worker.current?.postMessage({ type: 'stop' }) }
  }, [running, symbols, configKey])

  const marketMap = useMemo(() => new Map(markets.map((market) => [market.symbol, market])), [markets])
  const groups = useMemo(() => {
    const result: Record<HunterMode, ScanRow[]> = { 'NEAR LEVEL': [], READY: [], BREAKOUT: [], RETEST: [] }
    for (const rows of Object.values(entries)) for (const item of rows) {
      if (direction !== 'ALL' && direction !== item.direction) continue
      if (query && !item.symbol.includes(query.trim().toUpperCase())) continue
      const market = marketMap.get(item.symbol)
      const livePrice = item.livePrice ?? (market?.observedAt && market.observedAt >= item.updatedAt * 1000 && now - market.observedAt <= 30000 ? market.price : undefined)
      const row = livePrice ? { ...item, livePrice, level: { ...item.level, ...distanceToBoundary(item, livePrice, now / 1000) } } : item
      const classified = qualifies(row, policy, now)
      if (classified) result[classified].push(row)
    }
    for (const stage of hunterModes) result[stage] = topSetups(result[stage], true, true)
    return result
  }, [entries, marketMap, now, policy, direction, query])
  const rows = groups[mode]
  const focused = selected ? Object.values(entries).find((items) => items.some((row) => row.id === selected.id))?.find((row) => row.id === selected.id) ?? selected : null
  useEffect(() => {
    if (listMode === 'signals' && focused && selected && focused.status !== selected.status) onSelect(focused)
  }, [focused, selected, onSelect, listMode])
  const rowHeight = 66, start = Math.min(Math.max(0, rows.length - 1), Math.max(0, Math.floor(scroll / rowHeight) - 3))
  const current = (key: 'frames' | 'higherFrames', frame: string) => draft[key].includes(frame)
  const updateFrame = (key: 'frames' | 'higherFrames', frame: string) => setDraft((previous) => ({
    ...previous, [key]: previous[key].includes(frame) ? previous[key].filter((item) => item !== frame) : [...previous[key], frame],
  }))
  const geometryFields = ['zoneATR', 'pivotRadius', 'independentBars', 'touchDepartureATR', 'reactionATR', 'trendToleranceATR', 'maxTrendViolations', 'maxAge', 'compressionWindow', 'consolidationWindow', 'maxRangeATR'] as const

  return <section className="hunter-workspace" hidden={!visible} aria-label="Сканер пробоїв">
    <header className="hunter-bar">
      <div className="hunter-modes" role="group" aria-label="Стадія">
        {hunterModes.map((item) => <button key={item} aria-pressed={mode === item} onClick={() => { setMode(item); setListMode('signals'); setScroll(0) }}>{modeLabels[item]} <b>{groups[item].length}</b></button>)}
      </div>
      <label>Напрямок <select value={direction} onChange={(e) => setDirection(e.target.value as typeof direction)}>
        <option value="ALL">Усі</option><option>LONG</option><option>SHORT</option>
      </select></label>
      <button disabled={!markets.length} onClick={() => { if (!running) setListMode('signals'); setRunning(!running) }}>{running ? 'Зупинити' : 'Сканувати всі пари'}</button>
      <button aria-expanded={configuring} onClick={() => setConfiguring((value) => !value)}>Налаштування</button>
      <span className="hunter-feed">{connection} · {progress?.coveredPairs ?? 0}/{markets.length} пар</span>
    </header>
    <div className="scanner-progress" role="status">
      {running ? cooldown > now ? `Binance · пауза до ${new Date(cooldown).toLocaleTimeString('uk-UA')}`
        : progress ? `${progress.completed}/${progress.total} · помилок ${progress.failed}` : 'Завантаження закритих свічок…' : 'Сканування зупинено'}
      {marketError || error || storageError ? ` · ${marketError || error || 'Налаштування не збережено'}` : ''}
    </div>
    {progress && <div className="scanner-diagnostics" data-processing-lag={progress.processingLagMs}
      data-lag-p95={progress.lagP95} data-queue={progress.queue} data-closed-updates={progress.closedUpdates} data-context-ready={progress.contextReady}>
      Watchlist {progress.watchCount} · Hot Zone {progress.hotCount} · WS {progress.streamConnected}/{progress.streamTotal}
      {' · '}REST {progress.requests} · p50/p95 {progress.lagP50 ?? 'N/A'}/{progress.lagP95 ?? 'N/A'} мс · Hot p95 {progress.hotLagP95 ?? 'N/A'} мс
      {' · '}Старт {progress.bootstrapMs == null ? 'N/A' : `${(progress.bootstrapMs / 1000).toFixed(1)} с`}
    </div>}
    {configuring && <div className="hunter-settings">
      <div className="scanner-filter-grid">
        {(Object.keys(labels) as (keyof typeof labels)[]).map((key) => <label key={key}>{labels[key]}
          <input type="number" min="0" step="any" value={draft[key]} onChange={(e) => {
            const value = e.target.valueAsNumber
            if (Number.isFinite(value)) setDraft((previous) => ({ ...previous, [key]: value }))
          }} />
        </label>)}
      </div>
      {(['frames', 'higherFrames'] as const).map((key) => <fieldset key={key}>
        <legend>{key === 'frames' ? 'Глобальний цикл' : 'Таймфрейми підтвердження рівня'}</legend>
        {scanFrames.map((frame) => <label key={frame}><input type="checkbox" checked={current(key, frame)}
          disabled={current(key, frame) && draft[key].length === 1} onChange={() => updateFrame(key, frame)} />{frame}</label>)}
      </fieldset>)}
      <details><summary>Геометрія та дотики</summary><div className="scanner-filter-grid">
        {geometryFields.map((key) => <label key={key}>{key}<input type="number" min=".01" step="any" value={geometryDraft[key]}
          onChange={(e) => { const value = e.target.valueAsNumber; if (value > 0) setGeometryDraft((previous) => ({ ...previous, [key]: value })) }} /></label>)}
      </div></details>
      <details><summary>Сповіщення</summary>
        <label><input type="checkbox" checked={alertPolicy.enabled} onChange={(e) => setAlertPolicy({ ...alertPolicy, enabled: e.target.checked })} />Усі відповідні ситуації</label>
        <label><input type="checkbox" checked={alertPolicy.sound} onChange={(e) => {
          if (e.target.checked) { audio.current ??= new AudioContext(); void audio.current.resume() }
          setAlertPolicy({ ...alertPolicy, sound: e.target.checked })
        }} />Звук</label>
        <label>Напрямок <select value={alertPolicy.direction} onChange={(e) => setAlertPolicy({ ...alertPolicy, direction: e.target.value as typeof alertPolicy.direction })}>
          <option value="ALL">Усі</option><option>LONG</option><option>SHORT</option>
        </select></label>
        <label>Мін. оцінка <input type="number" min="0" max="100" value={alertPolicy.minimum}
          onChange={(e) => setAlertPolicy(decodeAlerts({ ...alertPolicy, minimum: e.target.valueAsNumber }))} /></label>
        {alertStages.map((stage) => <label key={stage}><input type="checkbox" checked={alertPolicy.stages.includes(stage)}
          onChange={(e) => setAlertPolicy({ ...alertPolicy, stages: e.target.checked ? [...alertPolicy.stages, stage] : alertPolicy.stages.filter((value) => value !== stage) })} />{stage}</label>)}
      </details>
      <button onClick={() => { setPolicy(decodeHunter(draft)); setGeometry(decodeScannerSettings({ config: geometryDraft }).config); setConfiguring(false) }}>Зберегти профіль</button>
      <button onClick={() => { setDraft(hunterDefaults); setGeometryDraft(analysisConfig) }}>Початкові значення</button>
    </div>}
    <div className="hunter-grid">
      <aside className="hunter-list">
        <div className="hunter-list-tabs" role="group" aria-label="Ліва панель">
          <button aria-pressed={listMode === 'markets'} onClick={() => setListMode('markets')}>Пари</button>
          <button aria-pressed={listMode === 'signals'} onClick={() => setListMode('signals')}>Ситуації</button>
        </div>
        <div className="hunter-panel-list" hidden={listMode !== 'markets'}>
          <MarketList markets={markets} selected={selectedSymbol} onSelect={(symbol) => { setSelected(null); onSelectMarket(symbol) }} />
        </div>
        {listMode === 'signals' && <>
        <input aria-label="Знайти ситуацію" value={query} placeholder="Пошук за символом" onChange={(e) => { setQuery(e.target.value); setScroll(0) }} />
        <div className="scanner-table-scroll" onScroll={(e) => setScroll(e.currentTarget.scrollTop)}>
          {!rows.length && <p className="scanner-empty">{running ? 'У цій стадії немає ситуацій за поточними порогами.' : 'Запустіть сканування ф’ючерсів.'}</p>}
          <div style={{ height: rows.length * rowHeight, position: 'relative' }}>
            {rows.slice(start, start + 32).map((row, i) => <button key={`${row.id}:${row.confirmed}`} className="scanner-table-row"
              aria-pressed={selected?.id === row.id} data-symbol={row.symbol} data-direction={row.direction}
              data-edge={edgeAt(row.level, row.direction, now / 1000)}
              style={{ position: 'absolute', top: (start + i) * rowHeight, height: rowHeight }}
              onClick={() => { setSelected(row); onSelect(row) }}>
              <strong>{row.symbol} <span className={row.direction === 'LONG' ? 'positive' : 'negative'}>{row.direction}</span></strong>
              <span>{[...new Set([row.frame, ...(row.relatedFrames ?? [])])].join(' / ')} · {row.level.distancePct.toFixed(2)}% · {stageScore(row) ?? 'N/A'}/100</span>
              <small>{row.formation} · {row.confirmed ? row.status : 'Попередній'} · {new Date(row.checkedAt).toLocaleTimeString('uk-UA')}</small>
            </button>)}
          </div>
        </div>
        </>}
      </aside>
      <div className="hunter-chart">{children}</div>
      {listMode === 'signals' && <aside className="hunter-detail">
        {focused ? <>
          <strong>{focused.symbol} · {focused.frame} · {focused.direction}</strong>
          <p>{focused.formation} · {focused.status}</p>
          <button aria-pressed={watch.includes(focused.id)} onClick={() => setWatch((previous) => previous.includes(focused.id)
            ? previous.filter((id) => id !== focused.id) : [...previous, focused.id])}>{watch.includes(focused.id) ? 'Не стежити' : 'Стежити за рівнем'}</button>
          <SetupDiagnostics setup={focused} />
          <p>Обсяг за 24 год {formatPrice(focused.quoteVolume)} USDT · RVOL {focused.rvol?.toFixed(2) ?? 'N/A'}</p>
        </> : <p>Виберіть ситуацію, щоб переглянути рівень, оцінки й ризики.</p>}
      </aside>}
    </div>
    {notice && <div className="scanner-notices hunter-notice" role="status">
      {notice.symbol} · {notice.frame} · {notice.direction} · {notice.status} · {formatPrice(notice.level.price)}
      {' · '}{new Date((notice.eventAt ?? notice.updatedAt) * 1000).toLocaleTimeString('uk-UA')} · {notice.formation}
      <button onClick={() => setNotice(null)}>Закрити</button>
    </div>}
  </section>
}
