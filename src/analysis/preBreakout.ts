import { beforeBoundaryCenter, edgeAt, isPreBreakout, type HunterPolicy } from './hunter.ts'
import { clamp } from './math.ts'
import type { Bar } from '../levels.ts'
import type { Factor, ScanRow, Setup } from './types.ts'
import type { PriceEvent } from './hotStreams.ts'
import { orderEvidence } from './orderEvidence.ts'
import type { RadarReason } from './radarDiagnostics.ts'
import { structuralLevelQuality } from './levelQuality.ts'
import { hasDirectionalSwings } from './formations.ts'
import { levelRejections, nearRejections } from './qualityControl.ts'
import { decodeSelection, marketRejections, selectionDefaults, selectionEvidence } from './breakoutSelection.ts'

export type EarlyStage = 'WATCHING' | 'APPROACHING' | 'PRE_BREAKOUT' | 'IMMINENT'
export type RadarStage = EarlyStage | 'CROSSED' | 'LATE'
export const earlyStages = ['WATCHING', 'APPROACHING', 'PRE_BREAKOUT', 'IMMINENT'] as const
export const isWarning = (status: string) => status === 'PRE_BREAKOUT' || status === 'IMMINENT'
export const radarWeights = { level: 25, compression: 25, proximity: 15, approach: 10, contraction: 10, flow: 10, freeSpace: 5 }
export const strictLimits = {
  freshContacts: { min: 2, max: 10, value: 2, integer: true },
  trendTouches: { min: 3, max: 10, value: 3, integer: true },
  widthATR: { min: 0.2, max: 3, value: 1.5 },
  qualityCoverage: { min: 50, max: 100, value: 80 },
  pullbackReduction: { min: 0.05, max: 0.8, value: 0.12 },
  trendReduction: { min: 0.1, max: 0.9, value: 0.22 },
  smallerShare: { min: 0.5, max: 1, value: 2 / 3 },
  directionShare: { min: 0.5, max: 1, value: 0.6 },
  trendTravelATR: { min: 0.05, max: 2, value: 0.15 },
  shrinkingMetrics: { min: 1, max: 3, value: 2, integer: true },
  shrinkRatio: { min: 0.6, max: 1, value: 1 },
  maxVolRatio: { min: 0.8, max: 2, value: 1.35 },
  runwayATR: { min: 0.25, max: 5, value: 1.25 },
  obstacleATR: { min: 0.35, max: 3, value: 0.5 },
  approachATR: { min: 0.01, max: 0.5, value: 0.05 },
  retreatATR: { min: 0, max: 0.25, value: 0.08 },
  maxApproachATR: { min: 0.25, max: 5, value: 1.5 },
  priorCloseATR: { min: 0.1, max: 1, value: 0.35 },
  priorWickATR: { min: 0.25, max: 3, value: 1 },
  nearATR: { min: 0.25, max: 3, value: 1.25 },
  efficiency: { min: 0.05, max: 0.9, value: 0.25 },
  rejectionATR: { min: 0.25, max: 5, value: 1.25 },
  lastPullbackATR: { min: 0.25, max: 6, value: 2.5 },
  recentAttacks: { min: 2, max: 10, value: 2, integer: true },
}
const defaultLimits = Object.fromEntries(Object.entries(strictLimits).map(([key, item]) => [key, item.value])) as Record<keyof typeof strictLimits, number>
export const radarDefaults = {
  weights: radarWeights, strict: true, maxDistancePct: 0.5, minLiquidity: 0, ttlMs: 10000, tickBuffer: 1, lateATR: 1.5,
  limits: defaultLimits, selection: { ...selectionDefaults, enabled: false },
}
// Research can replay the previous policy explicitly. The scanner always
// starts with the activity filter, including profiles saved before this field.
export const scannerRadarDefaults = { ...radarDefaults, selection: selectionDefaults }
export type RadarPolicy = typeof radarDefaults
export function decodeRadar(value: unknown): RadarPolicy {
  const input = value && typeof value === 'object' ? value as Partial<RadarPolicy> : {}
  const number = (n: number | undefined, min: number, max: number, fallback: number) =>
    typeof n === 'number' && Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback
  const weights = { ...radarWeights }
  for (const key of Object.keys(weights) as (keyof typeof weights)[]) weights[key] = number(input.weights?.[key], 0, 100, weights[key])
  const limits = { ...defaultLimits }
  for (const key of Object.keys(strictLimits) as (keyof typeof strictLimits)[]) {
    const range = strictLimits[key]
    const value = number(input.limits?.[key], range.min, range.max, range.value)
    limits[key] = 'integer' in range ? Math.round(value) : value
  }
  return { strict: true, weights: Object.values(weights).some(Boolean) ? weights : radarWeights, limits,
    selection: decodeSelection(input.selection),
    maxDistancePct: number(input.maxDistancePct, 0.05, 2, radarDefaults.maxDistancePct),
    minLiquidity: number(input.minLiquidity, 0, 1e9, 0),
    ttlMs: number(input.ttlMs, 2000, 30000, radarDefaults.ttlMs),
    tickBuffer: number(input.tickBuffer, 0, 20, 1),
    lateATR: number(input.lateATR, 0.25, 10, radarDefaults.lateATR) }
}
export type RadarObservation = {
  episodeId: string; stage: RadarStage; edge: number; distancePct: number; distanceATR: number; insideZone: boolean
  buffer: number; score: number; coverage: number; factors: Factor[]; rejected: RadarReason[]; inWindow?: boolean
  nearEligible?: boolean; nearRejected?: RadarReason[]; compressionRejected?: RadarReason[]; levelRejected?: RadarReason[]
  legacyNear?: boolean
  firstAt: number; warningAt?: number; validUntil: number; crossedAt?: number; crossingFrom?: number
  exchangeEventAt: number; receivedAt: number; processedAt: number; source: PriceEvent['source']
  orderFlow?: ReturnType<typeof orderEvidence>; structuralQuality?: number; structuralCoverage?: number | null
  selection?: ReturnType<typeof selectionEvidence>
  filterEvidence?: { widthATR: number; independent: number; fresh: number; directionShare: number; pullbackReduction: number | null;
    shrinkingMetrics: number; runwayATR: number | null }
}
type Episode = {
  stage?: RadarStage; first: Partial<Record<RadarStage, number>>
  crossedAt?: number; crossingFrom?: number
  qualified?: { at: number; count: number }
  expires: number
}
export const episodeId = (row: Setup) => `v5:${row.id}:${row.direction}:${row.level.createdAt}`
export function boundaryDistance(row: Setup, price: number, at: number) {
  const edge = edgeAt(row.level, row.direction, at / 1000)
  const difference = row.direction === 'LONG' ? edge - price : price - edge
  const atr = row.price * row.volatilityPct / 100
  return { edge, difference, atr, distancePct: difference / price * 100,
    distanceATR: atr > 0 ? difference / atr : Infinity,
    insideZone: difference >= 0 && difference <= row.level.high - row.level.low }
}

