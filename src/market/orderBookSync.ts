export type DepthDelta = { U: number; u: number; pu: number; b: [string, string][]; a: [string, string][]; E: number }
export type DepthSnapshot = { lastUpdateId: number; bids: [string, string][]; asks: [string, string][] }
export type WallEvent = { time: number; side: 'bid' | 'ask'; price: number; notional: number; action: 'appeared' | 'disappeared' | 'changed' | 'possible-move'; execution: 'unknown' }
const maxLevelsPerSide = 6000
export class OrderBookSync {
  bids = new Map<number, number>(); asks = new Map<number, number>()
  ready = false; lastId = 0; lastEventAt = 0
  private buffer: DepthDelta[] = []; private initialized = false; private bridged = false
  private coveredBidMin = Infinity; private coveredAskMax = -Infinity
  walls: WallEvent[] = []
  readonly wallThreshold: number
  constructor(wallThreshold = 100000) { this.wallThreshold = wallThreshold }
  snapshot(snapshot: DepthSnapshot) {
    if (!Number.isSafeInteger(snapshot.lastUpdateId) || !Array.isArray(snapshot.bids) || !Array.isArray(snapshot.asks)) throw new Error('Invalid snapshot')
    this.bids.clear(); this.asks.clear(); this.update(this.bids, snapshot.bids); this.update(this.asks, snapshot.asks)
    this.coveredBidMin = Math.min(...this.bids.keys()); this.coveredAskMax = Math.max(...this.asks.keys())
    this.lastId = snapshot.lastUpdateId; this.initialized = true; this.bridged = false; this.ready = false
    const pending = this.buffer; this.buffer = []; for (const delta of pending) this.delta(delta)
  }
  delta(delta: DepthDelta) {
    if (![delta.U, delta.u, delta.pu].every(Number.isSafeInteger) || delta.U > delta.u || delta.pu >= delta.u
      || !Number.isFinite(delta.E) || !Array.isArray(delta.b) || !Array.isArray(delta.a)) throw new Error('Invalid depth delta')
    if (!this.initialized) { this.buffer.push(delta); if (this.buffer.length > 2000) throw new Error('Snapshot buffer overflow'); return }
    if (delta.u < this.lastId || (this.bridged && delta.u === this.lastId)) return
    const overlapsSnapshot = delta.U <= this.lastId && delta.u >= this.lastId
    // An illiquid symbol can send its first delta strictly after the snapshot.
    // An exact pu match also proves continuity without assuming adjacent IDs.
    const followsSnapshot = delta.U > this.lastId && delta.pu === this.lastId
    const contiguous = this.bridged ? delta.pu === this.lastId : overlapsSnapshot || followsSnapshot
    if (!contiguous) { this.ready = false; throw new Error('Depth sequence gap; resnapshot required') }
    for (const [side, rows, map] of [['bid', delta.b, this.bids], ['ask', delta.a, this.asks]] as const) for (const [rawPrice, rawQuantity] of rows) {
      const price = Number(rawPrice), quantity = Number(rawQuantity), before = map.get(price) ?? 0
      if (Math.max(before, quantity) * price >= this.wallThreshold && before !== quantity) {
        const action = quantity === 0 ? 'disappeared' : before === 0 ? 'appeared' : 'changed'
        const moved = action === 'appeared' && this.walls.some((e) => e.side === side && e.action === 'disappeared' && delta.E - e.time < 1000 && Math.abs(e.notional - price * quantity) / e.notional < 0.2)
        this.walls.push({ time: delta.E, side, price, notional: Math.max(before, quantity) * price, action: moved ? 'possible-move' : action, execution: 'unknown' })
      }
    }
    this.update(this.bids, delta.b); this.update(this.asks, delta.a)
    if (this.bids.size > maxLevelsPerSide || this.asks.size > maxLevelsPerSide) {
      this.ready = false
      throw new Error('Depth cache limit; resnapshot required')
    }
    if (!this.bids.size || !this.asks.size || Math.max(...this.bids.keys()) >= Math.min(...this.asks.keys())) {
      this.ready = false
      throw new Error('Empty or crossed book')
    }
    this.lastId = delta.u; this.bridged = true; this.ready = true; this.lastEventAt = Date.now(); this.walls = this.walls.slice(-100)
  }
  private update(map: Map<number, number>, rows: [string, string][]) {
    for (const [p, q] of rows) { const price = Number(p), quantity = Number(q); if (!(price > 0) || !Number.isFinite(quantity) || quantity < 0) throw new Error('Invalid book level'); if (quantity === 0) map.delete(price); else map.set(price, quantity) }
  }
  view(rangePct = 1) {
    const bids = [...this.bids].sort((a, b) => b[0] - a[0]), asks = [...this.asks].sort((a, b) => a[0] - b[0])
    if (!bids.length || !asks.length || bids[0][0] >= asks[0][0]) { this.ready = false; throw new Error('Empty or crossed book') }
    const mid = (bids[0][0] + asks[0][0]) / 2
    // A sparse delta beyond the snapshot boundary does not prove coverage of
    // the unobserved prices between it and the snapshot's outermost level.
    const effectiveRange = Math.max(0, Math.min(rangePct, (mid - this.coveredBidMin) / mid * 100, (this.coveredAskMax - mid) / mid * 100))
    const low = mid * (1 - effectiveRange / 100), high = mid * (1 + effectiveRange / 100)
    const bid = bids.filter(([p]) => p >= low), ask = asks.filter(([p]) => p <= high)
    const bidNotional = bid.reduce((s, [p, q]) => s + p * q, 0), askNotional = ask.reduce((s, [p, q]) => s + p * q, 0)
    return { mid, bids: bid, asks: ask, bidNotional, askNotional, imbalance: this.ready && effectiveRange > 0 && bidNotional + askNotional > 0 ? (bidNotional - askNotional) / (bidNotional + askNotional) : null, complete: effectiveRange >= rangePct - 1e-9, ready: this.ready, receivedAt: this.lastEventAt, rangePct: effectiveRange, requestedRangePct: rangePct }
  }
}
export type BookView = ReturnType<OrderBookSync['view']>
