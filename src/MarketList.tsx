import { Star } from 'lucide-react'
import { useMemo, useRef, useState } from 'react'
import type { ScanMarket } from './analysis/types'
import { formatPrice } from './prices'
import { decodeFavorites, defaultFavorites } from './savedChartState'
import { useSavedState } from './useSavedState'

const rowHeight = 52

export function MarketList({ markets, selected, onSelect }: {
  markets: (ScanMarket & { name?: string })[]
  selected: string
  onSelect: (symbol: string) => void
}) {
  const [favorites, setFavorites] = useSavedState('vanta-favorites-v1', defaultFavorites, decodeFavorites)
  const [favoritesOnly, setFavoritesOnly] = useState(false)
  const [query, setQuery] = useState('')
  const [scroll, setScroll] = useState(0)
  const list = useRef<HTMLDivElement>(null)
  const starred = useMemo(() => new Set(favorites), [favorites])
  const rows = useMemo(() => {
    const term = query.trim().toUpperCase()
    return markets.filter(({ symbol, name }) => (!favoritesOnly || starred.has(symbol))
      && (symbol.includes(term) || name?.toUpperCase().includes(term)))
      .sort((a, b) => Number(starred.has(b.symbol)) - Number(starred.has(a.symbol)))
  }, [markets, query, favoritesOnly, starred])
  const resetScroll = () => { list.current?.scrollTo(0, 0); setScroll(0) }
  const start = Math.max(0, Math.min(rows.length - 1, Math.floor(scroll / rowHeight) - 3))

  return <>
    <input className="market-search" aria-label="Знайти пару" placeholder="Пошук пари" value={query}
      onChange={(e) => { setQuery(e.target.value); resetScroll() }} />
    <div className="hunter-list-tabs">
      <button aria-pressed={!favoritesOnly} onClick={() => { setFavoritesOnly(false); resetScroll() }}>Всі</button>
      <button aria-pressed={favoritesOnly} onClick={() => { setFavoritesOnly(true); resetScroll() }}>Обрані</button>
    </div>
    <div className="market-list manual-market-list" ref={list} onScroll={(e) => setScroll(e.currentTarget.scrollTop)}>
      {!rows.length && <p className="scanner-empty">{markets.length ? 'Пар не знайдено.' : 'Завантаження пар…'}</p>}
      <div style={{ height: rows.length * rowHeight, position: 'relative' }}>
        {rows.slice(start, start + 32).map((market, index) => <div className="manual-market-row" key={market.symbol}
          style={{ top: (start + index) * rowHeight, height: rowHeight }}>
          <button className={`market-row${selected === market.symbol ? ' selected' : ''}`} aria-pressed={selected === market.symbol}
            onClick={() => onSelect(market.symbol)}>
            <span className="market-name"><strong>{market.symbol}</strong><small>{market.name}</small></span>
            <span className="market-data"><strong>{market.price == null ? '—' : formatPrice(market.price)}</strong>
              <small className={market.change >= 0 ? 'positive' : 'negative'}>{Number.isFinite(market.change) ? `${market.change >= 0 ? '+' : ''}${market.change.toFixed(2)}%` : '—'}</small>
            </span>
          </button>
          <button className="market-star" aria-pressed={starred.has(market.symbol)} aria-label={`Обране: ${market.symbol}`}
            onClick={() => setFavorites((previous) => previous.includes(market.symbol)
              ? previous.filter((symbol) => symbol !== market.symbol) : [...previous, market.symbol])}>
            <Star size={14} fill={starred.has(market.symbol) ? 'currentColor' : 'none'} />
          </button>
        </div>)}
      </div>
    </div>
  </>
}
