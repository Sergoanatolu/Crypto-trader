import { featureNames, type Example, type Pattern } from './patterns.ts'
import { outcome, predict, type Model } from './model.ts'
import type { MarketHistory } from './storage.ts'

const mean = (xs: number[]) => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? null
const fraction = (rows: Example[], test: (row: Example) => boolean) => rows.length ? rows.filter(test).length / rows.length : null
function groupsBy<T>(rows: T[], key: (row: T) => string) {
  const groups = new Map<string, T[]>()
  for (const row of rows) {
    const value = key(row), group = groups.get(value) ?? []
    group.push(row)
    groups.set(value, group)
  }
  return [...groups.entries()]
}
export function profile(rows: Example[]) {
  const crossed = rows.filter((row) => row.outcomes.at(-1)?.cross != null)
  const bins = (field: (row: Example) => string) => groupsBy(rows, field).map(([key, subset]) => ({
    key, count: subset.length, successful: subset.filter((row) => row.outcomes.at(-1)?.success != null).length,
  })).sort((a, b) => b.count - a.count)
  return { count: rows.length, crossing: fraction(rows, (row) => row.outcomes.at(-1)?.cross != null),
    success: fraction(crossed, (row) => row.outcomes.at(-1)?.success != null),
    falseBreak: fraction(crossed, (row) => row.outcomes.at(-1)?.falseBreak != null),
    rebound: fraction(rows, (row) => row.outcomes.at(-1)?.cross == null && row.outcomes.at(-1)?.rebound != null),
    moveATR: mean(crossed.map((row) => row.outcomes.at(-1)!.mfe)), adverseATR: mean(crossed.map((row) => row.outcomes.at(-1)!.mae)),
    lead: median(crossed.map((row) => row.outcomes.at(-1)!.cross!)),
    volatility: mean(rows.flatMap((row) => row.features[10] == null ? [] : [row.features[10]!])),
    correlation: mean(rows.flatMap((row) => row.features[14] == null ? [] : [row.features[14]!])),
    pullback: mean(rows.flatMap((row) => row.features[4] == null ? [] : [row.features[4]!])),
    directions: bins((row) => row.direction), frames: bins((row) => row.frame), boundaries: bins((row) => row.boundary),
    hours: bins((row) => String(new Date(row.at * 1000).getUTCHours())) }
}
const matchFields: [typeof featureNames[number], number][] = [['level', 20], ['touches', 3], ['distance', .5], ['pullback', .3],
  ['pressure', .25], ['atrRatio', .35], ['rvol', .8], ['atrPct', .5], ['space', 1.5], ['slope', .3], ['btcCorrelation', .5], ['delta', .5]]
export function similar(pattern: Pattern, examples: Example[]) {
  return examples.filter((row) => row.id !== pattern.id && row.at + 3600 <= pattern.at && row.direction === pattern.direction)
    .map((row) => {
      const common = matchFields.flatMap(([name, scale]) => {
        const i = featureNames.indexOf(name), a = pattern.features[i], b = row.features[i]
        return a == null || b == null ? [] : [Math.min(5, Math.abs(a - b) / scale)]
      })
      const distance = (mean(common) ?? Infinity) + Number(row.frame !== pattern.frame) * 0.2 + Number(row.boundary !== pattern.boundary) * 0.35
      return { row, similarity: common.length >= 6 ? Math.exp(-distance) : 0 }
    }).filter((entry) => entry.similarity >= .35).sort((a, b) => b.similarity - a.similarity).slice(0, 80)
}

export const paperDefaults = { balance: 10000, tradeRisk: .005, totalRisk: .02, maxOpen: 3, feeBps: 5, slippageBps: 3 }
export type PaperPolicy = typeof paperDefaults
export type Plan = { entry: number; stop: number; targets: number[]; costsBps: number; riskReward: number; expectancy: number }
export function plan(pattern: Pattern, forecast: ReturnType<typeof predict>, neighbours: Example[], policy = paperDefaults): Plan | null {
  if (!pattern.screenReady || forecast['10'] == null || forecast.continuation == null || forecast.falseBreak == null || neighbours.length < 30) return null
  const direction = pattern.direction === 'LONG' ? 1 : -1
  const crossed = neighbours.filter((row) => outcome(row, 'continuation') !== null)
  if (crossed.length < 20 || crossed.filter((row) => row.outcomes.at(-1)?.success != null).length < 5) return null
  const spread = pattern.features[20]
  if (spread === null) return null
  const cost = 2 * (policy.feeBps + policy.slippageBps) + spread * 100
  const max = pattern.features[11]
  const risk = (pattern.entry - pattern.stop) * direction + pattern.entry * cost / 1e4
  const reward = Math.min(2, max ?? 0) * pattern.atr - pattern.entry * cost / 1e4
  const expectancy = forecast.continuation * reward - (1 - forecast.continuation) * risk
  if (risk <= 0 || reward / risk < 1.2 || expectancy <= 0 || forecast.falseBreak >= 0.5 || max == null || max < 2.1) return null
  return { entry: pattern.entry, stop: pattern.stop, targets: [1, 2, Math.min(3, max)].map((multiple) => pattern.entry + direction * multiple * pattern.atr),
    riskReward: reward / risk, expectancy: expectancy / risk, costsBps: cost }
}

export type PaperTrade = { symbol: string; frame: string; direction: string; id: string; at: number; exit: number;
  pnl: number; risk: number; filled: number; exits: string[]; forecast: ReturnType<typeof predict>; model: string }
