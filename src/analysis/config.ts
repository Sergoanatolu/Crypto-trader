export const scanFrames = ['1m', '3m', '5m', '15m', '30m', '1H', '4H', '1D']
export const modelConfig = {
  lifecycle: { falseBars: 12, activeBars: 25 },
  regime: { fastBars: 20, slowBars: 60, thresholdPct: 0.2 },
  liveFacts: { analyticsTTL: 60000, bookTTL: 10000, referenceBandPct: 0.1, notionalScale: 1000000, relativeStrengthScalePct: 2, oiScalePer5m: 0.1, cvdWeight: 70, oiWeight: 30 },
  levelQuality: {
    weights: { touches: 15, reaction: 20, higherFrame: 15, volume: 15, recency: 10, geometry: 10, stability: 10, duration: 5 },
    touchScale: 2, reactionScaleATR: 1.5, volumeScale: 1.2, durationBars: 80,
  },
  radar: { watchATR: 3, maxChaseATR: 1.5, maxSpreadPct: 0.12, impulseBodyATR: 1.3, impulseRVOL: 1.5, projectionBars: 6 },
  trendQuality: { touches: 50, duration: 20, geometry: 20, recency: 10, touchScale: 4, durationBars: 100, lookback: 160, maxPivots: 16, minSpan: 10, maxAge: 60 },
  patterns: { flatSlope: 0.025, contraction: 0.85, minWidthATR: 0.2, maxExpansion: 1.6, parallelSlopeDelta: 0.04, impulseATR: 5, impulseBars: 20 },
  compression: { directional: 25, touches: 15, pullbacks: 15, atr: 10, bands: 10, range: 10, approach: 10, volume: 5, pullbackRatio: 0.8, atrRatio: 0.85, bandRatio: 0.8, rangeRatio: 0.8, volumeRatio: 0.9, minStepATR: 0.05, minApproachATR: 0.5, nondirectionalCap: 40 },
  consolidation: { fitFraction: 0.75, minContained: 0.75, maxDrift: 0.7, atrRatio: 0.9 },
}
export const analysisConfig = {
  model: modelConfig,
  history: 499, minHistory: 60, atrPeriod: 14, pivotRadius: 3,
  zoneATR: 0.25, independentBars: 3, touchDepartureATR: 0.5, reactionATR: 0.8,
  touchATRPeriod: 14, touchTickMultiplier: 1, touchReactionATR: 0.55, touchGeometry: 0.65,
  breakATR: 0.1, confirmCloses: 2, confirmRVOL: 1.5,
  nearATR: 1.5, maxAge: 300, minLevelScore: 35,
  maxLevels: 8, minTouches: 2, trendToleranceATR: 0.6,
  maxTrendViolations: 0.12, compressionWindow: 40,
  consolidationWindow: 40, minConsolidationBars: 20, maxRangeATR: 7,
  readyScore: 65, compressionThreshold: 60,
  weights: { level: 25, compression: 25, distance: 15, volume: 15, volatility: 10, confluence: 10, liquidity: 10, freeSpace: 10, marketContext: 5, flow: 5 },
  requestSpacingMs: 80, cyclePauseMs: 15000, staleMs: 180000,
}
export type AnalysisConfig = typeof analysisConfig
export const touchRanges = {
  touchATRPeriod: [2, 100], zoneATR: [0.05, 2], touchTickMultiplier: [1, 20], touchDepartureATR: [0.05, 5], touchReactionATR: [0.05, 5],
  independentBars: [1, 100], touchGeometry: [0.05, 1], trendToleranceATR: [0.05, 3], maxTrendViolations: [0.01, 0.5],
} as const
export const extraFactorLabels: Record<string, string> = { liquidity: 'Ліквідність', freeSpace: 'Вільний простір', marketContext: 'Ринковий контекст', flow: 'OI / CVD' }
export const factorLabels: Record<string, string> = { level: 'Якість рівня', compression: 'Підтиснення', distance: 'Відстань', volume: 'Динаміка обсягу', volatility: 'Стиснення ATR', confluence: 'Старший таймфрейм' }
export function frameSeconds(frame: string) {
  const unit = frame.slice(-1).toLowerCase()
  return Number.parseInt(frame) * (unit === 'w' ? 604800 : unit === 'd' ? 86400 : unit === 'h' ? 3600 : 60)
}
export function higherFrame(frame: string) {
  return frameSeconds(frame) < 3600 ? '1H' : frameSeconds(frame) < 14400 ? '4H' : frameSeconds(frame) < 86400 ? '1D' : '1W'
}
