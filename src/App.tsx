import { useCallback, useEffect, useMemo, useState } from 'react'
import { BreakoutScanner } from './BreakoutScanner'
import type { ScanRow } from './analysis/types'
import { AutoChart } from './AutoChart'
import { LearningWorkspace } from './LearningWorkspace'
import { rankGainers } from './analysis/breakoutSelection'
import './App.css'
import { LevelAlertPanel, type LevelAlertDraft } from './LevelAlertPanel'
const ignoreChartPrice = () => {}
const peakChange = (high?: string, open?: string) => Number(open) > 0 && Number(high) >= Number(open)
  ? (Number(high) - Number(open)) * 100 / Number(open) : undefined

type Market = { tradeCount?: number; peakChange?: number; symbol: string; name: string; price: string; rawPrice?: number; change: number; quoteVolume?: number; tickSize?: number; listedAt?: number; pulse?: number; exchangeAt?: number; direction?: 'up' | 'down' }
function App() {
  const [marketData, setMarketData] = useState<Market[]>([])
  const [selected, setSelected] = useState(() => {
    const market = new URLSearchParams(window.location.search).get('market')
    return market && /^[A-Z0-9]{2,24}USDT$/.test(market) ? market : 'BTCUSDT'
  })
  const [pushTarget, setPushTarget] = useState(() => {
    const params = new URLSearchParams(window.location.search)
    const market = params.get('market'), level = Number(params.get('level'))
    return market && /^[A-Z0-9]{2,24}USDT$/.test(market) && Number.isFinite(level) && level > 0
      ? { market, level } : undefined
  })
  const [levelAlert, setLevelAlert] = useState<LevelAlertDraft>()
  const [chartSetup, setChartSetup] = useState<ScanRow | null>(null)
  const [marketError, setMarketError] = useState('')
  const [connection, setConnection] = useState('Підключення')
  const handleSetup = useCallback((row: ScanRow) => { setSelected(row.symbol); setChartSetup(row); setPushTarget(undefined) }, [])
  const handleMarket = useCallback((symbol: string) => { setSelected(symbol); setChartSetup(null) }, [])

  useEffect(() => {
    let stopped = false
    let timer: ReturnType<typeof setTimeout>
    const loadMarkets = async () => {
      try {
        const [infoResponse, tickerResponse] = await Promise.all([fetch('https://fapi.binance.com/fapi/v1/exchangeInfo'), fetch('https://fapi.binance.com/fapi/v1/ticker/24hr')])
        if (!infoResponse.ok || !tickerResponse.ok) throw new Error(`Binance ${infoResponse.status}/${tickerResponse.status}`)
        const info = await infoResponse.json() as { symbols: { symbol: string; baseAsset: string; quoteAsset: string; contractType: string; status: string; onboardDate?: number; filters?: { filterType: string; tickSize?: string }[] }[] }
        const tickers = await tickerResponse.json() as { symbol: string; lastPrice: string; priceChangePercent: string; quoteVolume: string; count?: number; highPrice?: string; openPrice?: string }[]
        const tickerMap = new Map(tickers.map((ticker) => [ticker.symbol, ticker]))
        const liveMarkets = info.symbols.filter((item) => item.quoteAsset === 'USDT' && item.contractType === 'PERPETUAL' && item.status === 'TRADING').map((item) => {
          const ticker = tickerMap.get(item.symbol)
          const rawPrice = Number(ticker?.lastPrice), quoteVolume = Number(ticker?.quoteVolume)
          const priced = Number.isFinite(rawPrice) && rawPrice > 0
          return { symbol: item.symbol, name: item.baseAsset, listedAt: item.onboardDate ? item.onboardDate / 1000 : undefined,
            tickSize: Number(item.filters?.find((filter) => filter.filterType === 'PRICE_FILTER')?.tickSize) || undefined,
            pulse: priced ? Date.now() : undefined, quoteVolume: Number.isFinite(quoteVolume) ? quoteVolume : undefined,
            rawPrice: priced ? rawPrice : undefined, price: priced ? rawPrice.toLocaleString('en-US', { maximumFractionDigits: 8 }) : '',
            tradeCount: ticker?.count, peakChange: peakChange(ticker?.highPrice, ticker?.openPrice),
            change: Number(ticker?.priceChangePercent) }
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
      const receivedAt = Date.now()
      try {
      const tickers = JSON.parse(event.data) as { s: string; c: string; P: string; q: string; E?: number; n?: number; h?: string; o?: string }[]
      const livePrices = new Map(tickers.map((ticker) => [ticker.s, ticker]))
      setMarketData((current) => current.map((market) => {
        const ticker = livePrices.get(market.symbol)
        if (!ticker || ![Number(ticker.c), Number(ticker.P), Number(ticker.q)].every(Number.isFinite) || Number(ticker.c) <= 0) return market
        const previousPrice = Number(market.price.replace(/,/g, ''))
        const nextPrice = Number(ticker.c)
        if (ticker.E && (receivedAt - ticker.E > 60_000 || ticker.E - receivedAt > 5000 || market.exchangeAt && ticker.E <= market.exchangeAt)) return market
        return { ...market, tradeCount: ticker.n, peakChange: peakChange(ticker.h, ticker.o),
          quoteVolume: Number(ticker.q), rawPrice: nextPrice, price: nextPrice.toLocaleString('en-US', { maximumFractionDigits: 8 }), change: Number(ticker.P), direction: nextPrice >= previousPrice ? 'up' : 'down', pulse: receivedAt, exchangeAt: ticker.E }
      }))
      } catch { setConnection('Invalid stream message') }
    }
    }
    connect()
    return () => { stopped = true; clearTimeout(timer); socket?.close() }
  }, [])

  const scanMarkets = useMemo(() => rankGainers(marketData.map((m) => ({
    symbol: m.symbol, name: m.name, tradeCount: m.tradeCount, peakChange: m.peakChange, quoteVolume: m.quoteVolume ?? NaN, change: m.change,
    price: m.rawPrice, observedAt: m.pulse, exchangeAt: m.exchangeAt, tickSize: m.tickSize, listedAt: m.listedAt,
  })), marketData.reduce((latest, market) => Math.max(latest, market.pulse ?? 0), 0)), [marketData])
  return <main className="app-shell terminal-host hunter-host">
    <LearningWorkspace markets={scanMarkets} symbol={selected} row={chartSetup}>{({ assistant }) =>
    <BreakoutScanner markets={scanMarkets} connection={connection} marketError={marketError}
      onSelect={handleSetup} selectedSymbol={selected} onSelectMarket={handleMarket} assistant={assistant}>
      {(geometry, policy) => <AutoChart key={`${selected}:${chartSetup?.frame ?? 'manual'}`} geometry={geometry} policy={policy}
        symbol={selected} initialFrame={chartSetup?.frame ?? '5m'} onPrice={ignoreChartPrice} tickSize={scanMarkets.find((item) => item.symbol === selected)?.tickSize}
        pushLevel={pushTarget?.market === selected ? pushTarget.level : undefined} focusId={chartSetup?.id} focusSetup={chartSetup ?? undefined} onLevelAlert={(target) => setLevelAlert({ symbol: selected, target })} hunter />}
    </BreakoutScanner>}
    </LearningWorkspace>
    <LevelAlertPanel draft={levelAlert} close={() => setLevelAlert(undefined)} markets={marketData} />
  </main>
}

export default App
