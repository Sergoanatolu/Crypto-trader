import type { Bar } from '../levels.ts'
import type { ScanRow } from './types.ts'
import { frameSeconds } from './config.ts'
import { edgeAt, isPreBreakout } from './hunter.ts'
export const runtimeConfig = { concurrency: 3, streamBatch: 160, maxStreams: 2000, reconnectMaxMs: 60000, alertCooldownMs: 60000, version: '5.0.0', journalVersion: 5 }
export function mergeBars(previous: Bar[], incoming: Bar[], frame: string, limit = 499) {
  const step = frameSeconds(frame)
  const bars = [...new Map([...previous, ...incoming].map((b) => [b.time, b])).values()].sort((a, b) => a.time - b.time).slice(-limit)
  const gap = bars.some((b, i) => i > 0 && b.time - bars[i - 1].time !== step)
  return { bars, gap }
}
export function signalKey(row: Pick<ScanRow, 'symbol' | 'frame' | 'direction' | 'level'>) { return `${row.symbol}:${row.frame}:${row.direction}:${row.level.id}` }
export function relatedLevels(a: ScanRow, b: ScanRow, crossFrame = true) {
  if (a.symbol !== b.symbol || a.direction !== b.direction) return false
  const longer = Math.max(frameSeconds(a.frame), frameSeconds(b.frame))
  if (a.frame !== b.frame && (!crossFrame || longer / Math.min(frameSeconds(a.frame), frameSeconds(b.frame)) > 6
    || Math.abs(a.updatedAt - b.updatedAt) > longer)) return false
  const at = Math.max(a.updatedAt, b.updatedAt), start = Math.max(at - longer, a.level.anchorTime, b.level.anchorTime)
  const sign = a.direction === 'LONG' ? 1 : -1
  const overlap = (time: number) => {
    const range = (row: ScanRow) => {
      const edge = edgeAt(row.level, row.direction, time), inner = edge - sign * (row.level.high - row.level.low)
      return [Math.min(edge, inner), Math.max(edge, inner)]
    }
    const [lowA, highA] = range(a), [lowB, highB] = range(b)
    return Math.max(lowA, lowB) <= Math.min(highA, highB)
  }
  return overlap(at) && overlap(start)
}
export function topSetups<T extends ScanRow>(rows: T[], grouped = true, related = false, preferHorizontal = false,
  stagePriority?: (row: T) => number) {
  const score = (row: ScanRow) => isPreBreakout(row) ? row.setupScore ?? 0 : row.confirmationScore ?? 0
  const priority = (a: T, b: T) => (stagePriority && stagePriority(a) - stagePriority(b))
    || (preferHorizontal ? Number(b.boundaryType === 'horizontal') - Number(a.boundaryType === 'horizontal') : 0)
  const ordered = [...rows].sort((a, b) => related ? priority(a, b) || score(b) - score(a) || b.levelScore - a.levelScore
    || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id) : priority(a, b) || b.breakoutScore - a.breakoutScore)
  const exact = new Set<string>()
  const ranked = ordered.filter((row) => {
    const key = row.signalId ?? `${signalKey(row)}:${row.confirmed}`
    if (exact.has(key)) return false
    exact.add(key)
    return true
  })
  if (!grouped) return ranked
  const groups: T[] = []
  const byMarket = new Map<string, T[]>()
  for (const row of ranked) {
    const key = related ? `${row.symbol}:${row.direction}` : `${row.symbol}:${row.direction}:${row.confirmed}`
    const bucket = byMarket.get(key) ?? []
    const match = bucket.find((other) => related && row.id === other.id || relatedLevels(other, row, related))
    if (match) {
      if (match.frame !== row.frame) match.relatedFrames = [...new Set([match.frame, ...(match.relatedFrames ?? []), row.frame, ...(row.relatedFrames ?? [])])]
      continue
    }
    const representative = { ...row }
    bucket.push(representative); byMarket.set(key, bucket); groups.push(representative)
  }
  return groups.sort(priority)
}
export function parseKline(row: unknown): Bar {
  if (!Array.isArray(row) || row.length < 6) throw new Error('Invalid OHLCV response')
  const bar: Bar = { time: Number(row[0]) / 1000, open: Number(row[1]), high: Number(row[2]), low: Number(row[3]), close: Number(row[4]), volume: Number(row[5]) }
  if (row[9] !== undefined) bar.takerBuyVolume = Number(row[9])
  if (row[7] != null && Number.isFinite(Number(row[7])) && Number(row[7]) >= 0) bar.quoteVolume = Number(row[7])
  if (![bar.time, bar.open, bar.high, bar.low, bar.close, bar.volume].every(Number.isFinite)) throw new Error('Invalid OHLCV values')
  return bar
}

