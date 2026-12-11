import type { Bar } from '../levels.ts'
import { frameSeconds } from './config.ts'
import { atrSeries } from './math.ts'
import type { Direction, Setup } from './types.ts'

const horizon = 20
type Event = {
  index: number; direction: Direction; boundary: number; stop: number; atr: number
  score: number; strategy: string; alternatives?: { structure: number; volume: number }
}

function outcome(event: Event, bars: Bar[]) {
  const next = bars[event.index + 1]
  if (!next || event.index + horizon >= bars.length) return null
  const up = event.direction === 'LONG'
  const target = next.open + (up ? 1 : -1) * 2 * event.atr
  if (up ? next.open <= event.stop : next.open >= event.stop) return { success: false, ambiguous: false }
  for (let i = event.index + 1; i <= event.index + horizon; i++) {
    const bar = bars[i]
    const invalid = up ? bar.low <= event.stop : bar.high >= event.stop
    const profit = up ? bar.high >= target : bar.low <= target
    if (invalid || profit) return { success: !invalid && profit, ambiguous: invalid && profit }
  }
  return { success: false, ambiguous: false }
}

function interval(wins: number, n: number) {
  if (!n) return null
  const p = wins / n, z = 1.96, denominator = 1 + z * z / n
  const center = (p + z * z / (2 * n)) / denominator
  const margin = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / denominator
  return [Math.max(0, center - margin), Math.min(1, center + margin)]
}

