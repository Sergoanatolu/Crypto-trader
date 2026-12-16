import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { formatPrice } from './prices'
import { BackgroundControls } from './backgroundAlerts'
import { AndroidAlerts } from './AndroidAlerts'
import { useBackgroundAlerts } from './useBackgroundAlerts'
import { armLevelAlert, decodeLevelAlerts, updateLevelAlert, validTarget, type LevelAlert, type LevelQuote } from './levelAlerts'

const storageKey = 'crypto-level-alerts-v1'
function readAlerts(): LevelAlert[] {
  return decodeLevelAlerts(JSON.parse(localStorage.getItem(storageKey) ?? '[]'))
}
function initialAlerts() {
  try { return readAlerts() } catch { return [] }
}

let registration: Promise<ServiceWorkerRegistration> | undefined
function connectNotifications() {
  if (!registration) registration = (async () => {
    await navigator.serviceWorker.register(import.meta.env.BASE_URL + 'level-alert-sw.js')
    return navigator.serviceWorker.ready
  })().catch((error: unknown) => { registration = undefined; throw error })
  return registration
}

const supportsNotifications = () => typeof Notification !== 'undefined' && 'serviceWorker' in navigator
export type LevelAlertDraft = { symbol: string; target?: number }
type QuoteRow = { symbol: string; rawPrice?: number; exchangeAt?: number }
const statusText = { armed: 'Очікує', fired: 'Спрацювало', passed: 'Ціна вже перетнула рівень' } as const

