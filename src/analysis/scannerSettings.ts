import { analysisConfig, scanFrames, type AnalysisConfig } from './config.ts'
import type { Direction, ScanRow, Status } from './types.ts'
export type ScannerSettings = {
  frames: string[]; direction: 'ALL' | Direction; volume: number; touches: number;
  distance: number; levelScore: number; breakoutScore: number; compressionScore: number;
  formation: string; status: string; duration: number; minVolatility: number; maxVolatility: number;
  rvol: number; favoritesOnly: boolean; sound: boolean; notifications: boolean; provisional: boolean;
  config: AnalysisConfig;
}
export const defaultScannerSettings: ScannerSettings = { frames: ['5m'], direction: 'ALL', volume: 0, touches: 2, distance: 3, levelScore: 35, breakoutScore: 0, compressionScore: 0, formation: '', status: '', duration: 0, minVolatility: 0, maxVolatility: 100, rvol: 0, favoritesOnly: false, sound: false, notifications: false, provisional: false, config: analysisConfig }
export const statuses: Status[] = ['FORMING', 'APPROACHING', 'COMPRESSION', 'CONSOLIDATION', 'READY', 'BREAKOUT', 'CONFIRMED', 'RETEST', 'FALSE_BREAKOUT', 'INVALIDATED']
export function decodeScannerSettings(value: unknown): ScannerSettings {
  if (!value || typeof value !== 'object') return defaultScannerSettings
  const saved = value as Partial<ScannerSettings>, result = { ...defaultScannerSettings }
  for (const key of ['volume', 'touches', 'distance', 'levelScore', 'breakoutScore', 'compressionScore', 'duration', 'minVolatility', 'maxVolatility', 'rvol'] as const) if (typeof saved[key] === 'number' && Number.isFinite(saved[key]) && saved[key]! >= 0) result[key] = saved[key]!
  for (const key of ['favoritesOnly', 'sound', 'notifications', 'provisional'] as const) if (typeof saved[key] === 'boolean') result[key] = saved[key]!
  if (saved.direction && ['ALL', 'LONG', 'SHORT'].includes(saved.direction)) result.direction = saved.direction
  if (typeof saved.formation === 'string') result.formation = saved.formation
  if (typeof saved.status === 'string' && statuses.includes(saved.status as Status)) result.status = saved.status
  if (Array.isArray(saved.frames)) { const frames = scanFrames.filter((f) => saved.frames!.includes(f)); if (frames.length) result.frames = frames }
  if (saved.config && typeof saved.config === 'object') {
    result.config = { ...analysisConfig, weights: { ...analysisConfig.weights } }
    for (const key of Object.keys(analysisConfig.weights) as (keyof AnalysisConfig['weights'])[]) {
      const weight = saved.config.weights?.[key]
      if (typeof weight === 'number' && Number.isFinite(weight) && weight >= 0 && weight <= 100) result.config.weights[key] = weight
    }
    for (const key of Object.keys(analysisConfig) as (keyof AnalysisConfig)[]) {
      if (key === 'weights') continue
      const n = saved.config[key]
      if (typeof n === 'number' && Number.isFinite(n) && n > 0 && n <= 10000) result.config[key] = n
    }
  }
  return result
}
export function matchesFilters(row: ScanRow, settings: ScannerSettings, favorites: string[], consolidationBars = 0) {
  return (settings.direction === 'ALL' || row.direction === settings.direction) && row.quoteVolume >= settings.volume * 1e6
    && row.level.touches >= settings.touches && row.level.distancePct <= settings.distance
    && row.levelScore >= settings.levelScore && row.breakoutScore >= settings.breakoutScore && row.compressionScore >= settings.compressionScore
    && (!settings.formation || row.formation.includes(settings.formation)) && (!settings.status || row.status === settings.status)
    && row.volatilityPct >= settings.minVolatility && row.volatilityPct <= settings.maxVolatility && row.rvol >= settings.rvol
    && (!settings.favoritesOnly || favorites.includes(row.symbol)) && (!settings.duration || consolidationBars >= settings.duration)
}

export type ScannerMode = 'All' | 'Favorites' | 'Near Level' | 'Compression' | 'Consolidation' | 'Breakout' | 'Retest'
export function inScannerMode(row: ScanRow, mode: ScannerMode, favorites: string[]) {
  return mode === 'All' || (mode === 'Favorites' ? favorites.includes(row.symbol) : mode === 'Near Level' ? row.level.distanceATR <= analysisConfig.nearATR : mode === 'Compression' ? row.status === 'COMPRESSION' || row.status === 'READY' : mode === 'Consolidation' ? row.status === 'CONSOLIDATION' : mode === 'Breakout' ? ['BREAKOUT', 'CONFIRMED', 'FALSE_BREAKOUT'].includes(row.status) : row.status === 'RETEST')
}
