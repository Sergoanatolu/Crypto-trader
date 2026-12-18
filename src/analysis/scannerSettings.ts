import { analysisConfig, scanFrames, touchRanges, type AnalysisConfig } from './config.ts'
import type { Direction, ScanRow, Status } from './types.ts'
export type ScannerSettings = {
  frames: string[]; direction: 'ALL' | Direction; volume: number; touches: number;
  distance: number; levelScore: number; breakoutScore: number; compressionScore: number;
  formation: string; status: string; duration: number; minVolatility: number; maxVolatility: number;
  rvol: number; favoritesOnly: boolean; sound: boolean; notifications: boolean; provisional: boolean;
  config: AnalysisConfig;
  freeSpace: number; riskReward: number; coverage: number; maxSignalAge: number; freshOnly: boolean; excluded: string; sort: 'score' | 'distance' | 'updated' | 'space'; liquidityScore: number;
}
export const defaultScannerSettings: ScannerSettings = { frames: ['5m'], direction: 'ALL', volume: 0, touches: 2, distance: 3, levelScore: 35, breakoutScore: 0, compressionScore: 0, formation: '', status: '', duration: 0, minVolatility: 0, maxVolatility: 100, rvol: 0, favoritesOnly: false, sound: false, notifications: false, provisional: false, config: analysisConfig, freeSpace: 0, riskReward: 0, coverage: 0, maxSignalAge: 0, freshOnly: false, excluded: '', sort: 'score', liquidityScore: 0 }
export const statuses: Status[] = ['WATCHING', 'FORMING', 'APPROACHING', 'COMPRESSION', 'CONSOLIDATION', 'READY', 'BREAKOUT', 'CONFIRMED', 'RETEST', 'FALSE_BREAKOUT', 'INVALIDATED']
export function decodeScannerSettings(value: unknown): ScannerSettings {
  if (!value || typeof value !== 'object') return defaultScannerSettings
  const saved = value as Partial<ScannerSettings>, result = { ...defaultScannerSettings }
  for (const key of ['volume', 'touches', 'distance', 'levelScore', 'breakoutScore', 'compressionScore', 'duration', 'minVolatility', 'maxVolatility', 'rvol', 'freeSpace', 'riskReward', 'coverage', 'maxSignalAge', 'liquidityScore'] as const) if (typeof saved[key] === 'number' && Number.isFinite(saved[key]) && saved[key]! >= 0) result[key] = saved[key]!
  for (const key of ['favoritesOnly', 'sound', 'notifications', 'provisional'] as const) if (typeof saved[key] === 'boolean') result[key] = saved[key]!
  if (saved.direction && ['ALL', 'LONG', 'SHORT'].includes(saved.direction)) result.direction = saved.direction
  if (typeof saved.formation === 'string') result.formation = saved.formation
  if (typeof saved.excluded === 'string') result.excluded = saved.excluded
  if (typeof saved.freshOnly === 'boolean') result.freshOnly = saved.freshOnly
  if (saved.sort && ['score', 'distance', 'updated', 'space'].includes(saved.sort)) result.sort = saved.sort
  if (typeof saved.status === 'string' && statuses.includes(saved.status as Status)) result.status = saved.status
  if (Array.isArray(saved.frames)) { const frames = scanFrames.filter((f) => saved.frames!.includes(f)); if (frames.length) result.frames = frames }
  if (saved.config && typeof saved.config === 'object') {
    result.config = { ...analysisConfig, weights: { ...analysisConfig.weights } }
    for (const key of Object.keys(analysisConfig.weights) as (keyof AnalysisConfig['weights'])[]) {
      const weight = saved.config.weights?.[key]
      if (typeof weight === 'number' && Number.isFinite(weight) && weight >= 0 && weight <= 100) result.config.weights[key] = weight
    }
    for (const key of Object.keys(analysisConfig) as (keyof AnalysisConfig)[]) {
      if (key === 'weights' || key === 'model') continue
      const n = saved.config[key]
      if (typeof n === 'number' && Number.isFinite(n) && n > 0 && n <= 10000) result.config[key] = n
    }
    for (const key of ['history', 'minHistory', 'atrPeriod', 'pivotRadius', 'independentBars', 'confirmCloses', 'maxAge', 'maxLevels', 'minTouches', 'compressionWindow', 'consolidationWindow', 'minConsolidationBars', 'requestSpacingMs', 'cyclePauseMs', 'staleMs'] as const) result.config[key] = Math.max(1, Math.round(result.config[key]))
    for (const key of Object.keys(touchRanges) as (keyof typeof touchRanges)[]) {
      const [min, max] = touchRanges[key]
      result.config[key] = Math.max(min, Math.min(max, result.config[key]))
    }
    result.config.history = Math.max(60, Math.min(499, result.config.history))
    result.config.touchATRPeriod = Math.min(result.config.history - 1, Math.round(result.config.touchATRPeriod))
    result.config.minHistory = Math.min(result.config.history, Math.max(20, result.config.minHistory))
    result.config.pivotRadius = Math.min(64, Math.floor((result.config.minHistory - 1) / 2), result.config.pivotRadius)
    result.config.compressionWindow = Math.min(result.config.history, Math.max(10, result.config.compressionWindow))
    result.config.consolidationWindow = Math.min(result.config.history, Math.max(10, result.config.consolidationWindow))
    result.config.minConsolidationBars = Math.min(result.config.consolidationWindow, result.config.minConsolidationBars)
    result.config.atrPeriod = Math.min(result.config.history, result.config.atrPeriod)
    result.config.maxLevels = Math.min(20, result.config.maxLevels)
  }
  return result
}
export const hunterGeometryKey = 'breakout-hunter-geometry-v5'
export const defaultHunterGeometry = { ...analysisConfig, independentBars: 12 }
export const decodeHunterGeometry = (config: unknown) =>
  decodeScannerSettings({ config: { ...defaultHunterGeometry, ...(config && typeof config === 'object' ? config : {}) } }).config