export function simulateTrade(row: Example, proposal: Plan, forecast: ReturnType<typeof predict>, model: string,
  funds: number, policy: PaperPolicy, funding: MarketHistory['funding']) : PaperTrade | null {
  const crossing = row.outcomes[3].cross
  if (crossing == null || !row.outcomes[3].confirmed) return null
  // Market execution on the open after observing a buffered close.
  const dir = row.direction === 'LONG' ? 1 : -1
  const evidence = row.bars.findIndex((bar, i) => i >= crossing - 1 && dir * (bar.close - proposal.entry) >= 0)
  const at = row.bars[evidence + 1]
  const observedVolume = row.bars[evidence]?.quoteVolume
  if (evidence < 0 || evidence >= 10 || !at || observedVolume === undefined
    || (at.open - proposal.entry) * dir > row.atr * .5 || (at.open - proposal.stop) * dir <= 0) return null
  const fee = policy.feeBps / 10000, slip = (policy.slippageBps + (row.features[20] ?? 0) * 50) / 10000
  const entry = at.open * (1 + dir * slip)
  const unitRisk = (entry - proposal.stop) * dir + entry * (fee * 2 + slip)
  const quantity = Math.min(funds * policy.tradeRisk / unitRisk, funds / entry, observedVolume * 0.001 / entry)
  if (!(quantity > 0)) return null
  let left = quantity, pnl = -entry * quantity * fee, time = at.time, target = 0
  const exits: string[] = []
  const close = (price: number, qty: number, reason: string, market: boolean) => {
    const execution = price * (market ? 1 - dir * slip : 1)
    pnl += qty * (dir * (execution - entry) - execution * fee)
    left -= qty
    exits.push(reason)
  }
  for (const bar of row.bars.slice(evidence + 1)) {
    time = bar.time + 60
    // Funding at the candle open applies before exits inside that candle.
    for (const item of funding) if (item.time >= bar.time && item.time < time && item.time > at.time) pnl -= left * bar.open * dir * item.rate
    const adverse = dir > 0 ? bar.low : bar.high, good = dir > 0 ? bar.high : bar.low
    if (dir * (adverse - proposal.stop) <= 0) {
      close(dir * (bar.open - proposal.stop) < 0 ? bar.open : proposal.stop, left, 'Стоп', true); break
    }
    while (target < proposal.targets.length && dir * (good - proposal.targets[target]) > 0
      && (bar.quoteVolume ?? 0) * .001 >= quantity / 3 * proposal.targets[target]) {
      close(proposal.targets[target], target === 2 ? left : quantity / 3, 'Ціль ' + (target + 1), false)
      target++
    }
    if (left <= 0) break
  }
  if (left > 0) close(row.bars.at(-1)!.close, left, 'Час позиції минув', true)
  return { id: row.id, frame: row.frame, symbol: row.symbol, direction: row.direction, at: at.time, exit: time,
    pnl, risk: quantity * unitRisk, filled: quantity, exits, forecast, model }
}

export function paperMetrics(trades: PaperTrade[], balance: number) {
  let equity = balance, peak = balance, drawdown = 0
  const wins = trades.filter((trade) => trade.pnl > 0), losses = trades.filter((trade) => trade.pnl < 0)
  const outcome: number[] = []
  for (const trade of [...trades].sort((a, b) => a.exit - b.exit)) {
    outcome.push(trade.pnl / equity)
    equity += trade.pnl; peak = Math.max(peak, equity); drawdown = Math.max(drawdown, (peak - equity) / peak)
  }
  const expectation = mean(trades.map((trade) => trade.pnl)), averageWin = mean(wins.map((trade) => trade.pnl)), averageLoss = mean(losses.map((trade) => trade.pnl))
  const returns = mean(outcome), variance = returns === null ? null : mean(outcome.map((value) => (value - returns) ** 2))
  const groups = (key: (trade: PaperTrade) => string) => groupsBy(trades, key).map(([key, list]) => ({
    key, trades: list.length, net: list.reduce((sum, trade) => sum + trade.pnl, 0) }))
  return { net: equity - balance, count: trades.length, drawdown, averageWin, averageLoss, expectation,
    winRate: trades.length ? wins.length / trades.length : null,
    profitFactor: losses.length ? wins.reduce((sum, row) => sum + row.pnl, 0) / -losses.reduce((sum, row) => sum + row.pnl, 0) : null,
    sharpePerTrade: variance && returns != null ? returns / Math.sqrt(variance) : null, symbols: groups((row) => row.symbol),
    frames: groups((row) => row.frame), directions: groups((row) => row.direction) }
}
export function batchPaper(rows: Example[], model: Model | undefined, funding: Map<string, MarketHistory>, policy: PaperPolicy) {
  const trades: PaperTrade[] = []
  if (model?.approved) for (const row of rows) {
    const estimate = predict(model, row.features)
    const neighbours = similar(row, rows).map((item) => item.row)
    const proposal = plan(row, estimate, neighbours, policy)
    if (!proposal) continue
    const pendingStart = row.at, open = trades.filter((item) => item.exit > pendingStart)
    const balance = policy.balance + trades.filter((item) => item.exit <= pendingStart).reduce((sum, item) => sum + item.pnl, 0)
    if (open.length >= policy.maxOpen || open.some((item) => item.symbol === row.symbol)
      || open.reduce((sum, item) => sum + item.risk, 0) + balance * policy.tradeRisk > balance * policy.totalRisk) continue
    const history = funding.get(row.symbol)
    if (!history || !history.funding.length || history.funding[0].time > row.at || history.checked / 1000 < row.at + 3600) continue
    const trade = simulateTrade(row, proposal, estimate, model.id, balance, policy, history.funding)
    if (trade) trades.push(trade)
  }
  return { trades, stats: paperMetrics(trades, policy.balance) }
}
