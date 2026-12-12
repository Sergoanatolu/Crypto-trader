import type { Bar } from '../levels.ts'
import { edgeAt } from './hunter.ts'
import type { Compression, Consolidation, Direction, Pattern, Pivot, Trend, Zone } from './types.ts'
import { analysisConfig as defaults, frameSeconds, type AnalysisConfig } from './config.ts'
import { bandWidth, clamp, mean, median } from './math.ts'

export function trendLines(bars: Bar[], atr: number[], pivots: Pivot[], cfg: AnalysisConfig = defaults, freshAfter?: number): Trend[] {
  const tq = cfg.model.trendQuality
  const result: Trend[] = [], end = bars.length - 1, a = atr.at(-1) ?? 0
  if (!a || end < cfg.minHistory) return result
  for (const kind of ['high', 'low'] as const) {
    const points = pivots.filter((p) => p.kind === kind && p.index >= end - tq.lookback).slice(-tq.maxPivots)
    const candidates: Trend[] = []
    for (let start = 0; start + 1 < points.length; start++) {
      const sample = points.slice(start), slopes: number[] = []
      for (let i = 0; i < sample.length; i++) for (let j = i + 1; j < sample.length; j++) {
        if (sample[j].index - sample[i].index >= cfg.independentBars) slopes.push((sample[j].price - sample[i].price) / (sample[j].index - sample[i].index))
      }
      if (!slopes.length) continue
      const slope = median(slopes), intercept = median(sample.map((p) => p.price - slope * p.index))
      const at = (i: number) => intercept + slope * i
      const touches: Pivot[] = []
      for (const point of sample) {
        if (Math.abs(point.price - at(point.index)) > a * cfg.trendToleranceATR) continue
        const previous = touches.at(-1)
        if (previous) {
          if (point.index - previous.index < cfg.independentBars) continue
          const departed = bars.slice(previous.index + 1, point.index).some((bar, offset) => {
            const index = previous.index + 1 + offset
            const distance = kind === 'high' ? at(index) - bar.high : bar.low - at(index)
            return distance >= (cfg.zoneATR + cfg.touchDepartureATR) * atr[index]
          })
          if (!departed) continue
        }
        touches.push(point)
      }
      if (touches.length < 2 || touches.at(-1)!.index - touches[0].index < tq.minSpan || end - touches.at(-1)!.index > tq.maxAge) continue
      const from = touches[0].index
      const reactions = touches.flatMap((point) => {
        const after = bars.slice(point.index + 1, point.confirmedAt + 1)
        if (!after.length || point.atr <= 0) return []
        const move = kind === 'high' ? point.price - Math.min(...after.map((bar) => bar.low))
          : Math.max(...after.map((bar) => bar.high)) - point.price
        return [Math.max(0, move / point.atr)]
      })
      const volumes = touches.flatMap((point) => {
        const baseline = point.index >= 20 ? mean(bars.slice(point.index - 20, point.index).map((bar) => bar.volume)) : 0
        return baseline > 0 ? [bars[point.index].volume / baseline] : []
      })
      const violations = bars.slice(from).filter((bar, offset) => (kind === 'high' ? Math.max(bar.open, bar.close) - at(from + offset) : at(from + offset) - Math.min(bar.open, bar.close)) > a * cfg.trendToleranceATR).length
      if (violations / (end - from + 1) > cfg.maxTrendViolations || at(end) <= 0) continue
      const step = bars[1].time - bars[0].time
      candidates.push({ id: `${kind}:${touches[0].time}:${sample.at(-1)!.time}`, kind, from: bars[from].time, to: bars[end].time,
        availableAt: bars[Math.max(...sample.map((p) => p.confirmedAt))].time + step,
        lastTouchConfirmedAt: bars[touches.at(-1)!.confirmedAt].time + step,
        startPrice: at(from), endPrice: at(end), slope, normalizedSlope: slope / a, touches: touches.length, touchTimes: touches.map((p) => p.time), violations, geometry: Math.max(0, 1 - violations / (end - from + 1) - mean(touches.map((p) => Math.abs(p.price - at(p.index)) / (a * cfg.trendToleranceATR)))) * 100, ageBars: end - touches.at(-1)!.index, score: Math.round(clamp((1 - Math.exp(-touches.length / tq.touchScale)) * tq.touches + Math.min(1, (end - from) / tq.durationBars) * tq.duration + (1 - violations / (end - from + 1)) * tq.geometry + Math.max(0, 1 - (end - touches.at(-1)!.index) / tq.maxAge) * tq.recency)),
        reaction: reactions.length ? 100 * (1 - Math.exp(-mean(reactions) / cfg.model.levelQuality.reactionScaleATR)) : undefined,
        volumeQuality: volumes.length ? 100 * (1 - Math.exp(-mean(volumes) / cfg.model.levelQuality.volumeScale)) : undefined })
    }
    candidates.sort((x, y) => y.score - x.score)
    const best = freshAfter === undefined ? candidates[0] : candidates.find((item) => item.lastTouchConfirmedAt! >= freshAfter) ?? candidates[0]
    if (best) result.push(best)
  }
  return result
}