export function readHunterGeometry(storage: Pick<Storage, 'getItem'>): AnalysisConfig {
  const read = (key: string) => {
    try { return JSON.parse(storage.getItem(key) ?? 'null') as unknown } catch { return null }
  }
  const current = read(hunterGeometryKey)
  if (current && typeof current === 'object') return decodeHunterGeometry(current)
  const previous = read('breakout-hunter-geometry-v4')
  const legacy = decodeScannerSettings(read('vanta-scanner-v2')).config
  const migrated = previous && typeof previous === 'object' ? decodeHunterGeometry(previous) : legacy
  // Upgrade the old default, not an explicitly different interval.
  return { ...migrated, independentBars: migrated.independentBars === analysisConfig.independentBars
    ? defaultHunterGeometry.independentBars : migrated.independentBars }
}

export function matchesFilters(row: ScanRow, settings: ScannerSettings, favorites: string[], consolidationBars = 0) {
  return (settings.direction === 'ALL' || row.direction === settings.direction) && row.quoteVolume >= settings.volume * 1e6
    && row.level.touches >= settings.touches && row.level.distancePct <= settings.distance
    && row.levelScore >= settings.levelScore && row.breakoutScore >= settings.breakoutScore && row.compressionScore >= settings.compressionScore
    && (!settings.formation || row.formation.includes(settings.formation)) && (!settings.status || row.status === settings.status)
    && row.volatilityPct >= settings.minVolatility && row.volatilityPct <= settings.maxVolatility && (!settings.rvol || row.rvol !== null && row.rvol >= settings.rvol)
    && (!settings.favoritesOnly || favorites.includes(row.symbol)) && (!settings.duration || consolidationBars >= settings.duration)
    && (!settings.freeSpace || row.scenario?.freeSpacePct !== null && row.scenario?.freeSpacePct !== undefined && row.scenario.freeSpacePct >= settings.freeSpace)
    && (!settings.riskReward || row.scenario?.riskReward !== null && row.scenario?.riskReward !== undefined && row.scenario.riskReward >= settings.riskReward)
    && (row.coveragePct ?? 0) >= settings.coverage
    && (!settings.maxSignalAge || Date.now() / 1000 - row.signalTime <= settings.maxSignalAge * 60)
    && (!settings.freshOnly || Date.now() <= (row.freshUntil ?? row.checkedAt + analysisConfig.staleMs))
    && !settings.excluded.toUpperCase().split(/[\s,;]+/).includes(row.symbol)
    && (!settings.liquidityScore || (row.factors.find((f) => f.name === 'liquidity')?.value ?? -1) >= settings.liquidityScore)
}

export type ScannerMode = 'All' | 'Favorites' | 'Top Setups' | 'Near Level' | 'Compression' | 'Consolidation' | 'Breakout' | 'Retest'
export function inScannerMode(row: ScanRow, mode: ScannerMode, favorites: string[]) {
  return mode === 'All' || mode === 'Top Setups' || (mode === 'Favorites' ? favorites.includes(row.symbol) : mode === 'Near Level' ? row.level.distanceATR <= analysisConfig.nearATR : mode === 'Compression' ? row.status === 'COMPRESSION' || row.status === 'READY' : mode === 'Consolidation' ? row.status === 'CONSOLIDATION' : mode === 'Breakout' ? ['BREAKOUT', 'CONFIRMED', 'FALSE_BREAKOUT'].includes(row.status) : row.status === 'RETEST')
}
