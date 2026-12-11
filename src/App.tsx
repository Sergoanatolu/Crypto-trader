import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react'
import { BreakoutScanner } from './BreakoutScanner'
import type { ScanRow } from './analysis/types'
import { AutoChart } from './AutoChart'
import './App.css'
const BacktestPanel = lazy(() => import('./TerminalPanels').then((module) => ({ default: module.BacktestPanel })))
const JournalPanel = lazy(() => import('./TerminalPanels').then((module) => ({ default: module.JournalPanel })))
const LiquidityPanel = lazy(() => import('./LiquidityPanel').then((module) => ({ default: module.LiquidityPanel })))
const tabs = [['Scanner', 'Сканер'], ['Heatmap', 'Ліквідність'], ['Backtest', 'Статистика'], ['Alerts', 'Сповіщення']] as const
const ignoreChartPrice = () => {}

type Market = { symbol: string; name: string; price: string; change: number; quoteVolume?: number; tickSize?: number; pulse?: number; direction?: 'up' | 'down' }
function App() {
  const [marketData, setMarketData] = useState<Market[]>([])
  const [selected, setSelected] = useState('BTCUSDT')
  const [chartSetup, setChartSetup] = useState<ScanRow | null>(null)
  const [marketError, setMarketError] = useState('')
  const [connection, setConnection] = useState('Підключення')
  const [tab, setTab] = useState('Scanner')
  const activeMarket = marketData.find((market) => market.symbol === selected)
  const activePrice = activeMarket ? Number(activeMarket.price.replace(/,/g, '')) : null
  const handleSetup = useCallback((row: ScanRow) => { setSelected(row.symbol); setChartSetup(row) }, [])

  useEffect(() => {
    let stopped = false
    let timer: ReturnType<typeof setTimeout>
    const loadMarkets = async () => {
      try {
        const [infoResponse, tickerResponse] = await Promise.all([fetch('https://fapi.binance.com/fapi/v1/exchangeInfo'), fetch('https://fapi.binance.com/fapi/v1/ticker/24hr')])
        if (!infoResponse.ok || !tickerResponse.ok) throw new Error(`Binance ${infoResponse.status}/${tickerResponse.status}`)
        const info = await infoResponse.json() as { symbols: { symbol: string; baseAsset: string; quoteAsset: string; contractType: string; status: string; filters?: { filterType: string; tickSize?: string }[] }[] }
        const tickers = await tickerResponse.json() as { symbol: string; lastPrice: string; priceChangePercent: string; quoteVolume: string }[]
        const tickerMap = new Map(tickers.map((ticker) => [ticker.symbol, ticker]))
        const liveMarkets = info.symbols.filter((item) => item.quoteAsset === 'USDT' && item.contractType === 'PERPETUAL' && item.status === 'TRADING' && tickerMap.has(item.symbol) && Number(tickerMap.get(item.symbol)?.lastPrice) > 0 && Number.isFinite(Number(tickerMap.get(item.symbol)?.quoteVolume))).map((item) => {
          const ticker = tickerMap.get(item.symbol)
          return { symbol: item.symbol, name: item.baseAsset, tickSize: Number(item.filters?.find((filter) => filter.filterType === 'PRICE_FILTER')?.tickSize) || undefined, pulse: Date.now(), quoteVolume: Number(ticker?.quoteVolume ?? 0), price: Number(ticker?.lastPrice ?? 0).toLocaleString('en-US', { maximumFractionDigits: 8 }), change: Number(ticker?.priceChangePercent ?? 0) }
        })
        if (!liveMarkets.length) throw new Error('No valid perpetual market data')
        if (!stopped) { setMarketData(liveMarkets); setMarketError(''); timer = setTimeout(() => { void loadMarkets() }, 600000) }
      } catch (error) { if (!stopped) { setMarketError(String(error)); timer = setTimeout(() => { void loadMarkets() }, 30000) } }
    }
    void loadMarkets()
    return () => { stopped = true; clearTimeout(timer) }
  }, [])

  useEffect(() => {
    let stopped = false, attempts = 0
    let socket: WebSocket
    let timer: ReturnType<typeof setTimeout>
    const connect = () => {
    socket = new WebSocket('wss://fstream.binance.com/market/ws/!ticker@arr')
    socket.onopen = () => { attempts = 0; setConnection('Дані наживо') }
    socket.onerror = () => socket.close()
    socket.onclose = () => { if (!stopped) { setConnection('Перепідключення'); timer = setTimeout(connect, Math.min(60000, 1000 * 2 ** Math.min(attempts++, 6))) } }

    socket.onmessage = (event) => {
      try {
      const tickers = JSON.parse(event.data) as { s: string; c: string; P: string; q: string }[]
      const livePrices = new Map(tickers.map((ticker) => [ticker.s, ticker]))
      setMarketData((current) => current.map((market) => {
        const ticker = livePrices.get(market.symbol)
        if (!ticker || ![Number(ticker.c), Number(ticker.P), Number(ticker.q)].every(Number.isFinite) || Number(ticker.c) <= 0) return market
        const previousPrice = Number(market.price.replace(/,/g, ''))
        const nextPrice = Number(ticker.c)
        return { ...market, quoteVolume: Number(ticker.q), price: nextPrice.toLocaleString('en-US', { maximumFractionDigits: 8 }), change: Number(ticker.P), direction: nextPrice >= previousPrice ? 'up' : 'down', pulse: Date.now() }
      }))
      } catch { setConnection('Invalid stream message') }
    }
    }
    connect()
    return () => { stopped = true; clearTimeout(timer); socket?.close() }
  }, [])

  const scanMarkets = useMemo(() => marketData.map((m) => ({
    symbol: m.symbol, quoteVolume: m.quoteVolume ?? 0, change: m.change,
    price: Number(m.price.replace(/,/g, '')), observedAt: m.pulse, tickSize: m.tickSize,
  })), [marketData])
  return <main className="app-shell terminal-host hunter-host">
    <nav className="terminal-nav" aria-label="Breakout Hunter">
      <strong className="hunter-brand">BREAKOUT HUNTER</strong>
      {tabs.map(([id, label]) => <button key={id} aria-pressed={tab === id} onClick={() => setTab(id)}>{label}</button>)}
      {tab !== 'Scanner' && <select aria-label="Symbol" value={selected} onChange={(e) => { setSelected(e.target.value); setChartSetup(null) }}>
        {[...new Set([selected, ...marketData.map((market) => market.symbol)])].map((symbol) => <option key={symbol}>{symbol}</option>)}
      </select>}
    </nav>
    <Suspense fallback={<div className="terminal-panel">Завантаження…</div>}>
      {tab === 'Heatmap' && <LiquidityPanel key={selected} symbol={selected} />}
      {tab === 'Backtest' && <div className="hunter-statistics">
        <BacktestPanel key={selected} symbol={selected} />
        <details><summary>Архів сигналів</summary><JournalPanel symbol={selected} price={activePrice} priceAt={activeMarket?.pulse} historyOnly /></details>
      </div>}
      {tab === 'Alerts' && <JournalPanel symbol={selected} price={activePrice} priceAt={activeMarket?.pulse} alertsOnly />}
    </Suspense>
    <BreakoutScanner visible={tab === 'Scanner'} markets={scanMarkets} connection={connection} marketError={marketError} onSelect={handleSetup}>
      {tab === 'Scanner' && <AutoChart key={`${selected}:${chartSetup?.frame ?? 'manual'}`}
        symbol={selected} initialFrame={chartSetup?.frame ?? '5m'} onPrice={ignoreChartPrice}
        focusId={chartSetup?.id} focusSetup={chartSetup ?? undefined} hunter />}
    </BreakoutScanner>
  </main>
}

export default App
