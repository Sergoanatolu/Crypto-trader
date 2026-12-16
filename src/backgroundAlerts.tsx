import { useState } from 'react'
import { formatPrice } from './prices'
import { request, type useBackgroundAlerts } from './useBackgroundAlerts'

export function BackgroundControls({ cloud, connectNotifications }: {
  cloud: ReturnType<typeof useBackgroundAlerts>; connectNotifications: () => Promise<ServiceWorkerRegistration>;
}) {
  const [secret, setSecret] = useState('')
  const [code, setCode] = useState('')
  const [pair, setPair] = useState<{ code: string; expiresAt: number }>()
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const run = async (action: () => Promise<void>) => {
    setBusy(true); setNote('')
    try { await action() } catch (error) { setNote(error instanceof Error ? error.message : 'Не вдалося з’єднатися.') }
    finally { setBusy(false) }
  }
  const attach = () => run(async () => {
    if (typeof Notification === 'undefined' || !('serviceWorker' in navigator) || !('PushManager' in window)) {
      throw Error('На телефоні відкрий HTTPS-версію сайту в браузері з Web Push.')
    }
    if (!/^[A-Za-z0-9_-]{43}$/.test(code.trim())) throw Error('Встав повний код із ПК.')
    if (await Notification.requestPermission() !== 'granted') throw Error('Дозволь сповіщення в браузері телефона.')
    const worker = await connectNotifications()
    const result = await request<{ key: string }>('/vapid')
    const padded = result.key.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(result.key.length / 4) * 4, '=')
    const publicKey = Uint8Array.from(atob(padded), c => c.charCodeAt(0))
    let subscription = await worker.pushManager.getSubscription()
    if (subscription) {
      const current = new Uint8Array(subscription.options.applicationServerKey ?? new ArrayBuffer(0))
      if (current.length !== publicKey.length || current.some((n, i) => n !== publicKey[i])) {
        await subscription.unsubscribe()
        subscription = null
      }
    }
    subscription ??= await worker.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: publicKey })
    await request('/phone', { body: { code: code.trim(), subscription: subscription.toJSON(), label: 'Телефон' } })
    setCode('')
    setNote('Телефон прив’язано. Сервер надішле тестове фонове сповіщення.')
  })
  const statuses = { armed: 'Очікує', fired: 'Перетнув поріг сповіщення', passed: 'Рівень уже пройдено' }
  return <details className="level-alert-background">
    <summary><span>Фонові сповіщення ПК → телефон</span> · Web Push</summary>
    {cloud.available === false ? <p>Сервер Web Push недоступний. Синхронізація із застосунком Android працює окремо.</p> : <>
    {cloud.connected ? <>
      <p>Нові рівні з цього браузера зберігаються на сервері. Старі локальні правила не перенесено.</p>
      <button type="button" disabled={busy} onClick={() => void run(async () => setPair(await cloud.makePair()))}>Створити код для телефона</button>
      <button type="button" onClick={() => { cloud.disconnect(); setPair(undefined) }}>Вийти з фонового режиму</button>
      {pair && <label>Код на 10 хвилин<input readOnly value={pair.code} onFocus={e => e.currentTarget.select()} /></label>}
      {cloud.owner?.marketError && <p role="alert">Сервер не отримує свіжі ціни. Фонові перевірки тимчасово призупинено.</p>}
      {cloud.owner?.devices.map(device => <p key={device.id}>{device.label} <button type="button" disabled={busy} onClick={() => void run(() => cloud.remove('phones', device.id))}>Відв’язати</button></p>)}
      {!!cloud.owner?.alerts.length && <ul aria-label="Фонові сповіщення">{cloud.owner.alerts.map(row => <li key={row.id}>
        <span>{row.symbol} · {formatPrice(row.target)} · {row.withinPct}% · {statuses[row.status]}</span>
        <button type="button" disabled={busy} aria-label={'Видалити фоновий рівень ' + row.symbol} onClick={() => void run(() => cloud.remove('rules', row.id))}>×</button>
      </li>)}</ul>}
    </> : <>
      <label>Ключ власника на ПК <input type="password" autoComplete="off" value={secret} onChange={e => setSecret(e.target.value)} /></label>
      <button type="button" disabled={busy || !secret.trim()} onClick={() => void run(async () => {
        await cloud.connect(secret.trim()); setSecret('')
      })}>Увійти на ПК</button>
    </>}
    <label>Код із ПК на телефоні <input autoComplete="off" value={code} onChange={e => setCode(e.target.value)} /></label>
    <button type="button" disabled={busy || !code.trim()} onClick={() => void attach()}>Прив’язати цей телефон</button>
    </>}
    {note && <p role="status">{note}</p>}
  </details>
}
