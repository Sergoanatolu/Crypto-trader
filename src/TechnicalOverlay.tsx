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
export function TechnicalOverlay({ api, symbol, frame, focusId, focusSetup, structureLevel, focusedOnly = false }: { api: DrawingChart; symbol: string; frame: string; focusId?: string; focusSetup?: Setup; structureLevel?: Zone; focusedOnly?: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null), [report, setReport] = useState<Report | null>(null)
  const [layers] = useSavedState('vanta-analysis-layers-v1', defaultLayers, decodeLayers)
  const focusedOnce = useRef<string | undefined>(undefined)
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
  const snapshot = useRef({ report, layers, focusId, focusSetup, structureLevel })
  useEffect(() => { snapshot.current = { report, layers, focusId, focusSetup, structureLevel } }, [report, layers, focusId, focusSetup, structureLevel])
  useEffect(() => {
    if (!focusId || focusedOnce.current === focusId) return
    const setup = focusSetup ?? report?.setups.find((s) => s.id === focusId)
    if (!setup) return
    const index = api.chart.timeScale().timeToIndex(setup.level.anchorTime as UTCTimestamp, true)
    if (index === null) return
    focusedOnce.current = focusId
    api.chart.timeScale().setVisibleLogicalRange({ from: Math.max(0, index - 20, api.candles.data().length - 300), to: api.candles.data().length + 5 })
  }, [report, focusId, focusSetup, api])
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
      const { report: r, layers: l, focusId: focus, focusSetup: focusRow, structureLevel: selectedLevel } = snapshot.current
      if (r || focusRow || selectedLevel) {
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
        const drawTouches = (history: TouchHistory | undefined, color: string) => {
          if (!history) return
          for (const touch of history.valid) {
            const px = x(touch.at), py = y(touch.price)
            if (px === null || py === null || px < 0 || px > w) continue
            ctx.fillStyle = color; ctx.beginPath(); ctx.arc(px, py, 3, 0, 2 * Math.PI); ctx.fill()
          }
          if (history.pending) {
            const px = x(history.pending.at), py = y(history.pending.price)
            if (px !== null && py !== null && px >= 0 && px <= w) {
              ctx.strokeStyle = '#e7a96d'; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.arc(px, py, 5, 0, 2 * Math.PI); ctx.stroke()
              label('Тест триває', px + 8, py + 16, '#e7a96d')
            }
          }
        }
        if (selectedLevel && selectedLevel.id !== focusRow?.level.id) drawTouches(selectedLevel.touchHistory, '#e7a96d')
        if (!focusedOnly && l.consolidation && r?.consolidation) { const c = r.consolidation; zone(c.start, c.end, c.low, c.high, '#a697de22'); const xx = x(c.start), yy = y(c.high); if (xx !== null && yy !== null) label(`Консолідація ${c.score} · ${c.bars} св.`, xx, yy - 5, '#b6a8ec') }
        const compression = focusedOnly ? focusRow?.structure : r?.compression
        if (l.compression && compression && (compression.score >= 60 || focusRow?.status === 'PRE_BREAKOUT' || focusRow?.status === 'IMMINENT')) {
          zone(compression.start, compression.end, compression.low, compression.high, '#e7a96d22')
        }
        const levels = focusedOnly ? focusRow && !focusRow.level.projection ? [focusRow.level] : [] : r?.levels ?? []
        if (l.horizontal) for (const z of levels.filter((z) => (z.score >= l.minScore || `${symbol}:${z.id}` === focus) && z.status !== 'INVALIDATED').sort((a, b) => Number(`${symbol}:${b.id}` === focus) - Number(`${symbol}:${a.id}` === focus)).slice(0, l.maxLevels)) {
          const xx = x(z.anchorTime), yy = y(z.price), upper = y(z.high), lower = y(z.low)
          if (xx === null || yy === null || upper === null || lower === null || xx > w) continue
          const setup = focusRow ?? r?.setups.find((s) => s.level.id === z.id)
          const broken = z.breakTime !== null, color = broken ? '#858c88' : setup && ['READY', 'COMPRESSION', 'PRE_BREAKOUT', 'IMMINENT'].includes(setup.status) ? '#e7a96d' : z.kind === 'high' ? '#e46e76' : '#66c49b'
          const left = Math.max(0, xx), focused = `${symbol}:${z.id}` === focus
          ctx.fillStyle = color + '12'; ctx.fillRect(left, upper, w - left, lower - upper)
          const edge = focused && setup ? setup.direction === 'LONG' ? upper : lower : yy
          line(left, edge, w, edge, color, focused ? 3 : z.score >= 70 ? 2 : 1, broken)
          if (focused || focusedOnly) drawTouches(z.touchHistory, color)
          label(`${z.kind === 'high' ? 'Опір' : 'Підтримка'} ${formatPrice(z.price)} · ${z.touches} дот. · ${z.score}${z.roleReversed ? ' · ретест / зміна ролі' : ''}`, left + 6, yy - 4, color)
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
          drawTouches(level.touchHistory, color)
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
            const xx = x(timestamp), yy = y(mark.price)
            if (xx === null || yy === null || xx < 0 || xx > w || yy < 0 || yy > h) continue
            ctx.fillStyle = '#e7a96d'; ctx.beginPath(); ctx.arc(xx, yy, 3, 0, 2 * Math.PI); ctx.fill()
            const description = s.status === 'RETEST' && mark === eventMark ? 'Ретест' : s.confirmed ? 'Пробій' : 'Перетин'
            const hhmmss = new Date(mark.at).toLocaleTimeString('uk-UA', { timeZone: 'Europe/Kyiv', hour: '2-digit', minute: '2-digit', second: '2-digit' })
            label(`${description} · ${mark.source === 'trade' ? 'угода' : mark.source === 'candle' ? 'закриття' : '≈ ціна'} ${hhmmss}`, xx, yy + (s.direction === 'LONG' ? -14 : 19), '#e7a96d')
          }
        }
      }
      animation = requestAnimationFrame(render)
    }
    render(); return () => cancelAnimationFrame(animation)
  }, [api, symbol, frame, focusedOnly])
  const selectedMark = focusSetup && breakoutMarker(focusSetup)
  const history = focusSetup?.level.touchHistory
  return <canvas ref={canvas} className="technical-canvas" aria-hidden="true"
    data-valid-touches={history?.valid.length} data-pending-touch={history?.pending?.at}
    data-mark-source={selectedMark?.source} data-mark-at={selectedMark?.at} data-mark-price={selectedMark?.price} />
}
