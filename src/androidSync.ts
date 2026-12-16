import { decodeLevelAlerts, type LevelAlert } from './levelAlerts.ts'

const relay = 'https://crypto-levels-sync.xalker83.workers.dev/v1'
export const androidKey = 'crypto-android-sync-v1'
export type RelayState = { revision: number; connected: boolean; alerts: LevelAlert[] }
export type Pair = { code: string; expiresAt: number }
export type UpdateAlerts = (edit: (before: LevelAlert[]) => LevelAlert[]) => Promise<boolean>

export function desktopToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

export class LinkExpired extends Error {}

async function request(token: string, path: string, method = 'GET', body?: object) {
  const response = await fetch(relay + path, {
    method, credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
    headers: { Authorization: 'Bearer ' + token, ...(body && { 'Content-Type': 'application/json' }) },
    body: body && JSON.stringify(body), signal: AbortSignal.timeout(8000),
  })
  if (response.status === 401) throw new LinkExpired()
  if (!response.ok && !(response.status === 409 && path === '/sync')) throw Error('Relay unavailable')
  return response
}

export async function pairPhone(token: string): Promise<Pair> {
  const pair = await (await request(token, '/pair', 'POST', {})).json()
  if (typeof pair?.code !== 'string' || !/^[A-Z0-9]{12}$/.test(pair.code) || !Number.isSafeInteger(pair.expiresAt)) {
    throw Error('Invalid pairing code')
  }
  return pair
}

export const revokePhone = (token: string) => request(token, '/link', 'DELETE')

async function parseState(response: Response): Promise<RelayState> {
  const data = await response.json()
  const alerts = decodeLevelAlerts(data?.alerts)
  if (!Number.isSafeInteger(data?.revision) || data.revision < 0 || typeof data.connected !== 'boolean'
    || !Array.isArray(data.alerts) || data.alerts.length !== alerts.length) throw Error('Invalid relay state')
  return { revision: data.revision, connected: data.connected, alerts }
}

const sameLevel = (a: LevelAlert, b: LevelAlert) => a.id === b.id && a.createdAt === b.createdAt
  && a.symbol === b.symbol && a.target === b.target && a.withinPct === b.withinPct

const sameResult = (a: LevelAlert, b: LevelAlert) => a.side === b.side && a.status === b.status
  && a.result?.at === b.result?.at && a.result?.price === b.result?.price

// The browser owns the list. If both devices fired, keep the first result accepted by the relay.
function mergeResults(local: LevelAlert[], remote: LevelAlert[]) {
  const byId = new Map(remote.map(row => [row.id, row]))
  const next = local.map(row => {
    const result = byId.get(row.id)
    if (!result || result.status === 'armed' || !sameLevel(row, result) || sameResult(row, result)) return row
    return { ...row, side: result.side, status: result.status, result: result.result }
  })
  return next.some((row, i) => row !== local[i]) ? next : local
}

function synced(local: LevelAlert[], remote: LevelAlert[]) {
  return local.length === remote.length && local.every((row, i) => sameLevel(row, remote[i]) && sameResult(row, remote[i]))
}

export async function syncPhone(token: string, update: UpdateAlerts, previous?: RelayState): Promise<RelayState> {
  const response = await request(token, '/state' + (previous ? '?since=' + previous.revision : ''))
  let state = response.status === 204 && previous ? previous : await parseState(response)
  for (let attempt = 0; attempt < 3; attempt++) {
    // Read localStorage again under the same lock as chart updates, including after a 409.
    let alerts: LevelAlert[] = []
    const saved = await update(before => {
      alerts = mergeResults(before, state.alerts)
      return alerts
    })
    if (!saved) throw Error('Local storage unavailable')
    if (synced(alerts, state.alerts)) return state
    const result = await request(token, '/sync', 'POST', { revision: state.revision, alerts })
    state = await parseState(result)
    if (result.ok && synced(alerts, state.alerts)) return state
  }
  throw Error('Concurrent relay update')
}
