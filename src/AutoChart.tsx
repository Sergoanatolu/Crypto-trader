import type { Setup } from './analysis/types'
import { TechnicalOverlay } from './TechnicalOverlay'
import { ChartRuler } from './ChartRuler'
import { fetchBars, fetchChartStructure } from './marketBars'
import type { WeeklyStructure } from './analysis/weeklyStructure'
import { useLevelAlerts, watchKey } from './useLevelAlerts'
import { findStructureLevels } from './structureLevels'
import { useEffect, useRef, useState } from 'react'
import { CandlestickSeries, ColorType, createChart, HistogramSeries, LineSeries } from 'lightweight-charts'
import type { ISeriesApi, UTCTimestamp } from 'lightweight-charts'
import { findLevels, kyivDay } from './levels'
import type { Bar, Level } from './levels'
import { analyzeLevel } from './levelAnalysis'
import type { FrameLevels, LevelAnalysis } from './levelAnalysis'
import { LevelInsights } from './LevelInsights'
import { DrawingTools } from './DrawingTools'
import type { DrawingChart } from './DrawingTools'
import { formatPrice } from './prices'
import { Maximize, Minimize, Settings2 } from 'lucide-react'
import { useSavedState } from './useSavedState'
import { defaultTimeframes, decodeTimeframes } from './timeframes'

const frames = defaultTimeframes

