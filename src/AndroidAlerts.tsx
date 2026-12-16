import { memo, useCallback, useEffect, useRef, useState } from 'react'
import { androidKey, desktopToken, LinkExpired, pairPhone, revokePhone, syncPhone,
  type Pair, type RelayState, type UpdateAlerts } from './androidSync'
import type { LevelAlert } from './levelAlerts'

function storedToken() {
  try { return localStorage.getItem(androidKey) ?? '' } catch { return '' }
}

function Code({ pair }: { pair: Pair }) {
  const input = useRef<HTMLInputElement>(null)
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    try { await navigator.clipboard.writeText(pair.code); setCopied(true) }
    catch { input.current?.select() }
  }
  const time = new Date(pair.expiresAt).toLocaleTimeString('uk-UA', { hour: '2-digit', minute: '2-digit' })
  return <>
    <p>Введіть одноразовий код у застосунку до {time}.</p>
    <div className="android-line">
      <input ref={input} aria-label="Код для Android" readOnly value={pair.code} onFocus={e => e.currentTarget.select()} />
      <button type="button" onClick={() => void copy()}>{copied ? 'Скопійовано' : 'Копіювати'}</button>
    </div>
  </>
}

type Props = { alerts: LevelAlert[]; update: UpdateAlerts; webPush: boolean }

export const AndroidAlerts = memo(function AndroidAlerts({ alerts, update, webPush }: Props) {
  const [token, setToken] = useState(storedToken)
  const [pair, setPair] = useState<Pair>()
  const [connected, setConnected] = useState<boolean>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const cache = useRef<{ token: string; state: RelayState } | undefined>(undefined)
  const pending = useRef<Pair | undefined>(undefined)

  const reset = useCallback((key: string) => {
    cache.current = undefined
    pending.current = undefined
    setToken(key); setConnected(undefined); setPair(undefined); setError('')
  }, [])

  const run = useCallback(async (action: 'pair' | 'sync' | 'revoke') => {
    const work = async () => {
      let key = storedToken()
      if (key !== token) { reset(key); return }
      if (action === 'pair') {
        if (!key) {
          key = desktopToken()
          localStorage.setItem(androidKey, key)
          setToken(key)
        }
        pending.current = await pairPhone(key)
      }
      if (!key) return
      if (action === 'revoke') {
        await revokePhone(key)
        localStorage.removeItem(androidKey)
        reset('')
        return
      }
      const previous = cache.current?.token === key ? cache.current.state : undefined
      const state = await syncPhone(key, update, previous)
      if (key !== storedToken()) return
      cache.current = { token: key, state }
      setConnected(state.connected)
      if (state.connected) setPair(undefined)
      else if (pending.current && pending.current.expiresAt > Date.now()) setPair(pending.current)
      pending.current = undefined
      setError('')
    }
    if (action !== 'sync') setBusy(true)
    try {
      // Serialize network writes across tabs without blocking the chart's local storage lock.
      if (navigator.locks) await navigator.locks.request(androidKey, work)
      else await work()
    } catch (error) {
      if (error instanceof LinkExpired && token && storedToken() === token) {
        localStorage.removeItem(androidKey)
        reset('')
        setError('Зв’язок із телефоном втрачено. Створіть новий код.')
      } else if (action === 'pair' && !pending.current) setError('Не вдалося створити код. Перевірте з’єднання й повторіть спробу.')
      else if (action === 'revoke') setError('Не вдалося від’єднати телефон. Повторіть спробу.')
      else setError('Немає зв’язку із сервером. Повторимо автоматично.')
    } finally { if (action !== 'sync') setBusy(false) }
  }, [token, reset, update])

  useEffect(() => {
    const changed = (event: StorageEvent) => {
      if (event.key === androidKey || event.key === null) reset(storedToken())
    }
    window.addEventListener('storage', changed)
    return () => window.removeEventListener('storage', changed)
  }, [reset])

  useEffect(() => {
    if (!pair) return
    const timer = setTimeout(() => setPair(undefined), Math.max(0, pair.expiresAt - Date.now()))
    return () => clearTimeout(timer)
  }, [pair])

  useEffect(() => {
    if (!token) return
    const timer = setTimeout(() => void run('sync'), 100)
    return () => clearTimeout(timer)
  }, [alerts, token, run])
  useEffect(() => {
    if (!token) return
    const refresh = () => void run('sync')
    const timer = setInterval(refresh, 12000)
    window.addEventListener('online', refresh)
    window.addEventListener('focus', refresh)
    return () => { clearInterval(timer); window.removeEventListener('online', refresh); window.removeEventListener('focus', refresh) }
  }, [token, run])

  if (webPush && !token) return null
  const checking = token && connected === undefined && !error
  return <section className="android-alerts" aria-label="CryptoTrader для Android">
    <div className="android-line">
      <strong>CryptoTrader для Android</strong>
      {connected ? <span>Підключено</span> : checking && <span>Синхронізація…</span>}
    </div>
    <div className="android-line android-actions">
      <div className="android-download">
        <a href={import.meta.env.BASE_URL + 'CryptoTrader.apk'} download="CryptoTrader.apk" aria-describedby="android-version">Завантажити APK</a>
        <small id="android-version">Android 8+</small>
      </div>
      {!connected && !checking && !pair &&
        <button type="button" disabled={busy} onClick={() => void run('pair')}>Створити код</button>}
    </div>
    {pair ? <Code key={pair.code} pair={pair} /> :
      <p>{connected ? 'Рівні й результати синхронізуються, поки сайт відкритий.' :
        connected === false ? 'Телефон не підключено. Рівні оновлюються на сервері. Для підключення створіть новий код.' :
        'Створіть код, щоб передати серверу збережені рівні з цього браузера й підключити телефон.'}</p>}
    {webPush && <p>Нові правила Web Push зберігаються окремо.</p>}
    {error && <p role="alert">{error}</p>}
    {token && <button type="button" disabled={busy} onClick={() => void run('revoke')}>
      {connected ? 'Від’єднати телефон' : 'Скасувати синхронізацію'}
    </button>}
  </section>
})
