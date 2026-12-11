import { publishBookFacts } from './market/facts'
import { useEffect, useRef, useState } from 'react'
import { OrderBookSync } from './market/orderBookSync'
import type { BookView, DepthDelta, DepthSnapshot, WallEvent } from './market/orderBookSync'
import { publicJSON, finite } from './market/analytics'
import { DensityTracker, parseAggTrade } from './market/orderFlow'
import { formatPrice } from './prices'
type HeatFrame = { time: number; view: BookView }
export function LiquidityPanel({ symbol }: { symbol: string }) {
  const [book, setBook] = useState<BookView | null>(null), [frames, setFrames] = useState<HeatFrame[]>([]), [walls, setWalls] = useState<WallEvent[]>([])
  const [error, setError] = useState(''), [state, setState] = useState('Підключення…'), [now, setNow] = useState(Date.now)
  const [liquidations, setLiquidations] = useState<{ time: number; side: string; price: number | null; quantity: number | null }[]>([])
  const [liquidationState, setLiquidationState] = useState('Підключення…')
  const [flow, setFlow] = useState<ReturnType<DensityTracker['observe']> | null>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const controller = new AbortController()
    const tracker = new DensityTracker()
    let stopped = false, socket: WebSocket, liquidationsSocket: WebSocket, tradeSocket: WebSocket
    let retry: ReturnType<typeof setTimeout>, liquidationRetry: ReturnType<typeof setTimeout>, tradeRetry: ReturnType<typeof setTimeout>
    let attempts = 0, tradeAttempts = 0, current = new OrderBookSync()
    const connect = () => {
      if (stopped) return
      current = new OrderBookSync(); setBook(null); setState('Синхронізація snapshot + delta…')
      socket = new WebSocket(`wss://fstream.binance.com/public/ws/${symbol.toLowerCase()}@depth@100ms`)
      const connection = socket
      const book = current
      socket.onopen = () => {
        void publicJSON(`/fapi/v1/depth?symbol=${symbol}&limit=1000`, controller.signal).then((value) => {
          if (stopped || socket !== connection || connection.readyState !== WebSocket.OPEN) return
          book.snapshot(value as DepthSnapshot)
          if (book.ready) { setState('Потік синхронізовано'); setError('') }
        }).catch((e) => {
          if (!stopped && socket === connection) { setError(String(e)); connection.close() }
        })
      }
      socket.onmessage = ({ data }) => { try { current.delta(JSON.parse(data) as DepthDelta); if (current.ready) { attempts = 0; setState('Потік синхронізовано'); setError('') } } catch (e) { setError(String(e)); socket.close() } }
      socket.onerror = () => socket.close()
      socket.onclose = () => { if (!stopped) { tracker.resetBook(); setFlow(null); setState('Розрив; повторна синхронізація…'); setBook(null); retry = setTimeout(connect, Math.min(60000, 1000 * 2 ** Math.min(attempts++, 6))) } }
    }
    const connectLiquidations = () => {
      if (stopped) return
      liquidationsSocket = new WebSocket(`wss://fstream.binance.com/market/ws/${symbol.toLowerCase()}@forceOrder`)
      liquidationsSocket.onopen = () => setLiquidationState('Потік підключено; дані неповні')
      liquidationsSocket.onmessage = ({ data }) => { try { const value = JSON.parse(data), order = value.o; if (order) setLiquidations((all) => [...all, { time: Number(value.E), side: order.S, price: finite(order.ap), quantity: finite(order.z) }].slice(-100)) } catch { setError('Некоректна подія ліквідації') } }
      liquidationsSocket.onerror = () => liquidationsSocket.close()
      liquidationsSocket.onclose = () => { if (!stopped) { setLiquidationState('Перепідключення…'); liquidationRetry = setTimeout(connectLiquidations, 5000) } }
    }
    const connectTrades = () => {
      if (stopped) return
      tradeSocket = new WebSocket(`wss://fstream.binance.com/market/ws/${symbol.toLowerCase()}@aggTrade`)
      tradeSocket.onopen = () => tracker.connect(Date.now())
      tradeSocket.onmessage = ({ data }) => {
        try {
          const trade = parseAggTrade(JSON.parse(data))
          if (trade) { tracker.add(trade); tradeAttempts = 0 }
        } catch { tracker.disconnect(); tradeSocket.close() }
      }
      tradeSocket.onerror = () => tradeSocket.close()
      tradeSocket.onclose = () => {
        if (stopped) return
        tracker.disconnect()
        setFlow(null)
        tradeRetry = setTimeout(connectTrades, Math.min(60000, 1000 * 2 ** Math.min(tradeAttempts++, 6)))
      }
    }
    connect(); connectLiquidations(); connectTrades()
    const timer = setInterval(() => {
      setNow(Date.now())
      if (current.ready && Date.now() - current.lastEventAt < 5000) {
        const view = current.view(), at = Date.now()
        const observation = tracker.observe(view, at)
        publishBookFacts(symbol, view, observation)
        setFlow(observation); setBook(view); setWalls([...current.walls])
        setFrames((all) => [...all, { time: at, view: { ...view, bids: view.bids.slice(0, 60), asks: view.asks.slice(0, 60) } }].slice(-300))
      } else { setBook(null); setFlow(null); tracker.resetBook() }
    }, 1000)
    return () => { stopped = true; controller.abort(); clearTimeout(retry); clearTimeout(liquidationRetry); clearTimeout(tradeRetry); clearInterval(timer); socket?.close(); liquidationsSocket?.close(); tradeSocket?.close() }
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
    ctx.fillStyle = '#d4e5df'; ctx.font = '12px monospace'; ctx.fillText(formatPrice(high), 10, 18); ctx.fillText(formatPrice(low), 10, h - 8)
  }, [frames])
  return <section className="terminal-panel liquidity-panel" data-tape-ready={flow?.tapeReady ?? false}><h2>Ліквідність · {symbol}</h2><p role="status">{state} · {book ? `${Math.floor((now - book.receivedAt) / 1000)} с` : 'N/A — немає актуального синхронізованого стакана'}</p><p>Дисбаланс симетричного діапазону ±{book ? book.rangePct.toFixed(3) : 'N/A'}%: {book?.imbalance === null || !book ? 'N/A' : `${(book.imbalance * 100).toFixed(1)}%`} · bid {book && book.rangePct > 0 ? book.bidNotional.toFixed(0) : 'N/A'} / ask {book && book.rangePct > 0 ? book.askNotional.toFixed(0) : 'N/A'} USDT · {book?.complete ? 'Запитані ±1% охоплено' : 'Неповна глибина: використано лише спільний відомий діапазон'}</p>
    <p>Ліквідації: {liquidationState}</p>{error && <p className="scanner-error">{error}</p>}<canvas className="liquidity-heatmap" ref={canvas} /><p>Історія лише з моменту відкриття: {frames.length} знімків, до 5 хв, до 60 найближчих рівнів на бік. Зелений — bid, помаранчевий — ask. Прогалини потоку не інтерполюються; приховані/RPI заявки відсутні.</p>
    <div className="liquidity-columns">
      <div><h3>Щільності в стакані</h3>
        {flow && !flow.densities.length && <p>У видимому діапазоні немає щільностей за заданими порогами.</p>}
        {flow?.densities.map((level) => <p key={`${level.side}:${level.price}`}>
          {level.side} {level.price} · {level.notional.toFixed(0)} USDT · {level.relativeDepth.toFixed(1)}× медіани · {level.distancePct.toFixed(3)}% · {Math.floor((flow.at - level.firstSeen) / 1000)} с
          {' · '}Δ {level.change.toFixed(3)} · угоди {level.matched?.toFixed(3) ?? 'N/A'} · поповнення ≈ {level.replenished?.toFixed(3) ?? 'N/A'}
        </p>)}
        {flow?.removed.map((level) => <p key={`${level.side}:${level.price}`}>{level.price} · {{
          'traded-at-price': 'Є фактичні угоди за цією ціною', 'possible-cancel': 'Можливе скасування', unknown: 'Причина невідома',
        }[level.evidence]}</p>)}
        <details><summary>Зміни великих видимих заявок</summary>
          {walls.slice(-15).reverse().map((wall, i) => <p key={`${wall.time}:${i}`}>{new Date(wall.time).toLocaleTimeString('uk-UA')} · {wall.side} {wall.price} · {wall.notional.toFixed(0)} USDT · {{ appeared: 'поява', disappeared: 'зникнення', changed: 'зміна розміру', 'possible-move': 'можливе переміщення' }[wall.action]}</p>)}
        </details>
      </div>
      <div><h3>Поглинання</h3>
        <p>RVOL потоку {flow?.rvol?.toFixed(2) ?? 'N/A'} · Δ/CVD {flow?.delta?.toFixed(2) ?? 'N/A'} · дисбаланс {flow?.imbalance == null ? 'N/A' : (flow.imbalance * 100).toFixed(1) + '%'} · рух mid {flow?.progressPct?.toFixed(3) ?? 'N/A'}%</p>
        <p>{flow?.absorption ? `Пасивна сторона ${flow.absorption.holdingSide}, агресор ${flow.absorption.aggressor} · можливий рух ${flow.absorption.possibleMove} · оцінка поповнення ${flow.absorption.replenished.toFixed(0)} USDT` : flow?.rvol == null ? 'N/A · збираємо достатнє вікно угод і стакана' : 'Умови поглинання не виконані'}</p>
        <h3>Ліквідації · неповний потік</h3>{liquidations.slice(-15).reverse().map((item, i) => <p key={i}>{new Date(item.time).toLocaleTimeString('uk-UA')} · {item.side} · {item.price ?? 'N/A'} × {item.quantity ?? 'N/A'}</p>)}<p>Провайдер передає лише найбільшу подію в інтервалі. Угоди за ціною не ідентифікують конкретну лімітну заявку.</p>
      </div>
    </div>
  </section>
}
