export type PriceEvent = { symbol: string; price: number; at: number; exchangeEventAt?: number; receivedAt?: number; sequence?: number; wick?: { time: number; high: number; low: number }; source: 'trade' | '1m' | 'base' | 'ticker' | 'replay' }

type Shard = {
  wanted: Set<string>
  active: Set<string>
  socket?: WebSocket
  retry?: ReturnType<typeof setTimeout>
  attempt: number
}

export class HotStreams {
  private shards = new Map<number, Shard>()
  private index: Map<string, number>
  private requestId = 0
  private stopped = false
  private readonly groupSize = 120
  private onPrice: (event: PriceEvent) => void
  private onGap: (symbols: string[]) => void

  constructor(symbols: string[], onPrice: (event: PriceEvent) => void, onGap: (symbols: string[]) => void) {
    this.index = new Map(symbols.map((symbol, i) => [symbol, Math.floor(i / this.groupSize)]))
    this.onPrice = onPrice
    this.onGap = onGap
  }

  sync(symbols: Iterable<string>) {
    if (this.stopped) return
    for (const shard of this.shards.values()) shard.wanted.clear()
    for (const symbol of symbols) {
      const index = this.index.get(symbol)
      if (index === undefined) continue
      const shard = this.shards.get(index) ?? { wanted: new Set<string>(), active: new Set<string>(), attempt: 0 }
      shard.wanted.add(symbol)
      this.shards.set(index, shard)
    }
    for (const shard of this.shards.values()) this.reconcile(shard)
  }

  private reconcile(shard: Shard) {
    if (this.stopped) return
    if (!shard.wanted.size) {
      clearTimeout(shard.retry); shard.retry = undefined
      shard.socket?.close()
      return
    }
    if (!shard.socket) {
      if (!shard.retry) this.open(shard)
      return
    }
    if (shard.socket.readyState !== 1) return
    const changes = [
      ['UNSUBSCRIBE', [...shard.active].filter((symbol) => !shard.wanted.has(symbol))],
      ['SUBSCRIBE', [...shard.wanted].filter((symbol) => !shard.active.has(symbol))],
    ] as const
    for (const [method, symbols] of changes) if (symbols.length) {
      const params = symbols.flatMap((symbol) => [`${symbol.toLowerCase()}@aggTrade`, `${symbol.toLowerCase()}@kline_1m`])
      shard.socket.send(JSON.stringify({ method, params, id: ++this.requestId }))
    }
    shard.active = new Set(shard.wanted)
  }

  private open(shard: Shard) {
    const names = [...shard.wanted].flatMap((symbol) => [`${symbol.toLowerCase()}@aggTrade`, `${symbol.toLowerCase()}@kline_1m`])
    const socket = new WebSocket(`wss://fstream.binance.com/market/stream?streams=${names.join('/')}`)
    shard.socket = socket
    shard.active = new Set(shard.wanted)
    socket.onopen = () => this.reconcile(shard)
    socket.onerror = () => socket.close()
    socket.onclose = () => {
      if (this.stopped || shard.socket !== socket) return
      shard.socket = undefined
      this.onGap([...shard.active])
      shard.active.clear()
      if (!shard.wanted.size) return
      const delay = Math.min(60000, 1000 * 2 ** Math.min(shard.attempt++, 6))
      shard.retry = setTimeout(() => { shard.retry = undefined; this.reconcile(shard) }, delay)
    }
    socket.onmessage = ({ data }) => {
      const receivedAt = Date.now()
      if (this.stopped || shard.socket !== socket) return
      try {
        const raw = JSON.parse(data)
        if (raw.code !== undefined) { socket.close(); return }
        const item = raw.data ?? raw
        if (!shard.wanted.has(item.s) || (item.e !== 'aggTrade' && item.k?.i !== '1m')) return
        const trade = item.e === 'aggTrade'
        const price = Number(trade ? item.p : item.k.c), at = Number(trade ? item.T : item.E)
        if (!(price > 0) || !Number.isFinite(price) || !Number.isFinite(at)) return
        shard.attempt = 0
        const publishedAt = Number(item.E)
        this.onPrice({ symbol: item.s, price, at, exchangeEventAt: Number.isFinite(publishedAt) ? publishedAt : at,
          receivedAt, source: trade ? 'trade' : '1m', sequence: trade && Number.isSafeInteger(item.a) ? item.a : undefined,
          wick: trade ? undefined : { time: Number(item.k.t), high: Number(item.k.h), low: Number(item.k.l) } })
      } catch { /* Ignore invalid messages without refreshing the observed price. */ }
    }
  }

  stop() {
    this.stopped = true
    for (const shard of this.shards.values()) { clearTimeout(shard.retry); shard.socket?.close() }
    this.shards.clear()
  }
}
