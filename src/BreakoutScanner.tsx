import { beforeBreakout, decodeSniper, fresh, sniperDefaults, sniperStages } from './analysis/radar'
import { RadarControls, type RadarMode } from './RadarControls'
import { capturedFacts, type LiveFacts } from './market/facts'
import type { SignalOutcome } from './analysis/outcomes'
import { SetupDiagnostics } from './SetupDiagnostics'
import { Presets } from './ScannerExtras'
import { SignalLedger, appendRecords, readRecords, type SignalSnapshot, type SignalEvent } from './analysis/journal'
import { topSetups } from './analysis/runtime'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useSavedState } from './useSavedState'
import { defaultScannerSettings, decodeScannerSettings, matchesFilters, statuses, inScannerMode } from './analysis/scannerSettings'
import type { ScannerSettings, ScannerMode } from './analysis/scannerSettings'
import type { ScanMarket, ScanRow } from './analysis/types'
import { scanFrames, factorLabels, extraFactorLabels } from './analysis/config'
import { fetchBars } from './marketBars'
import { formatPrice } from './prices'

type Progress = { closedUpdates?: number; contextReady?: boolean; bootstrapMs?: number | null; lagP50?: number; lagP95?: number; queue?: number; processingLagMs?: number; activeHTTP?: number; requests?: number; computeMs?: number; coveredPairs?: number; totalPairs?: number; streamConnected?: number; streamTotal?: number; cacheEntries?: number; elapsedMs?: number; completed: number; total: number; failed: number; cycle: number; at: number; symbol: string; frame: string }
type Entry = { consolidationBars: number; rows: ScanRow[] }
export function BreakoutScanner({ markets, favorites, mode, visible, onSelect, onRows }: { markets: ScanMarket[]; favorites: string[]; mode: ScannerMode; visible: boolean; onSelect: (row: ScanRow) => void; onRows: (rows: ScanRow[]) => void }) {
  const [radar, setRadar] = useSavedState<RadarMode>('breakout-v3-mode', 'all', (v) => v === 'early' || v === 'sniper' ? v : 'all')
  const [sniper, setSniper] = useSavedState('breakout-v3-sniper', sniperDefaults, decodeSniper)
  const [settings, setSettings, storageError] = useSavedState('vanta-scanner-v2', defaultScannerSettings, decodeScannerSettings)
  const [expanded, setExpanded] = useState(false)
  useEffect(() => { if (!expanded) return; const close = (event: KeyboardEvent) => { if (event.key === 'Escape') setExpanded(false) }; window.addEventListener('keydown', close); return () => window.removeEventListener('keydown', close) }, [expanded])
  const [running, setRunning] = useState(false), [editing, setEditing] = useState(false)
  const [entries, setEntries] = useState<Record<string, Entry>>({})
  const [progress, setProgress] = useState<Progress | null>(null), [error, setError] = useState('')
  const [cooldown, setCooldown] = useState(0), [now, setNow] = useState(Date.now)
  const [alerts, setAlerts] = useState<ScanRow[]>([]), [scroll, setScroll] = useState(0)
  const worker = useRef<Worker | null>(null), latest = useRef({ markets, favorites, settings, radar, sniper })
  const audio = useRef<AudioContext | null>(null)
  const [replaying, setReplaying] = useState(false), [replayMessage, setReplayMessage] = useState('')
  const [grouped, setGrouped] = useSavedState('vanta-grouped-v1', true, (v) => typeof v === 'boolean' ? v : true)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  useEffect(() => { latest.current = { markets, favorites, settings, radar, sniper } }, [markets, favorites, settings, radar, sniper])
  const update = <K extends keyof ScannerSettings>(key: K, value: ScannerSettings[K]) => setSettings((s) => ({ ...s, [key]: value }))
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 10000)
    const instance = new Worker(new URL('./analysis/scanner.worker.ts', import.meta.url), { type: 'module' })
    worker.current = instance
    capturedFacts().forEach((facts) => instance.postMessage({ type: 'facts', facts }))
    const onFacts = (event: Event) => instance.postMessage({ type: 'facts', facts: (event as CustomEvent<LiveFacts>).detail })
    window.addEventListener('breakout-market-facts', onFacts)
    const ledger = new SignalLedger()
    const pending = new Map<string, Entry>()
    const pendingSnapshots: SignalSnapshot[] = [], pendingEvents: SignalEvent[] = [], pendingOutcomes: SignalOutcome[] = []
    let pendingProgress: Progress | null = null
    const flush = () => {
      if (pending.size) { const batch = Object.fromEntries(pending); pending.clear(); setEntries((all) => ({ ...all, ...batch })) }
      if (pendingProgress) { setProgress(pendingProgress); pendingProgress = null }
      if (pendingSnapshots.length || pendingEvents.length || pendingOutcomes.length) void Promise.all([appendRecords('signals', pendingSnapshots.splice(0)), appendRecords('events', pendingEvents.splice(0)), appendRecords('outcomes', pendingOutcomes.splice(0))]).catch((e) => setError(`Journal: ${String(e)}`))
    }
    const flushTimer = setInterval(flush, 100)
    instance.onmessage = ({ data }) => {
      if (data.type === 'result') {
        const records = data.records ?? ledger.ingest(data.rows, data.config ?? latest.current.settings.config)
        pendingSnapshots.push(...records.snapshots); pendingEvents.push(...records.events); pendingOutcomes.push(...(data.outcomes ?? []))
        pending.set(`${data.symbol}:${data.frame}`, { consolidationBars: data.report.consolidation?.bars ?? 0, rows: data.rows })
        if (data.warning || data.report.issues.length) setError(`${data.symbol} ${data.frame}: ${data.warning || data.report.issues.join(', ')}`)
        const currentSettings = latest.current.settings
        if (currentSettings.notifications && data.alerts.length) {
          setAlerts((all) => [...data.alerts, ...all].slice(0, 30))
          if (currentSettings.sound && audio.current) {
            const oscillator = audio.current.createOscillator(), gain = audio.current.createGain()
            gain.gain.value = 0.06; oscillator.connect(gain); gain.connect(audio.current.destination)
            oscillator.frequency.value = 660; oscillator.start(); oscillator.stop(audio.current.currentTime + 0.12)
          }
        }
      } else if (data.type === 'progress') pendingProgress = data
      else if (data.type === 'cooldown') setCooldown(data.until)
      else if (data.type === 'error') setError(`${data.symbol ?? ''} ${data.frame ?? ''}: ${data.message}`)
    }
    instance.onerror = (event) => { setError(`Worker: ${event.message}`); setRunning(false) }
    return () => { window.removeEventListener('breakout-market-facts', onFacts); clearInterval(flushTimer); flush(); instance.terminate(); worker.current = null; clearInterval(timer); void audio.current?.close() }
  }, [])
  useEffect(() => { worker.current?.postMessage({ type: 'markets', markets }) }, [markets])
  const marketKey = markets.map((m) => m.symbol).sort().join(',')
  const scannerConfig = radar === 'sniper' ? { ...settings.config, confirmRVOL: sniper.breakoutConfirmationRVOL } : settings.config
  const configKey = JSON.stringify(scannerConfig), frameKey = settings.frames.join(',')
  useEffect(() => {
    if (!running || !latest.current.markets.length) { worker.current?.postMessage({ type: 'stop' }); return }
    setEntries({}); setProgress(null); setError(''); setCooldown(0)
    let cancelled = false
    const start = (events: SignalEvent[] = [], snapshots: SignalSnapshot[] = [], outcomes: SignalOutcome[] = []) => {
      if (cancelled) return
      worker.current?.postMessage({ type: 'start', markets: latest.current.markets, favorites: latest.current.favorites,
        frames: latest.current.settings.frames, config: JSON.parse(configKey), sniper: latest.current.radar === 'sniper' ? latest.current.sniper : undefined, journal: { events, snapshots, outcomes } })
    }
    void Promise.all([readRecords<SignalEvent>('events', 5000), readRecords<SignalSnapshot>('signals', 5000),
      readRecords<SignalOutcome>('outcomes', 5000)])
      .then(([events, snapshots, outcomes]) => start(events, snapshots, outcomes))
      .catch((error) => { if (!cancelled) { setError(String(error)); start() } })
    return () => { cancelled = true; worker.current?.postMessage({ type: 'stop' }) }

  }, [running, marketKey, configKey, frameKey])
  useEffect(() => { worker.current?.postMessage({ type: 'sniper', policy: radar === 'sniper' ? sniper : undefined }) }, [radar, sniper])
  const marketMap = useMemo(() => new Map(markets.map((m) => [m.symbol, m])), [markets])
  const allRows = useMemo(() => Object.values(entries).flatMap((entry) => entry.rows.map((row) => ({ ...row, livePrice: marketMap.get(row.symbol)?.price, level: { ...row.level, distancePct: marketMap.get(row.symbol)?.price ? Math.abs(marketMap.get(row.symbol)!.price! - row.level.price) / marketMap.get(row.symbol)!.price! * 100 : row.level.distancePct }, quoteVolume: marketMap.get(row.symbol)?.quoteVolume ?? row.quoteVolume, change: marketMap.get(row.symbol)?.change ?? row.change }))), [entries, marketMap])
  const baseRows = useMemo(() => allRows.filter((row) => settings.frames.includes(row.frame)
    && (radar === 'all' ? row.confirmed !== settings.provisional : row.confirmed)
    && matchesFilters(row, radar === 'all' ? settings : {
      ...settings, rvol: 0,
      ...(radar === 'sniper' ? { volume: 0, touches: 0, distance: Infinity, levelScore: 0, compressionScore: 0, freeSpace: 0, freshOnly: false } : {}),
    }, favorites, entries[`${row.symbol}:${row.frame}`]?.consolidationBars)
    && (radar !== 'all' || inScannerMode(row, mode, favorites))), [allRows, settings, favorites, entries, mode, radar])
  const sniperResult = useMemo(() => radar === 'sniper' ? sniperStages(baseRows, sniper, now) : null, [baseRows, sniper, radar, now])
  const staleCount = useMemo(() => allRows.filter((row) => row.confirmed && !fresh(row, now)).length, [allRows, now])
  const rows = useMemo(() => {
    const candidates = sniperResult?.rows ?? (radar === 'early' ? baseRows.filter((row) => fresh(row, now) && beforeBreakout(row)) : baseRows)
    return topSetups(candidates, grouped, radar !== 'all').sort((a, b) => {
      if (settings.sort === 'distance') return a.level.distancePct - b.level.distancePct
      if (settings.sort === 'updated') return b.updatedAt - a.updatedAt
      if (settings.sort === 'space') return (b.scenario?.freeSpacePct ?? -1) - (a.scenario?.freeSpacePct ?? -1)
      return radar === 'all' ? b.breakoutScore - a.breakoutScore
        : (b.setupScore ?? 0) - (a.setupScore ?? 0) || (b.coveragePct ?? 0) - (a.coveragePct ?? 0)
    })
  }, [baseRows, radar, now, sniperResult, grouped, settings.sort])
  useEffect(() => { onRows(rows) }, [rows, onRows])
  const selected = allRows.find((row) => row.id === selectedId && row.confirmed !== settings.provisional)
  const choose = (row: ScanRow) => { setSelectedId(row.id); onSelect(row) }
  const rowHeight = 43, start = Math.min(Math.max(0, rows.length - 1), Math.max(0, Math.floor(scroll / rowHeight) - 3)), end = Math.min(rows.length, start + 32)
  const numeric = (key: 'volume' | 'touches' | 'distance' | 'levelScore' | 'breakoutScore' | 'compressionScore' | 'duration' | 'minVolatility' | 'maxVolatility' | 'rvol' | 'freeSpace' | 'riskReward' | 'coverage' | 'maxSignalAge' | 'liquidityScore', label: string, step = 1) => <label>{label}<input type="number" min="0" step={step} value={settings[key]} onChange={(e) => update(key, Math.max(0, Number(e.target.value)))} /></label>
  const exportReplay = async () => {
    if (!selected) return
    setReplaying(true); setReplayMessage('Завантаження історії…')
    const replayWorker = new Worker(new URL('./analysis/scanner.worker.ts', import.meta.url), { type: 'module' })
    try {
      const bars = await fetchBars(selected.symbol, selected.frame, new AbortController().signal)
      replayWorker.onmessage = ({ data }) => {
        if (data.type === 'analysisError') { setReplayMessage(data.message); setReplaying(false); replayWorker.terminate(); return }
        const blob = new Blob([JSON.stringify({ symbol: selected.symbol, frame: selected.frame, config: settings.config, note: 'HTF confluence unavailable in this replay; scores are not probabilities.', events: data.result }, null, 2)], { type: 'application/json' })
        const url = URL.createObjectURL(blob), link = document.createElement('a')
        link.href = url; link.download = `${selected.symbol}-${selected.frame}-replay.json`; link.click(); URL.revokeObjectURL(url)
        setReplayMessage(`${data.result.length} змін статусу експортовано`); setReplaying(false); replayWorker.terminate()
      }
      replayWorker.onerror = (e) => { setReplayMessage(e.message); setReplaying(false); replayWorker.terminate() }
      replayWorker.postMessage({ type: 'replay', id: 1, input: { symbol: selected.symbol, frame: selected.frame, bars: bars.filter((b) => b.time * 1000 < Date.now() - ({ '1m': 60, '3m': 180, '5m': 300, '15m': 900, '30m': 1800, '1H': 3600, '4H': 14400, '1D': 86400 }[selected.frame] ?? 300) * 1000) }, config: settings.config })
      setReplayMessage('Відтворення закритих свічок у Worker…')
    } catch (e) { setReplayMessage(String(e)); setReplaying(false); replayWorker.terminate() }
  }
  return <section className={`breakout-workspace${expanded ? ' scanner-expanded' : ''}`} hidden={!visible} aria-label="Сканер пробоїв">
    <button className="setup-group-toggle" aria-pressed={grouped} onClick={() => setGrouped((v) => !v)}>{grouped ? 'Найкращі сетапи · показати всі' : 'Усі ситуації · згрупувати'}</button>
    <button className="scanner-expand" aria-label={expanded ? 'Згорнути сканер' : 'Розгорнути сканер'} onClick={() => setExpanded((v) => !v)}>{expanded ? 'Згорнути' : 'Розгорнути'}</button>
    {progress && <div className="scanner-diagnostics" data-processing-lag={progress.processingLagMs ?? 0} data-lag-p95={progress.lagP95} data-queue={progress.queue} data-closed-updates={progress.closedUpdates} data-context-ready={progress.contextReady}>Охоплення {progress.coveredPairs ?? 0}/{progress.totalPairs ?? markets.length} пар · REST {progress.requests ?? 'N/A'} · обчислення {progress.computeMs?.toFixed(0) ?? 'N/A'} мс · кеш {progress.cacheEntries ?? 0} · Stale {staleCount} / {allRows.filter((row) => row.confirmed).length} | Bootstrap {progress.bootstrapMs == null ? "N/A" : (progress.bootstrapMs / 1000).toFixed(1) + " s"} | p50/p95 {progress.lagP50 ?? "N/A"}/{progress.lagP95 ?? "N/A"} ms | queue {progress.queue ?? 0} | WS {progress.streamConnected ?? 0}/{progress.streamTotal ?? 0} · затримка обробки {progress.processingLagMs ?? 'N/A'} мс · {((progress.elapsedMs ?? 0) / 1000).toFixed(0)} с</div>}
    <RadarControls mode={radar} onMode={setRadar} settings={sniper} onSettings={setSniper} counts={sniperResult?.counts ?? []} rejected={[...(sniperResult?.rejected ?? [])].slice(0, 12).map(([id, reason]) => ({ id, reason }))} />
    <header className="scanner-heading"><strong>Сканер пробоїв</strong><span>{markets.length} пар · {settings.frames.join(' / ')}</span><button onClick={() => { if (!running && settings.sound) { audio.current ??= new AudioContext(); void audio.current.resume() } setRunning((v) => !v) }} disabled={!markets.length}>{running ? 'Зупинити' : 'Сканувати всі пари'}</button><button aria-expanded={editing} onClick={() => setEditing((v) => !v)}>Налаштування</button></header>
    <div className="scanner-progress" role="status">{running ? cooldown > now ? `Ліміт Binance. Пауза до ${new Date(cooldown).toLocaleTimeString('uk-UA')}` : progress ? `${progress.completed}/${progress.total} · цикл ${progress.cycle + 1} · помилок ${progress.failed} · ${progress.symbol} ${progress.frame}` : 'Початкове завантаження…' : 'Сканування зупинено'} · {rows.length} ситуацій {progress && `· ${new Date(progress.at).toLocaleTimeString('uk-UA')}`}<span>Оцінка — евристика, не ймовірність.</span></div>
    {error && <p className="scanner-error" role="status">Остання помилка: {error}</p>}
    {storageError && <p role="status">Налаштування не збережені: сховище браузера недоступне.</p>}
    {editing && <div className="scanner-settings">
      <Presets value={settings} onApply={(v) => setSettings(decodeScannerSettings(v))} />
      <div className="scanner-filter-grid">
        {numeric('freeSpace', 'Free Space ≥ %', 0.1)}{numeric('riskReward', 'R/R ≥', 0.1)}{numeric('coverage', 'Повнота даних ≥ %')}{numeric('maxSignalAge', 'Вік сигналу ≤ хв, 0=усі')}{numeric('liquidityScore', 'Liquidity ≥, N/A відсіюється')}
        <label>Виключити пари<input value={settings.excluded} placeholder="BTCUSDT, …" onChange={(e) => update('excluded', e.target.value)} /></label>
        <label>Сортування<select value={settings.sort} onChange={(e) => update('sort', e.target.value as ScannerSettings['sort'])}><option value="score">За оцінкою</option><option value="distance">За відстанню</option><option value="updated">За часом</option><option value="space">За Free Space</option></select></label>
        <label><input type="checkbox" checked={settings.freshOnly} onChange={(e) => update('freshOnly', e.target.checked)} />Лише актуальні дані</label>
      </div>
      <fieldset><legend>Таймфрейми сканування</legend>{scanFrames.map((f) => <label key={f}><input type="checkbox" checked={settings.frames.includes(f)} disabled={settings.frames.length === 1 && settings.frames.includes(f)} onChange={() => update('frames', settings.frames.includes(f) ? settings.frames.filter((x) => x !== f) : scanFrames.filter((x) => x === f || settings.frames.includes(x)))} />{f}</label>)}</fieldset>
      <div className="scanner-filter-grid"><label>Напрямок<select value={settings.direction} onChange={(e) => update('direction', e.target.value as ScannerSettings['direction'])}>{['ALL', 'LONG', 'SHORT'].map((d) => <option key={d}>{d}</option>)}</select></label>
        {numeric('volume', 'Обсяг 24г, млн USDT')}{numeric('touches', 'Мінімум дотиків')}{numeric('distance', 'Відстань, макс. %', 0.1)}{numeric('levelScore', 'Level Score ≥')}{numeric('breakoutScore', 'Breakout Score ≥')}{numeric('compressionScore', 'Compression Score ≥')}{numeric('duration', 'Консолідація, свічок ≥')}{numeric('minVolatility', 'ATR/ціна, мін. %', 0.01)}{numeric('maxVolatility', 'ATR/ціна, макс. %', 0.01)}{numeric('rvol', 'RVOL ≥', 0.1)}
        <label>Статус<select value={settings.status} onChange={(e) => update('status', e.target.value)}><option value="">Усі</option>{statuses.map((s) => <option key={s}>{s}</option>)}</select></label>
        <label>Формація<select value={settings.formation} onChange={(e) => update('formation', e.target.value)}><option value="">Усі</option>{['Горизонтальний', 'Похилий', 'Підтиснення', 'Консолідація', 'трикутник', 'канал', 'клин', 'прапор'].map((p) => <option key={p}>{p}</option>)}</select></label>
      </div>
      <div className="scanner-checks"><label><input type="checkbox" checked={settings.favoritesOnly} onChange={(e) => update('favoritesOnly', e.target.checked)} />Лише обрані</label><label><input type="checkbox" checked={settings.provisional} onChange={(e) => update('provisional', e.target.checked)} />Попередні, незакрита свічка</label><label><input type="checkbox" checked={settings.notifications} onChange={(e) => update('notifications', e.target.checked)} />Нові сигнали</label><label><input type="checkbox" checked={settings.sound} onChange={(e) => { update('sound', e.target.checked); if (e.target.checked) { audio.current ??= new AudioContext(); void audio.current.resume() } }} />Звук</label></div>
      <details><summary>Математичні параметри та ваги</summary><div className="scanner-filter-grid">{(['pivotRadius', 'zoneATR', 'touchDepartureATR', 'independentBars', 'reactionATR', 'breakATR', 'confirmCloses', 'confirmRVOL', 'nearATR', 'maxAge', 'minLevelScore', 'minTouches', 'compressionWindow', 'consolidationWindow', 'maxRangeATR', 'compressionThreshold', 'readyScore', 'trendToleranceATR', 'maxTrendViolations'] as const).map((key) => <label key={key}>{key}<input type="number" min="0.01" step="0.1" value={settings.config[key]} onChange={(e) => { const value = Number(e.target.value); if (value > 0) update('config', { ...settings.config, [key]: ['pivotRadius', 'independentBars', 'confirmCloses', 'maxAge', 'minTouches', 'compressionWindow', 'consolidationWindow'].includes(key) ? Math.max(1, Math.round(value)) : value }) }} /></label>)}{Object.entries(settings.config.weights).map(([key, value]) => <label key={key}>{key}, вага<input type="number" min="0" max="100" value={value} onChange={(e) => update('config', { ...settings.config, weights: { ...settings.config.weights, [key]: Math.max(0, Math.min(100, Number(e.target.value))) } })} /></label>)}</div></details>
      <button onClick={() => setSettings(defaultScannerSettings)}>Скинути налаштування</button><small>Повний цикл ≈ {Math.ceil(markets.length * settings.frames.length * settings.config.requestSpacingMs / 60000)} хв на холодному кеші. Ціни оновлюються потоком; оцінки — за закритими свічками після перевірки пари. Фільтри змінюють показ результатів, усі пари продовжують перевірятися.</small>
    </div>}
    <div className="scanner-body"><div className="scanner-table-scroll" onScroll={(e) => setScroll(e.currentTarget.scrollTop)}>
      <div className="scanner-table-head scanner-table-row">
        <span>Монета / ТФ</span><span>Ціна / 24г</span><span>Формація / статус</span><span>Напрямок</span>
        <span>Рівень / % / ATR</span><span>Дотики / бал</span>
        <span>{radar === 'all' ? 'Підт. / діап. / пробій' : 'Підт. / діап. / сетап'}</span><span>Обсяг / виявлено</span>
      </div>
      {!rows.length && <p className="scanner-empty">{running ? 'Очікування результатів за вибраними фільтрами…' : 'Запустіть сканування. Використовуються лише реальні OHLCV Binance.'}</p>}
      <div style={{ height: rows.length * rowHeight, position: 'relative', minWidth: 900 }}>
        {rows.slice(start, end).map((row, i) => {
          const isFresh = fresh(row, now)
          return <button key={`${row.id}:${row.confirmed}`}
            className={`scanner-table-row ${selectedId === row.id ? 'chosen' : ''} ${isFresh ? '' : 'stale'}`}
            style={{ position: 'absolute', top: (start + i) * rowHeight, height: rowHeight }} onClick={() => choose(row)}>
            <span><b>{row.symbol}</b><small>{row.relatedFrames?.join('/') ?? row.frame} · {row.confirmed ? 'Закрита' : 'Попередній'}</small></span>
            <span>{formatPrice(row.livePrice ?? row.price)}<small>{row.change.toFixed(2)}%</small></span>
            <span>{row.formation}<small>{row.status}</small></span>
            <span className={row.direction === 'LONG' ? 'positive' : 'negative'}>{row.direction}</span>
            <span title={`${formatPrice(row.level.low)} – ${formatPrice(row.level.high)}`}>{formatPrice(row.level.price)}
              <small>{row.level.distancePct.toFixed(2)}% · {row.level.distanceATR.toFixed(2)} ATR</small>
            </span>
            <span>{row.level.touches} / {row.levelScore}</span>
            <span>{row.compressionScore} / {row.consolidationScore} / <b>{radar === 'all' ? row.breakoutScore : row.setupScore ?? 'N/A'}</b>
              {radar !== 'all' && <small>RVOL {row.rvol?.toFixed(2) ?? 'N/A'} · простір {row.scenario?.freeSpacePct?.toFixed(2) ?? 'N/A'}%</small>}
            </span>
            <span>{(row.quoteVolume / 1e6).toFixed(1)} млн<small>{new Date((row.firstDetectedAt ?? row.updatedAt) * 1000).toLocaleTimeString('uk-UA')}{isFresh ? '' : ' · застаріло'}</small></span>
          </button>
        })}
      </div>
    </div>{selected && <aside className="scanner-detail"><button onClick={() => setSelectedId(null)} aria-label="Згорнути деталі">×</button><strong>{selected.symbol} · {selected.frame} · {selected.breakoutScore}/100</strong><p>{selected.status} · {selected.formation} · {selected.direction}</p>{selected.factors.map((factor) => <div className="score-factor" key={factor.name}><span>{factorLabels[factor.name] ?? extraFactorLabels[factor.name] ?? factor.name} ({factor.weight.toFixed(0)}%)</span><b>{factor.value === null ? 'Немає даних' : `${factor.value.toFixed(0)} → +${factor.contribution.toFixed(1)}`}</b></div>)}<SetupDiagnostics setup={selected} /><p>RVOL {selected.rvol?.toFixed(2) ?? 'N/A'} · ATR {selected.volatilityPct.toFixed(3)}%</p><button disabled={replaying} onClick={() => { void exportReplay() }}>{replaying ? 'Відтворення…' : 'Replay → JSON'}</button><p role="status">{replayMessage}</p></aside>}</div>
    {!!alerts.length && <div className="scanner-notices" role="status">Новий сигнал: {alerts[0].symbol} {alerts[0].frame} · {alerts[0].status}<button onClick={() => setAlerts([])}>Очистити</button></div>}
  </section>
}
