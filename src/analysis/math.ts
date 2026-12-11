import type { Bar } from '../levels.ts'
import type { Pivot } from './types.ts'
import { analysisConfig as defaults, type AnalysisConfig } from './config.ts'
export const clamp = (n: number, min = 0, max = 100) => Math.max(min, Math.min(max, n))
export const mean = (values: number[]) => values.length ? values.reduce((sum, n) => sum + n, 0) / values.length : 0
export const median = (values: number[]) => { const sorted = [...values].sort((a, b) => a - b); return sorted.length ? (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2 : 0 }
export function validateBars(bars: Bar[], seconds: number) {
  const issues: string[] = []
  let previous = -Infinity
  for (const bar of bars) {
    if (![bar.time, bar.open, bar.high, bar.low, bar.close, bar.volume].every(Number.isFinite) || bar.time < 0 || bar.low <= 0 || bar.volume < 0 || bar.high < Math.max(bar.open, bar.close, bar.low) || bar.low > Math.min(bar.open, bar.close)) return ['Некоректні OHLCV']
    if (bar.time <= previous) return ['Порушений порядок або дублікати свічок']
    if (previous > 0 && bar.time - previous !== seconds) issues.push('Пропуски історії')
    previous = bar.time
  }
  return [...new Set(issues)]
}
export function atrSeries(bars: Bar[], period = 14) {
  let value = 0
  return bars.map((bar, i) => {
    const prev = bars[i - 1]?.close ?? bar.open
    const tr = Math.max(bar.high - bar.low, Math.abs(bar.high - prev), Math.abs(bar.low - prev))
    value = i < period ? (value * i + tr) / (i + 1) : (value * (period - 1) + tr) / period
    return value
  })
}
export function confirmedPivots(bars: Bar[], atr: number[], cfg: AnalysisConfig = defaults): Pivot[] {
  const result: Pivot[] = [], r = cfg.pivotRadius
  for (let i = r; i + r < bars.length; i++) {
    for (const kind of ['high', 'low'] as const) {
      const sign = kind === 'high' ? 1 : -1, price = bars[i][kind]
      if (bars.slice(i - r, i).some((b) => sign * (b[kind] - price) >= 0) || bars.slice(i + 1, i + r + 1).some((b) => sign * (b[kind] - price) > 0)) continue
      const retreat = Math.max(...bars.slice(i + 1, i + r + 1).map((b) => sign * (price - b.close)))
      if (retreat < atr[i] * cfg.reactionATR) continue
      result.push({ index: i, time: bars[i].time, confirmedAt: i + r, price, kind, atr: atr[i] })
    }
  }
  return result.sort((a, b) => a.confirmedAt - b.confirmedAt)
}
export function relativeVolume(bars: Bar[]) {
  if (bars.length < 21) return null
  const baseline = mean(bars.slice(-21, -1).map((b) => b.volume))
  return baseline > 0 ? bars.at(-1)!.volume / baseline : null
}
export function bandWidth(bars: Bar[]) {
  const values = bars.slice(-20).map((b) => b.close), avg = mean(values)
  return avg > 0 ? Math.sqrt(mean(values.map((v) => (v - avg) ** 2))) * 4 / avg : 0
}
