import { useEffect, useMemo, useRef, useState } from 'react'
import { Maximize, Minimize } from 'lucide-react'
import { subscribeBookFacts, type BookScreen } from './market/bookFeed'
import { groupDepth, tradeRows } from './market/orderFlowView'
import { formatPrice } from './prices'
import { useSavedState } from './useSavedState'

const money = new Intl.NumberFormat('uk-UA', { maximumFractionDigits: 0 })
const shown = (value: number | null | undefined) => value == null || !Number.isFinite(value) ? '—' : money.format(value)
const labels = { replenished: 'Поповнення', reduced: 'Зменшення', removed: 'Зникнення', 'possible-move': 'Можливе переміщення', 'short-lived': 'Короткочасна щільність' }
const evidence = { 'traded-at-price': 'є угоди за ціною', 'possible-cancel': 'можливе скасування', unknown: 'причина невідома' }

export function PanelFullscreen({ target, title }: { target: React.RefObject<HTMLElement | null>; title: string }) {
  const [active, setActive] = useState(false)
  useEffect(() => {
    const update = () => setActive(document.fullscreenElement === target.current)
    document.addEventListener('fullscreenchange', update)
    return () => document.removeEventListener('fullscreenchange', update)
  }, [target])
  return <button type="button" aria-label={active ? 'Вийти з повного екрана' : title} title={active ? 'Вийти з повного екрана' : title}
    onClick={() => { void (active ? document.exitFullscreen() : target.current?.requestFullscreen())?.catch(() => {}) }}>
    {active ? <Minimize size={14} /> : <Maximize size={14} />}
  </button>
}

