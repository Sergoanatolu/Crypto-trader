import type { Bar } from '../levels.ts'
import { frameSeconds } from './config.ts'
import { edgeAt, isPreBreakout } from './hunter.ts'
import type { ScanRow } from './types.ts'
import { weeklyContacts } from './weeklyTests.ts'

export type ForecastMotion = { at: number; ttlMs: number; speed: number; atr: number }
export const forecastWindows = [[10, 30], [30, 60], [60, 120], [120, 180]] as const

// Use only contiguous closed bars. Compare two separated parts of the path
// so an isolated move cannot extrapolate into a countdown.
export function forecastMotion(row: ScanRow, bars: Bar[], at: number): ForecastMotion | undefined {
  if (!isPreBreakout(row) || row.level.swept || row.level.geometricCross || !row.weeklyContext?.complete) return
  const step = frameSeconds(row.frame)
  if (step > 900) return
  const count = Math.max(8, Math.ceil(3600 / step))
  const sample = bars.slice(-count)
  if (sample.length < count || sample.at(-1)!.time + step !== at
    || sample.some((bar, i) => i > 0 && bar.time !== sample[i - 1].time + step)) return
  const sign = row.direction === 'LONG' ? 1 : -1
  const gap = (price: number, time: number) => sign * (edgeAt(row.level, row.direction, time) - price)
  const contacts = weeklyContacts(row.level, at, row.weeklyContext.hours)
  if (contacts.length < 3 || (row.level.projection?.until ?? Infinity) < at + 600) return
  // A past test can touch the edge; a wick beyond it after the last test
  // has already attempted this breakout, even if price has returned.
  if (sample.some(bar => bar.time > contacts.at(-1)!.confirmedAt
    && gap(sign === 1 ? bar.high : bar.low, bar.time + step) < -(row.tickSize ?? 0))) return
  const distances = sample.map(bar => gap(bar.close, bar.time + step))
  if (distances.some(v => !Number.isFinite(v) || v <= 0)) return
  const window = Math.max(2, Math.floor(count / 4))
  const average = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length
  const first = average(distances.slice(0, window))
  const middleIndex = Math.floor((count - window) / 2)
  const middle = average(distances.slice(middleIndex, middleIndex + window))
  const recent = average(distances.slice(-window))
  if (!(first > middle && middle > recent)) return
  const firstSpeed = (first - middle) / (middleIndex * step / 60)
  const lastSpeed = (middle - recent) / ((count - window - middleIndex) * step / 60)
  if (Math.min(firstSpeed, lastSpeed) < 0.2 * Math.max(firstSpeed, lastSpeed)) return
  const atr = average(sample.map((bar, i) => {
    const previous = sample[i - 1]?.close ?? bar.open
    return Math.max(bar.high, previous) - Math.min(bar.low, previous)
  }))
  const speed = (first - recent) / ((count - window) * step / 60)
  if (!(atr > 0 && speed > 0 && (first - recent) >= atr * 0.3)) return
  return { at: at * 1000, ttlMs: step * 1000 + 15000, speed, atr }
}

export function upcomingBreakout(row: ScanRow, now: number, livePrice?: number) {
  const motion = row.forecastMotion
  if (!motion || !isPreBreakout(row) || row.level.swept || row.level.geometricCross || row.level.breakMark
    || row.firstCrossAt !== undefined || row.radar?.crossedAt !== undefined || row.stabilityModelMissing
    || row.dataQuality === 'repairing' || now < motion.at || now > motion.at + motion.ttlMs
    || (row.freshUntil !== undefined && now > row.freshUntil)) return
  const edge = edgeAt(row.level, row.direction, now / 1000)
  const price = livePrice ?? row.livePrice ?? row.price
  if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(edge) || edge <= 0) return
  const distance = (row.direction === 'LONG' ? 1 : -1) * (edge - price)
  if (distance <= 0 || distance > 4 * motion.atr) return
  const minutes = distance / motion.speed
  if (!Number.isFinite(minutes) || minutes < 10 || minutes > 180
    || (row.level.projection?.until ?? Infinity) < now / 1000 + minutes * 60) return
  const [from, to] = forecastWindows.find(([, upper]) => minutes <= upper)!
  return { minutes, from, to, edge, distancePct: distance / price * 100 }
}
