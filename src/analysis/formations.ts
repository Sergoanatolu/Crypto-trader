import type { Bar } from '../levels.ts'
import type { Compression, Consolidation, Pattern, Pivot, Trend, Zone } from './types.ts'
import { analysisConfig as defaults, frameSeconds, type AnalysisConfig } from './config.ts'
import { bandWidth, clamp, mean, median } from './math.ts'

export function trendLines(bars: Bar[], atr: number[], pivots: Pivot[], cfg: AnalysisConfig = defaults): Trend[] {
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
      const touches = sample.filter((p, i) => Math.abs(p.price - at(p.index)) <= a * cfg.trendToleranceATR && (i === 0 || p.index - sample[i - 1].index >= cfg.independentBars))
      if (touches.length < 2 || touches.at(-1)!.index - touches[0].index < tq.minSpan || end - touches.at(-1)!.index > tq.maxAge) continue
      const from = touches[0].index
      const violations = bars.slice(from).filter((bar, offset) => (kind === 'high' ? bar.close - at(from + offset) : at(from + offset) - bar.close) > a * cfg.trendToleranceATR).length
      if (violations / (end - from + 1) > cfg.maxTrendViolations || at(end) <= 0) continue
      candidates.push({ id: `${kind}:${touches[0].time}`, kind, from: bars[from].time, to: bars[end].time, availableAt: bars[Math.max(...sample.map((p) => p.confirmedAt))].time + (bars[1].time - bars[0].time), startPrice: at(from), endPrice: at(end), slope, normalizedSlope: slope / a, touches: touches.length, violations, score: Math.round(clamp((1 - Math.exp(-touches.length / tq.touchScale)) * tq.touches + Math.min(1, (end - from) / tq.durationBars) * tq.duration + (1 - violations / (end - from + 1)) * tq.geometry + Math.max(0, 1 - (end - touches.at(-1)!.index) / tq.maxAge) * tq.recency)) })
    }
    const best = candidates.sort((x, y) => y.score - x.score)[0]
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

export function detectCompression(bars: Bar[], atr: number[], pivots: Pivot[], level: Zone, cfg: AnalysisConfig = defaults): Compression | null {
  const cc = cfg.model.compression
  const recent = bars.slice(-cfg.compressionWindow), a = atr.at(-1) ?? 0
  if (recent.length < cfg.compressionWindow || !a || level.breakTime !== null) return null
  const end = bars.length - 1, sign = level.kind === 'high' ? 1 : -1
  const opposite = pivots.filter((p) => p.kind !== level.kind && p.index >= bars.length - cfg.compressionWindow).slice(-4)
  const steps = opposite.slice(1).map((p, i) => sign * (p.price - opposite[i].price))
  const rising = steps.length >= 2 && steps.every((v) => v > a * cc.minStepATR)
  const oldATR = mean(atr.slice(-40, -20)), atrRatio = oldATR > 0 ? mean(atr.slice(-10)) / oldATR : 1
  const oldBW = bandWidth(bars.slice(0, -20)), bbRatio = oldBW > 0 ? bandWidth(bars) / oldBW : 1
  const ranges = recent.map((b) => b.high - b.low)
  const rangeRatio = mean(ranges.slice(-10)) / (mean(ranges.slice(0, 20)) || 1)
  const approachATR = (Math.abs(recent[0].close - level.price) - Math.abs(recent.at(-1)!.close - level.price)) / a
  const volumeRatio = mean(recent.slice(-10).map((b) => b.volume)) / (mean(recent.slice(0, 20).map((b) => b.volume)) || 1)
  const contractingPullbacks = opposite.length >= 3 && Math.abs(level.price - opposite.at(-1)!.price) < Math.abs(level.price - opposite[0].price) * cc.pullbackRatio
  const reasons: string[] = []
  let score = 0
  if (rising) { score += cc.directional; reasons.push(sign > 0 ? 'Підвищені мінімуми' : 'Знижені максимуми') }
  if (level.touches >= 3) { score += cc.touches; reasons.push('Повторні незалежні дотики') }
  if (contractingPullbacks) { score += cc.pullbacks; reasons.push('Відкати скорочуються') }
  if (atrRatio < cc.atrRatio) { score += cc.atr; reasons.push('ATR стискається') }
  if (bbRatio < cc.bandRatio) { score += cc.bands; reasons.push('Ширина Bollinger скорочується') }
  if (rangeRatio < cc.rangeRatio) { score += cc.range; reasons.push('Амплітуда свічок зменшується') }
  if (approachATR > cc.minApproachATR && level.distanceATR < cfg.nearATR) { score += cc.approach; reasons.push('Наближення до рівня') }
  if (volumeRatio < cc.volumeRatio) { score += cc.volume; reasons.push('Обсяг під час стиснення знижується') }
  // A quiet market alone is not directional compression.
  if (!rising || !contractingPullbacks || level.touches < 2 || level.distanceATR > cfg.nearATR * 2) score = Math.min(score, cc.nondirectionalCap)
  return { score, direction: sign > 0 ? 'LONG' : 'SHORT', start: recent[0].time, end: bars[end].time, low: Math.min(...recent.map((b) => b.low)), high: Math.max(...recent.map((b) => b.high)), duration: recent.length, atrRatio, bbRatio, volumeRatio, approachATR, reasons }
}

export function detectConsolidation(bars: Bar[], atr: number[], frame: string, cfg: AnalysisConfig = defaults): Consolidation | null {
  const window = bars.slice(-cfg.consolidationWindow), a = atr.at(-1) ?? 0
  if (window.length < cfg.minConsolidationBars || !a) return null
  // Fit on the first 75%; reserve the final bars to classify an actual exit.
  const fit = window.slice(0, Math.floor(window.length * cfg.model.consolidation.fitFraction))
  const low = Math.min(...fit.map((b) => b.low)), high = Math.max(...fit.map((b) => b.high)), width = high - low
  if (width <= 0 || width / a > cfg.maxRangeATR) return null
  const count = (kind: 'high' | 'low') => {
    let last = -cfg.independentBars, touches = 0
    window.forEach((bar, i) => { if (Math.abs(bar[kind] - (kind === 'high' ? high : low)) <= a * cfg.zoneATR && i - last >= cfg.independentBars) { touches++; last = i } })
    return touches
  }
  const touchesHigh = count('high'), touchesLow = count('low')
  const contained = window.filter((b) => b.close >= low && b.close <= high).length / window.length
  const drift = Math.abs(fit.at(-1)!.close - fit[0].open) / width
  if (touchesHigh < 2 || touchesLow < 2 || contained < cfg.model.consolidation.minContained || drift > cfg.model.consolidation.maxDrift) return null
  const ratio = mean(atr.slice(-10)) / (mean(atr.slice(-50, -25)) || a)
  const score = Math.round(clamp(25 + contained * 20 + Math.min(6, touchesHigh + touchesLow) * 5 + (ratio < cfg.model.consolidation.atrRatio ? 15 : 0) + (1 - drift) * 10))
  const price = window.at(-1)!.close
  return { low, high, start: window[0].time, end: window.at(-1)!.time, bars: window.length, minutes: window.length * frameSeconds(frame) / 60, widthPct: width / price * 100, widthATR: width / a, touchesHigh, touchesLow, position: (price - low) / width, score, status: price > high + a * cfg.breakATR || price < low - a * cfg.breakATR ? 'BREAKOUT' : 'CONSOLIDATION' }
}