export function confirmedRunway(row: Setup, edge: number, buffer: number, atr: number) {
  const sign = row.direction === 'LONG' ? 1 : -1
  const next = row.scenario?.target
  const coverage = row.scenario?.observedBeyond
  const room = next != null ? sign * (next - edge) : coverage != null ? Math.max(0, sign * (coverage - edge)) : null
  return room == null || atr <= 0 ? null : Math.max(0, room - buffer) / atr
}
export function crossedInBars(row: Setup, bars: readonly Bar[], step: number) {
  for (const bar of bars) {
    if (bar.time < row.level.createdAt || bar.time + step > (row.level.projection?.until ?? Infinity)) continue
    const start = edgeAt(row.level, row.direction, bar.time)
    const end = edgeAt(row.level, row.direction, bar.time + step)
    // The extreme must cross both ends of a sloped boundary to establish a
    // crossing without assuming the order of trades inside the candle.
    const crossed = row.direction === 'LONG' ? bar.high > Math.max(start, end) : bar.low < Math.min(start, end)
    if (crossed) return { from: bar.time * 1000, through: (bar.time + step) * 1000 }
  }
}
// Refitting a range or trend can assign a new ID to geometry that straddles an
// old impulse. Check from its anchor, before the model could issue a warning.
export function priorImpulse(row: Setup, bars: readonly Bar[], step: number, limits = defaultLimits) {
  const atr = row.price * row.volatilityPct / 100
  if (!(atr > 0)) return
  const sign = row.direction === 'LONG' ? 1 : -1
  for (const bar of bars) {
    if (bar.time <= row.level.anchorTime || bar.time >= row.level.createdAt) continue
    const at = bar.time + step
    const start = edgeAt(row.level, row.direction, bar.time), end = edgeAt(row.level, row.direction, at)
    const farEdge = sign > 0 ? Math.max(start, end) : Math.min(start, end)
    const extreme = sign > 0 ? bar.high : bar.low
    if (sign * (bar.close - end) >= limits.priorCloseATR * atr || sign * (extreme - farEdge) >= limits.priorWickATR * atr) {
      return { from: bar.time * 1000, through: at * 1000 }
    }
  }
}
export function crossedInWick(row: Setup, event: PriceEvent, edge: number) {
  const wick = event.wick
  if (!wick || wick.time < row.level.createdAt * 1000 || wick.time > event.at) return false
  const start = edgeAt(row.level, row.direction, wick.time / 1000)
  return row.direction === 'LONG' ? wick.high > Math.max(edge, start) : wick.low < Math.min(edge, start)
}
export function monitorCadence(distance: number) {
  return distance > 3 ? 120000 : distance > 1 ? 20000 : distance > 0.5 ? 7000 : distance > 0.2 ? 2000 : 0
}
export function lateEntry(row: Setup, distance: ReturnType<typeof boundaryDistance>, policy: RadarPolicy) {
  const space = row.scenario?.freeSpacePct
  return distance.difference < 0 && (distance.distanceATR <= -policy.lateATR
    || space != null && -distance.difference >= distance.edge * space / 100)
}

