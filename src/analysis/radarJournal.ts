import type { RadarRecord } from './journal.ts'
import { episodeId, isWarning } from './preBreakout.ts'

export const radarHorizons = [1, 3, 5, 10, 15, 30] as const
const minute = 60000
const percentile = (items: number[], fraction: number) => items.length
  ? items.sort((a, b) => a - b)[Math.floor((items.length - 1) * fraction)] : null

export function summarizeRadar(records: RadarRecord[], now: number) {
  const warnings = new Map<string, number>(), displays = new Map<string, number>()
  const crosses = new Map<string, { from?: number; through: number }>()
  const renderDelay: number[] = [], notificationDelay: number[] = []
  let errors = 0, deliveries = 0
  for (const record of records) {
    const { row, observedAt } = record, id = episodeId(row)
    if (record.type === 'resolution') errors++
    const crossing = record.crossing ?? (record.type === 'stage' && row.radar?.crossedAt !== undefined
      ? { from: row.radar.crossingFrom, through: row.radar.crossedAt } : undefined)
    if (crossing && crossing.through < (crosses.get(id)?.through ?? Infinity)) crosses.set(id, crossing)
    if (record.type === 'delivery') {
      deliveries++
      if (row.radar) notificationDelay.push(observedAt - row.radar.processedAt)
    }
    if (!row.radar || !isWarning(row.status)) continue
    if (record.type === 'stage') warnings.set(id, Math.min(warnings.get(id) ?? Infinity, row.radar.firstAt))
    if (record.type === 'display' || record.type === 'delivery' && record.channel === 'toast') {
      displays.set(id, Math.min(displays.get(id) ?? Infinity, observedAt))
      if (record.type === 'display') renderDelay.push(observedAt - row.radar.processedAt)
    }
  }
  const measure = (events: Map<string, number>) => {
    const leads = [...events].flatMap(([id, time]) => {
      const item = crosses.get(id)
      return item?.from === undefined ? [] : [{ low: (item.from - time) / minute, high: (item.through - time) / minute }]
    })
    return { count: events.size, measured: leads.length, late: leads.filter((lead) => lead.high <= 0).length,
      lead1to10: leads.filter((lead) => lead.low >= 1 && lead.high <= 10).length,
      medianMin: percentile(leads.map((lead) => lead.low), 0.5), medianMax: percentile(leads.map((lead) => lead.high), 0.5),
      horizons: radarHorizons.map((horizon) => {
        let matched = 0, censored = 0, unknown = 0
        for (const [id, time] of events) {
          if (now - time < horizon * minute) { censored++; continue }
          const cross = crosses.get(id)
          if (!cross || cross.through <= time) continue
          if (cross.from === undefined || cross.from < time || cross.from <= time + horizon * minute && cross.through > time + horizon * minute) unknown++
          else if (cross.through <= time + horizon * minute) matched++
        }
        return { horizon, matched, censored, unknown, mature: events.size - censored - unknown }
      }) }
  }
  return { recorded: records.length, inspected: crosses.size, errors, deliveries,
    algorithm: measure(warnings), shown: measure(displays),
    renderMs: [0.5, 0.95, 0.99].map((p) => percentile(renderDelay, p)),
    notifyMs: [0.5, 0.95, 0.99].map((p) => percentile(notificationDelay, p)) }
}
