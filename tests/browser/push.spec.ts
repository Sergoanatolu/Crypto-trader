import { expect, test } from '@playwright/test'
import { mkdtempSync, rmSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import * as webpush from 'web-push'
import { createPushMonitor } from '../../server/push-monitor.mjs'

const endpoint = 'https://fcm.googleapis.com/fcm/send/test-only-phone'
test('PC marks a level and an inactive phone page receives a background notification', async ({ browser }) => {
  const parent = resolve(tmpdir())
  const folder = mkdtempSync(join(parent, 'crypto-push-browser-'))
  const origin = 'http://127.0.0.1:17183'
  const ownerKey = randomBytes(32).toString('base64url')
  let price = 98
  const messages: { title: string; tag: string; symbol?: string; level?: number }[] = []
  const backend = createPushMonitor({
    file: join(folder, 'state.json'), dist: resolve('dist'), origins: [origin], ownerKey,
    vapid: { ...webpush.generateVAPIDKeys(), subject: 'mailto:test@example.org' },
    getQuotes: async () => new Map([['ETHUSDT', { price, at: Date.now() }]]),
    send: async (_device: unknown, payload: { title: string; tag: string; symbol?: string; level?: number }) => { messages.push(payload) },
  })
  await new Promise<void>((resolve, reject) => {
    backend.server.once('error', reject)
    backend.server.listen(17183, '127.0.0.1', resolve)
  })
  let pcContext, phoneContext
  try {
    pcContext = await browser.newContext()
    phoneContext = await browser.newContext({ permissions: ['notifications'], viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
    for (const context of [pcContext, phoneContext]) {
      await context.route('https://fapi.binance.com/**', route => {
        const url = route.request().url()
        if (url.includes('exchangeInfo')) return route.fulfill({ json: { symbols: [{ symbol: 'ETHUSDT', baseAsset: 'ETH', quoteAsset: 'USDT', contractType: 'PERPETUAL', status: 'TRADING' }] } })
        if (url.includes('ticker/24hr')) return route.fulfill({ json: [{ symbol: 'ETHUSDT', lastPrice: '98', priceChangePercent: '1', quoteVolume: '100000000' }] })
        return route.fulfill({ json: [] })
      })
      await context.routeWebSocket(/fstream\.binance\.com/, () => {})
    }
    await phoneContext.addInitScript((mockEndpoint) => {
      PushManager.prototype.subscribe = async () => ({
        toJSON: () => ({ endpoint: mockEndpoint, keys: { p256dh: 'A'.repeat(87), auth: 'A'.repeat(22) } }),
      } as PushSubscription)
    }, endpoint)
    const pc = await pcContext.newPage(), phone = await phoneContext.newPage()
    const cdp = await phoneContext.newCDPSession(phone)
    let registrationId: string | undefined
    cdp.on('ServiceWorker.workerRegistrationUpdated', data => {
      registrationId = data.registrations.find(entry => entry.scopeURL === origin + '/Crypto-trader/' && !entry.isDeleted)?.registrationId ?? registrationId
    })
    await cdp.send('ServiceWorker.enable')
    for (const page of [pc, phone]) {
      await page.goto(origin + '/Crypto-trader/?market=ETHUSDT')
      await page.getByRole('button', { name: 'Сповіщення про рівень', exact: true }).click()
      await page.getByText('Фонові сповіщення ПК → телефон', { exact: true }).click()
    }
    await pc.getByLabel('Ключ власника на ПК').fill(ownerKey)
    await pc.getByRole('button', { name: 'Увійти на ПК' }).click()
    await pc.getByRole('button', { name: 'Створити код для телефона' }).click()
    const code = pc.getByLabel('Код на 10 хвилин')
    await expect(code).toHaveValue(/^[A-Za-z0-9_-]{43}$/)
    await phone.getByLabel('Код із ПК на телефоні').fill(await code.inputValue())
    await phone.getByRole('button', { name: 'Прив’язати цей телефон' }).click()
    await expect(phone.getByText('Телефон прив’язано.', { exact: false })).toBeVisible()
    await expect.poll(() => registrationId).toBeTruthy()
    await pc.getByLabel('Ціна рівня').fill('100')
    await pc.getByRole('button', { name: 'Стежити у фоні' }).click()
    await expect(pc.getByRole('list', { name: 'Фонові сповіщення' })).toContainText('ETHUSDT')
    await pc.close()
    await phone.goto('about:blank')
    await new Promise(resolve => setTimeout(resolve, 30))
    price = 99.8
    await backend.tick()
    const payload = messages.find(item => item.tag !== 'level-test')
    expect(payload?.title).toContain('ETHUSDT')
    expect(payload).toMatchObject({ symbol: 'ETHUSDT', level: 100 })
    // Simulate browser push transport; no external FCM message is sent in tests.
    await cdp.send('ServiceWorker.deliverPushMessage', { origin, registrationId: registrationId!, data: JSON.stringify(payload) })
    await phone.goto(origin + '/Crypto-trader/')
    await expect.poll(() => phone.evaluate(async () => (await (await navigator.serviceWorker.ready).getNotifications()).map(n => n.title)))
      .toContain('ETHUSDT наближається до рівня')
    const notice = await phone.evaluate(async () => (await (await navigator.serviceWorker.ready).getNotifications())
      .find(n => n.tag !== 'level-test')?.data as { symbol: string; level: number } | undefined)
    expect(notice).toEqual({ symbol: 'ETHUSDT', level: 100 })
    await phone.goto(origin + '/Crypto-trader/?market=ETHUSDT&level=100')
    await expect(phone.locator('.chart-header strong')).toHaveText('ETHUSDT')
    await expect(phone.locator('.chart-push-level')).toContainText('100')
    const manifest = await phone.request.get(origin + '/Crypto-trader/manifest.webmanifest')
    expect((await manifest.json()).display).toBe('standalone')
  } finally {
    await pcContext?.close()
    await phoneContext?.close()
    await new Promise<void>(resolve => backend.server.close(() => resolve()))
    if (dirname(resolve(folder)) === parent) rmSync(folder, { recursive: true, force: true })
  }
})