export function detectPatterns(bars: Bar[], trends: Trend[], atr: number, cfg: AnalysisConfig = defaults): Pattern[] {
  const pc = cfg.model.patterns
  const upper = trends.find((t) => t.kind === 'high'), lower = trends.find((t) => t.kind === 'low')
  if (!upper || !lower || atr <= 0) return []
  const start = Math.max(upper.from, lower.from), end = bars.at(-1)!.time
  const seconds = bars[1].time - bars[0].time
  const upStart = upper.endPrice - upper.slope * (end - start) / seconds
  const lowStart = lower.endPrice - lower.slope * (end - start) / seconds
  const initial = upStart - lowStart, final = upper.endPrice - lower.endPrice
  if (initial <= 0 || final <= atr * pc.minWidthATR || final > initial * pc.maxExpansion) return []
  const u = upper.normalizedSlope, l = lower.normalizedSlope, flat = pc.flatSlope
  let type = '', direction: Pattern['direction'] = null
  if (Math.abs(u) < flat && l > flat && final < initial * pc.contraction) { type = 'Висхідний трикутник'; direction = 'LONG' }
  else if (u < -flat && Math.abs(l) < flat && final < initial * pc.contraction) { type = 'Низхідний трикутник'; direction = 'SHORT' }
  else if (u < -flat && l > flat && final < initial * pc.contraction) type = 'Симетричний трикутник'
  else if (u > flat && l > u && final < initial * pc.contraction) { type = 'Висхідний клин'; direction = 'SHORT' }
  else if (u < l && l < -flat && final < initial * pc.contraction) { type = 'Низхідний клин'; direction = 'LONG' }
  else if (Math.abs(u - l) < pc.parallelSlopeDelta && u > flat && l > flat) type = 'Висхідний канал'
  else if (Math.abs(u - l) < pc.parallelSlopeDelta && u < -flat && l < -flat) type = 'Низхідний канал'
  if (!type) return []
  const priorIndex = bars.findIndex((b) => b.time >= start), impulse = bars.slice(Math.max(0, priorIndex - pc.impulseBars), priorIndex)
  if (impulse.length >= 10) {
    const movement = (impulse.at(-1)!.close - impulse[0].open) / atr
    if (movement > pc.impulseATR && u < -flat && l < -flat) { type = 'Бичачий прапор'; direction = 'LONG' }
    if (movement < -pc.impulseATR && u > flat && l > flat) { type = 'Ведмежий прапор'; direction = 'SHORT' }
  }
  return [{ type, direction, start, end, upper: [upStart, upper.endPrice], lower: [lowStart, lower.endPrice], score: Math.round((upper.score + lower.score) / 2) }]
}

