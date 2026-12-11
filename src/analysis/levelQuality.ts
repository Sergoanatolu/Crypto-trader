import type { AnalysisConfig } from './config.ts'
import type { Zone } from './types.ts'

type QualityValues = Partial<Record<keyof AnalysisConfig['model']['levelQuality']['weights'], number | null>>

export function withLevelQuality(zone: Zone, cfg: AnalysisConfig, values: QualityValues): Zone {
  const weights = cfg.model.levelQuality.weights
  const entries = Object.entries(weights) as [keyof typeof weights, number][]
  const total = entries.reduce((sum, [, weight]) => sum + weight, 0) || 1
  const qualityFactors = entries.map(([name, rawWeight]) => {
    const value = name in values ? values[name] ?? null : zone.qualityFactors?.find((factor) => factor.name === name)?.value ?? null
    const weight = rawWeight / total * 100
    return { name, value, weight, contribution: (value ?? 0) * weight / 100 }
  })
  return {
    ...zone,
    qualityFactors,
    qualityCoverage: qualityFactors.reduce((sum, f) => sum + (f.value === null ? 0 : f.weight), 0),
    score: Math.round(qualityFactors.reduce((sum, f) => sum + f.contribution, 0)),
  }
}