export function OrderFlowPanel({ symbol, tick, enabled, visible, onHide }: {
  symbol: string; tick?: number; enabled: boolean; visible: boolean; onHide: () => void
}) {
  const panel = useRef<HTMLElement>(null)
  const [screen, setScreen] = useState<BookScreen | null>(null)
  const [anchor, setAnchor] = useState<number | null>(null)
  const [group, setGroup] = useSavedState<number>('flow-group-v6', 1, (v) => v === 5 || v === 10 || v === 25 ? v : 1)
  const [interval, setIntervalMode] = useSavedState<number>('flow-tape-interval-v6', 0, (v) => v === 1000 || v === 3000 ? v : 0)
  const [density, setDensity] = useSavedState('flow-density-v6', 0, (v) => typeof v === 'number' && Number.isFinite(v) ? Math.max(0, v) : 0)
  const [minTrade, setMinTrade] = useSavedState('flow-tape-min-v6', 0, (v) => typeof v === 'number' && Number.isFinite(v) ? Math.max(0, v) : 0)
  const threshold = useRef(density)
  const lastSample = useRef(0)
  useEffect(() => { threshold.current = density }, [density])
  useEffect(() => {
    if (enabled) return subscribeBookFacts(symbol, { detail: true, minimum: () => threshold.current, render: (value) => {
      setScreen(value)
      const slot = Math.floor(value.at / 60000)
      if (!value.book?.ready || !value.tapeLive || slot === lastSample.current) return
      lastSample.current = slot
      window.dispatchEvent(new CustomEvent('breakout-learning-flow', { detail: { symbol, sample: {
        time: value.at, bids: value.book.bids.slice(0, 50), asks: value.book.asks.slice(0, 50),
        trades: value.trades.slice(-120).map((trade) => ({ id: trade.id, time: trade.at, price: trade.price, quantity: trade.quantity, sell: trade.side === 'sell' })),
      } } }))
    } })
  }, [symbol, enabled])
  const book = enabled ? screen?.book : null
  const mid = anchor ?? book?.mid ?? 0
  const step = (tick ?? 0) * group
  const bids = useMemo(() => book ? groupDepth(book.bids, 'bid', step).filter((row) => anchor === null || row.price <= mid).slice(0, 12) : [], [book, step, anchor, mid])
  const asks = useMemo(() => book ? groupDepth(book.asks, 'ask', step).filter((row) => anchor === null || row.price >= mid).slice(0, 12).reverse() : [], [book, step, anchor, mid])
  const tape = useMemo(() => tradeRows(screen?.trades ?? [], minTrade, interval).slice(0, 45), [screen?.trades, minTrade, interval])
  const max = Math.max(1, ...bids.map((row) => row.notional), ...asks.map((row) => row.notional))
  const spread = book && book.asks[0] && book.bids[0] ? book.asks[0][0] - book.bids[0][0] : null
  const depthRow = (side: 'bid' | 'ask', row: { price: number; notional: number }) => (
    <div key={row.price} className={`depth-row ${side}${screen?.flow?.densities.some((wall) => wall.side === side
      && groupDepth([[wall.price, wall.quantity]], side, step)[0]?.price === row.price) ? ' density' : ''}`}>
      <i aria-hidden="true" style={{ width: `${100 * row.notional / max}%` }} />
      <span title={formatPrice(row.price)}>{formatPrice(row.price)}</span><strong title={`${shown(row.notional)} USDT`}>{shown(row.notional)}</strong>
    </div>
  )
  return <section ref={panel} hidden={!visible} className="order-flow-panel" aria-label={`Стакан та угоди ${symbol}`}>
    <header><strong>Стакан · {symbol}</strong><div><PanelFullscreen target={panel} title="Стакан і стрічка на весь екран" /><button onClick={onHide}>Сховати</button></div></header>
    <div className="flow-options">
      <label>Група, тіки <select value={group} disabled={!tick} onChange={(e) => setGroup(Number(e.target.value))}>{[1, 5, 10, 25].map((value) => <option key={value}>{value}</option>)}</select></label>
      <label>Мінімум ₮ (0 — авто) <input type="number" min="0" value={density} onChange={(e) => setDensity(Math.max(0, Number(e.target.value)))} /></label>
      <button aria-pressed={anchor === null} disabled={!book} onClick={() => setAnchor(anchor === null ? book!.mid : null)}>Автоцентр</button>
    </div>
    <div className="flow-meta" data-book-ready={Boolean(book)}>
      {book ? `Синхронізовано · спред ${spread == null ? '—' : formatPrice(spread)} · дисбаланс ${book.imbalance == null ? '—' : `${(book.imbalance * 100).toFixed(1)}%`}`
        : 'Синхронізація стакана…'}
    </div>
    {book && <div className="flow-depth" aria-label="Заявки в USDT">
      <div className="flow-columns"><span>Ціна</span><span>USDT</span></div>
      {asks.map((row) => depthRow('ask', row))}
      <div className="depth-mid">{formatPrice(book.mid)} <span>±{book.rangePct.toFixed(3)}%</span></div>
      {bids.map((row) => depthRow('bid', row))}
    </div>}
    <header><strong>Стрічка угод</strong><span data-tape-live={screen?.tapeLive ?? false}>{screen?.tapeLive ? 'Наживо' : 'Очікуємо угоди'}</span></header>
    <div className="flow-options">
      <label>Від ₮ <input type="number" min="0" value={minTrade} onChange={(e) => setMinTrade(Math.max(0, Number(e.target.value)))} /></label>
      <label>Агрегація <select value={interval} onChange={(e) => setIntervalMode(Number(e.target.value))}>
        <option value={0}>Події Binance</option><option value={1000}>1 с</option><option value={3000}>3 с</option>
      </select></label>
    </div>
    <div className="flow-meta">Δ 10 с {shown(screen?.delta)} · CVD сесії {shown(screen?.cvd)} USDT</div>
    <div className="flow-tape" aria-label="Виконані угоди">
      <div className="flow-columns"><span>Час / дія</span><span>Ціна</span><span>USDT</span></div>
      {tape.map((row) => <div key={row.id} className={`flow-trade ${row.side}`}><span>{new Date(row.at).toLocaleTimeString('uk-UA')} {row.side === 'buy' ? 'Куп.' : 'Прод.'}</span><span>{formatPrice(row.price)}</span><strong>{shown(row.notional)}{row.count > 1 ? ` ×${row.count}` : ''}</strong></div>)}
    </div>
    <details className="flow-densities"><summary>Щільності та зміни</summary>
      {screen?.flow && <p>Пороги USDT · BID {shown(screen.flow.thresholds.bid)} · ASK {shown(screen.flow.thresholds.ask)}</p>}
      {screen?.tapeLive && screen.flow?.absorption && <p>Ознаки поглинання · {screen.flow.absorption.holdingSide.toUpperCase()}</p>}
      {screen?.flow?.densities.slice(0, 8).map((wall) => <p key={`${wall.side}:${wall.price}`}>{wall.side.toUpperCase()} {formatPrice(wall.price)} · {shown(wall.initialQuantity * wall.price)} → {shown(wall.notional)} ₮ · {Math.floor((screen.at - wall.firstSeen) / 1000)} с · {wall.distancePct.toFixed(2)}%</p>)}
      {screen?.changes.slice(0, 10).map((event, i) => <p key={`${event.at}:${event.price}:${i}`}>{labels[event.kind]} · {formatPrice(event.price)}{event.to ? ` → ${formatPrice(event.to)}` : ''} · {shown(event.notional)} ₮{event.evidence ? ` · ${evidence[event.evidence]}` : ''}</p>)}
    </details>
  </section>
}