export function compressionContext(bars: Bar[], atr: number[], pivots: Pivot[], cfg: AnalysisConfig) {
  const recent = bars.slice(-cfg.compressionWindow), a = atr.at(-1) ?? 0
  if (recent.length < cfg.compressionWindow || !a) return null
  const oldATR = mean(atr.slice(-40, -20)), atrRatio = oldATR > 0 ? mean(atr.slice(-10)) / oldATR : 1
  const oldBW = bandWidth(bars.slice(0, -20)), bbRatio = oldBW > 0 ? bandWidth(bars) / oldBW : 1
  const ranges = recent.map((b) => b.high - b.low)
  const rangeRatio = mean(ranges.slice(-10)) / (mean(ranges.slice(0, 20)) || 1)
  const volumeRatio = mean(recent.slice(-10).map((b) => b.volume)) / (mean(recent.slice(0, 20).map((b) => b.volume)) || 1)
  const recentPivots = pivots.filter((p) => p.index >= bars.length - cfg.compressionWindow)
  return { recent, a, atrRatio, bbRatio, rangeRatio, volumeRatio,
    low: Math.min(...recent.map((b) => b.low)), high: Math.max(...recent.map((b) => b.high)),
    opposite: { high: recentPivots.filter((p) => p.kind === 'low').slice(-4), low: recentPivots.filter((p) => p.kind === 'high').slice(-4) } }
}

export function completedPullbacks(level: Zone, recent: readonly Bar[], atr: number) {
  if (!(atr > 0) || !recent.length) return []
  const direction = level.originalKind === 'high' ? 'LONG' : 'SHORT'
  const sign = direction === 'LONG' ? 1 : -1
  const contacts = [...new Set(level.touchTimes ?? [])].filter((at) => at >= recent[0].time && at <= recent.at(-1)!.time)
    .sort((a, b) => a - b)
  const reactions: number[] = []
  let i = 0, depth = 0
  for (const bar of recent) {
    while (i + 1 < contacts.length && bar.time >= contacts[i + 1]) {
      if (depth > 0) reactions.push(depth / atr)
      i++; depth = 0
    }
    if (i + 1 >= contacts.length) break
    if (bar.time <= contacts[i]) continue
    const extreme = direction === 'LONG' ? bar.low : bar.high
    depth = Math.max(depth, sign * (edgeAt(level, direction, bar.time) - extreme))
  }
  return reactions
}

export function hasDirectionalSwings(shape: Compression | null | undefined, direction: Direction, atr: number, tick = 0) {
  const pivots = shape?.anchors?.slice(-3) ?? []
  const buffer = Math.max(tick, atr * 0.03)
  const sign = direction === 'LONG' ? 1 : -1
  if (shape?.direction !== direction) return false
  if (pivots.length === 3 && pivots.slice(1).every((pivot, index) => sign * (pivot.price - pivots[index].price) > buffer)) return true
  const shelf = shape.evidence?.shelf
  // A fresh cluster of independent tests can begin after unrelated swing extrema.
  // Require progression within that cluster and leave all other pressure gates in place.
  return Boolean(shelf && shelf.attacks >= 3 && shelf.swings.length === 2
    && sign * (shelf.swings[1].price - shelf.swings[0].price) > buffer)
}

export function shelfPressure(level: Zone, recent: readonly Bar[], pivots: readonly Pivot[], atr: number, step: number) {
  if (level.projection || !recent.length || !(atr > 0)) return undefined
  const contacts = [...new Set(level.touchTimes ?? [])].filter((time) => time >= recent[0].time && time <= recent.at(-1)!.time)
    .sort((a, b) => a - b)
  const independent: number[] = []
  for (const time of contacts) if (time - (independent.at(-1) ?? -Infinity) >= step * 2) independent.push(time)
  const attacks = independent.slice(-4)
  if (attacks.length < 3) return undefined
  // Ignore swing extrema preceding the current series of attacks. Keep pivot confirmation causal.
  const swings = pivots.filter((pivot) => pivot.time > attacks[0]).slice(-3)
  const firstGap = attacks[1] - attacks[0], lastGap = attacks.at(-1)! - attacks.at(-2)!
  return { attacks: attacks.length, cadenceRatio: lastGap / firstGap, swings: swings.map(({ time, price }) => ({ time, price })) }
}

