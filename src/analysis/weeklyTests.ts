import { frameSeconds, type AnalysisConfig } from './config.ts'
import type { Zone } from './types.ts'

// Bar times are UTC seconds. A wick is never evidence until its reaction
// closes. Even a later confirmation of the breakout cannot add another test.
export function weeklyContacts(zone: Zone, at: number, hours: number) {
  const from = at - hours * 3600
  const before = zone.breakMark?.from != null ? zone.breakMark.from / 1000 : zone.breakTime ?? at
  return zone.touchHistory?.valid.filter((touch) => touch.at >= from && touch.at < before
    && touch.confirmedAt <= Math.min(at, before) && touch.deviation <= 1) ?? []
}

export function testedLevel(zone: Zone, at: number, hours: number, cfg: AnalysisConfig,
  minimum: number, historyBars: number) {
  if (zone.swept || zone.geometricCross || zone.status === 'FALSE_BREAKOUT' || zone.status === 'INVALIDATED') return false
  const contacts = weeklyContacts(zone, at, hours)
  if (!contacts.length || contacts.length < minimum || contacts.length !== zone.touches) return false
  const step = frameSeconds(zone.frame)
  return contacts.at(-1)!.at - contacts[0].at >= historyBars * step
    && contacts.every((touch, i) => (i === 0 || touch.at - contacts[i - 1].at >= cfg.independentBars * step)
      && touch.reactionATR + 1e-9 >= cfg.touchReactionATR
      && (zone.projection || touch.price >= zone.low && touch.price <= zone.high))
    && contacts.reduce((sum, touch) => sum + touch.deviation, 0) / contacts.length <= cfg.touchGeometry
}