export function AutoChart({ symbol, onPrice, initialFrame, focusId, focusSetup, tickSize, hunter = false }: { symbol: string; onPrice: (symbol: string, price: number) => void; initialFrame?: string; focusId?: string; focusSetup?: Setup; tickSize?: number; hunter?: boolean }) {
  const container = useRef<HTMLDivElement>(null)
  const shell = useRef<HTMLDivElement>(null)
  const fullscreenButton = useRef<HTMLButtonElement>(null)
  const [nativeFullscreen, setNativeFullscreen] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [fullscreenPending, setFullscreenPending] = useState(false)
  const isFullscreen = nativeFullscreen || expanded

  useEffect(() => {
    const sync = () => {
      const active = document.fullscreenElement === shell.current
      setNativeFullscreen(active)
      if (!active) fullscreenButton.current?.focus({ preventScroll: true })
    }
    document.addEventListener('fullscreenchange', sync)
    return () => document.removeEventListener('fullscreenchange', sync)
  }, [])

  useEffect(() => {
    if (!expanded) return
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const close = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setExpanded(false)
        fullscreenButton.current?.focus({ preventScroll: true })
      }
    }
    window.addEventListener('keydown', close)
    return () => {
      document.body.style.overflow = previousOverflow
      window.removeEventListener('keydown', close)
    }
  }, [expanded])

  const toggleFullscreen = async () => {
    if (!shell.current || fullscreenPending) return
    if (expanded) { setExpanded(false); return }
    setFullscreenPending(true)
    try {
      if (document.fullscreenElement === shell.current) {
        await document.exitFullscreen()
      } else if (shell.current.requestFullscreen && document.fullscreenEnabled) {
        try { await shell.current.requestFullscreen() }
        catch { setExpanded(true) }
      } else {
        setExpanded(true)
      }
    } catch {
      // Keep the exit button available if the browser rejects an exit request.
      setNativeFullscreen(document.fullscreenElement === shell.current)
    } finally {
      setFullscreenPending(false)
    }
  }
  const [drawingApi, setDrawingApi] = useState<(DrawingChart & { identity: string }) | null>(null)
  const [visibleFrames, setVisibleFrames, timeframeStorageError] = useSavedState('vanta-timeframes-v1', defaultTimeframes, decodeTimeframes)
  const [frame, setFrame] = useState(() => initialFrame ?? (visibleFrames.includes('5m') ? '5m' : visibleFrames[0]))
  const [historyHours, setHistoryHours] = useState(168)
  const [marketStructure, setMarketStructure] = useState<{ symbol: string; hours: number; snapshot?: WeeklyStructure }>()
  const [selectedStructure, setSelectedStructure] = useState('')
  useEffect(() => {
    if (!hunter) return
    const controller = new AbortController()
    const refresh = () => {
      void fetchChartStructure(symbol, historyHours, controller.signal, tickSize).then((snapshot) => {
        if (!controller.signal.aborted) setMarketStructure({ symbol, hours: historyHours, snapshot })
      }).catch(() => {
        if (!controller.signal.aborted) setMarketStructure({ symbol, hours: historyHours })
      })
    }
    refresh()
    const timer = setInterval(refresh, 900000)
    return () => { clearInterval(timer); controller.abort() }
  }, [hunter, symbol, historyHours, tickSize])
  const snapshot = marketStructure?.symbol === symbol && marketStructure.hours === historyHours ? marketStructure.snapshot : undefined
  const chartZones = snapshot?.levels.filter((zone) => !zone.projection && zone.score >= 45
    && !['FALSE_BREAKOUT', 'INVALIDATED'].includes(zone.status)).slice(0, 6)
  const zone = chartZones?.find((candidate) => candidate.id === selectedStructure)
  const focused = focusSetup?.symbol === symbol ? focusSetup : undefined
  useEffect(() => {
    if (!drawingApi?.active() || !snapshot || !hunter) return
    const zones = snapshot.levels.filter((level) => !level.projection && level.score >= 45 && !['FALSE_BREAKOUT', 'INVALIDATED'].includes(level.status)).slice(0, 6)
    const lines = zones.flatMap((level) => [level.low, level.high].map((price, index) => drawingApi.candles.createPriceLine({
      price, color: level.kind === 'high' ? '#c38d54' : '#459f93', lineWidth: 1, lineStyle: 2, axisLabelVisible: index === 0,
      title: index === 0 ? `${level.frame} · ${level.touches}` : '',
    })))
    return () => { if (drawingApi.active()) lines.forEach((line) => drawingApi.candles.removePriceLine(line)) }
  }, [drawingApi, snapshot, hunter])
  const [editingFrames, setEditingFrames] = useState(false)
  const timeframeSettings = useRef<HTMLDivElement>(null)
  const timeframeButton = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!editingFrames) return
    const closeOutside = (event: PointerEvent) => {
      if (!timeframeSettings.current?.contains(event.target as Node) && !timeframeButton.current?.contains(event.target as Node)) setEditingFrames(false)
    }
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { setEditingFrames(false); timeframeButton.current?.focus() }
    }
    document.addEventListener('pointerdown', closeOutside)
    document.addEventListener('keydown', closeOnEscape)
    return () => { document.removeEventListener('pointerdown', closeOutside); document.removeEventListener('keydown', closeOnEscape) }
  }, [editingFrames])
  const toggleTimeframe = (value: string) => {
    const next = visibleFrames.includes(value) ? visibleFrames.filter((item) => item !== value) : frames.filter((item) => item === value || visibleFrames.includes(item))
    if (!next.length) return
    setVisibleFrames(next)
    if (!next.includes(frame)) setFrame(next[0])
  }
  const alerts = useLevelAlerts()
  const alertMonitor = useRef(alerts.evaluate)
  useEffect(() => { alertMonitor.current = alerts.evaluate }, [alerts.evaluate])
  const [day, setDay] = useState(kyivDay)
  const [retry, setRetry] = useState(0)
  const [displayRVOL, setDisplayRVOL] = useState<number | null>(null)
  const [showDrawing, setShowDrawing] = useState(false)
  const [showLevels, setShowLevels] = useState(false)
  const [error, setError] = useState(false)
  const [loading, setLoading] = useState(true)
  const [insights, setInsights] = useState<{ identity: string; items: LevelAnalysis[]; unavailableFrames: string[]; updatedAt: number | null } | null>(null)
  const [selectedLevel, setSelectedLevel] = useState<{ identity: string; time: number; kind: Level['kind']; sourceFrame?: string } | null>(null)
  const lines = useRef<ISeriesApi<'Line'>[]>([])
  const visible = useRef(showLevels)
  const rebuildCurrent = useRef<() => void>(() => {})
  const reconnectAttempt = useRef(0)

  useEffect(() => {
    const check = () => setDay(kyivDay())
    const timer = window.setInterval(check, 15000)
    window.addEventListener('focus', check)
    document.addEventListener('visibilitychange', check)
    return () => { clearInterval(timer); window.removeEventListener('focus', check); document.removeEventListener('visibilitychange', check) }
  }, [])

  useEffect(() => {
    visible.current = showLevels
    rebuildCurrent.current()
    lines.current.forEach((line) => line.applyOptions({ visible: showLevels }))
  }, [showLevels])

  useEffect(() => {
    if (!selectedLevel) return
    const close = (event: KeyboardEvent) => { if (event.key === 'Escape') setSelectedLevel(null) }
    window.addEventListener('keydown', close)
    return () => window.removeEventListener('keydown', close)
  }, [selectedLevel])

  useEffect(() => {
    if (!container.current) return
    const controller = new AbortController()
    let stopped = false
    let socket: WebSocket | undefined
    let reconnect: ReturnType<typeof setTimeout> | undefined
    let lastTime = 0
    let analysisBars: Bar[] = []
    let analysisLevels: Level[] = []
    let otherFrames: FrameLevels[] = []
    let unavailableFrames: string[] = []
    let liveItems: LevelAnalysis[] = []
    let livePrice = 0
    let firstChartTime = 0
    let loadingOlder = false
    let historyReady = false
    let historyEnded = false
    const identity = `${symbol}-${frame}-${day}-${retry}`
    const rebuildLevels = () => {
      lines.current.forEach((line) => chart.removeSeries(line))
      if (!visible.current) { lines.current = []; analysisLevels = []; return }
      analysisLevels = findStructureLevels(analysisBars.slice(frame === '5m' ? -2200 : -500))
      lines.current = analysisLevels.map((level) => {
        const line = chart.addSeries(LineSeries, { color: '#22c9e6', lineWidth: 2, pointMarkersVisible: false, crosshairMarkerVisible: false, priceLineVisible: false, lastValueVisible: true, visible: visible.current, priceFormat: candles.options().priceFormat, autoscaleInfoProvider: () => null })
        line.setData([{ time: level.time as UTCTimestamp, value: level.price }, { time: lastTime as UTCTimestamp, value: level.price }])
        return line
      })
    }
    const refreshInsights = () => {
      if (stopped) return
      liveItems = analysisLevels.map((level) => analyzeLevel(level, analysisBars, otherFrames)).sort((a, b) => Math.abs(a.level.price - (analysisBars.at(-1)?.close ?? 0)) - Math.abs(b.level.price - (analysisBars.at(-1)?.close ?? 0)))
      setInsights({ identity, items: liveItems, unavailableFrames, updatedAt: analysisBars.length ? analysisBars[analysisBars.length - 1].time + duration : null })
      if (livePrice > 0) alertMonitor.current(symbol, frame, liveItems, livePrice)
    }
    rebuildCurrent.current = () => { rebuildLevels(); refreshInsights(); if (visible.current && historyReady && analysisBars.length < 2200) void loadOlder() }
    setSelectedLevel(null)
    const chart = createChart(container.current, {
      autoSize: true,
      localization: { priceFormatter: formatPrice },
      layout: { background: { type: ColorType.Solid, color: '#111313' }, textColor: '#aaa69b' },
      grid: { vertLines: { color: '#242725' }, horzLines: { color: '#242725' } },
      rightPriceScale: { borderColor: '#282a29', scaleMargins: { top: 0.08, bottom: 0.08 } },
      timeScale: { timeVisible: true, borderColor: '#282a29', rightOffset: 12 },
      crosshair: { mode: 0 },
    })
    const candles = chart.addSeries(CandlestickSeries, { upColor: '#66c49b', downColor: '#dc7e79', borderVisible: false, wickUpColor: '#66c49b', wickDownColor: '#dc7e79' })
    const handleLevelClick: Parameters<typeof chart.subscribeClick>[0] = (event) => {
      const point = event.point
      if (!visible.current || !point || point.x < 0 || point.y < 0 || point.x >= chart.paneSize().width || point.y >= chart.paneSize().height) return
      let nearest: Level | null = null
      let nearestDistance = 8 // A small pixel tolerance also makes thin lines tappable.
      const endX = chart.timeScale().width()
      for (const [index, level] of analysisLevels.entries()) {
        if (!lines.current[index]?.options().visible) continue
        const y = candles.priceToCoordinate(level.price)
        const startX = chart.timeScale().timeToCoordinate(Math.max(level.time, firstChartTime) as UTCTimestamp)
        if (y === null || startX === null || endX === null || point.x < startX || point.x > endX) continue
        const distance = Math.abs(point.y - y)
        if (distance <= nearestDistance) { nearest = level; nearestDistance = distance }
      }
      setSelectedLevel(nearest ? { identity, time: nearest.time, kind: nearest.kind, sourceFrame: nearest.sourceFrame } : null)
    }
    chart.subscribeClick(handleLevelClick)
    const volume = hunter ? chart.addSeries(HistogramSeries, { priceFormat: { type: 'volume' }, priceLineVisible: false }, 1) : null
    if (volume) chart.panes()[1]?.setStretchFactor(0.22)
    const volumePoint = (bar: Bar) => ({ time: bar.time as UTCTimestamp, value: bar.volume, color: bar.close >= bar.open ? '#4e957599' : '#a7585299' })
    const updateRVOL = (bars: Bar[]) => {
      if (!hunter) return
      const seconds = duration
      const closed = bars.filter((bar) => (bar.time + seconds) * 1000 <= Date.now()).slice(-21)
      const baseline = closed.slice(0, -1).reduce((sum, bar) => sum + bar.volume, 0) / 20
      setDisplayRVOL(closed.length === 21 && baseline > 0 ? closed.at(-1)!.volume / baseline : null)
    }
    const loadOlder = async () => {
      if (stopped || !historyReady || loadingOlder || historyEnded) return
      loadingOlder = true
      let advanced = false
      try {
        const batch = await fetchBars(symbol, frame, controller.signal, firstChartTime * 1000 - 1)
        if (stopped) return
        const older = batch.filter((bar) => bar.time < firstChartTime)
        if (older.length) {
          advanced = true
          // Read the current series after fetching so live candle updates are retained.
          const range = chart.timeScale().getVisibleLogicalRange()
          const current = candles.data()
          candles.setData([...older.map((bar) => ({ ...bar, time: bar.time as UTCTimestamp })), ...current])
          if (volume) volume.setData([...older.map(volumePoint), ...volume.data()])
          firstChartTime = older[0].time
          analysisBars = [...new Map([...older, ...analysisBars].map((b) => [b.time, b])).values()].sort((a, b) => a.time - b.time).slice(-6000)
          rebuildLevels(); refreshInsights()
          if (range) chart.timeScale().setVisibleLogicalRange({ from: range.from + older.length, to: range.to + older.length })
        }
        historyEnded = batch.length < 1000 || older.length === 0
      } catch {
        // Scrolling left again retries failed history requests.
      } finally {
        loadingOlder = false
        if (advanced && !stopped && !historyEnded && (hunter ? firstChartTime > Date.now() / 1000 - historyHours * 3600 : visible.current && analysisBars.length < 2200)) void loadOlder()
      }
    }
    const handleVisibleRange = () => {
      const range = chart.timeScale().getVisibleLogicalRange()
      if (range && range.from < 100) void loadOlder()
    }
    chart.timeScale().subscribeVisibleLogicalRangeChange(handleVisibleRange)
    const duration = frame === '1W' ? 604800 : frame === '1D' ? 86400 : frame.endsWith('H') ? Number.parseInt(frame) * 3600 : Number.parseInt(frame) * 60
    setDrawingApi({ chart, candles, duration, bars: () => analysisBars, active: () => !stopped, identity: `${symbol}-${frame}-${day}-${retry}` })
    lines.current = []
    const startSocket = () => {
      if (stopped) return
      socket = new WebSocket(`wss://fstream.binance.com/market/ws/${symbol.toLowerCase()}@kline_${frame.toLowerCase()}`)
      socket.onopen = () => { reconnectAttempt.current = 0 }
      socket.onmessage = (event) => {
        if (stopped) return
        try {
          const { k } = JSON.parse(event.data)
          const bar: Bar = { time: Number(k.t) / 1000, open: Number(k.o), high: Number(k.h), low: Number(k.l), close: Number(k.c), volume: Number(k.v) }
          if (!Object.values(bar).every(Number.isFinite) || bar.time < lastTime) return
          candles.update({ ...bar, time: bar.time as UTCTimestamp })
          volume?.update(volumePoint(bar))
          onPrice(symbol, bar.close)
          livePrice = bar.close
          if (k.x === true) {
            analysisBars = [...analysisBars.filter((existing) => existing.time !== bar.time), bar].sort((a, b) => a.time - b.time).slice(-6000)
            rebuildLevels()
            refreshInsights()
          }
          alertMonitor.current(symbol, frame, liveItems, bar.close)
          if (bar.time > lastTime) lines.current.forEach((line) => {
            const first = line.data()[0]
            if (first && 'value' in first) line.update({ time: bar.time as UTCTimestamp, value: first.value })
          })
          lastTime = bar.time
        } catch { /* Ignore malformed stream messages. */ }
      }
      socket.onerror = () => socket?.close()
      socket.onclose = () => {
        if (stopped) return
        setInsights(null)

        reconnect = setTimeout(() => setRetry((value) => value + 1), Math.min(60000, 1000 * 2 ** Math.min(6, reconnectAttempt.current++)))
      }
    }
    const load = async () => {
      setError(false)
      setLoading(true)

      try {
        const recent = await fetchBars(symbol, frame, controller.signal, undefined, 499)
        if (stopped) return
        const all = [...new Map(recent.map((bar) => [bar.time, bar])).values()].sort((a, b) => a.time - b.time)
        if (!all.length) throw new Error('No candles')
        const minMove = 10 ** Math.floor(Math.log10(Math.max(all[all.length - 1].close * 0.00001, 1e-8)))
        const priceFormat = { type: 'price' as const, precision: Math.max(0, -Math.round(Math.log10(minMove))), minMove }
        candles.applyOptions({ priceFormat })
        candles.setData(all.map((bar) => ({ ...bar, time: bar.time as UTCTimestamp })))
        volume?.setData(all.map(volumePoint)); updateRVOL(all)
        setLoading(false)
        onPrice(symbol, all[all.length - 1].close)
        livePrice = all[all.length - 1].close
        lastTime = all[all.length - 1].time
        firstChartTime = all[0].time
        historyReady = true
        analysisBars = all.filter((bar) => (bar.time + duration) * 1000 <= Date.now())
        rebuildLevels()
        const frameDurations = [{ frame: '1H', seconds: 3600 }, { frame: '4H', seconds: 14400 }, { frame: '1D', seconds: 86400 }].filter((entry) => entry.seconds > duration)
        unavailableFrames = frameDurations.map((entry) => entry.frame)
        refreshInsights()
        void Promise.allSettled(frameDurations.map(async (entry) => {
          const bars = await fetchBars(symbol, entry.frame, controller.signal)
          return { frame: entry.frame, levels: findLevels(bars.filter((bar) => (bar.time + entry.seconds) * 1000 <= Date.now())) }
        })).then((results) => {
          if (stopped) return
          otherFrames = results.flatMap((result) => result.status === 'fulfilled' ? [result.value] : [])
          unavailableFrames = results.flatMap((result, i) => result.status === 'rejected' ? [frameDurations[i].frame] : [])
          refreshInsights()
        })
        const count = Math.min(all.length, 180)
        chart.timeScale().setVisibleLogicalRange({ from: all.length - count, to: all.length + 5 })

        startSocket()
        if (hunter ? firstChartTime > Date.now() / 1000 - historyHours * 3600 : visible.current && analysisBars.length < 2200) void loadOlder()
      } catch {
        if (!stopped) { setError(true); setLoading(false) }
      }
    }
    void load()
    return () => { stopped = true; rebuildCurrent.current = () => {}; controller.abort(); clearTimeout(reconnect); socket?.close(); lines.current = []; chart.unsubscribeClick(handleLevelClick); chart.timeScale().unsubscribeVisibleLogicalRangeChange(handleVisibleRange); chart.remove() }
  }, [symbol, frame, day, retry, onPrice, hunter, historyHours])

  const identity = `${symbol}-${frame}-${day}-${retry}`
  const boundaryItems = insights?.identity === identity ? insights.items : []
  const selectedInsight = selectedLevel?.identity === identity && insights?.identity === identity
    ? insights.items.find((item) => item.level.time === selectedLevel.time && item.level.kind === selectedLevel.kind && item.level.sourceFrame === selectedLevel.sourceFrame) : undefined

  return <div ref={shell} className={`local-chart-shell auto-chart-shell${hunter ? ' chart-with-structure' : ''}${isFullscreen ? ' chart-fullscreen' : ''}`}>
    <div className="chart-header">
      <div className="local-chart-tools"><strong>{symbol}</strong><div className="chart-timeframes">{[...new Set([...visibleFrames, frame])].map((value) => <button key={value} className={frame === value ? 'tool-active' : ''} onClick={() => setFrame(value)}>{value}</button>)}</div><button ref={timeframeButton} type="button" title="Налаштувати таймфрейми" aria-label="Налаштувати таймфрейми" aria-expanded={editingFrames} aria-controls="timeframe-settings" onClick={() => setEditingFrames((value) => !value)}><Settings2 size={15} /></button>{!hunter && <button aria-pressed={showLevels} className={showLevels ? 'tool-active' : ''} onClick={() => { setSelectedLevel(null); setShowLevels((value) => !value) }}>Межі руху</button>}{hunter && <button aria-pressed={showDrawing} onClick={() => setShowDrawing((value) => !value)}>Малювання</button>}</div>
      <button ref={fullscreenButton} className="chart-fullscreen-button" type="button" aria-label={isFullscreen ? 'Вийти з повного екрана' : 'На повний екран'} title={isFullscreen ? 'Вийти з повного екрана (Esc)' : 'На повний екран'} aria-pressed={isFullscreen} disabled={fullscreenPending} onClick={() => { void toggleFullscreen() }}>
        {isFullscreen ? <Minimize size={21} /> : <Maximize size={21} />}
      </button>
    </div>
    {hunter && <div className="local-chart-tools chart-structure-tools" aria-label="Структура ринку">
      <label>Історія <select aria-label="Глибина історії" value={historyHours} onChange={(event) => { setHistoryHours(Number(event.target.value)); setSelectedStructure('') }}>
        <option value={24}>24 год</option><option value={72}>3 дні</option><option value={168}>7 днів</option>
        <option value={336}>14 днів</option><option value={720}>30 днів</option>
      </select></label>
      {!!chartZones?.length && <select aria-label="Значущі рівні" value={zone?.id ?? ''} onChange={(event) => setSelectedStructure(event.target.value)}>
        <option value="">Значущі рівні</option>
        {chartZones.map((level) => <option key={level.id} value={level.id}>{level.frame} · {level.kind === 'high' ? 'Опір' : 'Підтримка'} · {formatPrice(level.price)}</option>)}
      </select>}
      {zone && <span>{formatPrice(zone.low)}–{formatPrice(zone.high)} · {zone.touches} дотиків · {Math.floor((snapshot!.at - zone.createdAt) / 3600)} год</span>}
      {!zone && focused && <span title={focused.structure?.reasons.join(' · ')}>{focused.level.frame} · {focused.level.touches} дотиків · підтиснення {Math.round(focused.compressionScore)}/100
        {' · '}{focused.level.distancePct.toFixed(2)}% до межі
        {focused.scenario?.target != null && ` · перешкода ${formatPrice(focused.scenario.target)}`}
        {focused.scenario && ` · інвалідація ${formatPrice(focused.scenario.invalidation)}`}</span>}
    </div>}
    {editingFrames && <div ref={timeframeSettings} id="timeframe-settings" className="timeframe-settings" role="group" aria-label="Видимі таймфрейми">
      <strong>Кнопки таймфреймів</strong>
      <div className="timeframe-options">{frames.map((value) => <label key={value}><input type="checkbox" checked={visibleFrames.includes(value)} disabled={visibleFrames.length === 1 && visibleFrames.includes(value)} onChange={() => toggleTimeframe(value)} />{value}</label>)}</div>
      <p>Залиште щонайменше один таймфрейм.</p>
      {timeframeStorageError && <p role="status">Не вдалося зберегти вибір у браузері.</p>}
      <div className="timeframe-actions"><button type="button" onClick={() => setVisibleFrames(defaultTimeframes)}>Відновити всі</button><button type="button" onClick={() => { setEditingFrames(false); timeframeButton.current?.focus() }}>Готово</button></div>
    </div>}
    <div className="local-chart" ref={container} />
    {loading && <span className="chart-loading" role="status">Завантаження графіка…</span>}
    {hunter && <span className="hunter-rvol">Volume / RVOL {displayRVOL?.toFixed(2) ?? 'N/A'}</span>}
    {error && <div className="chart-error" role="alert">Не вдалося завантажити Binance. <button onClick={() => setRetry((v) => v + 1)}>Повторити</button></div>}
    {showLevels && selectedInsight && insights && <LevelInsights key={`${identity}-${selectedInsight.level.sourceFrame}-${selectedInsight.level.kind}-${selectedInsight.level.time}`} error={error} items={[selectedInsight]} frame={frame} pending={false} unavailableFrames={insights.unavailableFrames} updatedAt={insights.updatedAt} onClose={() => setSelectedLevel(null)} volumeThreshold={alerts.volume} nearThreshold={alerts.near} onVolumeChange={alerts.setVolume} onNearChange={alerts.setNear} watched={alerts.watched.includes(watchKey(symbol, frame, selectedInsight))} onWatch={() => alerts.toggle(watchKey(symbol, frame, selectedInsight))} />}
    {drawingApi?.identity === identity && <TechnicalOverlay key={`analysis-${identity}`} api={drawingApi} symbol={symbol} frame={frame} focusedOnly={hunter} focusId={focusId} focusSetup={focusSetup?.frame === frame ? focusSetup : undefined} structureLevel={zone} />}
    {drawingApi?.identity === identity && <ChartRuler key={identity} api={drawingApi} shell={shell} container={container} />}
    {(!hunter || showDrawing) && drawingApi?.identity === `${symbol}-${frame}-${day}-${retry}` && <DrawingTools key={`drawings-${drawingApi.identity}`} api={drawingApi} autoLevels={showLevels ? boundaryItems.map((item) => item.level) : []} storageKey={`vanta-drawings-v2-${symbol}`} />}
  </div>
}
