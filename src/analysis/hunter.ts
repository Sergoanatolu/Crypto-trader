import { frameSeconds, type AnalysisConfig } from './config.ts'
import { clamp } from './math.ts'
import { testedLevel, weeklyContacts } from './weeklyTests.ts'
import type { Direction, Factor, ScanRow, Setup, Zone } from './types.ts'

export const hunterModes = ['LEVELS', 'NEAR LEVEL', 'READY', 'BREAKOUT', 'RETEST'] as const
export type HunterMode = typeof hunterModes[number]
export type BoundaryType = 'horizontal' | 'trend' | 'range'
export const boundaryNames: Record<BoundaryType, string> = {
  horizontal: 'Горизонтальний рівень', trend: 'Похила межа', range: 'Межа консолідації',
}
export const hunterDefaults = {
  minVolume: 10000000, minTouches: 3, distancePct: 0.3, levelScore: 75,
  compression: 80, rangeScore: 70, readiness: 80, rvol: 1.5, freeSpace: 1,
  falseBars: 12, activeBars: 25, minTrendGeometry: 45, minNearQuality: 35,
  minHistoryBars: 6,
  confirmations: 2, bufferATR: 0.1,
  frames: ['5m'], higherFrames: ['15m', '1H', '4H'],
}
export type HunterPolicy = typeof hunterDefaults
export const scannerHunterDefaults = { ...hunterDefaults, minVolume: 100_000_000 }
export const hunterPolicyKey = 'breakout-hunter-v4'
export function decodeHunter(input: unknown): HunterPolicy {
  const saved = input && typeof input === 'object' ? input as Partial<HunterPolicy> : {}
  const result = { ...scannerHunterDefaults }
  for (const key of Object.keys(result) as (keyof HunterPolicy)[]) {
    const value = saved[key]
    if (key === 'frames' || key === 'higherFrames') {
      if (Array.isArray(value)) {
        const frames = [...new Set(value)].filter((frame) => ['1m', '3m', '5m', '15m', '30m', '1H', '4H', '1D'].includes(frame))
        if (frames.length) result[key] = frames
      }
    } else if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      const maximum = key === 'minVolume' ? 1e11 : 100
      result[key] = Math.min(maximum, value)
      if (['minTouches', 'falseBars', 'activeBars', 'confirmations', 'minHistoryBars'].includes(key)) result[key] = Math.max(1, Math.floor(result[key]))
    }
  }
  result.minTouches = Math.max(3, result.minTouches)
  result.minVolume = Math.max(scannerHunterDefaults.minVolume, result.minVolume)
  return result
}
export function readHunter() {
  try { return decodeHunter(JSON.parse(localStorage.getItem(hunterPolicyKey) ?? 'null')) }
  catch { return scannerHunterDefaults }
}
export const applyHunter = (cfg: AnalysisConfig, policy: HunterPolicy): AnalysisConfig => ({
  ...cfg, confirmRVOL: policy.rvol, confirmCloses: policy.confirmations, breakATR: policy.bufferATR,
  model: { ...cfg.model, lifecycle: { falseBars: policy.falseBars, activeBars: policy.activeBars } },
})

export function edgeAt(zone: Zone, direction: Direction, time: number) {
  const edge = direction === 'LONG' ? zone.high : zone.low
  if (!zone.projection) return edge
  const { at, perSecond, until } = zone.projection
  return edge + (Math.min(time, until) - at) * perSecond
}

export function crossedBoundary(direction: Direction, previous: number, price: number, previousEdge: number, edge: number) {
  return direction === 'LONG' ? previous <= previousEdge && price > edge : previous >= previousEdge && price < edge
}

export function distanceToBoundary(setup: Setup, price: number, time: number) {
  const edge = edgeAt(setup.level, setup.direction, time)
  const difference = Math.abs(price - edge)
  const atr = setup.price * setup.volatilityPct / 100
  return { distancePct: difference / price * 100, distanceATR: atr > 0 ? difference / atr : Infinity }
}

function points(inputs: [name: string, weight: number, value: number | null][]): Factor[] {
  return inputs.map(([name, weight, value]) => ({ name, weight, value, contribution: value === null ? 0 : weight * clamp(value) / 100 }))
}
const total = (factors: Factor[]) => Math.round(factors.reduce((sum, factor) => sum + factor.contribution, 0))
export function readiness(setup: Setup, policy: HunterPolicy) {
  // Independent contacts already contribute to Level Quality. Remove that
  // component from the weighted readiness contribution (the gate stays intact).
  const shape = setup.structure?.factors?.filter((factor) => factor.name !== 'touches')
  const possible = shape?.reduce((sum, factor) => sum + factor.weight, 0) ?? 0
  const compression = possible && shape
    ? Math.min(setup.compressionScore, 100 * shape.reduce((sum, factor) => sum + factor.contribution, 0) / possible)
    : setup.compressionScore
  const structure = setup.boundaryType === 'range' ? setup.consolidationScore : compression
  const space = setup.scenario?.freeSpacePct
  return points([
    ['level', 38, setup.levelScore],
    ['structure', 38, structure],
    ['distance', 14, 100 * (1 - setup.level.distancePct / (2 * Math.max(0.001, policy.distancePct)))],
    ['freeSpace', 10, space == null ? null : 100 * Math.min(1, space / Math.max(0.001, policy.freeSpace))],
  ])
}

