import { useState } from 'react'
import { useSavedState } from './useSavedState'
import type { ScanMarket, ScanRow } from './analysis/types'
const value = (n: number | null | undefined) => n === null || n === undefined ? 'N/A' : n.toFixed(2)
export function MarketOverview({ markets, rows }: { markets: ScanMarket[]; rows: ScanRow[] }) {
  const positive = markets.filter((m) => m.change > 0).length, breadth = markets.length ? positive / markets.length * 100 : null
  return <div className="market-overview"><strong>Огляд ринку</strong><span>BTC {value(markets.find((m) => m.symbol === 'BTCUSDT')?.change)}%</span><span>ETH {value(markets.find((m) => m.symbol === 'ETHUSDT')?.change)}%</span><span>Зростання {value(breadth)}% · падіння {value(markets.length ? markets.filter((m) => m.change < 0).length / markets.length * 100 : null)}%</span><span>Видимі сетапи: LONG {rows.filter((r) => r.direction === 'LONG').length} / SHORT {rows.filter((r) => r.direction === 'SHORT').length}</span><span>Режим: {breadth === null ? 'N/A' : breadth > 65 ? 'Переважає зростання' : breadth < 35 ? 'Переважає падіння' : 'Змішаний'}</span></div>
}
export function Presets({ value, onApply }: { value: unknown; onApply: (value: unknown) => void }) {
  const [saved, setSaved] = useSavedState<Record<string, unknown>>('vanta-presets-v1', {}, (v) => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {})
  const [name, setName] = useState('')
  return <div className="scanner-presets"><input aria-label="Назва пресету" value={name} onChange={(e) => setName(e.target.value)} placeholder="Назва пресету" /><button disabled={!name.trim()} onClick={() => setSaved((s) => ({ ...s, [name.trim()]: value }))}>Зберегти пресет</button><select aria-label="Збережені пресети" defaultValue="" onChange={(e) => { if (e.target.value) onApply(saved[e.target.value]); e.target.value = '' }}><option value="">Збережені пресети…</option>{Object.keys(saved).map((n) => <option key={n}>{n}</option>)}</select></div>
}
