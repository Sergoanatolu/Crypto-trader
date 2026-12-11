import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react'
import { Search, Star } from 'lucide-react'
import { BreakoutScanner } from './BreakoutScanner'
import { inScannerMode } from './analysis/scannerSettings'
import type { ScannerMode } from './analysis/scannerSettings'
import type { ScanRow } from './analysis/types'
import { AutoChart } from './AutoChart'
import { formatPrice } from './prices'
import './App.css'
import { useSavedState } from './useSavedState'
import { decodeFavorites, defaultFavorites } from './savedChartState'
import { MarketOverview } from './ScannerExtras'
const BacktestPanel = lazy(() => import('./TerminalPanels').then((module) => ({ default: module.BacktestPanel })))
const JournalPanel = lazy(() => import('./TerminalPanels').then((module) => ({ default: module.JournalPanel })))
const MultiChart = lazy(() => import('./TerminalPanels').then((module) => ({ default: module.MultiChart })))
import { LiquidityPanel } from './LiquidityPanel'

type Market = { symbol: string; name: string; price: string; change: number; quoteVolume?: number; tickSize?: number; pulse?: number; direction?: 'up' | 'down' }
function App() {
  const [favorites, setFavorites, favoritesStorageError] = useSavedState('vanta-favorites-v1', defaultFavorites, decodeFavorites)
  const [marketData, setMarketData] = useState<Market[]>([])
  const [selected, setSelected] = useState('BTCUSDT')
  const [query, setQuery] = useState('')
  const [scannerOpen, setScannerOpen] = useState(false)
  const [mode, setMode] = useState<ScannerMode>('All')
  const [scanRows, setScanRows] = useState<ScanRow[]>([])
  const [chartSetup, setChartSetup] = useState<ScanRow | null>(null)
  const [marketError, setMarketError] = useState('')
  const [connection, setConnection] = useState('Connecting')
  const [marketScroll, setMarketScroll] = useState(0)
  const [tab, setTab] = useState('Scanner')
  const activeMarket = marketData.find((m) => m.symbol === selected)
  const activePrice = activeMarket?.price
  const handleRows = useCallback((rows: ScanRow[]) => setScanRows(rows), [])
  const handleSetup = (row: ScanRow) => { setSelected(row.symbol); setChartSetup(row) }

  const [chartQuote, setChartQuote] = useState<{ symbol: string; price: number; pulse: number; direction: 'up' | 'down' } | null>(null)
  const handleChartPrice = useCallback((symbol: string, price: number) => {
    setChartQuote((previous) => {
      if (previous?.symbol === symbol && previous.price === price) return previous
      return { symbol, price, pulse: Date.now(), direction: previous?.symbol === symbol && price < previous.price ? 'down' : 'up' }
    })
  }, [])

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
    socket.onopen = () => { attempts = 0; setConnection('Live') }
    socket.onerror = () => socket.close()
    socket.onclose = () => { if (!stopped) { setConnection('Reconnecting'); timer = setTimeout(connect, Math.min(60000, 1000 * 2 ** Math.min(attempts++, 6))) } }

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

  const filteredMarkets = useMemo(() => marketData.map((market) => ({ ...market, favorite: favorites.includes(market.symbol) })).map((market) => market.symbol === selected && chartQuote?.symbol === selected
    ? { ...market, price: formatPrice(chartQuote.price), pulse: chartQuote.pulse, direction: chartQuote.direction }
    : market).filter((market) => mode !== 'Favorites' || market.favorite).filter((market) => `${market.symbol} ${market.name}`.toLowerCase().includes(query.toLowerCase())).sort((first, second) => Number(second.favorite) - Number(first.favorite)), [marketData, query, selected, chartQuote, favorites, mode])
  const scanMarkets = useMemo(() => marketData.map((m) => ({ symbol: m.symbol, quoteVolume: m.quoteVolume ?? 0, change: m.change, price: Number(m.price.replace(/,/g, '')), observedAt: m.pulse, tickSize: m.tickSize })), [marketData])
  const toggleFavorite = (symbol: string) => setFavorites((current) => current.includes(symbol) ? current.filter((item) => item !== symbol) : [...current, symbol])
  const marketRowHeight = 55
  const marketStart = Math.min(Math.max(0, filteredMarkets.length - 1), Math.max(0, Math.floor(marketScroll / marketRowHeight) - 3))

  useEffect(() => {
    const handleSpace = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      if (event.code !== 'Space' || target?.closest('input, textarea, select, button, [role="button"]')) return
      event.preventDefault()
      const currentIndex = filteredMarkets.findIndex((market) => market.symbol === selected)
      const nextIndex = currentIndex >= 0 ? (currentIndex + 1) % filteredMarkets.length : 0
      if (filteredMarkets.length) setSelected(filteredMarkets[nextIndex].symbol)
    }
    window.addEventListener('keydown', handleSpace)
    return () => window.removeEventListener('keydown', handleSpace)
  }, [filteredMarkets, selected])

  return (
    <main className="app-shell terminal-host">
      <nav className="terminal-nav" aria-label="Розділи термінала">{[['Scanner', 'Сканер'], ['Heatmap', 'Ліквідність'], ['Multi Chart', 'Мультиграфік'], ['Backtest', 'Бектест'], ['Journal', 'Журнал'], ['Alerts', 'Сповіщення']].map(([id, label]) => <button key={id} aria-pressed={tab === id} onClick={() => setTab(id)}>{label}</button>)}{tab !== 'Scanner' && <select aria-label="Активна монета" value={selected} onChange={(e) => setSelected(e.target.value)}>{[...new Set([selected, ...marketData.map((m) => m.symbol)])].map((s) => <option key={s}>{s}</option>)}</select>}</nav>
      <MarketOverview markets={scanMarkets} rows={scanRows} />
      <Suspense fallback={<div className="terminal-panel">Завантаження панелі…</div>}>
      {tab === 'Heatmap' && <LiquidityPanel key={selected} symbol={selected} />}
      {tab === 'Multi Chart' && <MultiChart markets={scanMarkets} symbol={selected} />}
      {tab === 'Backtest' && <BacktestPanel key={selected} symbol={selected} />}
      {(tab === 'Journal' || tab === 'Alerts') && <JournalPanel symbol={selected} price={activePrice ? Number(activePrice.replace(/,/g, '')) : null} priceAt={activeMarket?.pulse} alertsOnly={tab === 'Alerts'} />}
      </Suspense>
      <section className="workspace" hidden={tab !== 'Scanner'}>
        <aside className="sidebar">
          <div className="side-title"><h1>Futures</h1></div>
          <button className="open-scanner" aria-pressed={scannerOpen} onClick={() => setScannerOpen((v) => !v)}>Сканер пробоїв {scannerOpen ? '▴' : '▾'}</button>
          <div className="market-modes">
            <button aria-pressed={mode === 'All'} onClick={() => setMode('All')}>Всі</button>
            <button aria-pressed={mode === 'Favorites'} onClick={() => setMode('Favorites')}>Обрані</button>
            <select aria-label="Ситуації сканера" value={['All', 'Favorites'].includes(mode) ? '' : mode} onChange={(event) => { if (event.target.value) { setMode(event.target.value as ScannerMode); setScannerOpen(true) } else setMode('All') }}>
              <option value="">Ситуації…</option>
              <option value="Top Setups">Найкращі сетапи</option>
              <option value="Near Level">Біля рівня</option>
              <option value="Compression">Підтиснення</option>
              <option value="Consolidation">Консолідація</option>
              <option value="Breakout">Пробої</option>
              <option value="Retest">Повторний тест</option>
            </select>
          </div>
          <p className="market-connection" role="status">{connection}{marketError && ` · ${marketError}`}</p>
          <div className="search-box"><Search size={15} /><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search symbol..." /><kbd>/</kbd></div>
          <div className="filters"><span>Всі {marketData.length}</span></div>
          {favoritesStorageError && <p role="status">Не вдалося зберегти обране: сховище браузера недоступне.</p>}
          {!['All', 'Favorites'].includes(mode) && <div className="sidebar-setups">{scanRows.filter((row) => inScannerMode(row, mode, favorites) && row.symbol.toLowerCase().includes(query.toLowerCase())).slice(0, 40).map((row) => <button key={row.id} onClick={() => handleSetup(row)}><strong>{row.symbol} · {row.frame} · {row.breakoutScore}</strong><small>{row.direction} · {row.level.distancePct.toFixed(2)}% · {row.status}</small></button>)}{!scanRows.length && <p>Запустіть сканування або змініть фільтри.</p>}</div>}
          <div className="market-list" hidden={!['All', 'Favorites'].includes(mode)} onScroll={(e) => setMarketScroll(e.currentTarget.scrollTop)}>
            <div style={{ height: filteredMarkets.length * marketRowHeight, position: 'relative' }}>
            {filteredMarkets.slice(marketStart, marketStart + 28).map((market, i) => <button style={{ position: 'absolute', top: (marketStart + i) * marketRowHeight, height: marketRowHeight }} key={market.symbol} className={`market-row ${selected === market.symbol ? 'selected' : ''}`} onClick={() => { setSelected(market.symbol); setChartSetup(null) }}><span className={`coin-icon coin-${market.symbol.slice(0, 3)}`}>{market.symbol.slice(0, 1)}</span><span className="market-name"><strong>{market.symbol}</strong><small>{market.name}</small></span><span className="market-data"><strong key={market.pulse} className={`price-${market.direction ?? 'up'}`}>{market.price}</strong><small className={market.change >= 0 ? 'positive' : 'negative'}>{market.change >= 0 ? '+' : ''}{market.change.toFixed(2)}%</small></span><span className={`favorite-button ${market.favorite ? 'is-favorite' : ''}`} role="button" tabIndex={0} aria-label={`${market.favorite ? 'Remove' : 'Add'} ${market.symbol} ${market.favorite ? 'from' : 'to'} favorites`} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); event.stopPropagation(); toggleFavorite(market.symbol) } }} onClick={(event) => { event.stopPropagation(); toggleFavorite(market.symbol) }}><Star size={12} fill={market.favorite ? 'currentColor' : 'none'} /></span></button>)}
            </div>
          </div>
        </aside>
        <section className={`content${scannerOpen ? ' scanner-open' : ''}`}>
          <BreakoutScanner markets={scanMarkets} favorites={favorites} mode={mode} visible={scannerOpen} onSelect={handleSetup} onRows={handleRows} />
          <div className="chart-panel tradingview-panel"><AutoChart key={`${selected}-${chartSetup?.frame ?? "manual"}`} symbol={selected} onPrice={handleChartPrice} initialFrame={chartSetup?.frame} focusId={chartSetup?.id} focusSetup={chartSetup ?? undefined} /></div>
        </section>
      </section>
    </main>
  )
}

export default App
