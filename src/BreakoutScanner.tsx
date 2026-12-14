import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { beforeBoundaryCenter, breakoutCurrent, breakoutEventAt, dataCurrent, decodeHunter, distanceToBoundary, edgeAt, scannerHunterDefaults, scannerLevel, hunterModes, hunterPolicyKey, isPreBreakout, qualifies } from './analysis/hunter'
import { analysisConfig, frameSeconds, scanFrames, touchRanges } from './analysis/config'
import { appendRecords, readActiveLocks, readRecords, readSignalLock, saveSignalLocks, type RadarRecord, type SignalEvent, type SignalSnapshot } from './analysis/journal'
import type { Invalidation, SignalLock } from './analysis/signalStability'
import { boundaryDistance, decodeRadar, isWarning, scannerRadarDefaults, strictLimits, type RadarObservation } from './analysis/preBreakout'
import { summarizeRadar } from './analysis/radarJournal'
import { requiredFilters, type RadarReason, type summarizeDecisions } from './analysis/radarDiagnostics'
import { activityOf, marketRejections, selectionPriority } from './analysis/breakoutSelection'
import { structureWindows, type StructureWindows } from './analysis/weeklyStructure'
import type { HistoryCoverage } from './analysis/weeklyHistory'
import type { SignalOutcome } from './analysis/outcomes'
import { topSetups } from './analysis/runtime'
import { decodeScannerSettings } from './analysis/scannerSettings'
import type { Direction, ScanMarket, ScanRow, Status } from './analysis/types'
import { capturedFacts, type LiveFacts } from './market/facts'
import { subscribeBookFacts } from './market/bookFeed'
import { OrderFlowPanel, PanelFullscreen } from './OrderFlowPanel'
import { MarketList } from './MarketList'
import { useSavedState } from './useSavedState'
import { formatPrice } from './prices'
import { upcomingBreakout } from './analysis/breakoutForecast'

const scannerModes = ['FORECAST', ...hunterModes] as const
type ScannerView = typeof scannerModes[number]

type Progress = {
  type: 'progress'; completed: number; total: number; failed: number; coveredPairs: number; totalPairs: number
  bootstrapMs: number | null; lagP50?: number; lagP95?: number; hotLagP95?: number
  processingLagMs: number; requests: number; queue: number; closedUpdates: number; contextReady: boolean
  streamConnected: number; streamTotal: number; watchCount: number; hotCount: number
  at: number; staleModels: number
  radarTiming?: { transport: (number | null)[]; processing: (number | null)[]; count: number; skew: number }
  radarDiagnostics?: ReturnType<typeof summarizeDecisions>
  historyCoverage?: HistoryCoverage
}
type Result = {
  type: 'result'; symbol: string; frame: string; rows: ScanRow[]; alerts: ScanRow[]
  records: { snapshots: SignalSnapshot[]; events: SignalEvent[] }; outcomes: SignalOutcome[]; radar?: RadarRecord[]; issues?: string[]; stability?: SignalLock[]
}
type WorkerMessage = Progress | Result | { type: 'error'; message: string } | { type: 'cooldown'; until: number }
const alertStages: Status[] = ['PRE_BREAKOUT', 'IMMINENT', 'BREAKOUT', 'CONFIRMED', 'RETEST', 'FALSE_BREAKOUT']
const alertDefaults = { stages: alertStages.slice(0, 2), direction: 'ALL' as 'ALL' | Direction, minimum: 0, sound: false, imminentSound: false, enabled: false }
function decodeAlerts(value: unknown) {
  const saved = value && typeof value === 'object' ? value as Partial<typeof alertDefaults> : {}
  return { stages: Array.isArray(saved.stages) ? alertStages.filter((stage) => saved.stages!.includes(stage)) : alertDefaults.stages,
    direction: saved.direction === 'LONG' || saved.direction === 'SHORT' ? saved.direction : 'ALL' as const,
    minimum: typeof saved.minimum === 'number' && Number.isFinite(saved.minimum) ? Math.min(100, Math.max(0, saved.minimum)) : 0,
    sound: saved.sound === true, imminentSound: saved.imminentSound === true, enabled: saved.enabled === true }
}
const stageScore = (row: ScanRow) => row.status === 'BREAKOUT' || row.status === 'CONFIRMED' || row.status === 'RETEST'
  ? row.confirmationScore : isWarning(row.status) ? row.radar?.score : undefined
function signalAge(at: number, now: number) {
  const seconds = Math.max(0, Math.floor((now - at) / 1000))
  return seconds < 60 ? `${seconds} с` : seconds < 3600 ? `${Math.floor(seconds / 60)} хв` : `${Math.floor(seconds / 3600)} год`
}
const modeLabels: Record<ScannerView, string> = {
  FORECAST: 'Майбутні пробої',
  LEVELS: 'Рівні',
  'NEAR LEVEL': 'Біля рівня',
  READY: 'Радар пробоїв',
  BREAKOUT: 'Пробої',
  RETEST: 'Ретести',
}
const funnelLabels = { level: 'Валідність рівня', near: 'Наближення', compression: 'Підтиснення', radar: 'Рішення раннього радара' }
const statusLabels: Partial<Record<Status, string>> = {
  WATCHING: 'Спостереження', APPROACHING: 'Наближення', PRE_BREAKOUT: 'Підготовка', IMMINENT: 'Впритул до межі',
  LATE: 'Запізно', BREAKOUT: 'Перетин межі', CONFIRMED: 'Підтверджений пробій', RETEST: 'Ретест', FALSE_BREAKOUT: 'Хибний пробій',
  INVALIDATED: 'Втратила актуальність',
}
const invalidations: Record<Invalidation, string> = {
  'structure-broken': 'Ціна порушила останній опорний екстремум', 'structure-lost': 'Два закриття без валідної структури',
  'projection-expired': 'Строк похилої межі минув', 'returned-through-zone': 'Ціна повернулася за межу пробою',
  'episode-expired': 'Строк спостереження минув',
}
const historyTime = (at: number) => new Date(at).toLocaleString('uk-UA', { timeZone: 'Europe/Kyiv' })
const rejectionLabels: Record<RadarReason, string> = {
  'ticker-unavailable': 'Немає актуальної статистики за добу', 'trades-unavailable': 'Біржа не надала кількість угод',
  'few-trades': 'Замало угод за добу', 'growth-range': 'Зростання поза заданим діапазоном',
  'not-leader': 'Місце серед лідерів зростання не підтверджено', 'short-context': 'Немає падіння чи відкату після зростання',
  'not-horizontal': 'Потрібен горизонтальний рівень', 'no-higher-level': 'Рівень не видно на старшому таймфреймі',
  'choppy-breaks': 'Ціна часто поверталася за рівень після попередніх пробоїв', 'no-base': 'Бракує проторгівки перед рівнем',
  'no-quote': 'Ще немає живої ціни', 'stale-model': 'Застаріла модель рівня', 'stale-quote': 'Застаріла ціна',
  'invalid-level': 'Невалідний рівень', 'stream-gap': 'Відновлення потоку', 'projection-expired': 'Строк похилої межі минув',
  'already-crossed': 'Межу вже перетнуто', 'prior-impulse': 'Імпульс до активації рівня', 'wrong-side': 'Ціна з боку пробою',
  'out-of-range': 'Занадто далеко від межі', turnover: 'Недостатній або невідомий добовий обсяг', touches: 'Мало незалежних дотиків',
  'level-quality': 'Недостатня якість рівня', 'quality-coverage': 'Недостатньо даних про структуру', geometry: 'Нечітка похила межа', 'pullbacks-missing': 'Замало виміряних відкатів',
  pullbacks: 'Відкати не скорочуються', 'no-structure': 'Слабке підтиснення або діапазон', 'volatility-missing': 'Немає даних про волатильність',
  'expanding-volatility': 'Волатильність не стискається', 'not-approaching': 'Ціна не наближається', impulse: 'Різкий рух без підтиснення',
  'limited-space': 'Мало простору до перешкоди', 'wide-spread': 'Завеликий спред', liquidity: 'Недостатня або недоступна глибина',
  readiness: 'Бал готовності нижчий за поріг',
  'trend-cross-motion': 'Лінію перетнула її проєкція без достатнього руху ціни',
  'contact-history': 'Немає достатньо незалежних контактів у моделі',
  'stale-contacts': 'Менше двох контактів у вікні підтиснення',
  'wide-level': 'Зона ширша за 1,5 ATR',
  'blocked-entry': 'Наступний рівень перекриває буфер пробою',
  'early-obstacle': 'Щільність стакана в межах 0,5 ATR після пробою',
  'unknown-runway': 'Вільний простір не можна оцінити',
  'direction-swings': 'Локальні мінімуми не зростають або локальні максимуми не знижуються',
  'moving-away': 'Ціна активно віддаляється від рівня',
  'stability-pending': 'Чекаємо другого незалежного оновлення',
  'touch-geometry': 'Фактичні екстремуми не відповідають геометрії рівня',
  'weekly-history': 'Історія структури ще завантажується або містить пропуски',
  'level-history': 'Замало історії між перевіреними дотиками', 'near-distance': 'Ціна за межами зони наближення в ATR',
  'market-noise': 'Коливання без достатнього спрямованого прогресу', 'deep-pullback': 'Останній відкат занадто глибокий',
  'strong-rejection': 'Остання атака завершилася сильним відкиданням', 'few-attacks': 'Замало недавніх атак на рівень',
}
const limitLabels: Record<keyof typeof strictLimits, string> = {
  freshContacts: 'Свіжі дотики або повторні підходи', trendTouches: 'Мінімум дотиків похилої',
  widthATR: 'Максимальна ширина рівня, ATR', qualityCoverage: 'Мінімум покриття структури, %',
  pullbackReduction: 'Скорочення відкатів (частка)', trendReduction: 'Скорочення відкатів для похилої (частка)',
  smallerShare: 'Частка відкатів, які меншають', directionShare: 'Частка закриттів у напрямку рівня',
  trendTravelATR: 'Мінімальний рух ціни до похилої, ATR',
  shrinkRatio: 'Поріг стиснення волатильності (частка)',
  shrinkingMetrics: 'Мінімум показників стиснення', maxVolRatio: 'Макс. співвідношення волатильності',
  runwayATR: 'Вільний простір від буфера, ATR', maxApproachATR: 'Макс. імпульс наближення, ATR',
  obstacleATR: 'Відстань до щільності, що блокує пробій, ATR',
  approachATR: 'Підтвердження живого наближення, ATR', retreatATR: 'Допустимий живий відступ, ATR',
  priorCloseATR: 'Попередній імпульс за закриттям, ATR', priorWickATR: 'Попередній імпульс за тінню, ATR',
  nearATR: 'Максимальна відстань для наближення, ATR', efficiency: 'Мінімальна спрямованість руху',
  rejectionATR: 'Граничне відкидання від рівня, ATR', lastPullbackATR: 'Максимальний останній відкат, ATR', recentAttacks: 'Мінімальна кількість недавніх атак',
}
const rowReasons = (row: ScanRow) => row.radar?.rejected.length
  ? row.radar.rejected.map((reason) => rejectionLabels[reason]).join(' · ')
  : isWarning(row.status) ? 'Пройшов усі обов’язкові фільтри' : 'Чекаємо живу оцінку підготовки'
