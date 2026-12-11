import { useEffect, useRef, useState, type RefObject } from 'react'
import type { DrawingChart } from './DrawingTools'

type Point = { x: number; y: number; price: number }
type Measurement = {
  start: Point; end: Point; left: number; top: number; width: number; height: number
}

const formatPercent = new Intl.NumberFormat('uk-UA', {
  style: 'percent', minimumFractionDigits: 2, maximumFractionDigits: 2, signDisplay: 'exceptZero',
})

export function ChartRuler({ api, shell, container }: {
  api: DrawingChart
  shell: RefObject<HTMLDivElement | null>
  container: RefObject<HTMLDivElement | null>
}) {
  const [value, setValue] = useState<Measurement | null>(null)
  const gesture = useRef<{ pointerId: number | null; measurement: Measurement } | null>(null)

  useEffect(() => {
    const host = shell.current
    const plot = container.current
    if (!host || !plot) return
    let hover: PointerEvent | null = null

    const finish = () => {
      const active = gesture.current
      gesture.current = null
      if (active?.pointerId != null && host.hasPointerCapture(active.pointerId)) host.releasePointerCapture(active.pointerId)
    }
    const clear = () => { finish(); setValue(null) }
    const coordinates = (event: PointerEvent) => {
      if (!api.active()) return null
      const bounds = plot.getBoundingClientRect(), origin = host.getBoundingClientRect()
      const width = api.chart.timeScale().width(), height = api.chart.panes()[0]?.getHeight() ?? 0
      if (width <= 0 || height <= 0) return null
      return { x: event.clientX - bounds.left, y: event.clientY - bounds.top, width, height,
        left: bounds.left - origin.left - host.clientLeft, top: bounds.top - origin.top - host.clientTop }
    }
    const pricePoint = (x: number, y: number): Point | null => {
      const price = api.candles.coordinateToPrice(y)
      return price != null && Number.isFinite(price) && price > 0 ? { x, y, price } : null
    }
    const consume = (event: PointerEvent) => { event.preventDefault(); event.stopPropagation() }
    const begin = (event: PointerEvent, pointerId: number | null) => {
      if (event.pointerType !== 'mouse') return false
      const target = event.target
      if (!(target instanceof Element) || (!plot.contains(target) && !target.matches('.manual-drawing-canvas'))) return false
      const point = coordinates(event)
      if (!point || point.x < 0 || point.y < 0 || point.x >= point.width || point.y >= point.height) return false
      const anchor = pricePoint(point.x, point.y)
      if (!anchor) return false
      const measurement = { ...point, start: anchor, end: anchor }
      gesture.current = { pointerId, measurement }
      setValue(measurement)
      return true
    }
    const start = (event: PointerEvent) => {
      if (gesture.current?.pointerId != null || event.button !== 0) return
      clear()
      if (event.shiftKey && begin(event, event.pointerId)) {
        host.setPointerCapture(event.pointerId)
        consume(event)
      }
    }
    const move = (event: PointerEvent) => {
      hover = event
      const active = gesture.current
      if (!active) {
        if (event.shiftKey && event.buttons === 0) begin(event, null)
        return
      }
      if (active.pointerId !== null) {
        if (event.pointerId !== active.pointerId) return
        consume(event)
      }
      const point = coordinates(event)
      if (!point) return
      const end = pricePoint(Math.max(0, Math.min(point.width, point.x)), Math.max(0, Math.min(point.height, point.y)))
      if (!end) return
      active.measurement = { ...active.measurement, end }
      setValue(active.measurement)
    }
    const release = (event: PointerEvent) => {
      if (gesture.current?.pointerId !== event.pointerId) return
      if (event.type === 'pointercancel') { clear(); return }
      move(event)
      finish()
    }
    const lostCapture = (event: PointerEvent) => { if (gesture.current?.pointerId === event.pointerId) clear() }
    const leave = () => { hover = null; if (gesture.current?.pointerId === null) finish() }
    const keyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { clear(); return }
      if (event.key !== 'Shift' || event.repeat || gesture.current || !hover) return
      if (event.target instanceof HTMLElement && event.target.closest('input, textarea, select, [contenteditable]')) return
      begin(hover, null)
    }
    const keyUp = (event: KeyboardEvent) => { if (event.key === 'Shift' && gesture.current?.pointerId === null) finish() }
    const onRangeChange = () => { if (api.active()) clear() }
    const scale = api.chart.timeScale()
    scale.subscribeVisibleLogicalRangeChange(onRangeChange)
    const resize = new ResizeObserver(clear)
    resize.observe(plot)
    host.addEventListener('pointerdown', start, true)
    host.addEventListener('pointermove', move, true)
    host.addEventListener('pointerup', release, true)
    host.addEventListener('pointercancel', release, true)
    host.addEventListener('lostpointercapture', lostCapture)
    host.addEventListener('pointerleave', leave)
    host.addEventListener('wheel', clear, { passive: true })
    window.addEventListener('keydown', keyDown)
    window.addEventListener('keyup', keyUp)
    window.addEventListener('blur', clear)
    return () => {
      finish()
      resize.disconnect()
      if (api.active()) scale.unsubscribeVisibleLogicalRangeChange(onRangeChange)
      host.removeEventListener('pointerdown', start, true)
      host.removeEventListener('pointermove', move, true)
      host.removeEventListener('pointerup', release, true)
      host.removeEventListener('pointercancel', release, true)
      host.removeEventListener('lostpointercapture', lostCapture)
      host.removeEventListener('pointerleave', leave)
      host.removeEventListener('wheel', clear)
      window.removeEventListener('keydown', keyDown)
      window.removeEventListener('keyup', keyUp)
      window.removeEventListener('blur', clear)
    }
  }, [api, shell, container])

  if (!value) return null
  const { start, end, left, top, width, height } = value
  const change = (end.price - start.price) / start.price
  const labelLeft = Math.max(4, Math.min(width - 112, end.x + 10))
  const labelTop = Math.max(4, Math.min(height - 28, end.y - 28))
  return <div className="chart-ruler" style={{ left, top, width, height, color: change < 0 ? '#f68e88' : '#85d7ad' }}>
    <svg width="100%" height="100%" aria-hidden="true">
      <path d={`M ${start.x} ${start.y} H ${end.x} V ${end.y}`} fill="none" stroke="currentColor" strokeDasharray="4 4" opacity=".65" />
      <line x1={start.x} y1={start.y} x2={end.x} y2={end.y} stroke="currentColor" strokeWidth="1.5" />
      <circle cx={start.x} cy={start.y} r="3" fill="currentColor" />
      <circle cx={end.x} cy={end.y} r="3" fill="currentColor" />
    </svg>
    <output className="chart-ruler-value" aria-label="Зміна ціни" style={{ left: labelLeft, top: labelTop }}>{formatPercent.format(change)}</output>
  </div>
}