export function grade<T extends Setup>(setup: T, policy: HunterPolicy): T {
  const readinessFactors = readiness(setup, policy)
  const confirmation = setup.level.confirmation
  const continuous = (value: number, reference: number) => 100 * value / (value + reference)
  const confirmationFactors = confirmation && setup.level.breakTime !== null && setup.confirmed
    && ['BREAKOUT', 'CONFIRMED', 'RETEST'].includes(setup.status) ? points([
      ['closedCloses', 25, continuous(confirmation.closes, policy.confirmations / 2)],
      ['volume', 25, confirmation.rvol == null ? null : continuous(confirmation.rvol, Math.max(0.01, policy.rvol / 2))],
      ['penetration', 25, confirmation.penetrationATR == null ? null : continuous(confirmation.penetrationATR, 0.4)],
      ['hold', 25, confirmation.samples ? 100 * (confirmation.preserved ?? 0) / confirmation.samples : null],
    ]) : undefined
  return { ...setup, readinessFactors, confirmationFactors, setupScore: total(readinessFactors),
    confirmationScore: confirmationFactors?.reduce((sum, factor) => sum + factor.contribution, 0) }
}

export const isPreBreakout = (setup: Setup) => setup.level.breakTime === null && setup.level.confirmedAt === null
  && !['BREAKOUT', 'CONFIRMED', 'RETEST', 'FALSE_BREAKOUT', 'INVALIDATED', 'LATE'].includes(setup.status)

export function beforeBoundaryCenter(setup: Setup, price: number, time: number) {
  const mark = setup.direction === 'LONG' ? setup.level.high : setup.level.low
  const center = setup.level.price + (edgeAt(setup.level, setup.direction, time) - mark)
  return Number.isFinite(price) && price > 0 && (setup.direction === 'LONG' ? price < center : price > center)
}

export const recentEventMs = 10 * 60000
export function breakoutEventAt(row: ScanRow) {
  if (row.status !== 'RETEST') {
    const crossing = row.firstCrossAt ?? row.radar?.crossedAt
    if (crossing !== undefined) return crossing
  }
  const actual = row.status === 'RETEST' ? row.level.retestAt : row.level.breakTime ?? row.eventAt
  return actual === undefined ? undefined : actual * 1000
}

export function breakoutCurrent(row: ScanRow, now: number) {
  const at = breakoutEventAt(row)
  return at !== undefined && at <= now && now - at <= recentEventMs
}

export function readyReasons(row: Setup, policy: HunterPolicy, available: { volume: number | null; current: boolean }) {
  const reasons: string[] = []
  if (!available.current) reasons.push('stale')
  if (available.volume === null || available.volume < policy.minVolume) reasons.push('turnover')
  if (row.level.touches < policy.minTouches) reasons.push('touches')
  if (row.levelScore < policy.levelScore) reasons.push('level-quality')
  if (row.level.distancePct > policy.distancePct) reasons.push('out-of-range')
  if (row.boundaryType === 'range'
    ? row.consolidationScore < policy.rangeScore : row.compressionScore < policy.compression) reasons.push('no-structure')
  if (row.boundaryType === 'trend' && (row.level.projection?.geometry ?? 0) < policy.minTrendGeometry) reasons.push('geometry')
  if (policy.freeSpace > 0 && (row.scenario?.freeSpacePct == null || row.scenario.freeSpacePct < policy.freeSpace)) reasons.push('limited-space')
  if ((row.setupScore ?? 0) < policy.readiness) reasons.push('readiness')
  if (row.riskReasons?.includes('wide-spread')) reasons.push('wide-spread')
  return reasons
}

export function dataCurrent(row: ScanRow, now: number) {
  return row.dataQuality !== 'repairing' && now <= (row.freshUntil ?? row.checkedAt + frameSeconds(row.frame) * 1000)
}

export function scannerLevel(row: ScanRow, policy: HunterPolicy, cfg: AnalysisConfig, now: number) {
  return !!row.weeklyContext && row.weeklyContext.complete === true && dataCurrent(row, now)
    && row.boundaryType === 'horizontal' && row.levelScore >= policy.minNearQuality
    && isPreBreakout(row) && !row.stabilityModelMissing && row.radar?.crossedAt === undefined
    && beforeBoundaryCenter(row, row.livePrice ?? row.price, now / 1000)
    && testedLevel(row.level, now / 1000, row.weeklyContext.hours, cfg, Math.max(3, policy.minTouches), policy.minHistoryBars)
}

export function qualifies(row: ScanRow, policy: HunterPolicy, now: number) {
  if (!dataCurrent(row, now) || row.levelScore < policy.minNearQuality || row.level.touches < policy.minTouches
    || row.level.geometricCross || row.level.swept) return null
  if (row.weeklyRequired && !row.weeklyContext?.complete) return null
  if (row.weeklyContext && weeklyContacts(row.level, now / 1000, row.weeklyContext.hours).length < Math.max(3, policy.minTouches)) return null
  const price = row.livePrice ?? row.price
  const edge = edgeAt(row.level, row.direction, now / 1000)
  const outside = row.direction === 'LONG' ? price > edge : price < edge
  if (row.status === 'BREAKOUT' || row.status === 'CONFIRMED' || row.status === 'LATE') return breakoutCurrent(row, now) ? 'BREAKOUT' : null
  if (row.status === 'RETEST') return breakoutCurrent(row, now) ? 'RETEST' : null
  if (row.radar) {
    if (!isPreBreakout(row) || now > row.radar.validUntil || row.radar.crossedAt !== undefined || outside) return null
    if (row.status === 'PRE_BREAKOUT' || row.status === 'IMMINENT') {
      return row.radar.stage === row.status && beforeBoundaryCenter(row, price, now / 1000) ? 'READY' : null
    }
    return row.radar.nearEligible === true && beforeBoundaryCenter(row, price, now / 1000) ? 'NEAR LEVEL' : null
  }
  return null
}