export class KlineStreams {
  private sockets: WebSocket[] = []
  private timers = new Set<ReturnType<typeof setTimeout>>()
  private stopped = false
  private connected = new Set<number>()
  receivedAt = new Map<string, number>()
  private keys: string[]
  private onBar: (key: string, bar: Bar, closed: boolean, eventAt?: number) => void
  private onState: (state: { connected: number; total: number; streams: number; at: number; repairKeys?: string[] }) => void
  constructor(keys: string[], onBar: (key: string, bar: Bar, closed: boolean, eventAt?: number) => void, onState: (state: { connected: number; total: number; streams: number; at: number; repairKeys?: string[] }) => void) { this.keys = keys; this.onBar = onBar; this.onState = onState }
  start() {
    const streams = this.keys.slice(0, runtimeConfig.maxStreams)
    for (let i = 0; i < streams.length; i += runtimeConfig.streamBatch) this.open(streams.slice(i, i + runtimeConfig.streamBatch), i, 0)
  }
  private open(keys: string[], id: number, attempt: number) {
    if (this.stopped) return
    const names = keys.map((key) => { const [s, f] = key.split(':'); return `${s.toLowerCase()}@kline_${f.toLowerCase()}` }).join('/')
    const socket = new WebSocket(`wss://fstream.binance.com/market/stream?streams=${names}`)
    this.sockets.push(socket)
    const subscriptions = new Set(keys)
    const state = (repairKeys?: string[]) => this.onState({ connected: this.connected.size, total: Math.ceil(Math.min(this.keys.length, runtimeConfig.maxStreams) / runtimeConfig.streamBatch), streams: Math.min(this.keys.length, runtimeConfig.maxStreams), at: Date.now(), repairKeys })
    socket.onopen = () => { this.connected.add(id); state(attempt > 0 ? keys : undefined) }
    socket.onmessage = ({ data }) => {
      if (this.stopped) return
      try {
        const message = JSON.parse(data), item = message.data ?? message, k = item.k
        if (!k || !item.s) return
        const frame = String(k.i).endsWith('h') ? String(k.i).replace('h', 'H') : String(k.i).endsWith('d') ? String(k.i).replace('d', 'D') : String(k.i).endsWith('w') ? String(k.i).replace('w', 'W') : String(k.i)
        const key = `${item.s}:${frame}`
        if (!subscriptions.has(key)) return
        const bar = parseKline([k.t, k.o, k.h, k.l, k.c, k.v, null, k.q, null, k.V])
        this.receivedAt.set(key, Date.now())
        this.onBar(key, bar, k.x === true, Number.isFinite(Number(item.E)) ? Number(item.E) : undefined)
      } catch { /* Invalid frames do not update a valid candle snapshot. */ }
    }
    socket.onerror = () => socket.close()
    socket.onclose = () => {
      this.connected.delete(id); this.sockets = this.sockets.filter((s) => s !== socket); keys.forEach((key) => this.receivedAt.delete(key)); state(keys)
      if (!this.stopped) { const timer = setTimeout(() => { this.timers.delete(timer); this.open(keys, id, attempt + 1) }, Math.min(runtimeConfig.reconnectMaxMs, 1000 * 2 ** Math.min(attempt, 6))); this.timers.add(timer) }
    }
  }
  stop() { this.stopped = true; this.timers.forEach(clearTimeout); for (const socket of this.sockets) socket.close(); this.sockets = [] }
}
