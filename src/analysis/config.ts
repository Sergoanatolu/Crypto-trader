export const scanFrames = ['1m', '3m', '5m', '15m', '30m', '1H', '4H', '1D']
export const analysisConfig = {
  history: 499, minHistory: 60, atrPeriod: 14, pivotRadius: 3,
  zoneATR: 0.35, independentBars: 4, reactionATR: 0.8,
  breakATR: 0.25, confirmCloses: 2, confirmRVOL: 1.2,
  nearATR: 1.5, maxAge: 300, minLevelScore: 35,
  maxLevels: 8, minTouches: 2, trendToleranceATR: 0.6,
  maxTrendViolations: 0.12, compressionWindow: 40,
  consolidationWindow: 40, minConsolidationBars: 20, maxRangeATR: 7,
  readyScore: 65, compressionThreshold: 60,
  weights: { level: 25, compression: 25, distance: 15, volume: 15, volatility: 10, confluence: 10 },
  requestSpacingMs: 800, cyclePauseMs: 15000, staleMs: 180000,
}
export type AnalysisConfig = typeof analysisConfig
export const factorLabels: Record<string, string> = { level: 'Якість рівня', compression: 'Підтиснення', distance: 'Відстань', volume: 'Динаміка обсягу', volatility: 'Стиснення ATR', confluence: 'Старший таймфрейм' }
export function frameSeconds(frame: string) {
  const unit = frame.slice(-1).toLowerCase()
  return Number.parseInt(frame) * (unit === 'w' ? 604800 : unit === 'd' ? 86400 : unit === 'h' ? 3600 : 60)
}
export function higherFrame(frame: string) {
  return frameSeconds(frame) < 3600 ? '1H' : frameSeconds(frame) < 14400 ? '4H' : frameSeconds(frame) < 86400 ? '1D' : '1W'
}