const touchLabels: Record<keyof typeof touchRanges, string> = {
  touchATRPeriod: 'Період ATR для дотиків, свічок', zoneATR: 'Допуск дотику, ATR', touchTickMultiplier: 'Мінімальний допуск, тіки', touchDepartureATR: 'Повне віддалення, ATR',
  touchReactionATR: 'Мінімальна реакція, ATR', independentBars: 'Мінімум свічок між тестами',
  touchGeometry: 'Максимальне середнє відхилення (частка допуску)', trendToleranceATR: 'Допуск тіла до похилої, ATR',
  maxTrendViolations: 'Максимальна частка порушень похилої',
}
function decisionMeasurements(radar: RadarObservation): Partial<Record<keyof typeof requiredFilters, string>> {
  const facts = radar.filterEvidence
  if (!facts) return {}
  return {
    'Валідність рівня': `${facts.widthATR.toFixed(2)} ATR завширшки`,
    'Спрямоване підтиснення': `${(facts.directionShare * 100).toFixed(0)}% закриттів у напрямку рівня`,
    'Зменшення відкатів': facts.pullbackReduction === null ? 'замало вимірюваних відкатів'
      : `${(100 * Math.abs(facts.pullbackReduction)).toFixed(0)}% ${facts.pullbackReduction >= 0 ? 'скорочення' : 'зростання'} амплітуди`,
    'Незалежні дотики': `${facts.independent} підтверджено, ${facts.fresh} свіжих`,
    'Стиснення волатильності': `${facts.shrinkingMetrics}/3 показників стискаються`,
    'Вільний простір': facts.runwayATR === null ? 'бракує підтверджених даних' : `${facts.runwayATR.toFixed(2)} ATR після буфера`,
    'Непробитий рівень': radar.crossedAt ? 'перетин зафіксовано' : 'перетинів у поточному епізоді немає',
    'Своєчасність': `${radar.distancePct.toFixed(2)}% до межі`,
  }
}
const radarFactorLabels: Record<string, string> = {
  level: 'Якість рівня', compression: 'Підтиснення / діапазон', proximity: 'Близькість', approach: 'Динаміка наближення',
  contraction: 'Стиснення волатильності', flow: 'Обсяг / потік', freeSpace: 'Вільний простір',
}
const labels = {
  minHistoryBars: 'Історія між дотиками, свічок',
  minVolume: 'Обсяг за 24 год, USDT', minTouches: 'Незалежні дотики',
  levelScore: 'Якість рівня', compression: 'Підтиснення для горизонтальних і похилих',
  rangeScore: 'Якість діапазону', readiness: 'Готовність', rvol: 'RVOL підтвердження', freeSpace: 'Вільний простір, %',
  falseBars: 'Вікно хибного пробою, свічок', activeBars: 'Супровід пробою, свічок',
  minTrendGeometry: 'Мін. точність похилої межі', minNearQuality: 'Якість рівня для моніторингу',
  confirmations: 'Закриття для підтвердження', bufferATR: 'Буфер підтвердження, ATR',
}

