import { SetupDiagnostics } from './SetupDiagnostics'
import { useEffect, useRef, useState } from 'react'
import type { Logical, UTCTimestamp } from 'lightweight-charts'
import type { DrawingChart } from './DrawingTools'
import type { Report, Setup } from './analysis/types'
import { analysisConfig, frameSeconds, factorLabels, extraFactorLabels } from './analysis/config'
import { decodeScannerSettings } from './analysis/scannerSettings'
import { useSavedState } from './useSavedState'
import { formatPrice } from './prices'
import { edgeAt } from './analysis/hunter'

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
export function TechnicalOverlay({ api, symbol, frame, focusId, focusSetup, focusedOnly = false }: { api: DrawingChart; symbol: string; frame: string; focusId?: string; focusSetup?: Setup; focusedOnly?: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null), [report, setReport] = useState<Report | null>(null)
  const [layers, setLayers, storageError] = useSavedState('vanta-analysis-layers-v1', defaultLayers, decodeLayers)
  const [expanded, setExpanded] = useState(false), [error, setError] = useState('')
  const focusedOnce = useRef<string | undefined>(undefined)
  const snapshot = useRef({ report, layers, focusId, focusSetup })
  useEffect(() => { snapshot.current = { report, layers, focusId, focusSetup } }, [report, layers, focusId, focusSetup])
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
    instance.onmessage = ({ data }) => { if (data.id !== id) return; if (data.type === 'analyze') { setReport(data.result); setError('') } else setError(data.message) }
    instance.onerror = (event) => setError(event.message)
    refresh(); const interval = setInterval(refresh, 1500)
    return () => { clearInterval(interval); instance.terminate() }
  }, [api, symbol, frame, focusedOnly])
  useEffect(() => {
    const element = canvas.current, ctx = element?.getContext('2d')
    if (!element || !ctx) return
    let animation = 0
    let drawnState: typeof snapshot.current | undefined
    let previousViewport = ''
    const render = () => {
      const w = api.chart.timeScale().width(), h = api.chart.panes()[0].getHeight(), dpr = window.devicePixelRatio || 1
      const range = api.chart.timeScale().getVisibleLogicalRange()
      const viewport = `${w}:${h}:${dpr}:${range?.from}:${range?.to}:${api.candles.coordinateToPrice(0)}:${api.candles.coordinateToPrice(h)}`
      if (drawnState === snapshot.current && previousViewport === viewport) { animation = requestAnimationFrame(render); return }
      drawnState = snapshot.current; previousViewport = viewport
      if (element.width !== Math.round(w * dpr) || element.height !== Math.round(h * dpr)) { element.width = Math.round(w * dpr); element.height = Math.round(h * dpr); element.style.width = `${w}px`; element.style.height = `${h}px` }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, w, h)
      const { report: r, layers: l, focusId: focus, focusSetup: focusRow } = snapshot.current
      if (r || focusRow) {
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
          if (focused) for (const time of z.touchTimes ?? []) {
            const point = x(time)
            if (point === null || point < 0 || point > w) continue
            ctx.fillStyle = color; ctx.beginPath(); ctx.arc(point, yy, 3, 0, 2 * Math.PI); ctx.fill()
          }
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
          for (const time of level.touchTimes ?? []) {
            const px = x(time), py = y(edgeAt(level, focusRow.direction, time))
            if (px !== null && py !== null) { ctx.fillStyle = color; ctx.beginPath(); ctx.arc(px, py, 3, 0, 2 * Math.PI); ctx.fill() }
          }
        }
        if (!focusedOnly && l.trends) for (const t of r?.trends ?? []) {
          const xx = x(t.from), yy = y(t.startPrice), lastX = x(t.to), lastY = y(t.endPrice)
          if (xx === null || yy === null || lastX === null || lastY === null || lastX === xx) continue
          const spacing = (lastX - xx) / Math.max(1, (t.to - t.from) / frameSeconds(frame))
          const end = Math.min(w, lastX + spacing * analysisConfig.model.radar.projectionBars)
          const projected = yy + (lastY - yy) * (end - xx) / (lastX - xx)
          const color = t.kind === 'high' ? '#e46e76' : '#66c49b'
          line(xx, yy, end, projected, color, 2, true); label(`${t.touches} дот. · ${t.score}`, lastX - 80, lastY - 7, color)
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
        if (l.signals) for (const s of (focusedOnly ? focusRow ? [focusRow] : [] : r?.setups ?? []).filter((s) => ['BREAKOUT', 'CONFIRMED', 'RETEST'].includes(s.status)).slice(0, 3)) {
          const xx = x(s.signalTime), yy = y(s.level.price)
          if (xx !== null && yy !== null) label(`${s.direction === 'LONG' ? '▲' : '▼'} ${s.status}`, xx, yy + (s.direction === 'LONG' ? -20 : 25), '#e7a96d')
        }
      }
      animation = requestAnimationFrame(render)
    }
    render(); return () => cancelAnimationFrame(animation)
  }, [api, symbol, frame, focusedOnly])
  const focused: Setup | undefined = focusSetup ?? report?.setups.find((s) => s.id === focusId) ?? report?.setups[0]
  return <>
    <canvas ref={canvas} className="technical-canvas" aria-hidden="true" />
    <button className="analysis-toggle" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>Аналіз {expanded ? '›' : '‹'}</button>
    {expanded && <aside className="technical-panel" aria-label="Аналіз рівнів і формацій">
      <strong>{symbol} · {frame}</strong><p>Лише закриті свічки · {report?.bars ?? 0} св. · {report?.asOf ? new Date(report.asOf * 1000).toLocaleTimeString('uk-UA') : 'Завантаження…'}</p>
      {(['horizontal', 'trends', 'compression', 'consolidation', 'signals'] as const).map((key, i) => <label className="layer-option" key={key}><input type="checkbox" checked={layers[key]} onChange={(e) => setLayers((s) => ({ ...s, [key]: e.target.checked }))} />{['Горизонтальні рівні', 'Похилі лінії', 'Зони підтиснення', 'Зони консолідації', 'Сигнали пробою'][i]}</label>)}
      <label className="layer-option">Сила рівня ≥<input type="number" min="0" max="100" value={layers.minScore} onChange={(e) => setLayers((s) => ({ ...s, minScore: Math.max(0, Math.min(100, Number(e.target.value))) }))} /></label>
      <label className="layer-option">Максимум рівнів<input type="number" min="1" max="20" value={layers.maxLevels} onChange={(e) => setLayers((s) => ({ ...s, maxLevels: Math.max(1, Math.min(20, Number(e.target.value))) }))} /></label>
      {(error || report?.issues.length || storageError) && <p role="status" className="scanner-error">{error || report?.issues.join(', ') || 'Не вдалося зберегти налаштування'}</p>}
      <p>ATR {report ? formatPrice(report.atr) : 'N/A'} · RVOL {report?.rvol?.toFixed(2) ?? 'N/A'}</p>
      {report?.patterns.map((p) => <p key={p.type}>{p.type} · {p.score}/100 · {p.direction ?? 'Напрямок не визначено'}</p>)}
      {focused && <><strong>{focused.formation} · {focused.status}</strong><SetupDiagnostics setup={focused} /><p>{focused.direction} · Breakout {focused.breakoutScore}/100</p>{focused.factors.map((f) => <div className="score-factor" key={f.name}><span>{factorLabels[f.name] ?? extraFactorLabels[f.name] ?? f.name} · {f.weight.toFixed(0)}%</span><b>{f.value === null ? 'Невідомо' : `+${f.contribution.toFixed(1)}`}</b></div>)}</>}
      {report?.compression && <p>Compression {report.compression.score}/100 · {report.compression.direction}<br />{report.compression.reasons.join(' · ')}</p>}
      {report?.consolidation && <p>Consolidation {report.consolidation.score}/100 · {report.consolidation.status}<br />{formatPrice(report.consolidation.low)} – {formatPrice(report.consolidation.high)}<br />{report.consolidation.widthPct.toFixed(2)}% / {report.consolidation.widthATR.toFixed(1)} ATR · {report.consolidation.bars} св. / {report.consolidation.minutes} хв · позиція {(report.consolidation.position * 100).toFixed(0)}%</p>}
      <details><summary>Рівні ({report?.levels.length ?? 0})</summary>{report?.levels.map((z) => <div className="zone-detail" key={z.id}><strong>{z.kind === 'high' ? 'Опір' : 'Підтримка'} {formatPrice(z.price)} · {z.score}/100</strong><p>{formatPrice(z.low)} – {formatPrice(z.high)}<br />{z.touches} дотиків · {z.reactions} реакцій · {z.status}<br />{z.distancePct.toFixed(2)}% / {z.distanceATR.toFixed(2)} ATR<br />Створено {new Date(z.createdAt * 1000).toLocaleString('uk-UA')}<br />Дотик {new Date(z.lastTouch * 1000).toLocaleString('uk-UA')}</p></div>)}</details>
      <p>Оцінки описують формацію та не є ймовірністю успіху. HTF-фактор графіка невідомий до перевірки старшого ТФ сканером.</p>
    </aside>}
  </>
}
