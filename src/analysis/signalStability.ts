import type { Bar } from '../levels.ts'
import { confirmedCandleMark, priceDrivesTrendCross, type MarketMark } from './breakoutEvidence.ts'
import { frameSeconds, type AnalysisConfig } from './config.ts'
import { edgeAt, recentEventMs } from './hunter.ts'
import { mean } from './math.ts'
import type { ScanRow, Status, Zone } from './types.ts'
import { detectorConfig, detectTouches, touchATRSeries, type TouchConfig } from './touches.ts'
import { withLevelQuality } from './levelQuality.ts'

export type Invalidation = 'structure-broken' | 'structure-lost' | 'projection-expired' | 'returned-through-zone' | 'episode-expired'
type HistoryEntry = { at: number; status: Status; score: number | null; mark?: MarketMark; reason?: Invalidation; confirmed: boolean }
export type SignalLock = {
  id: string; observedAt: number; initial: ScanRow; initialReasons: string[]; current: HistoryEntry; history: HistoryEntry[]
  boundary: Zone; cursor: number; close: number; misses: number; departed: boolean; closes: number; expires: number
  rules: { breakATR: number; confirmCloses: number; confirmRVOL: number; falseBars: number; tickBuffer: number }
  touchRules?: TouchConfig & { geometry: number; period: number }
}
const signOf = (row: ScanRow) => row.direction === 'LONG' ? 1 : -1
const terminal = (status: Status) => status === 'INVALIDATED' || status === 'FALSE_BREAKOUT'
export const endedSignal = (record: SignalLock) => terminal(record.current.status)
const scoreOf = (row: ScanRow) => {
  const score = row.level.breakMark || row.level.breakTime !== null ? row.confirmationScore : row.setupScore
  return score == null ? null : Math.round(score * 10) / 10
}
const bucket = (row: ScanRow) => `${row.symbol}:${row.frame}`

export function sameFormation(a: ScanRow, b: ScanRow, time: number) {
  if (a.symbol !== b.symbol) return false
  const width = (a.level.high - a.level.low + b.level.high - b.level.low) / 2
  const center = (row: ScanRow, at: number) => edgeAt(row.level, row.direction, at) - signOf(row) * (row.level.high - row.level.low) / 2
  const sharedAnchor = Math.max(a.level.anchorTime, b.level.anchorTime)
  return Math.abs(center(a, time) - center(b, time)) <= width
    && Math.abs(center(a, sharedAnchor) - center(b, sharedAnchor)) <= width
}

export class SignalStability {
  private buckets = new Map<string, SignalLock[]>()
  private frames = new Map<string, Set<string>>()
  private dirty = new Map<string, SignalLock>()

  constructor(records: SignalLock[] = []) {
    for (const record of records) this.add(structuredClone(record))
  }

  private add(record: SignalLock) {
    const key = bucket(record.initial)
    const rows = this.buckets.get(key) ?? []
    rows.push(record)
    this.buckets.set(key, rows)
    const frames = this.frames.get(record.initial.symbol) ?? new Set<string>()
    frames.add(record.initial.frame)
    this.frames.set(record.initial.symbol, frames)
  }

  entries(key: string, now: number) {
    const entries = this.buckets.get(key) ?? []
    const retained = entries.filter((record) => now <= Math.max(record.expires * 1000, record.current.at) + recentEventMs || !terminal(record.current.status))
    if (retained.length !== entries.length) this.buckets.set(key, retained)
    return retained
  }

  match(row: ScanRow, at: number) {
    const entries = this.entries(bucket(row), at * 1000)
    if (row.signalId) return entries.find((record) => record.id === row.signalId)
    return entries.find((record) => {
      const initial = record.initial
      if (initial.direction !== row.direction) return false
      const ended = terminal(record.current.status)
      const related = row.level.anchorTime <= (record.boundary.breakTime ?? initial.updatedAt)
      return (!ended || related) && sameFormation(initial, row, at)
    })
  }

  version(row: ScanRow, at: number) {
    if (!this.entries(bucket(row), at * 1000).some((record) => record.initial.id === row.id) || this.match(row, at)) return row
    const { low, high, createdAt, anchorTime, projection } = row.level
    return { ...row, id: `${row.id}:version:${createdAt}:${anchorTime}:${low}:${high}:${projection?.perSecond ?? 0}` }
  }

  lockedRow(record: SignalLock, row: ScanRow) : ScanRow {
    return { ...row, id: record.initial.id, signalId: record.id, direction: record.initial.direction,
      status: record.current.status, firstDetectedAt: record.history[0].at / 1000,
      signalTime: record.boundary.breakTime ?? record.history[0].at / 1000,
      invalidateReason: record.current.reason,
      level: { ...record.boundary, distanceATR: row.level.distanceATR, distancePct: row.level.distancePct } }
  }