export function detectCompression(bars: Bar[], atr: number[], pivots: Pivot[], level: Zone, cfg: AnalysisConfig = defaults,
  context = compressionContext(bars, atr, pivots, cfg)): Compression | null {
  if (!context || level.breakTime !== null) return null
  const cc = cfg.model.compression
  const { recent, a, atrRatio, bbRatio, rangeRatio, volumeRatio, low, high } = context
  const end = bars.length - 1, sign = level.kind === 'high' ? 1 : -1
  const opposite = context.opposite[level.kind]
  const steps = opposite.slice(1).map((p, i) => sign * (p.price - opposite[i].price))
  const rising = steps.length >= 2 && steps.every((v) => v > a * cc.minStepATR)
  const approachATR = (Math.abs(recent[0].close - level.price) - Math.abs(recent.at(-1)!.close - level.price)) / a
  const depths = opposite.map((point) => Math.abs(level.price - point.price) / (atr[point.index] || a))
  const contractingPullbacks = depths.length >= 3 && depths.slice(1).every((depth, index) => depth < depths[index])
    && depths.at(-1)! < depths[0] * cc.pullbackRatio
  const gaps = (level.touchTimes ?? []).filter((time) => time >= recent[0].time).map((time, i, times) => i ? time - times[i - 1] : 0).slice(1)
  const reasons: string[] = []
  const factors: NonNullable<Compression['factors']> = []
  let score = 0
  const add = (name: string, weight: number, passed: boolean) => {
    const contribution = passed ? weight : 0
    score += contribution
    factors.push({ name, weight, value: passed ? 100 : 0, contribution })
  }
  add('directional', cc.directional, rising)
  if (rising) { reasons.push(sign > 0 ? 'Підвищені мінімуми' : 'Знижені максимуми') }
  add('touches', cc.touches, level.touches >= 3)
  if (level.touches >= 3) { reasons.push('Повторні незалежні дотики') }
  add('pullbacks', cc.pullbacks, contractingPullbacks)
  if (contractingPullbacks) { reasons.push('Відкати скорочуються') }
  add('atr', cc.atr, atrRatio < cc.atrRatio)
  if (atrRatio < cc.atrRatio) { reasons.push('ATR стискається') }
  add('bands', cc.bands, bbRatio < cc.bandRatio)
  if (bbRatio < cc.bandRatio) { reasons.push('Ширина Bollinger скорочується') }
  add('range', cc.range, rangeRatio < cc.rangeRatio)
  if (rangeRatio < cc.rangeRatio) { reasons.push('Амплітуда свічок зменшується') }
  add('approach', cc.approach, approachATR > cc.minApproachATR && level.distanceATR < cfg.nearATR)
  if (approachATR > cc.minApproachATR && level.distanceATR < cfg.nearATR) { reasons.push('Наближення до рівня') }
  add('volume', cc.volume, volumeRatio < cc.volumeRatio)
  if (volumeRatio < cc.volumeRatio) { reasons.push('Обсяг під час стиснення знижується') }
  // A quiet market alone is not directional compression.
  if (!rising || !contractingPullbacks || level.touches < 2 || level.distanceATR > cfg.nearATR * 2) score = Math.min(score, cc.nondirectionalCap)
  if (gaps.length >= 2 && gaps.at(-1)! < gaps[0]) reasons.push('Shorter contact intervals')
  const direction = sign > 0 ? 'LONG' : 'SHORT'
  // Use the same scale for all pullbacks so shrinking ATR is not counted as
  // evidence about the size of each reaction.
  const pullbacks = completedPullbacks(level, recent, a)
  const lastContact = level.touchTimes?.at(-1)
  if (lastContact !== undefined && lastContact >= recent[0].time) {
    const settled = opposite.filter((pivot) => pivot.time > lastContact && pivot.confirmedAt <= end)
      .reduce((depth, pivot) => Math.max(depth, sign * (edgeAt(level, direction, pivot.time) - pivot.price)), 0)
    if (settled >= a * cfg.touchDepartureATR) pullbacks.push(settled / a)
  }
  const closes = recent.slice(-6)
  const signedCloses = closes.map((bar) => sign * (bar.close - edgeAt(level, direction, bar.time)) / a)
  const actualCloses = closes.map((bar) => sign * bar.close / a)
  const drift = median(signedCloses.slice(-3)) - median(signedCloses.slice(0, 3))
  const advance = (series: number[]) => series.slice(1).filter((close, i) => close > series[i]).length / (series.length - 1)
  const directionShare = Math.min(advance(signedCloses), advance(actualCloses))
  const priceApproachATR = median(actualCloses.slice(-3)) - median(actualCloses.slice(0, 3))
  const shelf = shelfPressure(level, recent, opposite, a, bars[end].time - bars[end - 1].time)
  return { score, factors, anchors: shelf?.swings.length === 3 ? shelf.swings : opposite.map(({ time, price }) => ({ time, price })), direction, start: recent[0].time, end: bars[end].time, low, high, duration: recent.length, atrRatio, bbRatio, volumeRatio, approachATR, reasons,
    evidence: { pullbacks, rangeRatio, approachATR: drift, directionShare, priceApproachATR, shelf } }
}

