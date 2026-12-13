import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { activityOf, decodeSelection, marketRejections, rankGainers, selectionDefaults } from '../src/analysis/breakoutSelection.ts'
import { decodeHunter, scannerHunterDefaults } from '../src/analysis/hunter.ts'
import { decodeRadar } from '../src/analysis/preBreakout.ts'
import type { Direction } from '../src/analysis/types.ts'

// Binance USDT-M perpetual 24h tickers. The activity snapshot and the candle
// replays are separate observations. Never attach today's ticker to past bars.
type Ticker = [string, number, number, number, number, number, number, number]
const raw: Ticker[] = JSON.parse(readFileSync(new URL('./fixtures/usdtm-24h-20261213.json', import.meta.url), 'utf8'))
const now = Math.max(...raw.map((row) => row[7]))
const markets = rankGainers(raw.map(([symbol, price, quoteVolume, tradeCount, change, high, open, observedAt]) =>
  ({ symbol, price, quoteVolume, tradeCount, change, observedAt, peakChange: (high - open) / open * 100 })), now)
const snapshot = (symbol: string, direction: Direction) => ({ ...activityOf(markets.find((m) => m.symbol === symbol)!), direction })
const rejection = (symbol: string, direction: Direction) =>
  marketRejections(snapshot(symbol, direction), now, scannerHunterDefaults.minVolume, selectionDefaults)

test('legacy profiles cannot silently restore a two-contact or 10M scanner', () => {
  const profile = decodeHunter({ minTouches: 2, minVolume: 10_000_000 })
  assert.equal(profile.minTouches, 3)
  assert.equal(profile.minVolume, 100_000_000)
  assert.equal(decodeHunter({ minTouches: 4.5 }).minTouches, 4)
  assert.deepEqual(decodeRadar({ strict: true }).selection, selectionDefaults)
  assert.equal(decodeSelection({ enabled: false }).enabled, false)
  assert.equal(decodeSelection({ baseCloses: 9 }).baseCloses, 5)
  assert.equal(decodeSelection({ leadersPct: -1 }).leadersPct, 1)
  assert.equal(decodeSelection({ growthMin: 25, growthMax: 20 }).growthMax, 25)
})

test('real 522-market snapshot filters turnover, number of trades and direction independently', () => {
  assert.equal(markets.length, 522)
  const passed = (side: Direction) => markets.filter((m) => !rejection(m.symbol, side).length).map((m) => m.symbol).sort()
  assert.deepEqual(passed('LONG'), ['EDENUSDT', 'FIGHTUSDT'])
  assert.deepEqual(passed('SHORT'), ['ATUSDT', 'EVAAUSDT', 'FIGHTUSDT', 'POWERUSDT', 'RIVERUSDT'])
  assert.deepEqual(rejection('1000000MOGUSDT', 'LONG'), ['few-trades'])
  assert.ok(rejection('BTCUSDT', 'LONG').includes('growth-range'))
  assert.ok(rejection('BTCUSDT', 'SHORT').includes('short-context'))
  const ticker = snapshot('FIGHTUSDT', 'LONG')
  const check = (rules: typeof selectionDefaults) => marketRejections(ticker, now, 100_000_000, rules)
  assert.ok(check({ ...selectionDefaults, leadersPct: 1 }).includes('not-leader'))
  assert.ok(check({ ...selectionDefaults, minTrades: 3_000_000 }).includes('few-trades'))
  assert.deepEqual(marketRejections(ticker, now, 200_000_000, selectionDefaults), ['turnover'])
})

test('missing, stale or future activity and a missing cross-market rank cannot confirm a LONG', () => {
  const ticker = snapshot('EDENUSDT', 'LONG')
  const check = (patch: Partial<typeof ticker>) => marketRejections({ ...ticker, ...patch }, now, 1e8, selectionDefaults)
  assert.deepEqual(check({}), [])
  assert.deepEqual(check({ tradeCount: undefined }), ['trades-unavailable'])
  assert.deepEqual(check({ gainerPct: undefined }), ['not-leader'])
  assert.deepEqual(check({ marketObservedAt: now + 1 }), ['ticker-unavailable'])
  assert.deepEqual(check({ marketObservedAt: now - 60_001 }), ['ticker-unavailable'])
  assert.deepEqual(check({ quoteVolume: NaN }), ['turnover'])
  assert.ok(rankGainers(markets, now + 60_001).every((m) => m.gainerPct === undefined))
})