export function closedRadarStatus(row: Setup, policy: RadarPolicy) {
  if (isPreBreakout(row)) return 'WATCHING'
  if ((row.status === 'BREAKOUT' || row.status === 'CONFIRMED')
    && lateEntry(row, boundaryDistance(row, row.price, row.updatedAt * 1000), policy)) return 'LATE'
  return row.status
}

export class PreBreakoutMonitor {
  private episodes = new Map<string, Episode>()

  restore(observation: RadarObservation, expires: number) {
    const state = this.get(observation.episodeId, expires)
    state.first[observation.stage] = Math.min(observation.firstAt, state.first[observation.stage] ?? Infinity)
    if (observation.crossedAt !== undefined) this.cross(observation.episodeId, observation.crossedAt, observation.crossingFrom, expires)
  }

  cross(id: string, through: number, from: number | undefined, expires: number) {
    const state = this.get(id, expires)
    if (state.crossedAt === undefined || through < state.crossedAt) {
      state.crossedAt = through
      state.crossingFrom = from
    }
  }

  hasCrossed(row: Setup) { return this.episodes.get(episodeId(row))?.crossedAt !== undefined }
  crossingAt(row: Setup) { return this.episodes.get(episodeId(row))?.crossedAt }
  requiresHistory(row: Setup) { return !this.hasCrossed(row) }
  prune(now: number) {
    for (const [id, state] of this.episodes) if (now > state.expires) this.episodes.delete(id)
  }

  private get(id: string, expires: number) {
    const state = this.episodes.get(id) ?? { first: {}, expires }
    state.expires = Math.max(expires, state.expires)
    this.episodes.set(id, state)
    return state
  }

