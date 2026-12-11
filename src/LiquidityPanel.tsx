import { publishBookFacts } from './market/facts'
import { useEffect, useRef, useState } from 'react'
import { OrderBookSync } from './market/orderBookSync'
import type { BookView, DepthDelta, DepthSnapshot, WallEvent } from './market/orderBookSync'
import { publicJSON, finite } from './market/analytics'
type HeatFrame = { time: number; view: BookView }
export function LiquidityPanel({ symbol }: { symbol: string }) {
  const [book, setBook] = useState<BookView | null>(null), [frames, setFrames] = useState<HeatFrame[]>([]), [walls, setWalls] = useState<WallEvent[]>([])
  const [error, setError] = useState(''), [state, setState] = useState('Підключення…'), [now, setNow] = useState(Date.now)
  const [liquidations, setLiquidations] = useState<{ time: number; side: string; price: number | null; quantity: number | null }[]>([])
  const [liquidationState, setLiquidationState] = useState('Підключення…')
  const canvas = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const controller = new AbortController(); let stopped = false, socket: WebSocket, liquidationsSocket: WebSocket, retry: ReturnType<typeof setTimeout>, liquidationRetry: ReturnType<typeof setTimeout>, attempts = 0, current = new OrderBookSync()
    const connect = () => {
      if (stopped) return
      current = new OrderBookSync(); setBook(null); setState('Синхронізація snapshot + delta…')
      socket = new WebSocket(`wss://fstream.binance.com/public/ws/${symbol.toLowerCase()}@depth@100ms`)
      socket.onopen = () => { void publicJSON(`/fapi/v1/depth?symbol=${symbol}&limit=1000`, controller.signal).then((value) => { if (!stopped) { current.snapshot(value as DepthSnapshot); if (current.ready) { setState('Потік синхронізовано'); setError('') } } }).catch((e) => { if (!stopped) { setError(String(e)); socket.close() } }) }
      socket.onmessage = ({ data }) => { try { current.delta(JSON.parse(data) as DepthDelta); if (current.ready) { attempts = 0; setState('Потік синхронізовано'); setError('') } } catch (e) { setError(String(e)); socket.close() } }
      socket.onerror = () => socket.close()
      socket.onclose = () => { if (!stopped) { setState('Розрив; повторна синхронізація…'); setBook(null); retry = setTimeout(connect, Math.min(60000, 1000 * 2 ** Math.min(attempts++, 6))) } }
    }
    const connectLiquidations = () => {
      if (stopped) return
      liquidationsSocket = new WebSocket(`wss://fstream.binance.com/market/ws/${symbol.toLowerCase()}@forceOrder`)
      liquidationsSocket.onopen = () => setLiquidationState('Потік підключено; дані неповні')
      liquidationsSocket.onmessage = ({ data }) => { try { const value = JSON.parse(data), order = value.o; if (order) setLiquidations((all) => [...all, { time: Number(value.E), side: order.S, price: finite(order.ap), quantity: finite(order.z) }].slice(-100)) } catch { setError('Некоректна подія ліквідації') } }
      liquidationsSocket.onerror = () => liquidationsSocket.close()
      liquidationsSocket.onclose = () => { if (!stopped) { setLiquidationState('Перепідключення…'); liquidationRetry = setTimeout(connectLiquidations, 5000) } }
    }
    connect(); connectLiquidations()
    const timer = setInterval(() => {
      setNow(Date.now())
      if (current.ready && Date.now() - current.lastEventAt < 5000) { const view = current.view(); publishBookFacts(symbol, view); setBook(view); setWalls([...current.walls]); setFrames((all) => [...all, { time: Date.now(), view: { ...view, bids: view.bids.slice(0, 60), asks: view.asks.slice(0, 60) } }].slice(-300)) } else setBook(null)
    }, 1000)
    return () => { stopped = true; controller.abort(); clearTimeout(retry); clearTimeout(liquidationRetry); clearInterval(timer); socket?.close(); liquidationsSocket?.close() }
  }, [symbol])
  useEffect(() => {
    const element = canvas.current, ctx = element?.getContext('2d'); if (!element || !ctx || !frames.length) return
    const w = element.clientWidth, h = 360, dpr = devicePixelRatio || 1; element.width = w * dpr; element.height = h * dpr; ctx.scale(dpr, dpr); ctx.fillStyle = '#101714'; ctx.fillRect(0, 0, w, h)
    const prices = frames.flatMap((f) => [...f.view.bids, ...f.view.asks].map(([p]) => p)), low = Math.min(...prices), high = Math.max(...prices)
    if (!(high > low)) return
    frames.forEach((frame) => {
      const span = Math.min(300000, Math.max(30000, Date.now() - frames[0].time + 1000))
      const rightEdge = Math.max(Date.now(), frames.at(-1)!.time + 1000)
      const x = (frame.time - (rightEdge - span)) / span * w, width = w / (span / 1000) + 1
      for (const [side, rows] of [['bid', frame.view.bids], ['ask', frame.view.asks]] as const) for (const [price, quantity] of rows) { const intensity = Math.min(0.9, Math.log10(1 + price * quantity) / 8); ctx.fillStyle = side === 'bid' ? `rgba(70,190,145,${intensity})` : `rgba(225,130,75,${intensity})`; ctx.fillRect(x, (high - price) / (high - low) * h, width, 2) }
      ctx.fillStyle = '#d4e5df'; ctx.fillRect(x, (high - frame.view.mid) / (high - low) * h, width, 1)
    })
    ctx.fillStyle = '#d4e5df'; ctx.font = '12px monospace'; ctx.fillText(high.toFixed(2), 10, 18); ctx.fillText(low.toFixed(2), 10, h - 8)
  }, [frames])
  return <section className="terminal-panel liquidity-panel"><h2>Ліквідність · {symbol}</h2><p role="status">{state} · {book ? `${Math.floor((now - book.receivedAt) / 1000)} с` : 'N/A — немає актуального синхронізованого стакана'}</p><p>Дисбаланс симетричного діапазону ±{book ? book.rangePct.toFixed(3) : 'N/A'}%: {book?.imbalance === null || !book ? 'N/A' : `${(book.imbalance * 100).toFixed(1)}%`} · bid {book && book.rangePct > 0 ? book.bidNotional.toFixed(0) : 'N/A'} / ask {book && book.rangePct > 0 ? book.askNotional.toFixed(0) : 'N/A'} USDT · {book?.complete ? 'Запитані ±1% охоплено' : 'Неповна глибина: використано лише спільний відомий діапазон'}</p>
    <p>Ліквідації: {liquidationState}</p>{error && <p className="scanner-error">{error}</p>}<canvas className="liquidity-heatmap" ref={canvas} /><p>Історія лише з моменту відкриття: {frames.length} знімків, до 5 хв, до 60 найближчих рівнів на бік. Зелений — bid, помаранчевий — ask. Прогалини потоку не інтерполюються; приховані/RPI заявки відсутні.</p>
    <div className="liquidity-columns"><div><h3>Великі видимі заявки ≥100 000 USDT</h3>{walls.slice(-15).reverse().map((wall, i) => <p key={`${wall.time}:${i}`}>{new Date(wall.time).toLocaleTimeString('uk-UA')} · {wall.side} {wall.price} · {wall.notional.toFixed(0)} USDT · {{ appeared: 'поява', disappeared: 'зникнення', changed: 'зміна розміру', 'possible-move': 'можливе переміщення' }[wall.action]}</p>)}<p>Зникнення заявки не доводить виконання. Факт виконання: N/A.</p></div><div><h3>Ліквідації · неповний потік</h3>{liquidations.slice(-15).reverse().map((item, i) => <p key={i}>{new Date(item.time).toLocaleTimeString('uk-UA')} · {item.side} · {item.price ?? 'N/A'} × {item.quantity ?? 'N/A'}</p>)}<p>Провайдер передає лише найбільшу подію в інтервалі; відсутність подій не означає нуль ліквідацій.</p></div></div>
  </section>
}