export function LevelAlertPanel({ draft, close, markets }: { draft?: LevelAlertDraft; close: () => void; markets: QuoteRow[] }) {
  const cloud = useBackgroundAlerts(Boolean(draft))
  const [alerts, setAlerts] = useState(initialAlerts)
  const [storageIssue, setStorageIssue] = useState(false)
  const [permission, setPermission] = useState(() => supportsNotifications() ? Notification.permission : 'unsupported')
  const [note, setNote] = useState('')
  const [formError, setFormError] = useState('')
  const dialog = useRef<HTMLDialogElement>(null)
  const current = useRef(alerts)
  const [price, setPrice] = useState('')
  const [distance, setDistance] = useState('0.3')
  const [previousDraft, setPreviousDraft] = useState(draft)
  if (previousDraft !== draft) {
    setPreviousDraft(draft)
    if (draft) {
      setPrice(draft.target === undefined ? '' : String(draft.target))
      setDistance('0.3')
      setFormError('')
    }
  }
  const update = useCallback((mutate: (before: LevelAlert[]) => LevelAlert[]) => {
    const run = () => {
      try {
        const before = readAlerts()
        const after = mutate(before)
        if (after !== before) localStorage.setItem(storageKey, JSON.stringify(after))
        current.current = after
        if (after !== before) setAlerts(after)
        setStorageIssue(false)
        return true
      } catch { setStorageIssue(true); return false }
    }
    return navigator.locks ? navigator.locks.request(storageKey, run) : Promise.resolve(run())
  }, [])

  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key !== storageKey && event.key !== null) return
      const rows = initialAlerts()
      current.current = rows
      setAlerts(rows)
    }
    const permissionChanged = () => setPermission(supportsNotifications() ? Notification.permission : 'unsupported')
    window.addEventListener('storage', sync)
    window.addEventListener('focus', permissionChanged)
    return () => { window.removeEventListener('storage', sync); window.removeEventListener('focus', permissionChanged) }
  }, [])

  useEffect(() => {
    if (!current.current.some((row) => row.status === 'armed')) return
    const quotes = new Map<string, LevelQuote>()
    for (const market of markets) if (market.rawPrice && market.exchangeAt) {
      quotes.set(market.symbol, { price: market.rawPrice, at: market.exchangeAt })
    }
    const fired: LevelAlert[] = []
    void update((before) => {
      const next = before.map((row) => {
        const result = updateLevelAlert(row, quotes.get(row.symbol), Date.now())
        if (result !== row && result.status === 'fired') fired.push(result)
        return result
      })
      return next.some((row, index) => row !== before[index]) ? next : before
    }).then((saved) => {
      if (!saved || !fired.length) return
      const label = (row: LevelAlert) => row.symbol + ': ціна ' + formatPrice(row.result!.price) + ' біля рівня ' + formatPrice(row.target)
      setNote(label(fired.at(-1)!))
      if (!supportsNotifications() || Notification.permission !== 'granted') return
      void connectNotifications().then((worker) => Promise.all(fired.map((row) => worker.showNotification(
        row.symbol + ' наближається до рівня', { body: label(row), tag: 'price-alert-' + row.id, data: { symbol: row.symbol } },
      )))).catch(() => setNote(label(fired.at(-1)!) + '. Браузер не доставив системне сповіщення.'))
    })
  }, [markets, update])

  useEffect(() => {
    const element = dialog.current
    if (draft && element && !element.open) element.showModal()
    else if (!draft && element?.open) element.close()
  }, [draft])

  const save = async (event: FormEvent) => {
    event.preventDefault()
    if (!draft) return
    const target = Number(price.trim().replace(',', '.')), within = Number(distance.trim().replace(',', '.'))
    if (!validTarget(draft.symbol, target, within)) { setFormError('Вкажи ціну вище нуля та відстань від 0,01% до 5%.'); return }
    if (cloud.connected) {
      try { await cloud.add(draft.symbol, target, within); setFormError(''); setNote('Фоновий рівень збережено для ' + draft.symbol + '.') }
      catch (error) { setFormError(error instanceof Error ? error.message : 'Сервер недоступний.') }
      return
    }
    const market = markets.find((item) => item.symbol === draft.symbol)
    const quote = market?.rawPrice && market.exchangeAt ? { price: market.rawPrice, at: market.exchangeAt } : undefined
    let issue = ''
    const saved = await update((rows) => {
      if (rows.length >= 100) { issue = 'Видали старе сповіщення, щоб додати нове.'; return rows }
      if (rows.some((row) => row.status === 'armed' && row.symbol === draft.symbol && row.target === target && row.withinPct === within)) {
        issue = 'Таке сповіщення вже є.'; return rows
      }
      return [armLevelAlert(crypto.randomUUID(), draft.symbol, target, within, Date.now(), quote), ...rows]
    })
    if (!saved || issue) { setFormError(issue || 'Не вдалося зберегти.'); return }
    setFormError('')
    setNote('Рівень збережено для ' + draft.symbol + '.')
  }
  const enable = async () => {
    if (!supportsNotifications()) return
    try {
      const next = await Notification.requestPermission()
      setPermission(next)
      if (next !== 'granted') return
      const worker = await connectNotifications()
      await worker.showNotification('CryptoTrader: сповіщення ввімкнено', { body: 'Це тест сповіщень у браузері. Для них тримай вкладку відкритою.', tag: 'price-alert-test' })
      setNote('Тестове сповіщення надіслано.')
    } catch { setNote('Не вдалося показати системне сповіщення. Перевір налаштування браузера.') }
  }

  return <>
    {note && !draft && <div className="level-alert-toast" role="status">{note}<button type="button" onClick={() => setNote('')} aria-label="Приховати повідомлення">×</button></div>}
    <dialog className="level-alert-dialog" ref={dialog} onCancel={(event) => { event.preventDefault(); close() }} aria-label="Сповіщення про рівень">
      <header><strong>Сповіщення про рівень {draft?.symbol}</strong><button type="button" onClick={close} aria-label="Закрити сповіщення">×</button></header>
      <p>{cloud.connected ? 'Нові рівні відстежуються на сервері Web Push, навіть із закритим сайтом.' : 'Сайт попередить про наближення до рівня один раз, поки вкладка отримує ціни.'}</p>
      <AndroidAlerts alerts={alerts} update={update} webPush={cloud.connected} />
      <BackgroundControls cloud={cloud} connectNotifications={connectNotifications} />
      <button type="button" onClick={() => void enable()} disabled={permission === 'denied' || permission === 'unsupported'}>
        {permission === 'granted' ? 'Тест сповіщення в браузері' : 'Дозволити сповіщення в браузері'}
      </button>
      {permission === 'denied' && <p>Браузер заблокував сповіщення. Це можна змінити в дозволах сайту.</p>}
      {permission === 'unsupported' && <p>Системні сповіщення тут недоступні. Спрацювання буде видно в списку.</p>}
      <form onSubmit={(event) => void save(event)}>
        <label>Ціна рівня <input inputMode="decimal" value={price} onChange={(event) => setPrice(event.target.value)} required /></label>
        <label>Відстань до рівня, % <input inputMode="decimal" value={distance} onChange={(event) => setDistance(event.target.value)} required /></label>
        <button type="submit">{cloud.connected ? 'Стежити у фоні' : 'Стежити за рівнем'}</button>
      </form>
      {(formError || storageIssue) && <p role="alert">{formError || 'Сховище браузера недоступне.'}</p>}
      {note && <p role="status">{note}</p>}
      {!!alerts.length && <ul aria-label="Збережені сповіщення">{alerts.map((row) => <li key={row.id}>
        <span>{row.symbol} · {formatPrice(row.target)} · {row.withinPct}% · {statusText[row.status]}</span>
        <button type="button" aria-label={'Видалити сповіщення ' + row.symbol + ' ' + formatPrice(row.target)} onClick={() => void update((before) => before.filter((item) => item.id !== row.id))}>×</button>
      </li>)}</ul>}
    </dialog>
  </>
}
