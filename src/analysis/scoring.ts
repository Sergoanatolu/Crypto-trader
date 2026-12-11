import type { Factor } from './types.ts'
import { analysisConfig as defaults, type AnalysisConfig } from './config.ts'
import { clamp } from './math.ts'
export function scoreFactors(values: Partial<Record<keyof AnalysisConfig['weights'], number | null>>, cfg: AnalysisConfig = defaults): { score: number; factors: Factor[] } {
  const total = Object.values(cfg.weights).reduce((s, n) => s + Math.max(0, n), 0) || 1
  const factors = Object.entries(cfg.weights).map(([name, weight]) => { const value = values[name as keyof typeof values] ?? null; return { name, value, weight: weight / total * 100, contribution: (value === null ? 0 : clamp(value)) * weight / total } })
  return { score: Math.round(clamp(factors.reduce((s, f) => s + f.contribution, 0))), factors }
}
