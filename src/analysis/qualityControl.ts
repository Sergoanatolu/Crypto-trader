import { frameSeconds } from './config.ts'
import type { HunterPolicy } from './hunter.ts'
import type { RadarReason } from './radarDiagnostics.ts'
import type { Setup } from './types.ts'
import { weeklyContacts } from './weeklyTests.ts'

export function levelRejections(row: Setup, hunter: HunterPolicy, at: number, fresh: number, trendTouches: number, width: number) {
  const reasons: RadarReason[] = []
  const history = row.level.touchHistory?.valid, evidence = row.level.evidence
  if (['INVALIDATED', 'FALSE_BREAKOUT'].includes(row.status) || row.level.geometricCross) reasons.push('invalid-level')
  if (at > (row.level.projection?.until ?? Infinity)) reasons.push('projection-expired')
  const required = row.level.projection ? Math.max(hunter.minTouches, trendTouches) : hunter.minTouches
  const weekly = row.weeklyContext && weeklyContacts(row.level, at, row.weeklyContext.hours)
  if ((weekly?.length ?? evidence?.validContacts ?? 0) < required) reasons.push('contact-history')
  // A new series of independent approaches establishes freshness without
  // turning today's unconfirmed attempts into additional historical tests.
  const pressure = weekly && !row.level.projection ? row.structure?.evidence?.recentAttacks ?? 0 : 0
  if (Math.max(evidence?.freshContacts ?? 0, pressure) < fresh) reasons.push('stale-contacts')
  if (evidence?.geometryValid !== true) reasons.push('touch-geometry')
  if ((evidence?.widthATR ?? Infinity) > width) reasons.push('wide-level')
  if (history && history.length >= required && history.at(-1)!.at - history[0].at < hunter.minHistoryBars * frameSeconds(row.frame)) reasons.push('level-history')
  if (row.level.projection && row.level.projection.geometry < hunter.minTrendGeometry) reasons.push('geometry')
  if (row.levelScore < hunter.minNearQuality) reasons.push('level-quality')
  return reasons
}

export function nearRejections(level: readonly RadarReason[], structure: readonly RadarReason[], timing: readonly RadarReason[], distanceATR: number, nearATR: number) {
  const weakSwings = structure.includes('direction-swings')
  const weakPullbacks = structure.includes('pullbacks') || structure.includes('pullbacks-missing')
  const approaching = !structure.includes('not-approaching')
  const hard: RadarReason[] = ['market-noise', 'deep-pullback', 'strong-rejection', 'moving-away', 'few-attacks', 'volatility-missing']
  const reasons = [...new Set([...level, ...structure.filter((reason) => hard.includes(reason)), ...timing])]
  // A directional live approach or a developed compression can earn a watch
  // list place. Both still require the level, recent attacks, and noise checks.
  if (!approaching && (weakSwings || weakPullbacks)) reasons.push('not-approaching')
  if (distanceATR < 0 || distanceATR > nearATR) reasons.push('near-distance')
  return reasons
}