export function BreakoutScanner({ markets, connection, marketError, onSelect, selectedSymbol, onSelectMarket, children, assistant }: {
  markets: (ScanMarket & { name?: string })[]; connection: string; marketError: string
  onSelect: (row: ScanRow) => void; children: (geometry: typeof analysisConfig, policy: typeof scannerHunterDefaults) => ReactNode; assistant?: ReactNode
  selectedSymbol: string; onSelectMarket: (symbol: string) => void
}) {
  const [policy, setPolicy, storageError] = useSavedState(hunterPolicyKey, scannerHunterDefaults, decodeHunter)
  const [draft, setDraft] = useState(policy)
  const [radarPolicy, setRadarPolicy] = useSavedState('breakout-hunter-radar-v5', scannerRadarDefaults, decodeRadar)
  const [radarDraft, setRadarDraft] = useState(radarPolicy)
  const [legacy] = useSavedState('vanta-scanner-v2', decodeScannerSettings(null), decodeScannerSettings)
  const [geometry, setGeometry] = useSavedState('breakout-hunter-geometry-v4', legacy.config, (value) => decodeScannerSettings({ config: value }).config)
  const [touchDraft, setTouchDraft] = useState(geometry)
  const [watch] = useSavedState<string[]>('breakout-hunter-watch-v4', [], (value) => Array.isArray(value) ? value.filter((id) => typeof id === 'string') : [])
  const [alertPolicy, setAlertPolicy] = useSavedState('breakout-hunter-alerts-v5', alertDefaults, decodeAlerts)
  const [mode, setMode] = useState<ScannerView>('FORECAST')
  const [listMode, setListMode] = useState<'markets' | 'signals'>('markets')
  const [direction, setDirection] = useSavedState<'ALL' | Direction>('breakout-hunter-direction-v5', 'ALL', (value) => value === 'LONG' || value === 'SHORT' ? value : 'ALL')
  const [query, setQuery] = useState('')
  const [running, setRunning] = useState(false)
  const [showFlow, setShowFlow] = useSavedState('workspace-order-flow-v6', true, (value) => value !== false)
  const [showList, setShowList] = useSavedState('workspace-scanner-list-v6', true, (value) => value !== false)
  const [showChart, setShowChart] = useSavedState('workspace-chart-v6', true, (value) => value !== false)
  const [progress, setProgress] = useState<Progress | null>(null)
  const [error, setError] = useState('')
  const [cooldown, setCooldown] = useState(0)
  const [clockAt, setNow] = useState(Date.now)
  const now = markets.reduce((time, item) => Math.max(time, item.observedAt ?? 0), clockAt)
  const [aiRanks, setAiRanks] = useState(new Map<string, { probability: number; at: number }>())
  const [entries, setEntries] = useState<Record<string, ScanRow[]>>({})
  const [selected, setSelected] = useState<ScanRow | null>(null)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [historyPage, setHistoryPage] = useState(0)
  const [recentSignals, setRecentSignals] = useState<SignalLock[]>([])
  const [historySignal, setHistorySignal] = useState<SignalLock>()
  const writes = useRef(Promise.resolve())
  const [notice, setNotice] = useState<ScanRow | null>(null)
  const [scroll, setScroll] = useState(0)
  const [configuring, setConfiguring] = useState(false)
  const [radarSummary, setRadarSummary] = useState<ReturnType<typeof summarizeRadar> | null>(null)
  const worker = useRef<Worker | null>(null), audio = useRef<AudioContext | null>(null)
  const list = useRef<HTMLDivElement>(null)
  const sidebar = useRef<HTMLElement>(null)
  const candidateEntries = useRef(entries)
  const latestTickers = useRef(markets)
  useEffect(() => { latestTickers.current = markets }, [markets])
  useEffect(() => { candidateEntries.current = entries }, [entries])
  useEffect(() => {
    if (!running) return
    const feeds = new Map<string, () => void>()
    const prioritize = () => {
      const at = Date.now()
      const tickers = new Map(latestTickers.current.map((market) => [market.symbol, market]))
      const active = (row: ScanRow) => {
        const ticker = tickers.get(row.symbol)
        return !!ticker && !marketRejections({ ...activityOf(ticker), direction: row.direction }, at,
          policy.minVolume, radarPolicy.selection).length
      }
      const rows = Object.values(candidateEntries.current).flat().filter((row) => row.symbol !== selectedSymbol && dataCurrent(row, at)
        && isPreBreakout(row) && row.level.touches >= policy.minTouches && row.levelScore >= Math.min(65, policy.levelScore)
        && row.level.distancePct > 0 && row.level.distancePct <= 0.8
        && (!row.radar || row.radar.validUntil >= at && row.radar.crossedAt === undefined))
      rows.sort((a, b) => Number(active(b)) - Number(active(a))
        || Number(isWarning(b.status)) - Number(isWarning(a.status))
        || b.levelScore - a.levelScore || a.level.distancePct - b.level.distancePct)
      const wanted = new Set([...new Set(rows.map((row) => row.symbol))].slice(0, 2))
      for (const [symbol, stop] of feeds) if (!wanted.has(symbol)) { stop(); feeds.delete(symbol) }
      for (const symbol of wanted) if (!feeds.has(symbol)) feeds.set(symbol, subscribeBookFacts(symbol))
    }
    const interval = setInterval(prioritize, 15000)
    prioritize()
    return () => { clearInterval(interval); for (const stop of feeds.values()) stop() }
  }, [running, selectedSymbol, policy.levelScore, policy.minTouches, policy.minVolume, radarPolicy.selection])
  const displayed = useRef(new Set<string>())
  const latest = useRef({ markets, policy, radarPolicy, geometry, alertPolicy, watch, selectedSymbol })
  useEffect(() => {
    const rank = (event: Event) => {
      const item = (event as CustomEvent<{ signalId: string; probability: number; at: number }>).detail
      setAiRanks((previous) => {
        const next = new Map([...previous].filter(([, value]) => item.at - value.at <= 60000))
        next.set(item.signalId, item)
        return next
      })
    }
    window.addEventListener('breakout-learning-rank', rank)
    return () => window.removeEventListener('breakout-learning-rank', rank)
  }, [])
  useEffect(() => { latest.current = { markets, policy, radarPolicy, geometry, alertPolicy, watch, selectedSymbol } }, [markets, policy, radarPolicy, geometry, alertPolicy, watch, selectedSymbol])
  useEffect(() => {
    const instance = new Worker(new URL('./analysis/scanner.worker.ts', import.meta.url), { type: 'module' })
    worker.current = instance
    for (const facts of capturedFacts()) instance.postMessage({ type: 'facts', facts })
    const factsListener = (event: Event) => instance.postMessage({ type: 'facts', facts: (event as CustomEvent<LiveFacts>).detail })
    window.addEventListener('breakout-market-facts', factsListener)
    const pending = new Map<string, ScanRow[]>()
    const snapshots: SignalSnapshot[] = [], events: SignalEvent[] = [], outcomes: SignalOutcome[] = [], radar: RadarRecord[] = []
    let metrics: Progress | null = null
    const flush = () => {
      if (pending.size) { const batch = Object.fromEntries(pending); pending.clear(); setEntries((previous) => ({ ...previous, ...batch })) }
      if (metrics) { setProgress(metrics); metrics = null }
      if (snapshots.length || events.length || outcomes.length || radar.length) {
        void Promise.all([appendRecords('signals', snapshots.splice(0)), appendRecords('events', events.splice(0)),
          appendRecords('outcomes', outcomes.splice(0)), appendRecords('radar', radar.splice(0))]).catch((issue) => setError(String(issue)))
      }
    }
    const aggregate = setInterval(flush, 100), clock = setInterval(() => setNow(Date.now()), 1000)
    instance.onmessage = ({ data }: MessageEvent<WorkerMessage>) => {
      if (data.type === 'progress') { metrics = data; return }
      if (data.type === 'cooldown') { setCooldown(data.until); return }
      if (data.type === 'error') { setError(data.message); return }
      if (data.type !== 'result') return
      const { symbol, frame, records } = data
      pending.set(`${symbol}:${frame}`, data.rows)
      setSelected((current) => current && !current.signalId && current.symbol === symbol && current.frame === frame
        ? data.rows.find((row) => row.id === current.id && row.signalId) ?? current : current)
      snapshots.push(...records.snapshots); events.push(...records.events); outcomes.push(...data.outcomes)
      radar.push(...data.radar ?? [])
      for (const candidate of data.alerts.filter((row) => isWarning(row.status))) {
        window.dispatchEvent(new CustomEvent('breakout-learning-signal', { detail: candidate }))
      }
      if (data.stability?.length) {
        const changes = data.stability
        writes.current = writes.current.then(() => saveSignalLocks(changes)).catch((issue) => setError(String(issue)))
        setHistorySignal((current) => current && (changes.find((record) => record.id === current.id) ?? current))
      }
      const prefs = latest.current.alertPolicy
      const alert = data.alerts.find((row) => (prefs.enabled || latest.current.watch.includes(row.id))
        && prefs.stages.includes(row.status) && (prefs.direction === 'ALL' || prefs.direction === row.direction)
        && (!isWarning(row.status) || Boolean(row.radar && Date.now() <= row.radar.validUntil))
        && (!prefs.minimum || (stageScore(row) ?? -1) >= prefs.minimum))
      if (!alert) return
      setNotice(alert)
      if ((alert.status === 'IMMINENT' ? prefs.imminentSound : prefs.sound) && audio.current?.state === 'running') {
        const context = audio.current, oscillator = context.createOscillator(), gain = context.createGain()
        gain.gain.value = 0.06; oscillator.connect(gain); gain.connect(context.destination)
        oscillator.frequency.value = alert.status === 'IMMINENT' ? 880 : 550; oscillator.start(); oscillator.stop(context.currentTime + 0.12)
        if (alert.radar) radar.push({ id: `${alert.radar.episodeId}:${alert.radar.stage}:sound`, type: 'delivery', observedAt: Date.now(), row: alert, channel: 'sound' })
      }
    }
    instance.onerror = (event) => { setError(event.message); setRunning(false) }
    return () => {
      window.removeEventListener('breakout-market-facts', factsListener)
      clearInterval(aggregate); clearInterval(clock); flush(); instance.terminate(); worker.current = null
      void audio.current?.close(); audio.current = null
    }
  }, [])
  useEffect(() => { worker.current?.postMessage({ type: 'markets', markets }) }, [markets])
  useEffect(() => { worker.current?.postMessage({ type: 'watch', ids: watch }) }, [watch])
  const symbols = markets.map((market) => market.symbol).sort().join(',')
  const [windows, setWindows] = useSavedState<StructureWindows>('crypto-structure-windows', structureWindows, (raw) => {
    const source = raw as Partial<StructureWindows> | null
    return Object.fromEntries(Object.entries(structureWindows).map(([key, fallback]) => {
      const value = source?.[key as keyof StructureWindows]
      const [min, max] = key === 'historyHours' ? [24, 336] : key === 'finalMinutes' ? [5, 30] : [1, 168]
      return [key, Number.isFinite(value) ? Math.round(Math.max(min, Math.min(max, value!))) : fallback]
    })) as StructureWindows
  })
  const configKey = JSON.stringify({ policy, radarPolicy, geometry })
  useEffect(() => {
    if (!running || !symbols) return
    let cancelled = false
    const start = (events: SignalEvent[] = [], snapshots: SignalSnapshot[] = [], outcomes: SignalOutcome[] = [], radar: RadarRecord[] = [], stability: SignalLock[] = []) => {
      if (cancelled) return
      setProgress(null); setError(''); setEntries({}); setCooldown(0)
      const saved = latest.current
      worker.current?.postMessage({ type: 'start', markets: saved.markets, frames: saved.policy.frames,
        favorites: [saved.selectedSymbol], config: saved.geometry, hunter: saved.policy, radar: saved.radarPolicy, structureWindows: windows, watched: saved.watch, journal: { events, snapshots, outcomes, radar, stability } })
    }
    void Promise.all([readRecords<SignalEvent>('events', 5000), readRecords<SignalSnapshot>('signals', 5000),
      readRecords<SignalOutcome>('outcomes', 5000), readRecords<RadarRecord>('radar', 15000),
      writes.current.then(() => readActiveLocks(Date.now() - 103 * Math.max(...latest.current.policy.frames.map(frameSeconds)) * 1000))])
      .then(([events, snapshots, outcomes, radar, stability]) => start(events, snapshots, outcomes, radar, stability))
      .catch((issue) => { if (!cancelled) { setError(String(issue)); setRunning(false) } })
    return () => { cancelled = true; worker.current?.postMessage({ type: 'stop' }) }
  }, [running, symbols, configKey, windows])

  const marketMap = useMemo(() => new Map(markets.map((market) => [market.symbol, market])), [markets])
  const { groups, duplicates, forecasts } = useMemo(() => {
    const result: Record<ScannerView, ScanRow[]> = { FORECAST: [], LEVELS: [], 'NEAR LEVEL': [], READY: [], BREAKOUT: [], RETEST: [] }
    const forecasts = new Map<string, NonNullable<ReturnType<typeof upcomingBreakout>>>()
    for (const rows of Object.values(entries)) for (const item of rows) {
      if (direction !== 'ALL' && direction !== item.direction) continue
      if (query && !item.symbol.includes(query.trim().toUpperCase())) continue
      const market = marketMap.get(item.symbol)
      const browserPrice = market?.exchangeAt && market.exchangeAt > (item.radar?.exchangeEventAt ?? item.updatedAt * 1000)
        && now - market.exchangeAt <= radarPolicy.ttlMs ? market.price : undefined
      if (running && item.levelScore >= policy.minNearQuality && item.level.touches >= policy.minTouches) {
        const estimate = upcomingBreakout(item, now, browserPrice)
        if (estimate) { forecasts.set(item.id, estimate); result.FORECAST.push(item) }
      }
      if (running && item.boundaryType === 'horizontal') {
        const candidate = browserPrice ? { ...item, livePrice: browserPrice,
          level: { ...item.level, ...distanceToBoundary(item, browserPrice, now / 1000) } } : item
        if (scannerLevel(candidate, policy, geometry, now)) result.LEVELS.push(candidate)
      }
      if (isPreBreakout(item) && item.radar) {
        if (now - item.radar.exchangeEventAt > radarPolicy.ttlMs) continue
        if (browserPrice) {
          const distance = boundaryDistance(item, browserPrice, market!.exchangeAt!)
          if (!beforeBoundaryCenter(item, browserPrice, market!.exchangeAt! / 1000)
            || distance.distanceATR > radarPolicy.limits.nearATR || distance.distanceATR - item.radar.distanceATR > radarPolicy.limits.retreatATR) continue
        }
      }
      const row = !item.radar && browserPrice ? { ...item, livePrice: browserPrice,
        level: { ...item.level, ...distanceToBoundary(item, browserPrice, now / 1000) } } : item
      const classified = qualifies(row, policy, now)
      if (!running && (classified === 'READY' || classified === 'NEAR LEVEL')) continue
      if (classified === 'READY' && radarPolicy.selection.enabled && (!row.radar?.selection || !market
        || marketRejections({ ...activityOf(market), direction: row.direction }, now, policy.minVolume, radarPolicy.selection).length)) continue
      if (classified) result[classified].push(row)
    }
    const duplicates: Partial<Record<(typeof hunterModes)[number], number>> = {}
    for (const stage of hunterModes) {
      const candidates = result[stage].length
      result[stage] = topSetups(result[stage], true, true, true)
      duplicates[stage] = candidates - result[stage].length
    }
    const rank = (row: ScanRow) => {
      const stored = row.signalId && aiRanks.get(row.signalId)
      return stored && now - stored.at < 30000 ? stored.probability : 0
    }
    result.LEVELS.sort((a, b) => a.level.distancePct - b.level.distancePct || b.levelScore - a.levelScore)
    result.READY.sort((a, b) => Number(b.boundaryType === 'horizontal') - Number(a.boundaryType === 'horizontal')
      || selectionPriority(b) - selectionPriority(a) || rank(b) - rank(a))
    result.FORECAST.sort((a, b) => forecasts.get(a.id)!.minutes - forecasts.get(b.id)!.minutes || b.levelScore - a.levelScore)
    const seen = new Set<string>()
    result.FORECAST = result.FORECAST.filter(row => {
      const key = row.symbol + ':' + row.direction
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    return { groups: result, duplicates, forecasts }
  }, [entries, marketMap, now, policy, radarPolicy, geometry, direction, query, running, aiRanks])
  const activity = useMemo(() => {
    const counts = { LONG: 0, SHORT: 0 }
    if (radarPolicy.selection.enabled) for (const market of markets) {
      const ticker = activityOf(market)
      for (const side of ['LONG', 'SHORT'] as const) {
        if (!marketRejections({ ...ticker, direction: side }, now, policy.minVolume, radarPolicy.selection).length) counts[side]++
      }
    }
    return counts
  }, [markets, now, policy.minVolume, radarPolicy.selection])
  const rows = groups[mode]
  const noticeVisible = notice && (isWarning(notice.status) ? running && entries[`${notice.symbol}:${notice.frame}`]?.some((row) =>
    row.id === notice.id && isWarning(row.status) && row.radar && now <= row.radar.validUntil)
    : notice.status === 'FALSE_BREAKOUT' ? now - (notice.observedAt ?? 0) < 60000 : breakoutCurrent(notice, now))
  const updatedSelection = selected && entries[`${selected.symbol}:${selected.frame}`]?.find((row) => selected.signalId ? row.signalId === selected.signalId : row.id === selected.id)
  const focused = mode === 'READY' ? groups.READY.find((row) => row.id === selected?.id) : updatedSelection
  const measurements = focused?.radar ? decisionMeasurements(focused.radar) : {}
  useEffect(() => {
    if (listMode !== 'signals' || !selected) return
    if (updatedSelection && updatedSelection !== selected) {
      onSelect(updatedSelection)
    } else if (mode === 'READY' && !focused && !selected.signalId) onSelectMarket(selected.symbol)
  }, [focused, updatedSelection, selected, onSelect, onSelectMarket, listMode, mode])
  useEffect(() => {
    if (!historyOpen) return
    let cancelled = false
    void writes.current.then(() => selected?.signalId ? readSignalLock(selected.signalId).then((record) => {
      if (!cancelled) setHistorySignal(record)
    }) : readRecords<SignalLock>('stability', 51, historyPage * 50).then((records) => {
      if (!cancelled) { setRecentSignals(records); setHistorySignal(undefined) }
    })).catch((error) => setError(String(error)))
    return () => { cancelled = true }
  }, [historyOpen, historyPage, selected?.signalId])
  const rowHeight = 70, start = Math.min(Math.max(0, rows.length - 1), Math.max(0, Math.floor(scroll / rowHeight) - 3))
  useLayoutEffect(() => {
    if (listMode !== 'signals' || mode !== 'READY' || !list.current) return
    const current = new Map(rows.slice(start, start + 32).flatMap((row) => row.radar ? [[row.radar.episodeId, row] as const] : []))
    const observer = new IntersectionObserver((entries) => {
      if (document.visibilityState !== 'visible') return
      const seen: RadarRecord[] = []
      for (const entry of entries) {
        if (!entry.isIntersecting) continue
        const row = current.get((entry.target as HTMLElement).dataset.episode ?? '')
        if (!row?.radar || Date.now() > row.radar.validUntil) continue
        const id = `${row.radar.episodeId}:${row.radar.stage}:display`
        if (displayed.current.has(id)) continue
        displayed.current.add(id)
        seen.push({ id, type: 'display', observedAt: Date.now(), row })
      }
      void appendRecords('radar', seen).catch((issue) => setError(String(issue)))
    }, { root: list.current })
    list.current.querySelectorAll('[data-episode]').forEach((node) => observer.observe(node))
    return () => observer.disconnect()
  }, [listMode, mode, rows, start])
  useEffect(() => {
    if (!noticeVisible || !notice?.radar || document.visibilityState !== 'visible') return
    const id = `${notice.radar.episodeId}:${notice.radar.stage}:toast`
    void appendRecords('radar', [{ id, type: 'delivery', channel: 'toast', observedAt: Date.now(), row: notice } satisfies RadarRecord])
      .catch((issue) => setError(String(issue)))
  }, [notice, noticeVisible])
  const current = (key: 'frames' | 'higherFrames', frame: string) => draft[key].includes(frame)
  const updateFrame = (key: 'frames' | 'higherFrames', frame: string) => setDraft((previous) => ({
    ...previous, [key]: previous[key].includes(frame) ? previous[key].filter((item) => item !== frame) : [...previous[key], frame],
  }))

  return <section className="hunter-workspace" aria-label="Сканер пробоїв">
    <header className="hunter-bar">
      <div className="hunter-modes" role="group" aria-label="Стадія">
        {scannerModes.map((item) => <button key={item} data-scanner-mode={item} aria-pressed={mode === item} onClick={() => { setMode(item); setListMode('signals'); setScroll(0) }}>{item === 'LEVELS' ? `Рівні · ${policy.minTouches}+ дот.` : modeLabels[item]} <b>{groups[item].length}</b></button>)}
      </div>
      <label>Напрямок <select value={direction} onChange={(e) => setDirection(e.target.value as typeof direction)}>
        <option value="ALL">Усі</option><option>LONG</option><option>SHORT</option>
      </select></label>
      <button disabled={!markets.length} onClick={() => { if (!running) setListMode('signals'); setRunning(!running) }}>{running ? 'Зупинити' : 'Сканувати всі пари'}</button>
      <button aria-expanded={configuring} onClick={() => setConfiguring((value) => !value)}>Налаштування</button>
      <button aria-pressed={showList} onClick={() => setShowList(!showList)}>Список</button>
      <button aria-pressed={showChart} onClick={() => setShowChart(!showChart)}>Графік</button>
      <button aria-pressed={showFlow} onClick={() => setShowFlow(!showFlow)}>Стакан і стрічка</button>
      <span className="hunter-feed">{connection} · {progress?.coveredPairs ?? 0}/{markets.length} пар</span>
    </header>
    <div className="scanner-progress" role="status" data-processing-lag={progress?.processingLagMs}
      data-radar-filters={progress?.radarDiagnostics && JSON.stringify(progress.radarDiagnostics)}
      data-qualified-near={groups['NEAR LEVEL'].length} data-qualified-early={groups.READY.length}
      data-duplicates={(duplicates['NEAR LEVEL'] ?? 0) + (duplicates.READY ?? 0)}
      data-lag-p50={progress?.lagP50} data-lag-p95={progress?.lagP95} data-queue={progress?.queue}
      data-closed-updates={progress?.closedUpdates} data-context-ready={progress?.contextReady}
      data-watch-count={progress?.watchCount} data-hot-count={progress?.hotCount}
      data-ws-connected={progress?.streamConnected} data-ws-total={progress?.streamTotal}
      data-rest-requests={progress?.requests} data-hot-lag-p95={progress?.hotLagP95} data-bootstrap-ms={progress?.bootstrapMs ?? undefined}>
      {running ? cooldown > now ? `Binance · пауза до ${new Date(cooldown).toLocaleTimeString('uk-UA')}`
        : progress ? `${progress.completed}/${progress.total} · помилок ${progress.failed}` : 'Завантаження закритих свічок…' : 'Сканування зупинено'}
      {radarPolicy.selection.enabled && <span className="activity-count" title="Пари, що пройшли добовий відбір до перевірки рівнів і підтиснення">Відбір за 24 год · LONG {activity.LONG} · SHORT {activity.SHORT}</span>}
      {running && <span>{windows.historyHours === 168 ? '7 днів' : `${windows.historyHours} год`} · {policy.minTouches}+ дот. · історія {progress?.historyCoverage?.complete ?? 0}/{markets.length}</span>}
      {marketError || error || storageError ? ` · ${marketError || error || 'Налаштування не збережено'}` : ''}
    </div>
    {configuring && <div className="hunter-settings">
      <fieldset className="activity-settings">
        <legend>Радар пробоїв · активні монети</legend>
        <label><input type="checkbox" checked={radarDraft.selection.enabled}
          onChange={(e) => setRadarDraft({ ...radarDraft, selection: { ...radarDraft.selection, enabled: e.target.checked } })} />
          Відбір за активністю та старшими таймфреймами</label>
        {radarDraft.selection.enabled && <>
          <p>LONG шукаємо серед лідерів зростання. SHORT — під час падіння або після зростання в заданому діапазоні. Перевага парам від 200–300 млн USDT.</p>
          <div className="scanner-filter-grid">
            {([['minTrades', 'Угод за 24 год, від'], ['leadersPct', 'Топ монет у зростанні, %'],
              ['growthMin', 'Зростання від, %'], ['growthMax', 'Зростання до, %'],
              ['cascadeAlt', 'Каскад альткоїнів до, %'], ['cascadeMajor', 'Каскад BTC та ETH до, %'],
              ['baseCloses', 'Закриттів 1m перед рівнем']] as const).map(([key, title]) =>
              <label key={key}>{title}<input type="number" min={key === 'baseCloses' ? 2 : 0}
                max={key === 'baseCloses' ? 5 : undefined} step="any" value={radarDraft.selection[key]}
                onChange={(e) => {
                  const value = e.target.valueAsNumber
                  if (Number.isFinite(value)) setRadarDraft({ ...radarDraft, selection: { ...radarDraft.selection, [key]: value } })
                }} /></label>)}
          </div>
        </>}
      </fieldset>
      <div className="scanner-filter-grid">
        {(Object.keys(labels) as (keyof typeof labels)[]).map((key) => <label key={key}>{labels[key]}
          <input type="number" min={key === 'minTouches' || key === 'minVolume' ? scannerHunterDefaults[key] : 0} step={key === 'minTouches' ? 1 : 'any'} value={draft[key]} onChange={(e) => {
            const value = e.target.valueAsNumber
            if (Number.isFinite(value)) setDraft((previous) => ({ ...previous, [key]: value }))
          }} />
        </label>)}
      </div>
      <div className="scanner-filter-grid">
        {([
          ['maxDistancePct', 'Відстань до пробою, %'], ['minLiquidity', 'Мінімум ліквідності з кожного боку, USDT'],
          ['ttlMs', 'Термін актуальності ціни, мс'], ['tickBuffer', 'Буфер підтвердження, тіки'], ['lateATR', 'Запізнілий вхід, ATR'],
        ] as const).map(([key, label]) => <label key={key}>{label}<input type="number" min="0" step="any" value={radarDraft[key]}
          onChange={(e) => { if (Number.isFinite(e.target.valueAsNumber)) setRadarDraft({ ...radarDraft, [key]: e.target.valueAsNumber }) }} /></label>)}
      </div>
      <details><summary>Обов’язкові фільтри Strict Breakout</summary>
        <div className="scanner-filter-grid">
          {(Object.keys(strictLimits) as (keyof typeof strictLimits)[]).map((key) => <label key={key}>{limitLabels[key]}
            <input type="number" min={strictLimits[key].min} max={strictLimits[key].max} step="any" value={radarDraft.limits[key]}
              onChange={(e) => { if (Number.isFinite(e.target.valueAsNumber)) setRadarDraft({ ...radarDraft, limits: { ...radarDraft.limits, [key]: e.target.valueAsNumber } }) }} />
          </label>)}
        </div>
      </details>
      <details><summary>Ваги оцінки підготовки</summary>
        <div className="scanner-filter-grid">
          {(Object.keys(radarDraft.weights) as (keyof typeof radarDraft.weights)[]).map((factor) => <label key={factor}>{radarFactorLabels[factor]}
            <input type="number" min="0" max="100" value={radarDraft.weights[factor]} onChange={(e) => {
              if (Number.isFinite(e.target.valueAsNumber)) setRadarDraft({ ...radarDraft, weights: { ...radarDraft.weights, [factor]: e.target.valueAsNumber } })
            }} /></label>)}
        </div>
      </details>
      <details><summary>Перевірка дотиків</summary>
        <div className="scanner-filter-grid">
          {(Object.keys(touchRanges) as (keyof typeof touchRanges)[]).map((key) => <label key={key}>{touchLabels[key]}
            <input type="number" min={touchRanges[key][0]} max={touchRanges[key][1]} step={key === 'independentBars' || key === 'touchATRPeriod' ? 1 : 'any'} value={touchDraft[key]}
              onChange={(event) => { const value = event.target.valueAsNumber; if (Number.isFinite(value)) setTouchDraft((old) => ({ ...old, [key]: value })) }} />
          </label>)}
        </div>
      </details>
      {(['frames', 'higherFrames'] as const).map((key) => <fieldset key={key}>
        <legend>{key === 'frames' ? 'Глобальний цикл' : 'Таймфрейми підтвердження рівня'}</legend>
        {scanFrames.map((frame) => <label key={frame}><input type="checkbox" checked={current(key, frame)}
          disabled={current(key, frame) && draft[key].length === 1} onChange={() => updateFrame(key, frame)} />{frame}</label>)}
      </fieldset>)}
      <details><summary>Сповіщення</summary>
        <label><input type="checkbox" checked={alertPolicy.enabled} onChange={(e) => setAlertPolicy({ ...alertPolicy, enabled: e.target.checked })} />Усі відповідні ситуації</label>
        {([['sound', 'Звук підготовки / пробою'], ['imminentSound', 'Звук впритул до межі']] as const).map(([key, label]) =>
          <label key={key}><input type="checkbox" checked={alertPolicy[key]} onChange={(e) => {
            if (e.target.checked) { audio.current ??= new AudioContext(); void audio.current.resume() }
            setAlertPolicy({ ...alertPolicy, [key]: e.target.checked })
          }} />{label}</label>)}
        <label>Напрямок <select value={alertPolicy.direction} onChange={(e) => setAlertPolicy({ ...alertPolicy, direction: e.target.value as typeof alertPolicy.direction })}>
          <option value="ALL">Усі</option><option>LONG</option><option>SHORT</option>
        </select></label>
        <label>Мін. оцінка <input type="number" min="0" max="100" value={alertPolicy.minimum}
          onChange={(e) => setAlertPolicy(decodeAlerts({ ...alertPolicy, minimum: e.target.valueAsNumber }))} /></label>
        {alertStages.map((stage) => <label key={stage}><input type="checkbox" checked={alertPolicy.stages.includes(stage)}
          onChange={(e) => setAlertPolicy({ ...alertPolicy, stages: e.target.checked ? [...alertPolicy.stages, stage] : alertPolicy.stages.filter((value) => value !== stage) })} />{statusLabels[stage] ?? stage}</label>)}
      </details>
      <details><summary>Діагностика відбору пробоїв</summary>
        {progress?.historyCoverage && <p>Повна історія {progress.historyCoverage.complete}/{progress.totalPairs} пар · перевірено {progress.historyCoverage.pairs} · свічки 1m {progress.historyCoverage.candles.toLocaleString('uk-UA')}/{progress.historyCoverage.expected.toLocaleString('uk-UA')} · помилки {progress.historyCoverage.errors}</p>}
        {progress?.radarDiagnostics ? <>
          <dl className="scanner-filter-grid">
            <dt>Знайдені рівні</dt><dd>{progress.radarDiagnostics.funnel.found}</dd>
            <dt>Валідні рівні</dt><dd>{progress.radarDiagnostics.funnel.valid}</dd>
            <dt>Відхилені рівні</dt><dd>{progress.radarDiagnostics.funnel.rejected}</dd>
            <dt>Наближення до рівня</dt><dd>{progress.radarDiagnostics.funnel.near}</dd>
            <dt>З підтвердженим підтисненням</dt><dd>{progress.radarDiagnostics.funnel.compression}</dd>
            <dt>Дублікати в поточних списках</dt><dd>{(duplicates['NEAR LEVEL'] ?? 0) + (duplicates.READY ?? 0)}</dd>
            <dt>Інвалідовані ситуації</dt><dd>{progress.radarDiagnostics.funnel.invalidated}</dd>
            <dt>Ранні сигнали до групування</dt><dd>{progress.radarDiagnostics.funnel.early}</dd>
          </dl>
          <p>За старим правилом близькості {progress.radarDiagnostics.legacyProximity.count} · відхилено перевіркою {progress.radarDiagnostics.legacyProximity.blocked}</p>
          {(Object.keys(funnelLabels) as (keyof typeof funnelLabels)[]).map((stage) => <details key={stage}>
            <summary>{funnelLabels[stage]}</summary>
            <ul>{[...(progress.radarDiagnostics?.stages[stage] ?? [])].sort((a, b) => b[1] - a[1]).map(([reason, count]) =>
              <li key={reason}>{rejectionLabels[reason]} · {count}</li>)}</ul>
          </details>)}
          <p>Епізодів {progress.radarDiagnostics.total} · у ранньому вікні {progress.radarDiagnostics.near} · пройшли {progress.radarDiagnostics.passed}</p>
          <table className="radar-filter-counts"><thead><tr><th>Причина</th><th>Усі</th><th>У ранньому вікні</th><th>Єдина причина у вікні</th></tr></thead>
            <tbody>{[...progress.radarDiagnostics.reasons].sort((a, b) => b.near - a.near || b.all - a.all).map((item) =>
              <tr key={item.reason}><td>{rejectionLabels[item.reason]}</td><td>{item.all}</td><td>{item.near}</td><td>{item.only}</td></tr>)}</tbody></table>
          <p>Підрахунок за останнім рішенням для кожного рівня. Один рівень може не пройти кілька фільтрів.</p>
        </> : <p>Дані з’являться після запуску сканування.</p>}
      </details>
      <details><summary>Вікна структури</summary>
        <div className="scanner-filter-grid">
          {([['historyHours', 'Історія, год', 24, 336], ['mediumHours', 'Структура, год', 1, 168],
            ['freshnessHours', 'Актуальність, год', 1, 168], ['setupHours', 'Формація, год', 1, 168],
            ['pressureMinutes', 'Підтиснення, хв', 1, 168], ['finalMinutes', 'Фінальна фаза, хв', 5, 30]] as const)
            .map(([key, label, min, max]) => <label key={key}>{label}
              <input type="number" min={min} max={max} defaultValue={windows[key]} onBlur={(event) => {
                const value = event.target.valueAsNumber
                if (Number.isInteger(value) && value >= min && value <= max && value !== windows[key]) setWindows({ ...windows, [key]: value })
                else event.target.value = String(windows[key])
              }} />
            </label>)}
        </div>
      </details>
      <details><summary>Час обробки радара</summary>
        <p>Пари з перевіреними свічками {progress?.coveredPairs ?? 0}/{markets.length} · активні рівні на {progress?.watchCount ?? 0} парах · швидкі потоки {progress?.hotCount ?? 0}</p>
        <p>WebSocket {progress?.streamConnected ?? 0}/{progress?.streamTotal ?? 0} · у черзі {progress?.queue ?? 0} · застарілі або на відновленні {progress?.staleModels ?? 0}/{progress?.total ?? 0} · оновлення {progress ? new Date(progress.at).toLocaleTimeString('uk-UA') : '—'}</p>
        <p>За p50 / p95 / p99, мс · біржа → клієнт {progress?.radarTiming?.transport.map((v) => v ?? '—').join(' / ') ?? '—'} · клієнт → аналіз {progress?.radarTiming?.processing.map((v) => v ?? '—').join(' / ') ?? '—'}</p>
        <p>Вибірка {progress?.radarTiming?.count ?? 0} · від’ємний зсув годинника {progress?.radarTiming?.skew ?? 0}</p>
      </details>
      <details onToggle={(event) => {
        if (event.currentTarget.open) void readRecords<RadarRecord>('radar', 15000)
          .then((records) => setRadarSummary(summarizeRadar(records, Date.now()))).catch((issue) => setError(String(issue)))
      }}>
        <summary>Журнал випередження</summary>
        {radarSummary && <>
          <p>Ранніх епізодів {radarSummary.algorithm.count} · показано на екрані {radarSummary.shown.count} · перетинів у журналі {radarSummary.inspected} · хибних пробоїв {radarSummary.errors}</p>
          <p>Випередження 1–10 хв · алгоритм {radarSummary.algorithm.lead1to10}/{radarSummary.algorithm.measured} · екран {radarSummary.shown.lead1to10}/{radarSummary.shown.measured} · запізнілих показів {radarSummary.shown.late}</p>
          <p>Обробка → екран / сповіщення, p50 / p95 / p99, мс · {radarSummary.renderMs.map((v) => v ?? '—').join(' / ')} · {radarSummary.notifyMs.map((v) => v ?? '—').join(' / ')}</p>
          <table><thead><tr><th>Хвилини</th><th>Перетини / оцінені</th><th>Незавершені</th><th>Невизначені</th></tr></thead>
            <tbody>{radarSummary.shown.horizons.map((item) => <tr key={item.horizon}><td>{item.horizon}</td>
              <td>{item.matched}/{item.mature}</td><td>{item.censored}</td><td>{item.unknown}</td></tr>)}</tbody></table>
        </>}
      </details>
      <button onClick={() => {
        const next = decodeHunter(draft), radar = decodeRadar(radarDraft)
        setPolicy(next); setDraft(next); setRadarPolicy(radar); setRadarDraft(radar)
        const validated = decodeScannerSettings({ config: touchDraft }).config
        setGeometry(validated); setTouchDraft(validated); setConfiguring(false)
      }}>Зберегти профіль</button>
      <button onClick={() => { setDraft(scannerHunterDefaults); setRadarDraft(scannerRadarDefaults); setTouchDraft(analysisConfig) }}>Початкові значення</button>
    </div>}
    <div className={`hunter-grid${showList ? '' : ' no-scanner-list'}${showChart ? '' : ' no-chart'}`}>
      <aside className="hunter-list" ref={sidebar} hidden={!showList}>
        <div className="hunter-list-tabs" role="group" aria-label="Ліва панель">
          <button aria-pressed={listMode === 'markets'} onClick={() => setListMode('markets')}>Пари</button>
          <button aria-pressed={listMode === 'signals'} onClick={() => setListMode('signals')}>Ситуації</button>
          <PanelFullscreen target={sidebar} title="Список на весь екран" />
        </div>
        <div className="hunter-panel-list" hidden={listMode !== 'markets'}>
          <MarketList markets={markets} selected={selectedSymbol} onSelect={(symbol) => { setSelected(null); onSelectMarket(symbol) }} />
        </div>
        {listMode === 'signals' && <>
        <div className="radar-row-decision">Монети {new Set(rows.map((row) => row.symbol)).size} · формації {rows.length}</div>
        {mode === 'FORECAST' && <p className="radar-row-decision">10 хв – 3 год. Експериментальна оцінка за поточним рухом, не гарантія пробою.</p>}
        <details className="radar-row-decision" onToggle={(event) => setHistoryOpen(event.currentTarget.open)}>
          <summary>Історія сигналів</summary>
          {!historySignal && <>
            {recentSignals.length ? <ul>{recentSignals.slice(0, 50).map((record) => <li key={record.id}>
            <button data-signal-id={record.id} onClick={() => setHistorySignal(record)}>{record.initial.symbol} · {record.initial.frame} · {record.initial.direction} · {historyTime(record.history[0].at)}</button>
            </li>)}</ul> : <p>На цій сторінці немає збережених сигналів.</p>}
            {historyPage > 0 && <button onClick={() => setHistoryPage(historyPage - 1)}>Новіші</button>}
            {recentSignals.length > 50 && <button onClick={() => setHistoryPage(historyPage + 1)}>Давніші</button>}
          </>}
          {historySignal && <>
            <p title={historySignal.id}>{historySignal.initial.symbol} · {historySignal.initial.frame} · {historySignal.initial.direction}</p>
            <p>Виявлено {historyTime(historySignal.history[0].at)} · рівень {formatPrice(historySignal.initial.level.low)}–{formatPrice(historySignal.initial.level.high)} · оцінка {historySignal.history[0].score ?? '—'}</p>
            {historySignal.initialReasons.length > 0 && <p>{historySignal.initialReasons.join(' · ')}</p>}
            <button onClick={() => { setHistorySignal(undefined); if (selected?.signalId) setSelected(null) }}>До списку сигналів</button>
            <ol aria-label="Зміни сигналу">{historySignal.history.map((entry, i) => <li key={i}>
              {historyTime(entry.at)} · {statusLabels[entry.status] ?? entry.status} · {entry.score ?? '—'}
              {entry.mark && ` · ${historyTime(entry.mark.at)} · ${formatPrice(entry.mark.price)}`}
              {entry.reason && ` · ${invalidations[entry.reason]}`}
            </li>)}</ol>
          </>}
        </details>
        <input aria-label="Знайти ситуацію" value={query} placeholder="Пошук за символом" onChange={(e) => { setQuery(e.target.value); setScroll(0) }} />
        {focused && (mode === 'LEVELS' || mode === 'READY' || mode === 'NEAR LEVEL') && <details className="radar-row-decision">
          <summary>Рішення · {focused.symbol}</summary>
          {focused.level.touchHistory && <p>Підтверджені незалежні дотики {focused.level.touchHistory.valid.length} · атаки {focused.level.touchHistory.attacks.length}
            {focused.level.touchHistory.pending && ' · тест триває'}</p>}
          {focused.radar ? <>
            <p>{rowReasons(focused)}</p>
            {focused.radar.selection && <p>
              {Number.isFinite(focused.quoteVolume) ? (focused.quoteVolume / 1e6).toFixed(1) : '—'} млн USDT · {focused.tradeCount?.toLocaleString('uk-UA') ?? '—'} угод за добу
              <br />Старші ТФ · {focused.radar.selection.higher.join(', ') || 'не підтверджено'}
              <br />Проторгівка · {focused.radar.selection.base} закр. 1m
              {focused.radar.selection.cascade && ` · каскад ${focused.radar.selection.gap?.toFixed(2)}%`}
              {focused.radar.selection.roundLevel && ' · кругла ціна'}
              <br />Попередні пробої з продовженням · {focused.radar.selection.samples
                ? `${focused.radar.selection.clean}/${focused.radar.selection.samples}, з них ${focused.radar.selection.cleanMajor} з 3+ дотиками · повернень ${focused.radar.selection.returns}` : 'замало даних'}
              {focused.radar.orderFlow && <><br />Щільність · {Math.round(focused.radar.orderFlow.wallUSDT).toLocaleString('uk-UA')} USDT</>}
            </p>}
            {focused.boundaryType === 'horizontal' && focused.structure?.evidence?.shelf && <p>Горизонтальна полиця · {focused.structure.evidence.shelf.attacks} недавні атаки</p>}
            <ul>{(Object.keys(requiredFilters) as (keyof typeof requiredFilters)[]).map((name) => {
              if (name === 'Рівень і проторгівка' && !focused.radar?.selection) return null
              const reasons: readonly RadarReason[] = requiredFilters[name]
              const failed = focused.radar!.rejected.filter((reason) => reasons.includes(reason))
              return <li key={name}>{name} · {failed.length ? failed.map((reason) => rejectionLabels[reason]).join(', ') : 'пройдено'}
                {measurements[name] && ` · ${measurements[name]}`}</li>
            })}</ul>
          </> : <p>Чекаємо живу оцінку підготовки.</p>}
        </details>}
        <div className="scanner-table-scroll" ref={list} onScroll={(e) => setScroll(e.currentTarget.scrollTop)}>
          {!rows.length && mode === 'FORECAST' && <p className="scanner-empty">{running ? 'Поки немає рівнів, які ціна може перетнути за 10 хв – 3 год.' : 'Запусти сканер, щоб знайти потенційні пробої.'}</p>}
          {!rows.length && mode !== 'FORECAST' && <p className="scanner-empty">{running && mode === 'READY' && radarPolicy.selection.enabled
            && !activity.LONG && !activity.SHORT ? 'Жодна пара не пройшла добовий відбір. Перевірені рівні доступні у вкладці «Рівні».'
            : running ? 'У цій стадії немає ситуацій за поточними порогами.' : 'Запустіть сканування ф’ючерсів.'}</p>}
          <div style={{ height: rows.length * rowHeight, position: 'relative' }}>
            {rows.slice(start, start + 32).map((row, i) => <button key={`${row.id}:${row.confirmed}`} className="scanner-table-row"
              title={`${row.formation} · ${formatPrice(row.level.price)}${isPreBreakout(row) ? ` · ${rowReasons(row)}` : ''}`}
              aria-pressed={row.signalId ? selected?.signalId === row.signalId : selected?.id === row.id} data-symbol={row.symbol} data-direction={row.direction} data-signal-id={row.signalId}
              data-boundary-type={row.boundaryType} data-model-id={row.id}
              data-edge={row.radar?.edge ?? edgeAt(row.level, row.direction, now / 1000)} data-zone-width={row.level.high - row.level.low} data-episode={row.radar?.episodeId}
              style={{ position: 'absolute', top: (start + i) * rowHeight, height: rowHeight }}
              onClick={() => { setSelected(row); onSelect(row) }}>
              <strong>{row.symbol} <span className={row.direction === 'LONG' ? 'positive' : 'negative'}>{row.direction}</span></strong>
              {mode === 'FORECAST' ? <>
                <span>Орієнтир: {forecasts.get(row.id)!.from}–{forecasts.get(row.id)!.to} хв</span>
                <small>Рівень {formatPrice(forecasts.get(row.id)!.edge)} · {forecasts.get(row.id)!.distancePct.toFixed(2)}% до межі · {row.level.touches} дот.</small>
              </> : mode === 'LEVELS' ? <>
                <span>{row.direction === 'LONG' ? 'Опір' : 'Підтримка'} · {formatPrice(row.level.price)} · {row.level.frame}</span>
                <small>{row.level.touches} дот. · {row.level.distancePct.toFixed(2)}% до межі{row.level.touchHistory?.pending && ' · тест триває'}</small>
              </> : <><span>{[...new Set([row.frame, ...(row.relatedFrames ?? [])])].join(' / ')} · {row.level.distancePct.toFixed(2)}% · {stageScore(row) == null ? formatPrice(row.level.price) : `${stageScore(row)!.toFixed(1)}/100`}</span>
              <small>{row.level.touches} дот. · {row.status === 'LATE' || row.confirmed ? statusLabels[row.status] ?? row.status : 'Попередній'} · {signalAge(row.signalId && row.firstDetectedAt !== undefined ? row.firstDetectedAt * 1000 : isWarning(row.status) ? row.radar!.warningAt ?? row.radar!.firstAt : breakoutEventAt(row) ?? row.signalTime * 1000, now)}
                {isWarning(row.status) && row.radar?.orderFlow?.supports && ' · Потік підтримує підхід'}
              </small></>}
            </button>)}
          </div>
        </div>
        </>}
      </aside>
      <div className="hunter-chart" hidden={!showChart}>{children(geometry, policy)}</div>
      <aside className="flow-column" hidden={!showFlow}>
      {assistant}
      <OrderFlowPanel key={selectedSymbol} symbol={selectedSymbol} tick={markets.find((market) => market.symbol === selectedSymbol)?.tickSize}
        enabled={showFlow || (running && radarPolicy.minLiquidity > 0)} visible={showFlow} onHide={() => setShowFlow(false)} />
      </aside>
    </div>
    {mode !== 'FORECAST' && noticeVisible && notice && <div className="scanner-notices hunter-notice" role="status">
      {notice.symbol} · {notice.frame} · {notice.direction} · {statusLabels[notice.status] ?? notice.status} · {formatPrice(notice.level.price)}
      {' · '}{new Date((notice.eventAt ?? notice.updatedAt) * 1000).toLocaleTimeString('uk-UA')} · {notice.formation}
      <button onClick={() => setNotice(null)}>Закрити</button>
    </div>}
  </section>
}
