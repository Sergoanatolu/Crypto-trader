import { publicJSON } from './analytics'
import { clearBookFacts, publishBookFacts } from './facts'
import { OrderBookSync, type DepthDelta, type DepthSnapshot } from './orderBookSync'

export function subscribeBookFacts(symbol: string) {
  let socket: WebSocket | undefined
  let snapshot: AbortController | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  let stopped = false, attempts = 0
  let book = new OrderBookSync()
  const connect = () => {
    const currentBook = new OrderBookSync()
    book = currentBook
    const connection = new WebSocket(`wss://fstream.binance.com/public/ws/${symbol.toLowerCase()}@depth@100ms`)
    const controller = new AbortController()
    socket = connection
    snapshot = controller
    connection.onopen = () => {
      void publicJSON(`/fapi/v1/depth?symbol=${encodeURIComponent(symbol)}&limit=1000`, controller.signal).then((value) => {
        if (controller.signal.aborted || connection.readyState !== WebSocket.OPEN) return
        currentBook.snapshot(value as DepthSnapshot)
      }).catch(() => { if (!controller.signal.aborted) connection.close() })
    }
    connection.onmessage = ({ data }) => {
      if (controller.signal.aborted) return
      try {
        currentBook.delta(JSON.parse(data) as DepthDelta)
        if (currentBook.ready) attempts = 0
      } catch {
        clearBookFacts(symbol)
        connection.close()
      }
    }
    connection.onerror = () => connection.close()
    connection.onclose = () => {
      controller.abort()
      if (stopped) return
      currentBook.ready = false
      clearBookFacts(symbol)
      retry = setTimeout(connect, Math.min(60000, 1000 * 2 ** Math.min(attempts++, 6)))
    }
  }
  connect()
  const timer = setInterval(() => {
    if (book.ready && Date.now() - book.lastEventAt < 5000) publishBookFacts(symbol, book.view())
    else clearBookFacts(symbol)
  }, 1000)
  return () => {
    stopped = true
    snapshot?.abort()
    clearTimeout(retry)
    clearInterval(timer)
    socket?.close()
    clearBookFacts(symbol)
  }
}
