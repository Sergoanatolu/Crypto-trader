import type { Bar } from '../levels.ts'
export type Status = 'WATCHING' | 'FORMING' | 'APPROACHING' | 'COMPRESSION' | 'CONSOLIDATION' | 'READY' | 'PRE_BREAKOUT' | 'IMMINENT' | 'LATE' | 'BREAKOUT' | 'CONFIRMED' | 'RETEST' | 'FALSE_BREAKOUT' | 'INVALIDATED'
export type Strategy = 'compression' | 'range' | 'retest' | 'failed' | 'trend' | 'impulse' | 'level'
export type Direction = 'LONG' | 'SHORT'
export type Pivot = { index: number; time: number; confirmedAt: number; price: number; kind: 'high' | 'low'; atr: number }
export type Zone = {
  swept?: boolean
  id: string; price: number; low: number; high: number; kind: 'high' | 'low'; originalKind: 'high' | 'low';
  createdAt: number; anchorTime: number; lastTouch: number; touches: number; reactions: number;
  volumeRatio: number; score: number; status: Status; roleReversed: boolean;
  breakTime: number | null; confirmedAt: number | null; retestAt?: number; distancePct: number; distanceATR: number; frame: string;
  qualityFactors?: Factor[]; qualityCoverage?: number; touchTimes?: number[];
  touchHistory?: import('./touches.ts').TouchHistory;
  projection?: { at: number; perSecond: number; until: number; geometry: number };
  confirmation?: { closes: number; rvol: number | null; penetrationATR?: number; preserved?: number; samples?: number };
  breakMark?: import('./breakoutEvidence.ts').MarketMark; retestMark?: import('./breakoutEvidence.ts').MarketMark;
  geometricCross?: boolean; formationOrigin?: 'range' | 'trend'; evidence?: { validContacts: number; freshContacts: number; widthATR: number; geometryValid?: boolean };
}
export type Trend = { id: string; kind: 'high' | 'low'; from: number; to: number; availableAt?: number; lastTouchConfirmedAt?: number; startPrice: number; endPrice: number; slope: number; normalizedSlope: number; geometry?: number; reaction?: number; volumeQuality?: number; touchTimes?: number[]; touchHistory?: import('./touches.ts').TouchHistory; width?: number; ageBars?: number; touches: number; violations: number; score: number }
export type Pattern = { type: string; direction: Direction | null; start: number; end: number; upper: [number, number]; lower: [number, number]; score: number }
export type Compression = { score: number; direction: Direction; start: number; end: number; low: number; high: number; duration: number; atrRatio: number; bbRatio: number; volumeRatio: number; approachATR: number; reasons: string[]; factors?: Factor[]; anchors?: { time: number; price: number }[]; evidence?: { pullbacks: number[]; rangeRatio: number; approachATR: number; directionShare?: number; priceApproachATR?: number; pathEfficiency?: number; rejectionATR?: number; recentAttacks?: number; baseCloses?: number; shelf?: { attacks: number; cadenceRatio: number; swings: { time: number; price: number }[] } } }
export type Consolidation = { low: number; high: number; start: number; end: number; bars: number; minutes: number; widthPct: number; widthATR: number; contained?: number; highTimes?: number[]; lowTimes?: number[]; touchesHigh: number; touchesLow: number; position: number; score: number; status: Status }
export type Factor = { name: string; value: number | null; weight: number; contribution: number }
export type Setup = { relatedFrames?: string[]; boundaryType?: import("./hunter.ts").BoundaryType; readinessFactors?: Factor[]; confirmationFactors?: Factor[]; eventAt?: number; observedAt?: number; strategy?: Strategy; setupScore?: number; firstDetectedAt?: number; riskReasons?: string[]; structure?: Compression | null; id: string; symbol: string; frame: string; direction: Direction; formation: string; status: Status; level: Zone; levelScore: number; compressionScore: number; consolidationScore: number; breakoutScore: number; factors: Factor[]; rvol: number | null; volatilityPct: number; confirmed: boolean; signalTime: number; updatedAt: number; price: number; confluence: boolean | null; marketFacts?: import('../market/facts.ts').LiveFacts; coveragePct?: number; qualityScore?: number; confirmationScore?: number; scenario?: ReturnType<typeof import('./context.ts').scenario>; weeklyContext?: {
    complete?: boolean; higherFrames?: string[]; nextLevelPct?: number; previousBreaks?: import('./breakoutSelection.ts').PastBreak[]
    high: number; low: number; origin: string; hours: number; finalApproachATR: number | null } }
export type Report = { symbol: string; frame: string; asOf: number; atr: number; rvol: number | null; levels: Zone[]; trends: Trend[]; patterns: Pattern[]; compression: Compression | null; consolidation: Consolidation | null; setups: Setup[]; provisional: Setup[]; issues: string[]; bars: number; takerImbalance?: number;
  modelRejections?: { id: string; reason: import('./radarDiagnostics.ts').RadarReason; levelValid?: boolean }[] }
export type ScanMarket = { tradeCount?: number; gainerPct?: number; peakChange?: number; symbol: string; quoteVolume: number; change: number; price?: number; observedAt?: number; exchangeAt?: number; tickSize?: number; listedAt?: number }
export type ScanRow = Setup & import('./breakoutSelection.ts').Activity & {
  signalId?: string; invalidateReason?: import('./signalStability.ts').Invalidation; stabilityModelMissing?: boolean
  quoteVolume: number; change: number; checkedAt: number; livePrice?: number; freshUntil?: number; marketObservedAt?: number
  sniperPolicy?: import('./radar.ts').SniperSettings; sniperRejection?: string | null
  dataQuality?: 'closed' | 'live' | 'repairing'; rejected?: string[]; hunterPolicy?: import('./hunter.ts').HunterPolicy;
  priceSource?: import('./hotStreams.ts').PriceEvent['source'];
  forecastMotion?: import('./breakoutForecast.ts').ForecastMotion
  radar?: import('./preBreakout.ts').RadarObservation; tickSize?: number; takerImbalance?: number; firstCrossAt?: number; weeklyRequired?: boolean;
}
export type AnalysisInput = { symbol: string; frame: string; bars: Bar[]; now?: number; higherBars?: Bar[]; higherFrame?: string; benchmarkBars?: Bar[]; quoteVolume?: number; hunterPolicy?: import("./hunter.ts").HunterPolicy; higherSeries?: { frame: string; bars: Bar[] }[]; tickSize?: number; earlyTracking?: boolean; includeLevels?: boolean; tickBuffer?: number; weekly?: import('./weeklyStructure.ts').WeeklyStructure; structureWindows?: import('./weeklyStructure.ts').StructureWindows }
