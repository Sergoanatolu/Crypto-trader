import { analysisConfig } from './config.ts'
import { clamp } from './math.ts'
import type { ScanRow, Setup, Status } from './types.ts'

export const earlyStatuses = new Set<Status>(['WATCHING', 'FORMING', 'APPROACHING', 'COMPRESSION', 'CONSOLIDATION', 'READY'])
export const sniperDefaults = {
  maxDistancePercent: 0.3,
  minLevelScore: 55,
  minCompressionScore: 80,
  minVolume24h: 1000000,
  minIndependentTouches: 3,
  breakoutConfirmationRVOL: 1.5,
  minFreeSpacePercent: 1,
  excludeStale: true,
  preBreakoutOnly: true,
}
export const strictSniper = { ...sniperDefaults, minLevelScore: 75, minVolume24h: 10000000 }
export type SniperSettings = typeof sniperDefaults

export function decodeSniper(input: unknown): SniperSettings {
  const saved = input && typeof input === 'object' ? input as Partial<SniperSettings> : {}
  const result = { ...sniperDefaults }
  for (const key of Object.keys(result) as (keyof SniperSettings)[]) {
    const value = saved[key]
    if (typeof value === 'boolean' && (key === 'excludeStale' || key === 'preBreakoutOnly')) result[key] = value
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || key === 'excludeStale' || key === 'preBreakoutOnly') continue
    result[key] = key === 'minIndependentTouches' ? Math.floor(value) : Math.min(key.endsWith('Score') ? 100 : Number.MAX_SAFE_INTEGER, value)
  }
  return result
}

export function fresh(row: ScanRow, now: number) {
  return now <= (row.freshUntil ?? row.checkedAt + analysisConfig.staleMs)
}

export function beforeBreakout(row: ScanRow) {
  const price = row.livePrice ?? row.price
  const crossed = row.direction === 'LONG' ? price > row.level.high : price < row.level.low
  return row.confirmed && row.level.breakTime === null && earlyStatuses.has(row.status) && !crossed
}

export function sniperStages(rows: ScanRow[], settings: SniperSettings, now: number) {
  const stages: [string, (row: ScanRow) => boolean][] = [
    ['Актуальність', (r) => !settings.excludeStale || fresh(r, now)],
    ['До пробою', (r) => !settings.preBreakoutOnly || beforeBreakout(r)],
    ['Spread', (r) => !r.riskReasons?.includes('wide-spread')],
    ['Chase', (r) => !r.riskReasons?.includes('extended-breakout')],
    ['Відстань', (r) => r.level.distancePct <= settings.maxDistancePercent],
    ['Якість рівня', (r) => r.levelScore >= settings.minLevelScore],
    ['Підтиснення', (r) => r.compressionScore >= settings.minCompressionScore],
    ['Добовий обсяг', (r) => r.quoteVolume >= settings.minVolume24h],
    ['Дотики', (r) => r.level.touches >= settings.minIndependentTouches],
    ['Вільний простір', (r) => !settings.minFreeSpacePercent || (r.scenario?.freeSpacePct ?? -1) >= settings.minFreeSpacePercent],
  ]
  let remaining = rows
  const counts: { label: string; count: number }[] = []
  const rejected = new Map<string, string>()
  for (const [label, accept] of stages) {
    remaining = remaining.filter((row) => {
      if (accept(row)) return true
      rejected.set(row.id, label)
      return false
    })
    counts.push({ label, count: remaining.length })
  }
  return { rows: remaining, counts, rejected }
}

export function setupQuality(setup: Setup, nearATR: number) {
  const structure = Math.max(setup.compressionScore, setup.consolidationScore)
  const proximity = clamp(1 - setup.level.distanceATR / (2 * nearATR), 0, 1)
  const space = setup.scenario?.freeSpaceATR
  return Math.round(setup.levelScore * 0.5 + structure * 0.3 + proximity * 10 + (space == null ? 0 : clamp(space / 4, 0, 1) * 10))
}
