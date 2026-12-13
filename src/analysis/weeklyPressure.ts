import type { Bar } from '../levels.ts'
import type { AnalysisConfig } from './config.ts'
import { approachBase } from './breakoutSelection.ts'
import { detectCompression } from './formations.ts'
import { atrSeries, confirmedPivots, validateBars } from './math.ts'
import type { Setup } from './types.ts'
import type { StructureWindows } from './weeklyStructure.ts'

// Contacts are established by the parent timeframe. These smaller swings
// measure preparation only. A return towards the level cannot add a contact.
export function minutePressure<T extends Setup>(row: T, minutes: Bar[], at: number, windows: StructureWindows,
  cfg: AnalysisConfig): T {
  if (!row.weeklyContext || row.boundaryType !== 'horizontal' || row.level.breakTime !== null || row.level.projection) return row
  const count = Math.min(windows.pressureMinutes, windows.setupHours * 60)
  const end = Math.floor(at / 60) * 60
  const bars = minutes.filter((bar) => bar.time >= end - Math.max(count, 40, windows.finalMinutes + 1) * 60 && bar.time < end)
  const a = row.price * row.volatilityPct / 100
  if (count < 2 * cfg.pivotRadius + 1 || !(a > 0) || bars.length < Math.max(count, 40, windows.finalMinutes + 1)
    || bars.at(-1)?.time !== end - 60 || validateBars(bars, 60).length) return { ...row, structure: null, compressionScore: 0 }
  const level = row.level, sign = row.direction === 'LONG' ? 1 : -1
  const atr = atrSeries(bars, cfg.atrPeriod)
  const pivots = confirmedPivots(bars, atr, cfg)
  const shape = detectCompression(bars, atr, pivots, level, { ...cfg, compressionWindow: count })
  if (!shape?.evidence) return { ...row, structure: null, compressionScore: 0 }
  const swings: { time: number; price: number }[] = []
  const attacks: number[] = []
  const band = cfg.nearATR * a
  const distance = (price: number) => sign * (level.price - price)
  let attack: number | undefined
  for (const [i, pivot] of pivots.entries()) {
    if (pivot.time < shape.start) continue
    // A single wide candle can be both a swing high and a swing low.
    // OHLC cannot establish which extreme came first.
    if (pivots[i - 1]?.time === pivot.time || pivots[i + 1]?.time === pivot.time) continue
    if (pivot.kind === level.originalKind) {
      if (distance(pivot.price) > band || distance(pivot.price) < -(level.high - level.low) / 2) continue
      if (attack === undefined && pivot.time - (attacks.at(-1) ?? -Infinity) >= cfg.independentBars * 60) {
        attacks.push(pivot.time)
        attack = pivot.price
      } else if (attack !== undefined && distance(pivot.price) < distance(attack)) attack = pivot.price
    } else if (attack !== undefined) {
      if (sign * (attack - pivot.price) < atr[pivot.index] * cfg.touchDepartureATR) continue
      swings.push({ time: pivot.time, price: pivot.price })
      attack = undefined
    } else if (swings.length && distance(pivot.price) > distance(swings.at(-1)!.price)) {
      swings[swings.length - 1] = { time: pivot.time, price: pivot.price }
    }
  }
  const last = bars.at(-1)!, prior = bars.at(-windows.finalMinutes - 1)!
  const swing = swings.at(-1)
  if (attack === undefined && swing && last.time > swing.time && distance(last.close) <= band
    && last.time - attacks.at(-1)! >= cfg.independentBars * 60
    && sign * (last.close - swing.price) >= atr.at(-1)! * cfg.touchDepartureATR) attacks.push(last.time)
  const anchors = swings.slice(-3)
  const depths = anchors.map((point) => distance(point.price) / a).filter((depth) => depth > 0)
  const evidence = shape.evidence, ratio = atr.at(-1)! / a
  const intervals = attacks.slice(1).map((time, i) => time - attacks[i])
  const current = { ...shape, anchors, evidence: { ...evidence, baseCloses: approachBase(bars, level, a), pullbacks: depths, recentAttacks: attacks.length,
    shelf: { attacks: attacks.length, cadenceRatio: intervals.length ? intervals.at(-1)! / intervals[0] : 1, swings: anchors },
    rejectionATR: (evidence.rejectionATR ?? 0) * ratio } }
  return { ...row, structure: current, compressionScore: current.score,
    weeklyContext: { ...row.weeklyContext, finalApproachATR: sign * (last.close - prior.close) / a } }
}
