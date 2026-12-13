import { useEffect, useRef, useState } from 'react'
import type { Logical, UTCTimestamp } from 'lightweight-charts'
import type { DrawingChart } from './DrawingTools'
import type { Report, Setup, Zone } from './analysis/types'
import { analysisConfig, frameSeconds } from './analysis/config'
import { decodeScannerSettings } from './analysis/scannerSettings'
import { useSavedState } from './useSavedState'
import { formatPrice } from './prices'
import { edgeAt } from './analysis/hunter'
import { breakoutMarker } from './analysis/breakoutEvidence'
import type { TouchHistory } from './analysis/touches'
import { capturedFacts, type LiveFacts } from './market/facts'

const defaultLayers = { horizontal: true, trends: true, compression: true, consolidation: true, signals: true, minScore: 35, maxLevels: 8 }
function decodeLayers(value: unknown) {
  const result = { ...defaultLayers }
  if (!value || typeof value !== 'object') return result
  const saved = value as Partial<typeof result>
  for (const k of ['horizontal', 'trends', 'compression', 'consolidation', 'signals'] as const) if (typeof saved[k] === 'boolean') result[k] = saved[k]!
  if (Number.isFinite(saved.minScore)) result.minScore = Math.max(0, Math.min(100, saved.minScore!))
  if (Number.isFinite(saved.maxLevels)) result.maxLevels = Math.max(1, Math.min(20, saved.maxLevels!))
  return result
}
export function TechnicalOverlay({ api, symbol, frame, focusId, focusSetup, structureLevel, overview, focusedOnly = false }: { api: DrawingChart; symbol: string; frame: string; focusId?: string; focusSetup?: Setup; structureLevel?: Zone; overview?: Zone[]; focusedOnly?: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null), [report, setReport] = useState<Report | null>(null)
  const [layers] = useSavedState('vanta-analysis-layers-v1', defaultLayers, decodeLayers)
  const focusedOnce = useRef<{ api: DrawingChart; key: string } | undefined>(undefined)
  const depth = useRef<LiveFacts['book']>(undefined)
  useEffect(() => {
    depth.current = capturedFacts().find((facts) => facts.symbol === symbol)?.book
    const update = (event: Event) => {
      const facts = (event as CustomEvent<LiveFacts>).detail
      if (facts.symbol === symbol) depth.current = facts.book
    }
    window.addEventListener('breakout-market-facts', update)
    return () => window.removeEventListener('breakout-market-facts', update)
  }, [symbol])
  const snapshot = useRef({ report, layers, focusId, focusSetup, structureLevel, overview })
  useEffect(() => { snapshot.current = { report, layers, focusId, focusSetup, structureLevel, overview } }, [report, layers, focusId, focusSetup, structureLevel, overview])
  useEffect(() => {
    const level = structureLevel ?? focusSetup?.level ?? report?.setups.find((s) => s.id === focusId)?.level
    const key = structureLevel?.id ?? focusId
    if (!key || !level) { focusedOnce.current = undefined; return }
    const alreadyFitted = () => focusedOnce.current?.api === api && focusedOnce.current.key === key
    if (alreadyFitted()) return
    // The initial chart page often starts after the first test. Wait for
    // the older pages before fitting, and never reset the user's later zoom.
    let pending = 0
    const fit = () => {
      if (!api.active() || alreadyFitted()) return
      // Each prepended page restores the previous viewport. Fitting between
      // pages would mark the level as fitted before that restore overwrites it.
      if (api.loadingHistory()) { pending = requestAnimationFrame(fit); return }
      const bars = api.candles.data(), first = bars[0]?.time
      const at = level.touchHistory?.valid.at(-3)?.at ?? level.anchorTime
      if (typeof first !== 'number' || first > at) return
      const index = api.chart.timeScale().timeToIndex(at as UTCTimestamp, true)
      if (index === null || api.chart.timeScale().width() <= 0) return
      const margin = Math.max(12, Math.ceil((bars.length - index) * 0.04))
      focusedOnce.current = { api, key }
      api.chart.timeScale().setVisibleLogicalRange({ from: Math.max(0, Math.min(index - margin, bars.length - 90)), to: bars.length + margin })
    }
    const schedule = () => { cancelAnimationFrame(pending); pending = requestAnimationFrame(fit) }
    schedule()
    api.candles.subscribeDataChanged(schedule)
    return () => { cancelAnimationFrame(pending); if (api.active()) api.candles.unsubscribeDataChanged(schedule) }
  }, [report, focusId, focusSetup, structureLevel, api])
  useEffect(() => {
    if (focusedOnly) return
    const instance = new Worker(new URL('./analysis/scanner.worker.ts', import.meta.url), { type: 'module' })
    let signature = '', id = 0
    const refresh = () => {
      const data = api.bars()
      const closed = data.filter((b) => typeof b.time === 'number' && (b.time + frameSeconds(frame)) * 1000 <= Date.now()).slice(-analysisConfig.history)
      let config = analysisConfig
      try { config = decodeScannerSettings(JSON.parse(localStorage.getItem('vanta-scanner-v2') ?? 'null')).config } catch { /* Default configuration remains available. */ }
      const next = `${closed.at(-1)?.time}:${closed.length}:${JSON.stringify(config)}`
      if (signature === next || closed.length < 2) return
      signature = next
      instance.postMessage({ type: 'analyze', id: ++id, input: { symbol, frame, bars: closed }, config })
    }
    instance.onmessage = ({ data }) => { if (data.id === id && data.type === 'analyze') setReport(data.result) }
    refresh(); const interval = setInterval(refresh, 1500)
    return () => { clearInterval(interval); instance.terminate() }
  }, [api, symbol, frame, focusedOnly])
  useEffect(() => {
    const element = canvas.current, ctx = element?.getContext('2d')
    if (!element || !ctx) return
    let animation = 0
    let drawnState: typeof snapshot.current | undefined
    let drawnBook: LiveFacts['book']
    let previousViewport = ''
    const render = () => {
      if (!api.active()) return
      const pane = api.chart.panes()[0]
      if (!pane) { animation = requestAnimationFrame(render); return }
      const w = api.chart.timeScale().width(), h = pane.getHeight(), dpr = window.devicePixelRatio || 1
      const range = api.chart.timeScale().getVisibleLogicalRange()
      const book = depth.current && Date.now() - depth.current.receivedAt <= 5000 ? depth.current : undefined
      const viewport = `${w}:${h}:${dpr}:${range?.from}:${range?.to}:${api.candles.coordinateToPrice(0)}:${api.candles.coordinateToPrice(h)}`
      if (drawnState === snapshot.current && previousViewport === viewport && drawnBook === book) { animation = requestAnimationFrame(render); return }
      drawnState = snapshot.current; previousViewport = viewport; drawnBook = book
      if (element.width !== Math.round(w * dpr) || element.height !== Math.round(h * dpr)) { element.width = Math.round(w * dpr); element.height = Math.round(h * dpr); element.style.width = `${w}px`; element.style.height = `${h}px` }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, w, h)
      for (const wall of book?.densities?.slice(0, 6) ?? []) {
        const py = api.candles.priceToCoordinate(wall.price)
        if (py == null || py < 0 || py > h) continue
        const color = wall.side === 'bid' ? '#5cc4a1' : '#e78b79'
        const x = Math.max(0, w - 155)
        ctx.strokeStyle = color
        ctx.setLineDash([3, 4]); ctx.beginPath(); ctx.moveTo(x, py); ctx.lineTo(w, py); ctx.stroke(); ctx.setLineDash([])
        ctx.font = '10px monospace'; ctx.fillStyle = color
        ctx.fillText(`${wall.side.toUpperCase()} ${(wall.notional / 1000).toFixed(0)}k USDT`, x + 4, py - 3)
      }
      const { report: r, layers: l, focusId: focus, focusSetup: focusRow, structureLevel: selectedLevel, overview: nearby } = snapshot.current
      if (r || focusRow || selectedLevel || nearby?.length) {
        const labelRows: number[] = []
        const y = (price: number) => api.candles.priceToCoordinate(price)
        const x = (time: number) => {
          const scale = api.chart.timeScale(), index = scale.timeToIndex(time as UTCTimestamp, true)
          if (index === null) return null
          const bar = api.candles.dataByIndex(index)
          if (!bar || typeof bar.time !== 'number') return null
          return scale.logicalToCoordinate((index + (time - bar.time) / api.duration) as Logical)
        }
        const line = (x1: number, y1: number, x2: number, y2: number, color: string, width = 1, dashed = false) => { ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.strokeStyle = color; ctx.lineWidth = width; ctx.setLineDash(dashed ? [6, 5] : []); ctx.stroke(); ctx.setLineDash([]) }
        const label = (text: string, atX: number, atY: number, color: string) => { if (atY < 12 || atY > h - 4 || labelRows.some((row) => Math.abs(row - atY) < 15)) return; labelRows.push(atY); ctx.font = '10px monospace'; const width = ctx.measureText(text).width; const left = Math.max(4, Math.min(w - width - 8, atX)); ctx.fillStyle = '#111313df'; ctx.fillRect(left - 2, atY - 11, width + 4, 14); ctx.fillStyle = color; ctx.fillText(text, left, atY) }
        const zone = (from: number, to: number, low: number, high: number, color: string) => {
          const left = x(from), right = x(to), top = y(high), bottom = y(low)
          if (left === null || right === null || top === null || bottom === null) return
          ctx.fillStyle = color; ctx.fillRect(Math.max(0, left), top, Math.max(0, Math.min(w, right) - Math.max(0, left)), bottom - top)
        }
        const candleX = (time: number) => x(Math.floor(time / api.duration) * api.duration)
        const drawTouches = (history: TouchHistory | undefined, color: string, high = true, origin = frame) => {
          if (!history) return
          const sourceDuration = frameSeconds(origin)
          const contactX = (touch: { at: number; price: number }) => {
            if (sourceDuration <= api.duration) return candleX(touch.at)
            // A 15m wick may belong to the second or third 5m bar. Only
            // point at a lower-timeframe candle that traded that extreme.
            const start = api.chart.timeScale().timeToIndex(touch.at as UTCTimestamp, true)
            if (start === null) return null
            for (let j = start; j < start + Math.ceil(sourceDuration / api.duration); j++) {
              const bar = api.candles.dataByIndex(j)
              if (!bar || typeof bar.time !== 'number' || bar.time >= touch.at + sourceDuration) break
              if (bar.time >= touch.at && 'high' in bar && (high ? bar.high : bar.low) === touch.price) return x(bar.time)
            }
            return null
          }
          let lastNumber = -Infinity, lane = 0
          for (const [index, touch] of history.valid.entries()) {
            const px = contactX(touch), py = y(touch.price)
            if (px === null || py === null || px < 0 || px > w) continue
            ctx.fillStyle = color; ctx.beginPath(); ctx.arc(px, py, 3, 0, 2 * Math.PI); ctx.fill()
            if (!focusedOnly || index < history.valid.length - 3) continue
            lane = px - lastNumber < 22 ? lane + 1 : 0
            lastNumber = px
            const cy = Math.max(11, Math.min(h - 11, py + (high ? -1 : 1) * (22 + 20 * lane)))
            line(px, py, px, cy, color)
            ctx.save()
            ctx.fillStyle = '#101514'; ctx.strokeStyle = color; ctx.lineWidth = 1.5
            ctx.beginPath(); ctx.arc(px, cy, 9, 0, 2 * Math.PI); ctx.fill(); ctx.stroke()
            ctx.fillStyle = '#fff'; ctx.font = 'bold 11px monospace'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'
            ctx.fillText(String(index + 1), px, cy); ctx.restore()
          }
          if (history.pending) {
            const px = contactX(history.pending), py = y(history.pending.price)
            if (px !== null && py !== null && px >= 0 && px <= w) {
              ctx.strokeStyle = '#e7a96d'; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.arc(px, py, 5, 0, 2 * Math.PI); ctx.stroke()
              label('Тест триває', px + 8, py + 16, '#e7a96d')
            }
          }
        }
        if (!focusedOnly && l.consolidation && r?.consolidation) { const c = r.consolidation; zone(c.start, c.end, c.low, c.high, '#a697de22'); const xx = x(c.start), yy = y(c.high); if (xx !== null && yy !== null) label(`Консолідація ${c.score} · ${c.bars} св.`, xx, yy - 5, '#b6a8ec') }
        const compression = focusedOnly ? focusRow?.structure : r?.compression
        if (l.compression && compression && (compression.score >= 60 || focusRow?.status === 'PRE_BREAKOUT' || focusRow?.status === 'IMMINENT')) {
          zone(compression.start, compression.end, compression.low, compression.high, '#e7a96d22')
        }
        const levels = focusedOnly ? selectedLevel ? [selectedLevel] : focusRow ? focusRow.level.projection ? [] : [focusRow.level] : nearby ?? [] : r?.levels ?? []
        if (focusedOnly || l.horizontal) for (const z of levels.filter((z) => focusedOnly || z.score >= l.minScore && z.status !== 'INVALIDATED').slice(0, l.maxLevels)) {
          const xx = candleX(z.touchHistory?.valid[0]?.at ?? z.anchorTime), yy = y(z.price), upper = y(z.high), lower = y(z.low)
          if (xx === null || yy === null || upper === null || lower === null || xx > w) continue
          const setup = focusRow ?? r?.setups.find((s) => s.level.id === z.id)
          const high = z.originalKind === 'high', broken = z.breakTime !== null || !!z.breakMark
          const color = setup && ['READY', 'PRE_BREAKOUT', 'IMMINENT'].includes(setup.status) ? '#e7a96d' : high ? '#f18486' : '#66d7ae'
          const left = Math.max(0, xx), focused = !!(selectedLevel || focusRow) || `${symbol}:${z.id}` === focus
          const mark = z.breakMark, end = mark && candleX((mark.at - Number(mark.source === 'candle')) / 1000)
          const right = Math.min(w, end ?? w)
          if (right < left) continue
          ctx.fillStyle = color + '19'; ctx.fillRect(left, upper, right - left, lower - upper)
          line(left, yy, right, yy, color, focused ? 2 : 1, broken)
          if (focused) line(left, high ? upper : lower, right, high ? upper : lower, color, 1, true)
          if (focused || focusedOnly) drawTouches(z.touchHistory, color, high, z.frame)
          const title = high ? 'Опір' : 'Підтримка'
          label(`${title} ${formatPrice(z.price)} · ${z.touches} дот.${z.roleReversed ? ' · ретест' : ''}`, left + 5, high ? lower + 15 : upper - 5, color)
          if (selectedLevel && mark && end != null) {
            const py = y(mark.price)
            if (py != null) {
              ctx.fillStyle = '#e7a96d'; ctx.beginPath(); ctx.arc(end, py, 4, 0, 2 * Math.PI); ctx.fill()
              label(z.confirmedAt === null ? 'Перетин' : 'Пробій', end + 6, py + (high ? -10 : 18), '#e7a96d')
            }
          }
        }
        if (focusedOnly && l.trends && focusRow?.level.projection) {
          const level = focusRow.level
          const until = level.projection!.until
          const left = x(level.anchorTime), right = x(until)
          const color = focusRow.direction === 'LONG' ? '#e46e76' : '#66c49b'
          for (const dir of ['LONG', 'SHORT'] as const) {
            const first = y(edgeAt(level, dir, level.anchorTime)), last = y(edgeAt(level, dir, until))
            if (left !== null && right !== null && first !== null && last !== null) line(left, first, right, last, color, 2, true)
          }
          drawTouches(level.touchHistory, color, level.originalKind === 'high', level.frame)
        }
        if (!focusedOnly && l.trends) for (const t of r?.trends ?? []) {
          const xx = x(t.from), yy = y(t.startPrice), lastX = x(t.to), lastY = y(t.endPrice)
          if (xx === null || yy === null || lastX === null || lastY === null || lastX === xx) continue
          const spacing = (lastX - xx) / Math.max(1, (t.to - t.from) / frameSeconds(frame))
          const end = Math.min(w, lastX + spacing * analysisConfig.model.radar.projectionBars)
          const projected = yy + (lastY - yy) * (end - xx) / (lastX - xx)
          const color = t.kind === 'high' ? '#e46e76' : '#66c49b'
          line(xx, yy, end, projected, color, 2, true); label(`${t.touches} дот. · ${t.score}`, lastX - 80, lastY - 7, color)
          drawTouches(t.touchHistory, color)
        }
        const selected = focusRow ?? r?.setups.find((setup) => setup.id === focus)
        if (selected?.scenario) {
          const { invalidation, target } = selected.scenario
          for (const [price, color, title] of [[invalidation, '#e46e76', 'Інвалідація'], [target, '#66c49b', 'Наступний рівень']] as const) {
            const py = price === null ? null : y(price)
            if (py !== null) { line(w * 0.6, py, w, py, color, 1, true); label(title, w * 0.6, py - 4, color) }
          }
          if (l.compression && selected.structure) for (const anchor of selected.structure.anchors ?? []) {
            const px = x(anchor.time), py = y(anchor.price)
            if (px !== null && py !== null) {
              ctx.fillStyle = '#e7a96d'; ctx.beginPath(); ctx.arc(px, py, 3, 0, 2 * Math.PI); ctx.fill()
            }
          }
        }
        if (l.signals) for (const s of (focusedOnly ? focusRow ? [focusRow] : [] : r?.setups ?? [])) {
          const eventMark = breakoutMarker(s)
          const marks = s.status === 'RETEST' ? [s.level.breakMark, eventMark] : [eventMark]
          for (const mark of marks) {
            if (!mark) continue
            const timestamp = (mark.source === 'candle' ? mark.at - 1 : mark.at) / 1000
            const candles = api.candles.data(), first = candles[0]?.time, last = candles.at(-1)?.time
            if (typeof first !== 'number' || typeof last !== 'number' || timestamp < first || timestamp >= last + api.duration) continue
            const xx = candleX(timestamp), yy = y(mark.price)
            if (xx === null || yy === null || xx < 0 || xx > w || yy < 0 || yy > h) continue
            ctx.fillStyle = '#e7a96d'; ctx.beginPath(); ctx.arc(xx, yy, 3, 0, 2 * Math.PI); ctx.fill()
            const description = s.status === 'RETEST' && mark === eventMark ? 'Ретест'
              : s.status === 'FALSE_BREAKOUT' ? 'Хибний пробій' : s.level.confirmedAt != null ? 'Пробій' : 'Перетин'
            const hhmmss = new Date(mark.at).toLocaleTimeString('uk-UA', { timeZone: 'Europe/Kyiv', hour: '2-digit', minute: '2-digit', second: '2-digit' })
            label(`${description} · ${mark.source === 'trade' ? 'угода' : mark.source === 'candle' ? 'закриття' : '≈ ціна'} ${hhmmss}`, xx, yy + (s.direction === 'LONG' ? -14 : 19), '#e7a96d')
          }
        }
      }
      animation = requestAnimationFrame(render)
    }
    render(); return () => cancelAnimationFrame(animation)
  }, [api, symbol, frame, focusedOnly])
  const selectedMark = structureLevel?.breakMark ?? (focusSetup && breakoutMarker(focusSetup))
  const history = (structureLevel ?? focusSetup?.level)?.touchHistory
  return <canvas ref={canvas} className="technical-canvas" aria-hidden="true"
    data-valid-touches={history?.valid.length} data-pending-touch={history?.pending?.at}
    data-mark-source={selectedMark?.source} data-mark-at={selectedMark?.at} data-mark-price={selectedMark?.price} />
}
