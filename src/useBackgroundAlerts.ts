import { useCallback, useEffect, useState } from 'react'
import type { LevelAlert } from './levelAlerts'

type Device = { id: string; label: string; createdAt: number }
type Owner = { alerts: LevelAlert[]; devices: Device[]; marketError: boolean }
const root = (import.meta.env.VITE_PUSH_API_ORIGIN ?? '').replace(/\/$/, '') + '/alert-api'
const sessionKey = 'crypto-push-owner-session'
const messages: Record<string, string> = {
  'owner-key': 'Ключ власника не підійшов.',
  'pair-expired': 'Код прострочений або вже використаний. Згенеруй новий на ПК.',
  'invalid-phone': 'Цей браузер або його підписку не вдалося прив’язати.',
  'market-unavailable': 'Сервер не отримав свіжу ціну. Спробуй пізніше.',
  'pair-phone-first': 'Спочатку прив’яжи телефон.',
  'already-at-level': 'Ціна вже на рівні.',
  'phone-limit': 'Вже прив’язано п’ять пристроїв.',
  'rule-limit': 'Видали старий рівень, щоб додати новий.',
}
export async function request<T>(path: string, { key, body, method = body ? 'POST' : 'GET' }: {
  key?: string; body?: object; method?: string;
} = {}): Promise<T> {
  const r = await fetch(root + path, {
    method, signal: AbortSignal.timeout(8000), cache: 'no-store', credentials: 'omit',
    headers: { ...(key ? { Authorization: 'Bearer ' + key } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  if (!(r.headers.get('Content-Type') ?? '').includes('application/json')) throw Error('Фоновий сервер ще не підключено.')
  const result = await r.json()
  if (!r.ok) throw Error(messages[result.error] ?? 'Не вдалося виконати дію на фоновому сервері.')
  return result as T
}

export function useBackgroundAlerts(open: boolean) {
  const [available, setAvailable] = useState<boolean>()
  const [key, setKey] = useState(() => { try { return sessionStorage.getItem(sessionKey) ?? '' } catch { return '' } })
  const [owner, setOwner] = useState<Owner>()
  const refresh = useCallback(async (secret: string) => {
    const result = await request<Owner>('/owner', { key: secret })
    setOwner(result)
    return result
  }, [])
  useEffect(() => {
    if (!open) return
    let live = true
    const read = async () => {
      try {
        await request('/status')
        if (!live) return
        setAvailable(true)
        if (key) await refresh(key)
      } catch { if (live) setAvailable(false) }
    }
    void read()
    const timer = setInterval(() => void read(), 10000)
    return () => { live = false; clearInterval(timer) }
  }, [open, key, refresh])
  const connect = async (secret: string) => {
    await refresh(secret)
    try { sessionStorage.setItem(sessionKey, secret) } catch { /* keep session in memory */ }
    setKey(secret)
  }
  const disconnect = () => {
    try { sessionStorage.removeItem(sessionKey) } catch { /* keep session in memory */ }
    setOwner(undefined); setKey('')
  }
  const add = async (symbol: string, target: number, withinPct: number) => {
    await request('/rules', { key, body: { symbol, target, withinPct } })
    await refresh(key).catch(() => {})
  }
  const remove = async (resource: 'phones' | 'rules', id: string) => {
    await request('/' + resource + '/' + encodeURIComponent(id), { key, method: 'DELETE' })
    await refresh(key)
  }
  const makePair = () => request<{ code: string; expiresAt: number }>('/pairs', { key, body: {} })
  return { available, connected: Boolean(key), owner, connect, disconnect, add, remove, makePair }
}