export function detectConsolidation(bars: Bar[], atr: number[], frame: string, cfg: AnalysisConfig = defaults): Consolidation | null {
  const window = bars.slice(-cfg.consolidationWindow), a = atr.at(-1) ?? 0
  if (window.length < cfg.minConsolidationBars || !a) return null
  // Fit on the first 75%; reserve the final bars to classify an actual exit.
  const fit = window.slice(0, Math.floor(window.length * cfg.model.consolidation.fitFraction))
  const low = Math.min(...fit.map((b) => b.low)), high = Math.max(...fit.map((b) => b.high)), width = high - low
  if (width <= 0 || width / a > cfg.maxRangeATR) return null
  const count = (kind: 'high' | 'low') => {
    let last = -cfg.independentBars, armed = true
    const times: number[] = []
    window.forEach((bar, i) => {
      const distance = kind === 'high' ? high - bar.high : bar.low - low
      if (distance >= a * (cfg.zoneATR + cfg.touchDepartureATR)) armed = true
      if (armed && Math.abs(distance) <= a * cfg.zoneATR) {
        armed = false
        if (i - last >= cfg.independentBars) { times.push(bar.time); last = i }
      }
    })
    return times
  }
  const highTimes = count('high'), lowTimes = count('low')
  const touchesHigh = highTimes.length, touchesLow = lowTimes.length
  const contained = window.filter((b) => b.close >= low && b.close <= high).length / window.length
  const drift = Math.abs(fit.at(-1)!.close - fit[0].open) / width
  if (touchesHigh < 2 || touchesLow < 2 || contained < cfg.model.consolidation.minContained || drift > cfg.model.consolidation.maxDrift) return null
  const ratio = mean(atr.slice(-10)) / (mean(atr.slice(-50, -25)) || a)
  const score = Math.round(clamp(25 + contained * 20 + Math.min(6, touchesHigh + touchesLow) * 5 + (ratio < cfg.model.consolidation.atrRatio ? 15 : 0) + (1 - drift) * 10))
  const price = window.at(-1)!.close
  return { low, high, start: window[0].time, end: window.at(-1)!.time, bars: window.length, minutes: window.length * frameSeconds(frame) / 60, widthPct: width / price * 100, widthATR: width / a, contained, highTimes, lowTimes, touchesHigh, touchesLow, position: (price - low) / width, score, status: price > high + a * cfg.breakATR || price < low - a * cfg.breakATR ? 'BREAKOUT' : 'CONSOLIDATION' }
}
