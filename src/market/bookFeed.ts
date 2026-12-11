import { publicJSON } from './analytics'
import { clearBookFacts, publishBookFacts } from './facts'
import { OrderBookSync, type BookView, type DepthDelta, type DepthSnapshot } from './orderBookSync'
import { DensityTracker, parseAggTrade, type AggTrade, type DensityChange } from './orderFlow'

type Flow = ReturnType<DensityTracker['observe']>
export type BookScreen = {
  symbol: string; book: BookView | null; flow: Flow | null; changes: DensityChange[]
  trades: AggTrade[]; delta: number | null; cvd: number | null; tapeLive: boolean; at: number
}

let nextSnapshot = 0
const retryIn = (attempt: number) => Math.min(60000, 1000 * 2 ** Math.min(attempt, 6))
const DETAIL_LIMIT = 1000
const CANDIDATE_LIMIT = 100
const BOOK_MAX_AGE = 5000
const TAPE_MAX_AGE = 5000

export function subscribeBookFacts(symbol: string, options: { detail?: boolean; minimum?: () => number; render?: (screen: BookScreen) => void } = {}) {
  const market = symbol.toLowerCase(), tracker = new DensityTracker()
  let stopped = false, book = new OrderBookSync(), depthAttempts = 0, tradeAttempts = 0
  let depthSocket: WebSocket | undefined, tapeSocket: WebSocket | undefined, snapshot: AbortController | undefined
  let depthRetry: ReturnType<typeof setTimeout>, tradeRetry: ReturnType<typeof setTimeout>, launch: ReturnType<typeof setTimeout>
  let flow: Flow | null = null, lastFlowAt = 0, lastTradeAt = 0, lastTradeId: number | undefined, cvd = 0
  let depthStartedAt = 0
  let trades: AggTrade[] = [], changes: DensityChange[] = [], rolling: { at: number; signed: number }[] = []
  const resetTape = () => {
    lastTradeAt = 0; lastTradeId = undefined; cvd = 0; trades = []; rolling = []
    flow = null; lastFlowAt = 0; tracker.disconnect()
  }
  const connectDepth = () => {
    const current = new OrderBookSync(), controller = new AbortController()
    depthStartedAt = Date.now()
    book = current; snapshot = controller
    const connection = new WebSocket(`wss://fstream.binance.com/public/ws/${market}@depth@${options.detail ? '100ms' : '250ms'}`)
    depthSocket = connection
    connection.onopen = () => {
      const loadSnapshot = () => {
        if (stopped || controller.signal.aborted) return
        const wait = nextSnapshot - Date.now()
        if (wait > 0) { launch = setTimeout(loadSnapshot, wait); return }
        nextSnapshot = Date.now() + 1500
        void publicJSON(`/fapi/v1/depth?symbol=${encodeURIComponent(symbol)}&limit=${options.detail ? DETAIL_LIMIT : CANDIDATE_LIMIT}`, controller.signal).then((value) => {
          if (!controller.signal.aborted && connection.readyState === WebSocket.OPEN) current.snapshot(value as DepthSnapshot)
        }).catch(() => { if (!controller.signal.aborted) connection.close() })
      }
      loadSnapshot()
    }
    connection.onmessage = ({ data }) => {
      if (controller.signal.aborted) return
      try {
        const update = JSON.parse(data) as DepthDelta & { s?: string }
        if (update.s && update.s !== symbol) return
        current.delta(update)
        if (current.ready) depthAttempts = 0
      } catch { current.ready = false; clearBookFacts(symbol); connection.close() }
    }
    connection.onerror = () => connection.close()
    connection.onclose = () => {
      controller.abort()
      clearTimeout(launch)
      if (stopped) return
      current.ready = false
      tracker.resetBook(); flow = null; lastFlowAt = 0; changes = []
      clearBookFacts(symbol)
      depthRetry = setTimeout(connectDepth, retryIn(depthAttempts++))
    }
  }
  const connectTape = () => {
    const connection = new WebSocket(`wss://fstream.binance.com/market/ws/${market}@aggTrade`)
    tapeSocket = connection
    connection.onopen = () => tracker.connect(Date.now())
    connection.onmessage = ({ data }) => {
      if (stopped || tapeSocket !== connection) return
      try {
        const raw = JSON.parse(data)
        if (raw.s && raw.s !== symbol) return
        const trade = parseAggTrade(raw)
        if (!trade || (lastTradeId !== undefined && trade.id <= lastTradeId)) return
        if (lastTradeId !== undefined && trade.id !== lastTradeId + 1) {
          resetTape(); tracker.connect(trade.at)
          clearBookFacts(symbol)
        }
        if (!tracker.add(trade)) return
        lastTradeId = trade.id; lastTradeAt = Date.now(); tradeAttempts = 0
        const signed = (trade.side === 'buy' ? 1 : -1) * trade.price * trade.quantity
        cvd += signed
        rolling.push({ at: lastTradeAt, signed })
        trades.push(trade)
        if (trades.length > 400) trades = trades.slice(-300)
      } catch { connection.close() }
    }
    connection.onerror = () => connection.close()
    connection.onclose = () => {
      if (stopped) return
      resetTape(); clearBookFacts(symbol)
      tradeRetry = setTimeout(connectTape, retryIn(tradeAttempts++))
    }
  }
  connectDepth(); connectTape()
  let view: BookView | null = null, version = -1
  const timer = setInterval(() => {
    const now = Date.now()
    if (depthSocket?.readyState === WebSocket.OPEN && now - Math.max(depthStartedAt, book.lastEventAt) >= 20000) depthSocket.close()
    const tapeLive = lastTradeAt > 0 && now - lastTradeAt <= TAPE_MAX_AGE
    if (book.ready && now - book.lastEventAt <= BOOK_MAX_AGE) {
      if (book.lastId !== version || !view) { view = book.view(); version = book.lastId }
      if (now - lastFlowAt >= 1000) {
        flow = tracker.observe(view, now, options.minimum?.(), tapeLive)
        changes = [...flow.changes, ...changes].slice(0, 30)
        publishBookFacts(symbol, view, flow, tapeLive)
        lastFlowAt = now
      }
    } else {
      view = null; version = -1; flow = null; lastFlowAt = 0; changes = []; tracker.resetBook()
      clearBookFacts(symbol)
    }
    rolling = rolling.filter((trade) => now - trade.at <= 10000)
    options.render?.({ symbol, book: view, flow, changes, trades: trades.slice(-300),
      delta: tapeLive ? rolling.reduce((sum, item) => sum + item.signed, 0) : null,
      cvd: tapeLive ? cvd : null, tapeLive, at: now })
  }, options.detail ? 200 : 1000)
  return () => {
    stopped = true
    snapshot?.abort()
    clearTimeout(depthRetry); clearTimeout(tradeRetry); clearTimeout(launch); clearInterval(timer)
    depthSocket?.close(); tapeSocket?.close(); clearBookFacts(symbol)
  }
}
