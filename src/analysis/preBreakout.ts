import { edgeAt, type HunterPolicy } from './hunter.ts'
import { clamp } from './math.ts'
import type { Bar } from '../levels.ts'
import type { Factor, ScanRow, Setup } from './types.ts'
import type { PriceEvent } from './hotStreams.ts'

export type EarlyStage = 'WATCHING' | 'APPROACHING' | 'PRE_BREAKOUT' | 'IMMINENT'
export type RadarStage = EarlyStage | 'CROSSED' | 'LATE'
export const earlyStages = ['WATCHING', 'APPROACHING', 'PRE_BREAKOUT', 'IMMINENT'] as const
export const isWarning = (status: string) => status === 'PRE_BREAKOUT' || status === 'IMMINENT'
export const radarWeights = { level: 25, compression: 25, proximity: 15, approach: 10, contraction: 10, flow: 10, freeSpace: 5 }
export const radarDefaults = {
  weights: radarWeights, strict: false, maxDistancePct: 0.5, minLiquidity: 0, ttlMs: 10000, tickBuffer: 1, lateATR: 1.5,
}
export type RadarPolicy = typeof radarDefaults
export function decodeRadar(value: unknown): RadarPolicy {
  const input = value && typeof value === 'object' ? value as Partial<RadarPolicy> : {}
  const number = (n: number | undefined, min: number, max: number, fallback: number) =>
    typeof n === 'number' && Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback
  const weights = { ...radarWeights }
  for (const key of Object.keys(weights) as (keyof typeof weights)[]) weights[key] = number(input.weights?.[key], 0, 100, weights[key])
  return { strict: input.strict === true, weights: Object.values(weights).some(Boolean) ? weights : radarWeights,
    maxDistancePct: number(input.maxDistancePct, 0.05, 2, radarDefaults.maxDistancePct),
    minLiquidity: number(input.minLiquidity, 0, 1e9, 0),
    ttlMs: number(input.ttlMs, 2000, 30000, radarDefaults.ttlMs),
    tickBuffer: number(input.tickBuffer, 0, 20, 1),
    lateATR: number(input.lateATR, 0.25, 10, radarDefaults.lateATR) }
}
export type RadarObservation = {
  episodeId: string; stage: RadarStage; edge: number; distancePct: number; distanceATR: number; insideZone: boolean
  buffer: number; score: number; coverage: number; factors: Factor[]; rejected: string[]
  firstAt: number; validUntil: number; crossedAt?: number; crossingFrom?: number
  exchangeEventAt: number; receivedAt: number; processedAt: number; source: PriceEvent['source']
}
type Episode = {
  stage?: RadarStage; first: Partial<Record<RadarStage, number>>
  crossedAt?: number; crossingFrom?: number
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
      || event.price <= 0 || !Number.isFinite(d.distanceATR)) return null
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
    const shapeScore = row.boundaryType === 'range' ? row.consolidationScore : row.compressionScore
    const shape = row.structure
    const approach = previous === undefined ? null : clamp(50 + (previous - d.distanceATR) * 125)
    const structureScore = shape ? clamp((1 - (shape.atrRatio + shape.bbRatio) / 4) * 100) : null
    const balancedShape = shape && approach !== null && approach >= 60 && structureScore !== null && structureScore >= 55
      ? (shapeScore + approach + structureScore) / 3 : shapeScore
    const compression = policy.strict ? shapeScore : Math.max(shapeScore, balancedShape)
    const turn = row.rvol == null ? null : clamp(row.rvol * 50)
    const cvd = row.marketFacts?.analytics?.cvdImbalance ?? row.takerImbalance
    const sign = row.direction === 'LONG' ? 1 : -1
    const flow = cvd == null ? turn : clamp(50 + sign * cvd * 50)
    const space = row.scenario?.freeSpacePct
    const minimumSpace = policy.strict ? hunter.freeSpace : Math.min(hunter.freeSpace, row.volatilityPct * 0.7)
    const multiplier = Math.max(0.6, Math.min(1.5, row.volatilityPct / 0.55))
    const front = Math.min(0.5 * multiplier, policy.maxDistancePct)
    const urgent = Math.min(0.2 * multiplier, front)
    const values: Record<keyof typeof radarWeights, number | null> = {
      level: row.levelScore, compression,
      proximity: clamp(100 * (1 - Math.max(0, d.distancePct) / (2 * front))),
      approach,
      contraction: structureScore,
      flow, freeSpace: space == null ? null : clamp(100 * space / Math.max(0.1, minimumSpace)),
    }
    const weight = Object.values(policy.weights).reduce((sum, value) => sum + value, 0)
    const factors = (Object.keys(values) as (keyof typeof values)[]).map((name) => {
      const value = values[name], normalized = 100 * policy.weights[name] / weight
      return { name, value, weight: normalized, contribution: value === null ? 0 : normalized * value / 100 }
    })
    const score = Math.round(factors.reduce((sum, factor) => sum + factor.contribution, 0))
    const coverage = Math.round(factors.reduce((sum, factor) => sum + (factor.value === null ? 0 : factor.weight), 0))
    const rejected: string[] = []
    if (row.quoteVolume < hunter.minVolume || !Number.isFinite(row.quoteVolume)) rejected.push('turnover')
    if (row.level.touches < hunter.minTouches) rejected.push('touches')
    if (row.levelScore < (policy.strict ? hunter.levelScore : Math.min(65, hunter.levelScore))) rejected.push('level-quality')
    const minShape = row.boundaryType === 'range' ? hunter.rangeScore : hunter.compression
    if (compression < (policy.strict ? minShape : Math.min(55, minShape))) rejected.push('no-structure')
    if (row.boundaryType === 'trend' && (row.level.projection?.geometry ?? 0) < hunter.minTrendGeometry) rejected.push('geometry')
    if (space != null && space < minimumSpace) rejected.push('limited-space')
    if (row.riskReasons?.includes('wide-spread')) rejected.push('wide-spread')
    const book = row.marketFacts?.book
    if (policy.minLiquidity && (!book?.complete || Math.min(book.bidNotional, book.askNotional) < policy.minLiquidity)) rejected.push('liquidity')
    if (score < (policy.strict ? hunter.readiness : Math.min(65, hunter.readiness))) rejected.push('readiness')
    const held = (stage: RadarStage) => state.stage === stage ? 1.12 : 1
    let stage: RadarStage = d.distancePct <= multiplier * held('APPROACHING') ? 'APPROACHING' : 'WATCHING'
    if (allowEarly && !rejected.length && d.difference > 0
      && d.distancePct <= Math.min(policy.maxDistancePct, front * Math.max(held('PRE_BREAKOUT'), held('IMMINENT')))) {
      stage = d.distancePct <= urgent * held('IMMINENT') ? 'IMMINENT' : 'PRE_BREAKOUT'
    }
    if (state.crossedAt !== undefined) stage = lateEntry(row, d, policy) ? 'LATE' : 'CROSSED'
    const transition = state.stage !== stage
    const first = state.first[stage] === undefined
    state.first[stage] ??= now
    state.stage = stage
    const observation: RadarObservation = { episodeId: id, stage, edge: d.edge, distancePct: d.distancePct,
      distanceATR: d.distanceATR, insideZone: d.insideZone, buffer, score, coverage, factors, rejected,
      firstAt: state.first[stage]!, validUntil: Math.min(row.freshUntil ?? Infinity,
        now + (isWarning(stage) ? policy.ttlMs : Math.max(policy.ttlMs, 1.5 * monitorCadence(d.distancePct)))),
      crossedAt: state.crossedAt, crossingFrom: state.crossingFrom,
      exchangeEventAt: event.exchangeEventAt ?? event.at, receivedAt: event.receivedAt ?? now, processedAt: now, source: event.source }
    return { observation, transition, first, crossing, outside: d.difference < 0, visible: state.crossedAt === undefined && d.distancePct <= 2 * multiplier * held('WATCHING') }
  }
}
