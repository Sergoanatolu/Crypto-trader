export type LevelAlert = { id: string; symbol: string; target: number; withinPct: number; createdAt: number;
  side?: -1 | 1; status: 'armed' | 'fired' | 'passed'; result?: { at: number; price: number } }
export type LevelQuote = { price: number; at: number }

const liveMs = 30_000
const validId = (value: unknown) => typeof value === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(value)
const validSymbol = (value: unknown) => typeof value === 'string' && /^[A-Z0-9]{2,24}USDT$/.test(value)
const positive = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0
export const validTarget = (symbol: string, target: number, withinPct: number) =>
  validSymbol(symbol) && positive(target) && positive(withinPct) && withinPct <= 5 && withinPct >= .01

export function decodeLevelAlerts(value: unknown): LevelAlert[] {
  if (!Array.isArray(value)) return []
  return value.filter((row): row is LevelAlert => {
    if (!row || !validId(row.id) || !validTarget(row.symbol, row.target, row.withinPct) || !positive(row.createdAt)
      || !['armed', 'fired', 'passed'].includes(row.status) || (row.side !== undefined && row.side !== 1 && row.side !== -1)) return false
    return row.status === 'armed' || Boolean(row.result && positive(row.result.at) && positive(row.result.price))
  }).slice(0, 100)
}

export function quoteIsFresh(quote: LevelQuote | undefined, now: number): quote is LevelQuote {
  return !!quote && positive(quote.price) && positive(quote.at) && quote.at >= now - liveMs && quote.at <= now + 5000
}

const sideOf = (price: number, target: number): -1 | 1 => price < target ? -1 : 1
export function armLevelAlert(id: string, symbol: string, target: number, withinPct: number, now: number, quote?: LevelQuote): LevelAlert {
  return { id, symbol, target, withinPct, createdAt: now, status: 'armed',
    side: quoteIsFresh(quote, now) && quote.price !== target ? sideOf(quote.price, target) : undefined }
}

export function updateLevelAlert(alert: LevelAlert, quote: LevelQuote | undefined, now: number): LevelAlert {
  if (alert.status !== 'armed' || !quoteIsFresh(quote, now) || quote.at < alert.createdAt) return alert
  const { price, at } = quote
  const side = sideOf(price, alert.target)
  if (price === alert.target || alert.side !== undefined && side !== alert.side) {
    return { ...alert, status: 'passed', result: { price, at } }
  }
  const distance = Math.abs(price - alert.target) / alert.target * 100
  if (distance <= alert.withinPct + 1e-10) return { ...alert, side, status: 'fired', result: { price, at } }
  return alert.side === undefined ? { ...alert, side } : alert
}
