import { validateBreakouts } from './validation.ts'
import type { Bar } from '../levels.ts'
import type { AnalysisConfig } from './config.ts'
import { analysisConfig, frameSeconds, modelConfig } from './config.ts'
import { applyHunter, hunterDefaults, type HunterPolicy } from "./hunter.ts"
import type { AnalysisInput, Direction, Setup } from './types.ts'
import { replaySignals } from './engine.ts'
import { runtimeConfig, signalKey } from './runtime.ts'
import { SignalLedger } from './journal.ts'
import { measureOutcome } from './outcomes.ts'
import { validateBars } from './math.ts'
export const defaultExecution = { entryStatus: 'BREAKOUT', feeBps: 5, slippageBps: 3, notional: 1000, initialEquity: 10000, targetATR: 2, stopATRBuffer: 0.25, maxHoldingBars: 48, trainFraction: 0.7 }
export type Execution = typeof defaultExecution
export type Funding = { time: number; rate: number }
export type Trade = { id: string; symbol: string; frame: string; formation: string; direction: Direction; scoreBand: string; regime: string; enteredAt: number; exitedAt: number; entry: number; exit: number; stop: number; target: number; gross: number; fees: number; funding: number | null; net: number; reason: 'SL' | 'TP' | 'TIME' | 'END'; mfePct: number; maePct: number; targetMinutes: number | null; invalidationMinutes: number | null; returns: Record<string, number | null> }
export function historicalRegime(bars: Bar[], decision: number, frame: string, config = modelConfig.regime) {
  const known = bars.filter((b) => b.time + frameSeconds(frame) <= decision).slice(-config.slowBars)
  if (known.length < config.slowBars) return 'N/A'
  const fast = known.slice(-config.fastBars).reduce((sum, b) => sum + b.close, 0) / config.fastBars
  const slow = known.reduce((sum, b) => sum + b.close, 0) / config.slowBars
  const difference = slow > 0 ? (fast / slow - 1) * 100 : 0
  return difference > config.thresholdPct ? 'Local uptrend' : difference < -config.thresholdPct ? 'Local downtrend' : 'Local range'
}
export function simulate(events: Setup[], bars: Bar[], execution: Execution = defaultExecution, funding?: Funding[], regimeConfig = modelConfig.regime): Trade[] {
  if (![execution.feeBps, execution.slippageBps, execution.notional, execution.initialEquity, execution.targetATR, execution.stopATRBuffer, execution.maxHoldingBars].every(Number.isFinite) || execution.feeBps < 0 || execution.slippageBps < 0 || execution.notional <= 0 || execution.initialEquity <= 0 || execution.targetATR <= 0 || execution.stopATRBuffer < 0 || execution.maxHoldingBars < 1) throw new Error('Invalid execution parameters')
  const trades: Trade[] = [], used = new Set<string>(); let availableAt = -Infinity
  for (const signal of [...events].sort((a, b) => a.updatedAt - b.updatedAt)) {
    if (signal.status !== execution.entryStatus || !signal.confirmed || signal.updatedAt < availableAt || used.has(signalKey(signal))) continue
    const index = bars.findIndex((b) => b.time >= signal.updatedAt)
    if (index < 0) continue
    const sign = signal.direction === 'LONG' ? 1 : -1, atr = signal.price * signal.volatilityPct / 100
    if (!(atr > 0)) continue
    const entry = bars[index].open * (1 + sign * execution.slippageBps / 10000)
    const stop = signal.direction === 'LONG' ? signal.level.low - atr * execution.stopATRBuffer : signal.level.high + atr * execution.stopATRBuffer
    const target = entry + sign * atr * execution.targetATR
    if (sign * (entry - stop) <= 0) continue
    const last = Math.min(bars.length - 1, index + Math.floor(execution.maxHoldingBars) - 1)
    let exit = bars[last].close, end = last, reason: Trade['reason'] = last === bars.length - 1 ? 'END' : 'TIME', favorable = 0, adverse = 0
    for (let i = index; i <= last; i++) {
      const b = bars[i]
      favorable = Math.max(favorable, sign > 0 ? b.high - entry : entry - b.low)
      adverse = Math.max(adverse, sign > 0 ? entry - b.low : b.high - entry)
      const sl = sign > 0 ? b.low <= stop : b.high >= stop, tp = sign > 0 ? b.high >= target : b.low <= target
      // Both touched: SL first. Gaps through the stop fill at the worse open.
      if (sl) { exit = sign > 0 ? Math.min(stop, b.open) : Math.max(stop, b.open); end = i; reason = 'SL'; break }
      if (tp) { exit = target; end = i; reason = 'TP'; break }
    }
    exit *= 1 - sign * execution.slippageBps / 10000
    const quantity = execution.notional / entry, gross = quantity * sign * (exit - entry), fees = quantity * (entry + exit) * execution.feeBps / 10000
    const exitedAt = bars[end].time + frameSeconds(signal.frame)
    const fundingCost = funding ? funding.filter((f) => f.time > bars[index].time && f.time <= exitedAt && (f.time <= bars[end].time || sign * f.rate >= 0)).reduce((sum, f) => sum + sign * execution.notional * f.rate, 0) : null
    const returns: Record<string, number | null> = {}
    for (const minute of [5, 15, 30, 60, 240]) {
      const at = bars[index].time + minute * 60, candle = bars.find((b) => b.time + frameSeconds(signal.frame) === at)
      returns[String(minute)] = candle ? sign * (candle.close - entry) / entry * 100 : null
    }
    trades.push({ id: signal.id, symbol: signal.symbol, frame: signal.frame, formation: signal.formation, direction: signal.direction, scoreBand: `${Math.floor(signal.breakoutScore / 10) * 10}–${Math.floor(signal.breakoutScore / 10) * 10 + 9}`, regime: historicalRegime(bars, signal.updatedAt, signal.frame, regimeConfig), enteredAt: bars[index].time, exitedAt, entry, exit, stop, target, gross, fees, funding: fundingCost, net: gross - fees - (fundingCost ?? 0), reason, mfePct: favorable / entry * 100, maePct: adverse / entry * 100, targetMinutes: reason === 'TP' ? (exitedAt - bars[index].time) / 60 : null, invalidationMinutes: reason === 'SL' ? (exitedAt - bars[index].time) / 60 : null, returns })
    used.add(signalKey(signal)); availableAt = exitedAt
  }
  return trades
}
export function performanceMetrics(trades: Trade[], initialEquity = 10000) {
  const wins = trades.filter((t) => t.net > 0), profit = wins.reduce((s, t) => s + t.net, 0), loss = -trades.filter((t) => t.net < 0).reduce((s, t) => s + t.net, 0)
  let equity = initialEquity, peak = initialEquity, drawdown = 0
  for (const trade of trades) { equity += trade.net; peak = Math.max(peak, equity); drawdown = Math.max(drawdown, (peak - equity) / peak * 100) }
  const net = trades.reduce((s, t) => s + t.net, 0), n = trades.length
  return { count: n, winRate: n ? wins.length / n * 100 : null, profitFactor: loss ? profit / loss : null, expectancy: n ? net / n : null, maximumDrawdownPct: drawdown, net, mfePct: n ? trades.reduce((s, t) => s + t.mfePct, 0) / n : null, maePct: n ? trades.reduce((s, t) => s + t.maePct, 0) / n : null, targetRate: n ? trades.filter((t) => t.reason === 'TP').length / n * 100 : null, fundingComplete: trades.every((t) => t.funding !== null) }
}
export function runBacktest(symbol: string, frame: string, bars: Bar[], cfg: AnalysisConfig = analysisConfig, execution: Execution = defaultExecution, funding?: Funding[], hunter: HunterPolicy = hunterDefaults, higherSeries: AnalysisInput["higherSeries"] = []) {
  cfg = applyHunter(cfg, hunter)
  if (!(execution.trainFraction > 0 && execution.trainFraction < 1)) throw new Error('Train fraction must be between 0 and 1')
  const closed = bars.filter((b) => (b.time + frameSeconds(frame)) * 1000 <= Date.now())
  const issues = validateBars(closed, frameSeconds(frame))
  if (closed.length < cfg.minHistory || issues.length) throw new Error(`Backtest unavailable: ${issues.join(', ') || 'insufficient history'}`)
  const events = replaySignals({ symbol, frame, bars: closed, hunterPolicy: hunter, higherSeries }, cfg), split = Math.floor(closed.length * execution.trainFraction), cut = closed[split]?.time ?? Infinity
  const trades = simulate(events, closed, execution, funding, cfg.model.regime)
  const ledger = new SignalLedger(), snapshots = events.flatMap((event) => ledger.ingest([event], cfg, event.updatedAt * 1000).snapshots)
  const signalOutcomes = snapshots.map((s) => measureOutcome(s, closed, (closed.at(-1)!.time + frameSeconds(frame)) * 1000))
  const groups: Record<string, ReturnType<typeof performanceMetrics>> = {}
  for (const key of ['formation', 'direction', 'symbol', 'frame', 'scoreBand', 'regime'] as const) for (const value of new Set(trades.map((t) => t[key]))) groups[`${key}:${value}`] = performanceMetrics(trades.filter((t) => t[key] === value), execution.initialEquity)
  const breaks = new Map<string, Setup>(); events.filter((e) => e.status === 'BREAKOUT').forEach((e) => { if (!breaks.has(e.id)) breaks.set(e.id, e) })
  const eligible = [...breaks.values()].filter((e) => e.updatedAt + 3600 <= (closed.at(-1)?.time ?? 0))
  const falseCount = eligible.filter((e) => events.some((later) => later.id === e.id && later.status === 'FALSE_BREAKOUT' && later.updatedAt > e.updatedAt && later.updatedAt <= e.updatedAt + 3600)).length
  return { version: runtimeConfig.version, symbol, frame, source: { provider: 'Binance Futures OHLCV', from: closed[0].time, to: closed.at(-1)!.time, candles: closed.length }, execution, config: cfg, hunterPolicy: hunter, context: higherSeries.map((series) => ({ frame: series.frame, closedBars: series.bars.length })), research: validateBreakouts(events, closed, frame, cfg.atrPeriod), splitAt: cut, events, snapshots, signalOutcomes, trades, metrics: performanceMetrics(trades, execution.initialEquity), train: performanceMetrics(simulate(events.filter((e) => e.updatedAt < cut), closed.slice(0, split), execution, funding, cfg.model.regime), execution.initialEquity), validation: performanceMetrics(simulate(events.filter((e) => e.updatedAt >= cut), closed, execution, funding, cfg.model.regime), execution.initialEquity), falseBreakoutRate: eligible.length ? falseCount / eligible.length * 100 : null, falseBreakoutSample: eligible.length, groups, caveats: ['OHLC bar resolution; SL first if TP/SL both touched; MFE/MAE are bar-based upper bounds.', 'Current listed symbol universe has survivorship bias. No historical book/OI/CVD are imputed.', funding ? 'Funding uses historical rates and constant entry notional approximation.' : 'Funding unavailable: net excludes funding, not a fully funded trading result.', 'Fixed initial hypotheses; validation data are not used to optimize parameters.'] }
}
export function toCSV(rows: Record<string, unknown>[]) {
  const keys = [...new Set(rows.flatMap(Object.keys))], quote = (v: unknown) => `"${String(v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : v).replace(/"/g, '""')}"`
  return [keys.map(quote).join(','), ...rows.map((row) => keys.map((key) => quote(row[key])).join(','))].join('\r\n')
}