  accept(row: ScanRow, now: number, config: AnalysisConfig, closedAt: number, closedPrice: number, tickBuffer = 1) {
    const existing = this.match(row, now / 1000)
    if (existing) return existing
    const overlapsOpposite = this.entries(bucket(row), now).some((record) => record.boundary.breakTime === null && !terminal(record.current.status)
      && record.initial.direction !== row.direction && sameFormation(record.initial, row, now / 1000))
    if (overlapsOpposite) return undefined
    const step = frameSeconds(row.frame)
    for (const frame of this.frames.get(row.symbol) ?? []) {
      if (frame === row.frame) continue
      const other = frameSeconds(frame), larger = Math.max(step, other)
      if (larger / Math.min(step, other) > 6) continue
      const linked = this.entries(`${row.symbol}:${frame}`, now).some((record) => {
        const first = record.initial
        const eventTime = row.level.breakMark?.at ?? now
        const otherTime = record.boundary.breakMark?.at ?? record.history[0].at
        return !endedSignal(record) && first.direction === row.direction && Math.abs(eventTime - otherTime) <= larger * 1000
          && Math.abs(first.level.anchorTime - row.level.anchorTime) <= larger && sameFormation(first, row, now / 1000)
      })
      if (linked) return undefined
    }
    const boundary = structuredClone(row.level)
    const breakMark = boundary.breakMark
    if (breakMark && boundary.breakTime === null) boundary.breakTime = breakMark.at / 1000
    const id = `signal:${row.symbol}:${row.frame}:${row.direction}:${row.level.id}:${row.level.createdAt}:${crypto.randomUUID()}`
    const initial = structuredClone({ ...row, signalId: id, firstDetectedAt: now / 1000 })
    const current = { at: now, status: row.status, score: scoreOf(row) ?? row.setupScore ?? null, mark: breakMark, confirmed: row.confirmed }
    const record: SignalLock = { id, initial, observedAt: now, boundary, current, history: [current], cursor: closedAt, close: closedPrice,
      initialReasons: [...(row.structure?.reasons ?? []), ...(row.radar?.rejected.length === 0 ? ['Пройдено всі обов’язкові фільтри'] : []),
        ...(breakMark ? [breakMark.source === 'candle' ? 'Перетин за закритою свічкою' : 'Перетин за ринковою подією'] : [])],
      misses: 0, departed: false, closes: boundary.confirmation?.closes ?? 0,
      expires: Math.max(closedAt, boundary.breakTime ?? 0) + frameSeconds(row.frame) * config.model.lifecycle.activeBars,
      rules: { breakATR: config.breakATR, confirmCloses: config.confirmCloses, confirmRVOL: config.confirmRVOL,
        falseBars: config.model.lifecycle.falseBars, tickBuffer },
      touchRules: { ...detectorConfig(config), geometry: config.touchGeometry, period: config.touchATRPeriod } }
    this.add(record)
    this.dirty.set(id, record)
    return record
  }

  private update(record: SignalLock, next: HistoryEntry) {
    if (terminal(record.current.status)) return
    const previous = record.current
    if (previous.status !== next.status || previous.score !== next.score || previous.confirmed !== next.confirmed || next.mark || next.reason) {
      record.current = next
      record.history.push(next)
      record.observedAt = Math.max(record.observedAt, next.at)
      this.dirty.set(record.id, record)
    }
  }

  quote(record: SignalLock, row: ScanRow, at: number, now: number, updateApproach: boolean) {
    if (terminal(record.current.status) || at <= record.cursor * 1000) return
    const mark = row.level.breakMark
    if (!record.boundary.breakMark && mark && !row.level.geometricCross) {
      record.boundary.breakMark = structuredClone(mark)
      record.boundary.breakTime = mark.at / 1000
      if (record.boundary.touchHistory) record.boundary.touchHistory.pending = undefined
      this.update(record, { at: now, status: row.status, score: scoreOf(row), mark, confirmed: false })
    } else if (!record.boundary.breakMark && updateApproach) {
      this.update(record, { at: now, status: row.status, score: scoreOf(row), confirmed: false })
    }
  }

  recordScore(record: SignalLock, row: ScanRow, at: number) {
    if (!terminal(record.current.status)) this.update(record, { ...record.current, mark: undefined, at, score: scoreOf(row) })
  }

  invalidate(record: SignalLock, reason: Invalidation, at: number) {
    if (record.boundary.touchHistory) record.boundary.touchHistory.pending = undefined
    this.update(record, { at, status: 'INVALIDATED', reason, score: record.current.score, confirmed: record.current.confirmed })
  }

