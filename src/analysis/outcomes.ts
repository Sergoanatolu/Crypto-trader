import type { Bar } from '../levels.ts'
import type { SignalSnapshot } from './journal.ts'
import { frameSeconds } from './config.ts'
export type SignalOutcome = { id: string; snapshotId: string; through: number; horizonsPct: Record<string, number | null>; mfePct: number | null; maePct: number | null; targetMinutes: number | null; invalidationMinutes: number | null; complete: boolean; milestone: number }
export function measureOutcome(snapshot: SignalSnapshot, bars: Bar[], now = Date.now()): SignalOutcome {
  const setup = snapshot.setup, seconds = frameSeconds(setup.frame), sign = setup.direction === 'LONG' ? 1 : -1
  // A live signal can be detected halfway through the next candle. Use the next
  // full interval instead of treating unseen intrabar highs and lows as outcomes.
  const observed = snapshot.observedAt / 1000
  const start = snapshot.version.startsWith('4.')
    ? setup.updatedAt + Math.max(0, Math.ceil((observed - setup.updatedAt) / seconds)) * seconds
    : snapshot.detectedAt
  const closed = bars.filter((b) => (b.time + seconds) * 1000 <= now), through = closed.at(-1) ? closed.at(-1)!.time + seconds : start
  const horizonsPct: Record<string, number | null> = {}; let milestone = 0
  for (const minutes of [5, 15, 30, 60, 240]) {
    const target = start + minutes * 60, candle = closed.find((b) => b.time + seconds === target)
    horizonsPct[String(minutes)] = candle ? sign * (candle.close - setup.price) / setup.price * 100 : null
    if (through >= target) milestone = minutes
  }
  const future = closed.filter((b) => b.time >= start && b.time < start + 240 * 60)
  const covered = future.length > 0 && future[0].time === start && future.every((b, i) => !i || b.time - future[i - 1].time === seconds)
  const favorable = covered ? Math.max(0, ...future.map((b) => sign > 0 ? b.high - setup.price : setup.price - b.low)) : null
  const adverse = covered ? Math.max(0, ...future.map((b) => sign > 0 ? setup.price - b.low : b.high - setup.price)) : null
  const target = setup.scenario?.target, stop = setup.scenario?.invalidation
  const touchedTarget = target == null ? undefined : future.find((b) => sign > 0 ? b.high >= target : b.low <= target)
  const touchedStop = stop == null ? undefined : future.find((b) => sign > 0 ? b.low <= stop : b.high >= stop)
  return { id: `${snapshot.id}:${milestone}`, snapshotId: snapshot.id, through, horizonsPct, mfePct: favorable === null ? null : favorable / setup.price * 100, maePct: adverse === null ? null : adverse / setup.price * 100, targetMinutes: touchedTarget ? (touchedTarget.time + seconds - start) / 60 : null, invalidationMinutes: touchedStop ? (touchedStop.time + seconds - start) / 60 : null, complete: through >= start + 240 * 60 && covered, milestone }
}