  observe(row: ScanRow, event: PriceEvent, prior: PriceEvent | undefined, now: number, hunter: HunterPolicy,
    policy: RadarPolicy, allowEarly = true, trend = prior) {
    const id = episodeId(row)
    const d = boundaryDistance(row, event.price, event.at)
    if (event.at < Math.max(row.level.createdAt, row.updatedAt) * 1000 || event.at / 1000 > (row.level.projection?.until ?? Infinity)
      || event.price <= 0 || !Number.isFinite(d.distanceATR) || !isPreBreakout(row)) return null
    const expires = (row.freshUntil ?? now) + 86400000
    const state = this.get(id, expires)
    const wasCrossed = state.crossedAt !== undefined
    if (!wasCrossed && crossedInWick(row, event, d.edge)) this.cross(id, event.at, event.wick!.time, expires)
    else if (d.difference < 0 && !wasCrossed) {
      const inside = prior && prior.at >= row.level.createdAt * 1000 && boundaryDistance(row, prior.price, prior.at).difference >= 0
      this.cross(id, event.at, inside ? prior.at : undefined, expires)
    }
    const crossing = !wasCrossed && state.crossedAt !== undefined
    const buffer = Math.max(d.atr * hunter.bufferATR, (row.tickSize ?? 0) * policy.tickBuffer)
    const since = trend && event.at > trend.at && event.at - trend.at <= 120000 ? trend : undefined
    const previous = since ? boundaryDistance(row, since.price, since.at).distanceATR : undefined
    const shape = row.structure
    const evidence = shape?.evidence
    const depths = evidence?.pullbacks ?? []
    const shrink = depths.length >= 2 ? 1 - depths.at(-1)! / depths[0] : 0
    const smaller = depths.slice(1).filter((depth, i) => depth < depths[i]).length / Math.max(1, depths.length - 1)
    const limits = policy.limits
    const directional = shrink >= (row.boundaryType === 'trend' ? limits.trendReduction : limits.pullbackReduction)
      && smaller + Number.EPSILON >= limits.smallerShare && depths.at(-1)! <= depths.at(-2)!
    const closeApproach = evidence?.approachATR ?? shape?.approachATR
    const liveChange = previous == null ? null : previous - d.distanceATR
    const approach = liveChange === null && closeApproach == null ? null : 50 + 50 * Math.tanh(
      (liveChange ?? closeApproach ?? 0) * 1.2 + (closeApproach ?? 0) * 0.3)
    const ratios = shape ? [shape.atrRatio, shape.bbRatio, evidence?.rangeRatio ?? shape.atrRatio] : []
    const ratio = ratios.length ? ratios.reduce((sum, value) => sum + value, 0) / ratios.length : null
    const contraction = ratio === null ? null : 100 / (1 + ratio ** 3)
    const shrinkingMetrics = ratios.filter((value) => value < limits.shrinkRatio).length
    const volatilityContracts = shrinkingMetrics >= limits.shrinkingMetrics
      && ratios.every((value) => value <= limits.maxVolRatio)
    const geometry = directional ? 55 * smaller + 45 * (1 - Math.exp(-3 * shrink)) : 0
    const compression = geometry
    const turn = row.rvol == null ? null : 100 * row.rvol / (1 + row.rvol)
    const cvd = row.marketFacts?.analytics?.cvdImbalance ?? row.takerImbalance
    const sign = row.direction === 'LONG' ? 1 : -1
    const flow = cvd == null ? turn : clamp(50 + sign * cvd * 50)
    const target = row.scenario?.target
    const targetDistance = target == null ? null : sign * (target - d.edge)
    const space = targetDistance == null ? row.scenario?.freeSpacePct : Math.max(0, targetDistance / d.edge * 100)
    const runway = confirmedRunway(row, d.edge, buffer, d.atr)
    const scoredSpace = space ?? (runway === null ? null : runway * d.atr * 100 / d.edge)
    const minimumSpace = policy.strict ? hunter.freeSpace : Math.min(hunter.freeSpace, row.volatilityPct * 0.7)
    const multiplier = Math.max(0.6, Math.min(1.5, row.volatilityPct / 0.55))
    const front = Math.min(0.5 * multiplier, policy.maxDistancePct)
    const urgent = Math.min(0.2 * multiplier, front)
    const structuralQuality = structuralLevelQuality(row.level)
    // Measure proximity to the first edge one can approach. Keep the far
    // edge for crossing, risk and hard distance limits. Otherwise a wider
    // zone penalizes the score even when price is already testing it.
    const weeklyShelf = row.weeklyContext && row.boundaryType === 'horizontal'
    const gapPct = weeklyShelf ? Math.max(0, d.difference - (row.level.high - row.level.low)) / event.price * 100 : d.distancePct
    const values: Record<keyof typeof radarWeights, number | null> = {
      level: structuralQuality.score, compression,
      proximity: clamp(100 * (1 - Math.max(0, gapPct) / (2 * front))),
      approach,
      contraction,
      flow, freeSpace: weeklyShelf && runway !== null ? 100 * runway / (runway + limits.runwayATR)
        : scoredSpace == null ? null : 100 * scoredSpace / (scoredSpace + Math.max(0.1, minimumSpace)),
    }
    const weight = Object.values(policy.weights).reduce((sum, value) => sum + value, 0)
    const factors = (Object.keys(values) as (keyof typeof values)[]).map((name) => {
      const value = values[name], normalized = 100 * policy.weights[name] / weight
      return { name, value, weight: normalized, contribution: value === null ? 0 : normalized * value / 100 }
    })
    const confirmation = orderEvidence(row, d.edge, d.atr, liveChange ?? closeApproach ?? null, limits.obstacleATR)
    const score = clamp(factors.reduce((sum, factor) => sum + factor.contribution, 0) + (confirmation?.adjustment ?? 0))
    const coverage = Math.round(factors.reduce((sum, factor) => sum + (factor.value === null ? 0 : factor.weight), 0))
    const structural = levelRejections(row, hunter, event.at / 1000, limits.freshContacts, limits.trendTouches, limits.widthATR)
    if ((row.weeklyRequired || policy.selection.enabled) && !row.weeklyContext?.complete) structural.push('weekly-history')
    const compressionRejected: RadarReason[] = []
    const selection = policy.selection.enabled ? selectionEvidence(row, policy.selection) : undefined
    const rejected: RadarReason[] = [...structural, ...marketRejections(row, now, hunter.minVolume, policy.selection),
      ...(selection?.rejected ?? [])]
    if (row.level.touches < Math.max(3, hunter.minTouches)) rejected.push('touches')
    const contacts = row.level.evidence
    const widthATR = contacts?.widthATR ?? (row.level.high - row.level.low) / d.atr
    if (structuralQuality.coverage === null || structuralQuality.coverage < limits.qualityCoverage) rejected.push('quality-coverage')
    if (structuralQuality.score < (policy.strict ? hunter.levelScore : Math.min(65, hunter.levelScore))) rejected.push('level-quality')
    const minShape = row.boundaryType === 'range' ? hunter.rangeScore : hunter.compression
    if (compression < (policy.strict ? minShape : Math.min(55, minShape))) compressionRejected.push('no-structure')
    if (!directional) compressionRejected.push(depths.length < 2 ? 'pullbacks-missing' : 'pullbacks')
    if (!volatilityContracts) compressionRejected.push(ratio === null ? 'volatility-missing' : 'expanding-volatility')
    if ((evidence?.pathEfficiency ?? 0) < limits.efficiency) compressionRejected.push('market-noise')
    if ((evidence?.recentAttacks ?? 0) < limits.recentAttacks) compressionRejected.push('few-attacks')
    if ((evidence?.rejectionATR ?? 0) > limits.rejectionATR) compressionRejected.push('strong-rejection')
    if ((depths.at(-1) ?? 0) > limits.lastPullbackATR) compressionRejected.push('deep-pullback')
    const currentApproach = liveChange === null ? (closeApproach ?? 0) > 0
      : liveChange >= -limits.retreatATR && (liveChange > limits.approachATR || (closeApproach ?? 0) > 0)
    if (!currentApproach || (evidence?.directionShare ?? 0) < limits.directionShare
      || row.boundaryType === 'trend' && (evidence?.priceApproachATR ?? 0) < limits.trendTravelATR) compressionRejected.push('not-approaching')
    if (!hasDirectionalSwings(shape, row.direction, d.atr, row.tickSize)) compressionRejected.push('direction-swings')
    const immediateChange = prior && prior.at < event.at && event.at - prior.at <= policy.ttlMs
      ? boundaryDistance(row, prior.price, prior.at).distanceATR - d.distanceATR : null
    if (Math.min(liveChange ?? 0, immediateChange ?? 0, row.weeklyContext?.finalApproachATR ?? 0) < -limits.retreatATR) compressionRejected.push('moving-away')
    const timing: RadarReason[] = []
    if (liveChange !== null && liveChange > limits.maxApproachATR) timing.push('impulse')
    rejected.push(...compressionRejected)
    if (runway === null) rejected.push('unknown-runway')
    else if (runway < limits.runwayATR || space != null && space < minimumSpace) rejected.push('limited-space')
    if (targetDistance != null && targetDistance <= buffer) rejected.push('blocked-entry')
    if (confirmation?.nextObstacle != null && sign * (confirmation.nextObstacle - d.edge) <= limits.obstacleATR * d.atr) rejected.push('early-obstacle')
    if (row.riskReasons?.includes('wide-spread')) rejected.push('wide-spread')
    const book = row.marketFacts?.book
    if (policy.minLiquidity && (!book?.complete || Math.min(book.bidNotional, book.askNotional) < policy.minLiquidity)) rejected.push('liquidity')
    const scoreThreshold = policy.strict ? hunter.readiness : Math.min(65, hunter.readiness)
    if (score < scoreThreshold - (state.stage && isWarning(state.stage) ? 3 : 0)) rejected.push('readiness')
    const held = (stage: RadarStage) => state.stage === stage ? 1.12 : 1
    const beforeCenter = beforeBoundaryCenter(row, event.price, event.at / 1000)
    const inWindow = beforeCenter
      && d.distancePct <= Math.min(policy.maxDistancePct, front * Math.max(held('PRE_BREAKOUT'), held('IMMINENT')))
    if (!allowEarly) timing.push('stream-gap')
    if (state.crossedAt !== undefined) timing.push('already-crossed')
    if (!beforeCenter) timing.push('wrong-side')
    const nearRejected = nearRejections(structural, compressionRejected, timing, d.distanceATR, limits.nearATR)
    rejected.push(...timing)
    if (beforeCenter && !inWindow) rejected.push('out-of-range')
    if (d.distanceATR > limits.nearATR) rejected.push('near-distance')
    let stage: RadarStage = d.distancePct <= multiplier * held('APPROACHING') ? 'APPROACHING' : 'WATCHING'
    if (!rejected.length) {
      const pending = state.qualified
      if (!pending || event.at - pending.at > Math.max(policy.ttlMs, 60000)) state.qualified = { at: event.at, count: 1 }
      else if (event.at - pending.at >= 300) state.qualified = { at: event.at, count: 2 }
      if (state.stage && isWarning(state.stage) || (state.qualified?.count ?? 0) >= 2) {
        stage = d.distancePct <= urgent * held('IMMINENT') ? 'IMMINENT' : 'PRE_BREAKOUT'
      } else rejected.push('stability-pending')
    } else {
      state.qualified = undefined
    }
    if (state.crossedAt !== undefined) stage = lateEntry(row, d, policy) ? 'LATE' : 'CROSSED'
    const transition = state.stage !== stage
    const first = state.first[stage] === undefined
    state.first[stage] ??= now
    state.stage = stage
    const observation: RadarObservation = { episodeId: id, stage, edge: d.edge, distancePct: d.distancePct,
      distanceATR: d.distanceATR, insideZone: d.insideZone, buffer, score, coverage, factors, rejected, inWindow,
      nearEligible: !nearRejected.length, nearRejected, compressionRejected, levelRejected: structural,
      legacyNear: state.crossedAt === undefined && d.difference >= 0 && d.distancePct <= 2 * multiplier * held('WATCHING')
        && row.level.touches >= 2 && row.levelScore >= hunter.minNearQuality && !isWarning(stage),
      firstAt: state.first[stage]!, warningAt: state.first.PRE_BREAKOUT === undefined ? state.first.IMMINENT
        : Math.min(state.first.PRE_BREAKOUT, state.first.IMMINENT ?? Infinity), validUntil: Math.min(row.freshUntil ?? Infinity,
        now + (isWarning(stage) ? policy.ttlMs : Math.max(policy.ttlMs, 1.5 * monitorCadence(d.distancePct)))),
      crossedAt: state.crossedAt, crossingFrom: state.crossingFrom,
      exchangeEventAt: event.exchangeEventAt ?? event.at, receivedAt: event.receivedAt ?? now, processedAt: now, source: event.source,
      orderFlow: confirmation, selection, structuralQuality: structuralQuality.score, structuralCoverage: structuralQuality.coverage,
      filterEvidence: { widthATR, independent: contacts?.validContacts ?? 0, fresh: contacts?.freshContacts ?? 0,
        directionShare: evidence?.directionShare ?? 0, pullbackReduction: depths.length >= 2 ? shrink : null,
        shrinkingMetrics, runwayATR: runway } }
    return { observation, transition, first, crossing, outside: d.difference < 0,
      visible: state.crossedAt === undefined && (observation.nearEligible || d.distancePct <= 2 * multiplier * held('WATCHING')) }
  }
}
