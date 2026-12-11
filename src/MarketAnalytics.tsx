import { publishAnalyticsFacts } from './market/facts'
import { useEffect, useRef, useState } from 'react'
import { HistogramSeries, LineSeries } from 'lightweight-charts'
import type { ISeriesApi, UTCTimestamp } from 'lightweight-charts'
import { frameSeconds } from './analysis/config'
import { marketAnalytics } from './market/analytics'
import type { MarketAnalyticsData } from './market/analytics'
import type { DrawingChart } from './DrawingTools'
export function MarketAnalytics({ symbol, frame, api, onClose }: { symbol: string; frame: string; api: DrawingChart; onClose: () => void }) {
  const [data, setData] = useState<MarketAnalyticsData | null>(null), [error, setError] = useState(''), [plots, setPlots] = useState(false)
  const [now, setNow] = useState(Date.now)
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 5000); return () => clearInterval(timer) }, [])
  const lines = useRef<{ volume: ISeriesApi<'Histogram'>; oi: ISeriesApi<'Line'>; cvd: ISeriesApi<'Line'> } | null>(null)
  useEffect(() => {
    const controller = new AbortController(); let stopped = false, timer: ReturnType<typeof setTimeout>
    const load = async () => { try { const value = await marketAnalytics(symbol, frame, controller.signal); if (!stopped) { publishAnalyticsFacts(value); setData(value); setError(value.errors.join(' · ')) } } catch (e) { if (!stopped) setError(String(e)) } finally { if (!stopped) timer = setTimeout(() => { void load() }, 30000) } }
    void load(); return () => { stopped = true; controller.abort(); clearTimeout(timer) }
  }, [symbol, frame])
  useEffect(() => {
    if (!plots) return
    const volume = api.chart.addSeries(HistogramSeries, { color: '#638e78', priceFormat: { type: 'volume' }, priceLineVisible: false }, 1)
    const oi = api.chart.addSeries(LineSeries, { color: '#e7a96d', priceLineVisible: false, title: 'OI' }, 2)
    const cvd = api.chart.addSeries(LineSeries, { color: '#65bcd7', priceLineVisible: false, title: 'CVD' }, 3)
    lines.current = { volume, oi, cvd }; api.chart.panes().slice(1).forEach((p) => p.setHeight(70))
    return () => { lines.current = null; if (api.active()) { api.chart.removeSeries(volume); api.chart.removeSeries(oi); api.chart.removeSeries(cvd) } }
  }, [plots, api])
  useEffect(() => {
    if (!data || !lines.current) return
    lines.current.volume.setData(data.bars.map((b) => ({ time: b.time as UTCTimestamp, value: b.volume, color: b.close >= b.open ? '#538c70' : '#af6065' })))
    lines.current.cvd.setData(data.cvd.filter((p) => p.cvd !== null).map((p) => ({ time: p.time as UTCTimestamp, value: p.cvd! })))
    // Snap OI to existing candle timestamps; never introduce finer timestamps
    // into a higher-timeframe chart or interpolate future observations.
    const oi = data.bars.flatMap((bar) => { const p = data.oiHistory.findLast((p) => p.time <= bar.time && bar.time - p.time <= frameSeconds(data.oiPeriod)); return p ? [{ time: bar.time as UTCTimestamp, value: p.quantity }] : [] })
    lines.current.oi.setData(oi)
  }, [data, plots])
  const fmt = (n: number | null | undefined, digits = 2) => n === null || n === undefined ? 'N/A' : n.toLocaleString('uk-UA', { maximumFractionDigits: digits })
  return <aside className="market-analytics-panel"><button onClick={onClose} aria-label="Закрити ринкову аналітику">×</button><strong>{symbol} · ринкова аналітика</strong><p>{data ? new Date(data.receivedAt).toLocaleTimeString('uk-UA') : 'Завантаження…'}</p>
    {data && now - data.receivedAt > 60000 && <p className="scanner-error" role="status">Застарілі дані — останнє успішне отримання понад хвилину тому.</p>}
    <dl><dt>Обсяг закритої свічки / RVOL</dt><dd>{fmt(data?.volume)} / {fmt(data?.rvol)}</dd><dt>Open Interest · контрактна кількість</dt><dd>{fmt(data?.oi)} {data?.oiTime ? `· ${new Date(data.oiTime).toLocaleTimeString('uk-UA')}` : ''}</dd><dt>Зміна OI · 5 / 15 / 60 / 240 хв</dt><dd>{[5, 15, 60, 240].map((m) => `${fmt(data?.oiChangesPct[m])}%`).join(' / ')}</dd><dt>CVD · базові одиниці</dt><dd>{fmt(data?.cvd.at(-1)?.cvd)}</dd><dt>Funding / наступний</dt><dd>{data?.fundingRate === null || !data ? 'N/A' : `${(data.fundingRate * 100).toFixed(4)}%`} / {data?.nextFundingAt ? new Date(data.nextFundingAt).toLocaleString('uk-UA') : 'N/A'}</dd><dt>Старший тренд ({data?.higherFrame})</dt><dd>{data?.htfTrend ?? 'N/A'}</dd><dt>Кореляція / відносна сила проти BTC</dt><dd>{fmt(data?.context.correlation)} / {fmt(data?.context.relativeStrengthPct)}% · n={data?.context.samples ?? 0}</dd><dt>Liquidity sweep · евристика</dt><dd>{data?.sweep ? `${data.sweep.side} · ${data.sweep.level} · RVOL ${data.sweep.rvol.toFixed(2)}` : 'N/A'}</dd></dl>
    <button aria-pressed={plots} onClick={() => setPlots((v) => !v)}>Volume / OI / CVD {plots ? '−' : '+'}</button><p>OI не визначає напрямок. CVD обчислено з taker-buy обсягів закритих свічок, від першої завантаженої свічки; не повна біржова історія.</p>{error && <p role="status" className="scanner-error">{error}</p>}
  </aside>
}