export function validateBreakouts(events: Setup[], bars: Bar[], frame: string, atrPeriod: number) {
  const atr = atrSeries(bars, atrPeriod)
  const idx = new Map(bars.map((bar, index) => [bar.time + frameSeconds(frame), index]))
  const baseline: Event[] = []
  for (let index = horizon; index < bars.length; index++) {
    const prior = bars.slice(index - horizon, index)
    const high = Math.max(...prior.map((bar) => bar.high))
    const low = Math.min(...prior.map((bar) => bar.low))
    if (atr[index] <= 0) continue
    if (bars[index].close > high) baseline.push({ index, direction: 'LONG', boundary: high, stop: high, atr: atr[index], score: 0, strategy: 'donchian' })
    if (bars[index].close < low) baseline.push({ index, direction: 'SHORT', boundary: low, stop: low, atr: atr[index], score: 0, strategy: 'donchian' })
  }
  const confirmed: Event[] = []
  const seen = new Set<string>()
  for (const setup of events) {
    if (setup.status !== 'CONFIRMED' || seen.has(setup.id)) continue
    const index = idx.get(setup.updatedAt)
    const fixedATR = setup.price * setup.volatilityPct / 100
    if (index === undefined || !(fixedATR > 0)) continue
    seen.add(setup.id)
    const weighted = (emphasis: string[]) => {
      const factors = setup.confirmationFactors ?? setup.factors
      const max = factors.reduce((sum, factor) => sum + factor.weight * (emphasis.includes(factor.name) ? 1.5 : 1), 0)
      const points = factors.reduce((sum, factor) => sum + (factor.value ?? 0) * factor.weight * (emphasis.includes(factor.name) ? 1.5 : 1), 0)
      return max ? points / max : setup.confirmationScore ?? setup.breakoutScore
    }
    confirmed.push({ index, direction: setup.direction, atr: fixedATR, boundary: setup.level.price,
      stop: setup.scenario?.invalidation ?? (setup.direction === 'LONG' ? setup.level.low : setup.level.high),
      score: setup.confirmationScore ?? setup.breakoutScore, strategy: setup.strategy ?? 'level',
      alternatives: { structure: weighted(['level', 'compression', 'confluence']), volume: weighted(['volume', 'flow']) } })
  }

  const summarize = (rules: Event[], low: number, high: number) => {
    const sample = rules.filter((event) => event.index >= low && event.index + horizon < high)
      .map((event) => ({ event, result: outcome(event, bars)! }))
    const positive = sample.filter(({ result }) => result.success)
    return { sample, positive, n: sample.length, wins: positive.length,
      ambiguous: sample.filter(({ result }) => result.ambiguous).length,
      precision: sample.length ? positive.length / sample.length : null,
      interval95: interval(positive.length, sample.length) }
  }
  const metrics = (rules: Event[], low: number, high: number) => {
    const measured = summarize(rules, low, high), reference = summarize(baseline, low, high)
    const used = new Set<Event>()
    let matched = 0
    for (const { event } of reference.positive) {
      const hit = measured.positive.find(({ event: candidate }) => !used.has(candidate)
        && event.direction === candidate.direction && Math.abs(event.index - candidate.index) <= 3
        && Math.abs(event.boundary - candidate.boundary) <= event.atr)
      if (hit) { matched++; used.add(hit.event) }
    }
    return {
      signals: measured.n, wins: measured.wins, precision: measured.precision, interval95: measured.interval95,
      ambiguous: measured.ambiguous, baselineSignals: reference.n, baselineWins: reference.wins,
      baselinePrecision: reference.precision, recall: reference.wins ? matched / reference.wins : null,
      recallMatched: matched, recallInterval95: interval(matched, reference.wins),
      coverage: (high - low) > horizon ? measured.n / (high - low - horizon) : null,
    }
  }
  // Pick the score threshold on train only. Require support and favor the
  // Wilson lower bound over the raw proportion for small samples.
  const models = ['original', 'structure', 'volume'] as const
  const scoreOf = (event: Event, model: typeof models[number]) => model === 'original' ? event.score : event.alternatives?.[model] ?? event.score
  const calibrate = (end: number) => models.flatMap((model) => [0, 30, 40, 50, 60, 70].map((threshold) => {
    const sample = summarize(confirmed.filter((event) => scoreOf(event, model) >= threshold), 0, end)
    return { model, threshold, n: sample.n, lower: sample.interval95?.[0] ?? 0 }
  })).filter(({ n }) => n >= 10).sort((a, b) => b.lower - a.lower || a.threshold - b.threshold)[0]
    ?? { model: 'original' as const, threshold: 0, n: 0, lower: 0 }

  const trainEnd = Math.floor(bars.length * 0.5), validationEnd = Math.floor(bars.length * 0.75)
  const calibration = calibrate(trainEnd)
  const { model, threshold } = calibration
  const calibrated = confirmed.filter((event) => scoreOf(event, model) >= threshold)
  const ready = new Map<string, Setup>()
  const earlyEntries: Setup[] = []
  const leads: number[] = []
  let readyCount = 0
  for (const setup of events) {
    const index = idx.get(setup.updatedAt)
    if (index === undefined) continue
    if (setup.status === 'READY' && !ready.has(setup.id) && index + horizon < bars.length) {
      ready.set(setup.id, setup); earlyEntries.push(setup); readyCount++
    }
    const first = ready.get(setup.id)
    if (first && ['BREAKOUT', 'CONFIRMED', 'FALSE_BREAKOUT', 'INVALIDATED'].includes(setup.status)) {
      const lead = setup.updatedAt - first.updatedAt
      if (['BREAKOUT', 'CONFIRMED'].includes(setup.status) && lead >= 0 && lead <= horizon * frameSeconds(frame)) leads.push(lead / 60)
      ready.delete(setup.id)
    }
  }
  const referenceTest = summarize(baseline, validationEnd, bars.length).positive
  const coveredEarly = referenceTest.filter(({ event }) => earlyEntries.some((setup) => {
    const index = idx.get(setup.updatedAt)
    return index !== undefined && index >= validationEnd && index < event.index && event.index - index <= horizon
      && event.direction === setup.direction && Math.abs(event.boundary - setup.level.price) <= event.atr
  })).length
  return {
    definition: 'Next open, +2 fixed signal ATR before invalidation within 20 bars. Same-bar conflict counts as failure.',
    reference: 'Independent previous 20-bar high/low close break. Recall matches successful events within 3 bars and 1 ATR.',
    threshold, calibration, horizon, trainEnd: bars[trainEnd]?.time, validationEnd: bars[validationEnd]?.time,
    train: metrics(calibrated, 0, trainEnd), validation: metrics(calibrated, trainEnd, validationEnd),
    test: metrics(calibrated, validationEnd, bars.length),
    fixedTest: metrics(confirmed, validationEnd, bars.length),
    walkForward: [0.35, 0.5, 0.65].map((fraction) => {
      const start = Math.floor(bars.length * fraction), end = Math.min(validationEnd, Math.floor(bars.length * (fraction + 0.15)))
      const fold = calibrate(start)
      return { start: bars[start]?.time, end: bars[end]?.time, model: fold.model, threshold: fold.threshold,
        ...metrics(confirmed.filter((event) => scoreOf(event, fold.model) >= fold.threshold), start, end) }
    }),
    byStrategy: Object.fromEntries([...new Set(confirmed.map((event) => event.strategy))]
      .map((strategy) => [strategy, metrics(confirmed.filter((event) => event.strategy === strategy), validationEnd, bars.length)])),
    early: { readyCount, brokeInHorizon: leads.length, meanLeadMinutes: leads.length ? leads.reduce((sum, lead) => sum + lead, 0) / leads.length : null,
      referenceTestEvents: referenceTest.length, missedTestEvents: referenceTest.length - coveredEarly },
  }
}
