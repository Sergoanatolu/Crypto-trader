import { edgeAt } from './hunter.ts'
import type { Direction, Setup, Zone } from './types.ts'

export type MarketMark = { at: number; price: number; source: 'trade' | 'quote' | 'candle'; from?: number }

export function priceDrivesTrendCross(zone: Zone, direction: Direction, previous: number, current: number,
  from: number, through: number, buffer: number) {
  if (!zone.projection) return true
  const sign = direction === 'LONG' ? 1 : -1
  const oldEdge = edgeAt(zone, direction, from)
  const edge = edgeAt(zone, direction, through)
  return sign * (current - previous) >= buffer && sign * (current - oldEdge) > 0 && sign * (current - edge) > 0
}

export function breakoutMarker(setup: Setup): MarketMark | undefined {
  if (setup.status === 'RETEST') return setup.level.retestMark
  if (!['BREAKOUT', 'CONFIRMED', 'LATE', 'FALSE_BREAKOUT', 'INVALIDATED'].includes(setup.status) || setup.level.geometricCross) return
  return setup.level.breakMark
}

export function confirmedCandleMark(openTime: number, closeTime: number, close: number): MarketMark {
  return { at: closeTime * 1000, from: openTime * 1000, price: close, source: 'candle' }
}
