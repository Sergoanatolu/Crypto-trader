import type { LiveFacts } from '../market/facts.ts'
import { runBacktest, type Execution, type Funding } from './backtest.ts'
/// <reference lib="webworker" />
import { analyzeMarket, replaySignals } from './engine.ts'
import { analysisConfig, type AnalysisConfig } from './config.ts'
import type { AnalysisInput } from './types.ts'
import type { ScanMarket } from './types.ts'
import { runSession, type ScanCommand } from './scanSession.ts'
type Command = { type: 'analyze' | 'replay' | 'backtest'; id: number; input: AnalysisInput; config?: AnalysisConfig; execution?: Execution; funding?: Funding[] } | ScanCommand | { type: 'stop' } | { type: 'markets'; markets: ScanMarket[] } | { type: 'facts'; facts: LiveFacts } | { type: 'watch'; ids: string[] }
let controller = new AbortController()
let session: ScanCommand | undefined
let onQuotes: ((markets: ScanMarket[]) => void) | undefined
const liveFacts = new Map<string, LiveFacts>()
const liveMarkets = new Map<string, ScanMarket>()
self.onmessage = (event: MessageEvent<Command>) => {
  const command = event.data
  if (command.type === 'watch') { if (session) session.watched = command.ids; return }
  if (command.type === 'facts') { liveFacts.set(command.facts.symbol, command.facts); return }
  if (command.type === 'markets') {
    const changed: ScanMarket[] = []
    for (const market of command.markets) {
      if (market.exchangeAt && market.exchangeAt !== liveMarkets.get(market.symbol)?.exchangeAt) changed.push(market)
      liveMarkets.set(market.symbol, market)
    }
    onQuotes?.(changed)
    return
  }
  if (command.type === 'analyze' || command.type === 'replay' || command.type === 'backtest') {
    try { postMessage({ type: command.type, id: command.id, result: command.type === 'analyze' ? analyzeMarket(command.input, command.config ?? analysisConfig) : command.type === 'replay' ? replaySignals(command.input, command.config ?? analysisConfig) : runBacktest(command.input.symbol, command.input.frame, command.input.bars, command.config ?? analysisConfig, command.execution, command.funding, command.input.hunterPolicy, command.input.higherSeries) }) }
    catch (error) { postMessage({ type: 'analysisError', id: command.id, message: String(error) }) }
    return
  }
  controller.abort(); controller = new AbortController()
  onQuotes = undefined
  session = command.type === 'start' ? command : undefined
  if (command.type === 'start') { liveMarkets.clear(); command.markets.forEach((m) => liveMarkets.set(m.symbol, m)); void runSession(command, controller.signal, postMessage, liveMarkets, liveFacts, (listener) => { onQuotes = listener }).catch((error) => { if (error?.name !== 'AbortError') postMessage({ type: 'error', message: String(error) }) }) }
}
