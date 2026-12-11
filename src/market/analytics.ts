import { parseKline } from '../analysis/runtime.ts'
import { alignedContext, cvdSeries, detectSweep } from '../analysis/context.ts'
import { frameSeconds, higherFrame } from '../analysis/config.ts'
export const finite = (value: unknown): number | null => value === null || value === undefined || value === '' || !Number.isFinite(Number(value)) ? null : Number(value)
let rateLimitedUntil = 0
export async function publicJSON(path: string, signal: AbortSignal): Promise<unknown> {
  if (Date.now() < rateLimitedUntil) throw new Error(`Binance API cooldown until ${new Date(rateLimitedUntil).toISOString()}`)
  const response = await fetch(`https://fapi.binance.com${path}`, { signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]) })
  if ([429, 418].includes(response.status)) { const header = response.headers.get('Retry-After'), seconds = header === null ? NaN : Number(header); rateLimitedUntil = Date.now() + Math.max(60000, Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header ?? '') - Date.now() || 300000) }
  if (!response.ok) throw new Error(`Binance ${response.status}: ${path.split('?')[0]}`)
  return response.json()
}
export type OIPoint = { time: number; quantity: number; notional: number | null }
export async function marketAnalytics(symbol: string, frame: string, signal: AbortSignal) {
  const period = ['1m', '3m'].includes(frame) ? '5m' : frame === '1W' ? '1d' : frame.toLowerCase(), htf = higherFrame(frame)
  const paths = [`/fapi/v1/openInterest?symbol=${symbol}`, `/futures/data/openInterestHist?symbol=${symbol}&period=${period}&limit=60`, `/fapi/v1/premiumIndex?symbol=${symbol}`, `/fapi/v1/klines?symbol=${symbol}&interval=${frame.toLowerCase()}&limit=120`, `/fapi/v1/klines?symbol=BTCUSDT&interval=${frame.toLowerCase()}&limit=120`, `/fapi/v1/klines?symbol=${symbol}&interval=${htf.toLowerCase()}&limit=120`]
  const results = await Promise.allSettled(paths.map((path) => publicJSON(path, signal)))
  const errors = results.flatMap((r, i) => r.status === 'rejected' ? [`${paths[i].split('?')[0]}: ${String(r.reason)}`] : [])
  const get = (i: number) => results[i].status === 'fulfilled' ? results[i].value : null
  const object = (i: number) => get(i) as Record<string, unknown> | null
  const readBars = (i: number, f: string) => { const raw = get(i); if (!Array.isArray(raw)) return []; try { return raw.map(parseKline).filter((b) => (b.time + frameSeconds(f)) * 1000 <= Date.now()) } catch { errors.push(`Invalid candles ${paths[i]}`); return [] } }
  const bars = readBars(3, frame), benchmark = readBars(4, frame), older = readBars(5, htf)
  const history = get(1), oi: OIPoint[] = Array.isArray(history) ? history.flatMap((p) => { const time = finite(p.timestamp), quantity = finite(p.sumOpenInterest); return time !== null && quantity !== null ? [{ time: time / 1000, quantity, notional: finite(p.sumOpenInterestValue) }] : [] }) : []
  const currentOI = finite(object(0)?.openInterest), oiTime = finite(object(0)?.time), changes: Record<string, number | null> = {}
  for (const minutes of [5, 15, 30, 60, 240]) {
    const latest = oi.at(-1), prior = latest ? oi.find((p) => p.time === latest.time - minutes * 60) : undefined
    changes[String(minutes)] = latest && prior?.quantity ? (latest.quantity / prior.quantity - 1) * 100 : null
  }
  const volumeBaseline = bars.slice(-21, -1).reduce((s, b) => s + b.volume, 0) / 20
  const average = (n: number) => older.length >= n ? older.slice(-n).reduce((s, b) => s + b.close, 0) / n : null
  const fast = average(20), slow = average(50)
  return { symbol, frame, receivedAt: Date.now(), oi: currentOI, oiTime, oiUnit: 'contract quantity', oiPeriod: period, oiHistory: oi, oiChangesPct: changes, fundingRate: finite(object(2)?.lastFundingRate), nextFundingAt: finite(object(2)?.nextFundingTime), markPrice: finite(object(2)?.markPrice), bars, volume: bars.at(-1)?.volume ?? null, rvol: bars.length >= 21 && volumeBaseline > 0 ? bars.at(-1)!.volume / volumeBaseline : null, cvd: cvdSeries(bars), cvdSource: 'Binance kline taker-buy base volume: 2 × takerBuyVolume − totalVolume; aggregated, closed candles; baseline=first loaded bar', context: alignedContext(bars, benchmark), htfTrend: fast === null || slow === null ? null : fast > slow * 1.002 ? 'Висхідний' : fast < slow * 0.998 ? 'Низхідний' : 'Боковий', higherFrame: htf, sweep: detectSweep(bars), errors }
}
export type MarketAnalyticsData = Awaited<ReturnType<typeof marketAnalytics>>
