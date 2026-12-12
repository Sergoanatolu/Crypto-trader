import type { ScanRow, Setup, Status } from './types.ts'
import type { AnalysisConfig } from './config.ts'
import { runtimeConfig, signalKey } from './runtime.ts'
import type { SignalLock } from './signalStability.ts'
export type SignalSnapshot = { id: string; version: string; configId: string; config: AnalysisConfig; detectedAt: number; observedAt: number; setup: Setup; market: { quoteVolume: number | null; change: number | null; observedAt: number | null }; availableFactors: number }
export type SignalEvent = { id: string; snapshotId: string; time: number; observedAt: number; from: Status | null; to: Status; reason: string; decision: Setup }
function canonical(value: unknown): string { if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`; if (value && typeof value === 'object') return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`; return JSON.stringify(value) }
export function configHash(value: unknown) { let hash = 2166136261; for (const char of canonical(value)) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619); return (hash >>> 0).toString(16) }
const reasons: Record<Status, string> = { WATCHING: 'Рівень доступний для спостереження', FORMING: 'Формація знайдена', APPROACHING: 'Ціна наблизилась до межі', COMPRESSION: 'Геометрія та оцінка підтиснення відповідають порогу', CONSOLIDATION: 'Ціна в підтвердженому діапазоні', READY: 'Досягнуто налаштований поріг якості', PRE_BREAKOUT: 'Радар виявив підготовку до пробою', IMMINENT: 'Ціна впритул до межі', LATE: 'Ціна вже відійшла за межу', BREAKOUT: 'Закриття за межею з ATR-буфером', CONFIRMED: 'Послідовні закриття та обсяг відповідають умовам', RETEST: 'Окремий повторний тест після пробою', FALSE_BREAKOUT: 'Повернення за первинну межу', INVALIDATED: 'Формація втратила валідність або актуальність' }
export class SignalLedger {
  private states = new Map<string, Status>()
  restore(events: SignalEvent[]) {
    for (const event of [...events].reverse()) this.states.set(event.snapshotId, event.to)
  }
  ingest(rows: (Setup | ScanRow)[], config: AnalysisConfig, observedAt = Date.now(), includeLive = false) {
    const snapshots: SignalSnapshot[] = [], events: SignalEvent[] = [], configId = configHash(config)
    for (const row of rows) {
      if (!row.confirmed && !includeLive) continue
      const id = ('signalId' in row && row.signalId) || `${runtimeConfig.version}:${configId}:${signalKey(row)}${row.confirmed ? '' : ':live'}`, from = this.states.get(id) ?? null
      if (from === row.status) continue
      if (from === null) snapshots.push(structuredClone({ id, version: runtimeConfig.version, configId, config, detectedAt: row.firstDetectedAt ?? row.updatedAt, observedAt, setup: row, market: { quoteVolume: 'quoteVolume' in row ? row.quoteVolume : null, change: 'change' in row ? row.change : null, observedAt: 'marketObservedAt' in row ? row.marketObservedAt ?? null : null }, availableFactors: row.factors.filter((f) => f.value !== null).reduce((s, f) => s + f.weight, 0) }))
      const reason = row.status === 'BREAKOUT'
        ? row.confirmed ? 'Закриття за зовнішньою межею' : 'Ринкова ціна перетнула зовнішню межу'
        : reasons[row.status]
      events.push({ id: `${id}:${row.updatedAt}:${row.status}`, snapshotId: id, time: row.eventAt ?? row.updatedAt, observedAt, from, to: row.status, reason: [reason, ...(row.riskReasons ?? [])].join(' · '), decision: structuredClone(row) })
      this.states.delete(id)
      this.states.set(id, row.status)
      if (this.states.size > 40000) this.states.delete(this.states.keys().next().value!)
    }
    return { snapshots, events }
  }
}
export type JournalNote = { id: string; time: number; symbol: string; text: string; paper?: { positionId: string; direction: 'LONG' | 'SHORT'; entry: number; size: number; exit: number | null; pnl: number | null; feeBps: number; slippageBps: number } }
export type RadarRecord = {
  id: string; observedAt: number; type: 'stage' | 'crossing' | 'resolution' | 'display' | 'delivery'; row: ScanRow
  policy?: import('./preBreakout.ts').RadarPolicy; channel?: 'toast' | 'sound'
  crossing?: { from?: number; through: number }
}
const stores = ['signals', 'events', 'notes', 'outcomes', 'backtests', 'radar', 'stability'] as const
type Store = typeof stores[number]
let database: Promise<IDBDatabase> | undefined
function openDatabase() {
  database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('breakout-terminal', runtimeConfig.journalVersion)
    request.onupgradeneeded = () => { for (const name of stores) { const store = request.result.objectStoreNames.contains(name) ? request.transaction!.objectStore(name) : request.result.createObjectStore(name, { keyPath: 'id' }); if (!store.indexNames.contains('recordedAt')) store.createIndex('recordedAt', name === 'notes' || name === 'backtests' ? 'time' : name === 'outcomes' ? 'through' : 'observedAt') } }
    request.onsuccess = () => { request.result.onversionchange = () => { request.result.close(); database = undefined }; resolve(request.result) }; request.onerror = () => { database = undefined; reject(request.error) }
    request.onblocked = () => { database = undefined; reject(new Error('Журнал заблокований іншою вкладкою')) }
  })
  return database
}
export async function appendRecords<T extends { id: string }>(store: Store, rows: T[]) {
  if (!rows.length) return
  const db = await openDatabase()
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite')
    for (const row of rows) {
      const request = tx.objectStore(store).add(row)
      request.onerror = (event) => { if (request.error?.name === 'ConstraintError') { event.preventDefault(); event.stopPropagation() } }
    }
    tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error)
  })
  window.dispatchEvent(new Event('breakout-journal-updated'))
}
export async function readRecords<T>(store: Store, limit = 1000, offset = 0): Promise<T[]> {
  const db = await openDatabase()
  return new Promise((resolve, reject) => {
    const request = db.transaction(store).objectStore(store).index('recordedAt').openCursor(null, 'prev'), rows: T[] = []
    request.onsuccess = () => {
      const cursor = request.result
      if (!cursor || rows.length >= limit) { resolve(rows); return }
      if (offset > 0) { cursor.advance(offset); offset = 0; return }
      rows.push(cursor.value); cursor.continue()
    }
    request.onerror = () => reject(request.error)
  })
}

export async function readSignalLock(id: string): Promise<SignalLock | undefined> {
  const db = await openDatabase()
  return new Promise((resolve, reject) => {
    const request = db.transaction('stability').objectStore('stability').get(id)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

export async function readActiveLocks(since: number): Promise<SignalLock[]> {
  const db = await openDatabase()
  return new Promise((resolve, reject) => {
    const request = db.transaction('stability').objectStore('stability').index('recordedAt').getAll(IDBKeyRange.lowerBound(since))
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

export async function saveSignalLocks(rows: SignalLock[]) {
  if (!rows.length) return
  const db = await openDatabase()
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction('stability', 'readwrite'), store = tx.objectStore('stability')
    for (const row of rows) {
      const request = store.get(row.id)
      request.onsuccess = () => {
        const prior: SignalLock | undefined = request.result
        if (!prior || prior.history.length <= row.history.length && prior.cursor <= row.cursor) store.put(row)
      }
    }
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error)
  })
}