  refreshTouches(record: SignalLock, bars: Bar[], atr: number[], cfg: AnalysisConfig, weekly?: Zone) {
    const zone = record.boundary, latest = bars.at(-1), rules = record.touchRules
    if (!latest || !rules || zone.breakTime !== null || terminal(record.current.status) || !zone.touchHistory) return
    const step = frameSeconds(record.initial.frame), decision = latest.time + step
    if (decision <= record.cursor) return
    if (record.initial.weeklyContext && !zone.projection && weekly?.id === zone.id && weekly.touchHistory
      && weekly.low === zone.low && weekly.high === zone.high && weekly.price === zone.price && !weekly.swept) {
      // A weekly anchor may predate every candle in the short WS cache.
      // Only extend the immutable prefix from the identical parent model.
      const prior = zone.touchHistory.valid, fresh = weekly.touchHistory
      if (!prior.every((touch, i) => fresh.valid[i]?.at === touch.at && fresh.valid[i]?.price === touch.price)) return
      const additional = fresh.valid.slice(prior.length)
      if (additional.some((touch) => touch.confirmedAt <= record.cursor || touch.confirmedAt > decision
        || touch.confirmedAt >= (weekly.breakTime ?? Infinity))) return
      const valid = [...prior, ...additional]
      record.boundary = { ...zone, touchHistory: { ...fresh, valid }, touches: valid.length, reactions: valid.length,
        touchTimes: valid.map((touch) => touch.at), lastTouch: valid.at(-1)?.at ?? zone.lastTouch,
        evidence: weekly.evidence, qualityFactors: weekly.qualityFactors, qualityCoverage: weekly.qualityCoverage, score: weekly.score }
      this.dirty.set(record.id, record)
      return
    }
    if (zone.frame !== record.initial.frame || bars[0].time > zone.anchorTime) return
    const sign = signOf(record.initial), width = (zone.high - zone.low) / 2
    const center = (time: number) => edgeAt(zone, record.initial.direction, time) - sign * width
    const start = bars.findIndex((bar) => bar.time >= zone.anchorTime)
    let stopAt = zone.projection ? zone.projection.until + step : Infinity
    for (let i = Math.max(1, start); i < bars.length; i++) {
      if (bars[i].time < record.cursor) continue
      const edge = center(bars[i].time + step) + sign * width
      if (sign * (bars[i].close - edge) > 0) { stopAt = Math.min(stopAt, bars[i].time + step); break }
    }
    const contactAtr = rules.period && rules.period !== cfg.touchATRPeriod ? touchATRSeries(bars, rules.period) : atr
    const observed = detectTouches(bars, contactAtr, start, { kind: zone.originalKind, width, center, knownAt: zone.createdAt },
      rules, record.initial.tickSize ?? 0, step, stopAt <= decision ? stopAt : Infinity)
    const prior = zone.touchHistory.valid, last = prior.at(-1)?.at ?? -Infinity
    const valid = [...prior, ...observed.valid.filter((touch) => touch.at > last && touch.confirmedAt > record.cursor)]
    const attacks = [...new Set([...zone.touchHistory.attacks, ...observed.attacks.filter((at) => at >= record.cursor)])]
    const deviation = mean(valid.map((touch) => touch.deviation)), quality = cfg.model.levelQuality
    record.boundary = withLevelQuality({ ...zone, touchHistory: { valid, attacks, pending: observed.pending },
      touchTimes: valid.map((touch) => touch.at), touches: valid.length, reactions: valid.length, lastTouch: valid.at(-1)?.at ?? zone.lastTouch,
      evidence: { validContacts: valid.length, freshContacts: valid.filter((touch) => decision - touch.at <= cfg.compressionWindow * step).length,
        widthATR: 2 * width / (atr.at(-1) || 1), geometryValid: valid.length > 0 && deviation <= rules.geometry } }, cfg, {
      touches: 100 * (1 - Math.exp(-valid.length / quality.touchScale)),
      reaction: valid.length ? 100 * (1 - Math.exp(-mean(valid.map((touch) => touch.reactionATR)) / quality.reactionScaleATR)) : null,
      geometry: valid.length ? 100 * (1 - deviation) : null,
    })
    this.dirty.set(record.id, record)
  }

  priceInvalidation(record: SignalLock, price: number, at: number) {
    if (terminal(record.current.status) || record.boundary.breakTime !== null || at <= record.cursor * 1000) return false
    const anchor = record.initial.structure?.anchors?.at(-1)?.price
    const buffer = Math.max(record.initial.tickSize ?? 0, record.initial.price * record.initial.volatilityPct / 400)
    if (at / 1000 > (record.boundary.projection?.until ?? Infinity)) this.invalidate(record, 'projection-expired', at)
    else if (at / 1000 > record.expires) this.invalidate(record, 'episode-expired', at)
    else if (anchor !== undefined && signOf(record.initial) * (price - anchor) < -buffer) this.invalidate(record, 'structure-broken', at)
    else return false
    return true
  }

  closed(record: SignalLock, bars: Bar[], atr: number[], modelAvailable: boolean) {
    const row = record.initial, zone = record.boundary, step = frameSeconds(row.frame), sign = signOf(row), rules = record.rules
    const previousCursor = record.cursor
    let index = Math.max(0, bars.length - Math.ceil((bars.at(-1)!.time + step - record.cursor) / step))
    for (; index < bars.length && !terminal(record.current.status); index++) {
      const bar = bars[index], time = bar.time + step, at = time * 1000
      if (time <= record.cursor) continue
      // Do not infer a crossing from two closes separated by a hole in history.
      if (bar.time !== record.cursor) {
        if (time > record.expires) this.invalidate(record, 'episode-expired', at)
        return
      }
      if (this.priceInvalidation(record, bar.close, at)) break
      if (time > record.expires) { this.invalidate(record, 'episode-expired', at); break }
      const edge = edgeAt(zone, row.direction, time), oldEdge = edgeAt(zone, row.direction, bar.time)
      const distance = sign * (bar.close - edge), buffer = Math.max((atr[index] || 0) * rules.breakATR, (row.tickSize ?? 0) * rules.tickBuffer)
      const previous = record.close
      record.cursor = time
      record.close = bar.close
      record.observedAt = Math.max(record.observedAt, at)
      this.dirty.set(record.id, record)
      if (zone.breakTime === null && sign * (previous - oldEdge) <= 0 && distance > 0
        && priceDrivesTrendCross(zone, row.direction, previous, bar.close, bar.time, time, buffer)) {
        zone.breakTime = time
        zone.breakMark = confirmedCandleMark(bar.time, time, bar.close)
        if (zone.touchHistory) zone.touchHistory.pending = undefined
        this.update(record, { at, status: 'BREAKOUT', score: null, mark: zone.breakMark, confirmed: true })
      }
      if (zone.breakTime === null) continue
      if (time < zone.breakTime) continue
      if (distance < 0 && !record.current.confirmed || distance < -(zone.high - zone.low)) {
        const status = time - zone.breakTime <= rules.falseBars * step ? 'FALSE_BREAKOUT' : 'INVALIDATED'
        this.update(record, { at, status, score: record.current.score, confirmed: true, reason: 'returned-through-zone' })
        break
      }
      const baseline = index >= 20 ? mean(bars.slice(index - 20, index).map((item) => item.volume)) : 0
      const rvol = baseline > 0 ? bar.volume / baseline : null
      const buffered = distance > buffer
      const separated = row.direction === 'LONG' ? bar.low > edge : bar.high < edge
      record.closes = buffered ? record.closes + 1 : 0
      const previousConfirmation = zone.confirmation
      zone.confirmation = { closes: record.closes, rvol, samples: (previousConfirmation?.samples ?? 0) + 1,
        preserved: (previousConfirmation?.preserved ?? 0) + Number(distance > 0),
        penetrationATR: previousConfirmation?.penetrationATR ?? (atr[index] > 0 ? distance / atr[index] : 0) }
      if (zone.confirmedAt === null && record.closes >= rules.confirmCloses && rvol !== null && rvol >= rules.confirmRVOL) {
        zone.confirmedAt = time
        this.update(record, { at, status: 'CONFIRMED', score: record.current.score, confirmed: true })
      } else if (zone.confirmedAt !== null && record.departed && !separated && distance >= 0) {
        const mark = confirmedCandleMark(bar.time, time, bar.close)
        zone.retestAt ??= time
        zone.retestMark ??= mark
        this.update(record, { at, status: 'RETEST', score: record.current.score, mark, confirmed: true })
      } else if (zone.confirmedAt !== null && record.current.status === 'RETEST' && buffered) {
        this.update(record, { at, status: 'CONFIRMED', score: record.current.score, confirmed: true })
      } else if (!record.current.confirmed && buffered) {
        this.update(record, { at, status: 'BREAKOUT', score: record.current.score, confirmed: true })
      }
      record.departed = separated
    }
    const newest = bars.at(-1)!.time + step
    if (zone.breakTime === null && record.cursor === newest && record.cursor > previousCursor && !terminal(record.current.status)) {
      record.misses = modelAvailable ? 0 : record.misses + 1
      if (record.misses >= 2) this.invalidate(record, 'structure-lost', newest * 1000)
    }
  }

  drain() {
    const batch = [...this.dirty.values()]
    this.dirty.clear()
    return batch
  }
}
