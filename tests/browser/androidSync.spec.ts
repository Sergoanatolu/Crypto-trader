import { expect, test } from '@playwright/test'
import { mockWorkerSockets } from './workerSockets'
import type { LevelAlert } from '../../src/levelAlerts'

test('Android links existing levels, accepts results with the dialog closed and recovers offline deletions', async ({ context, page }) => {
  await mockWorkerSockets(context)
  await context.routeWebSocket(/fstream\.binance\.com/, () => {})
  await context.route('https://fapi.binance.com/**', route => {
    const url = route.request().url()
    if (url.includes('exchangeInfo')) return route.fulfill({ json: { symbols: [{ symbol: 'BTCUSDT', baseAsset: 'BTC', quoteAsset: 'USDT', contractType: 'PERPETUAL', status: 'TRADING' }] } })
    if (url.includes('ticker/24hr')) return route.fulfill({ json: [{ symbol: 'BTCUSDT', lastPrice: '95', priceChangePercent: '1', quoteVolume: '100000000' }] })
    return route.fulfill({ json: [] })
  })
  let auth = '', connected = false, offline = false, revision = 0
  let levels: LevelAlert[] = []
  const uploads: string[] = []
  const first = Promise.withResolvers<void>()
  await context.route('https://crypto-levels-sync.xalker83.workers.dev/v1/**', async route => {
    const request = route.request(), url = new URL(request.url())
    const headers = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, DELETE', 'Access-Control-Allow-Headers': 'Content-Type, Authorization' }
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers })
    if (offline) return route.abort()
    const key = request.headers().authorization
    if (url.pathname === '/v1/pair') {
      expect(key).toMatch(/^Bearer [A-Za-z0-9_-]{43}$/)
      auth = key
      return route.fulfill({ headers, json: { code: 'ABCD2345WXYZ', expiresAt: Date.now() + 600000 } })
    }
    expect(key).toBe(auth)
    if (url.pathname === '/v1/link') {
      expect(request.method()).toBe('DELETE')
      auth = ''; connected = false; levels = []; revision = 0
      return route.fulfill({ headers, json: { ok: true } })
    }
    if (url.pathname === '/v1/sync') {
      const body = request.postDataJSON()
      expect(body.revision).toBe(revision)
      uploads.push(body.alerts.map((row: LevelAlert) => row.target).join(','))
      await first.promise
      levels = body.alerts
      revision++
    } else if (url.searchParams.get('since') === String(revision)) return route.fulfill({ status: 204, headers })
    return route.fulfill({ headers, json: { revision, connected, alerts: levels } })
  })
  const open = () => page.getByRole('button', { name: 'Сповіщення про рівень', exact: true }).click()
  const close = () => page.getByRole('button', { name: 'Закрити сповіщення' }).click()
  const android = page.getByRole('region', { name: 'CryptoTrader для Android' })
  const add = async (target: string) => {
    await page.getByLabel('Ціна рівня').fill(target)
    await page.getByRole('button', { name: 'Стежити за рівнем' }).click()
  }
  await page.goto('./')
  await open()
  await page.setViewportSize({ width: 320, height: 740 })
  const download = android.getByRole('link', { name: 'Завантажити APK' })
  await expect(download).toBeVisible()
  await expect(download).toHaveAccessibleDescription('Android 8+')
  await expect(download).toHaveAttribute('download', 'CryptoTrader.apk')
  await expect(download).toHaveAttribute('href', '/Crypto-trader/CryptoTrader.apk')
  await expect.poll(() => android.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  await add('100')
  expect(auth).toBe('')
  await android.getByText('Створити код').click()
  await expect.poll(() => uploads).toEqual(['100'])
  await expect(android.getByLabel('Код для Android')).toHaveCount(0)
  first.resolve()
  await expect(android.getByLabel('Код для Android')).toHaveValue('ABCD2345WXYZ')
  await expect.poll(() => android.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  await close()
  connected = true
  levels[0] = { ...levels[0], status: 'passed', result: { at: Date.now(), price: 101 } }
  revision++
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('crypto-level-alerts-v1')!)[0].status)).toBe('passed')
  await open()
  await expect(android.getByText('Підключено')).toBeVisible()
  await expect(android.getByLabel('Код для Android')).toHaveCount(0)
  await add('110')
  await expect.poll(() => uploads.at(-1)).toBe('110,100')
  offline = true
  await page.getByRole('button', { name: 'Видалити сповіщення BTCUSDT 100' }).click()
  await expect(android.getByRole('alert')).toContainText('Немає зв’язку')
  await page.reload()
  await open()
  await expect(android.getByRole('alert')).toBeVisible()
  offline = false
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect.poll(() => uploads.at(-1)).toBe('110')
  await expect(android.getByText('Підключено')).toBeVisible()
  const second = await context.newPage()
  await second.goto('./')
  await second.getByRole('button', { name: 'Сповіщення про рівень', exact: true }).click()
  const otherTab = second.getByRole('region', { name: 'CryptoTrader для Android' })
  await expect(otherTab.getByText('Підключено')).toBeVisible()
  await add('120')
  await expect.poll(() => uploads.at(-1)).toBe('120,110')
  await expect(second.getByRole('list', { name: 'Збережені сповіщення' })).toContainText('120')
  const oldAuth = auth
  await android.getByText('Від’єднати телефон').click()
  await expect(android.getByText('Створити код')).toBeEnabled()
  await expect(otherTab.getByText('Створити код')).toBeEnabled()
  expect(auth).toBe('')
  await android.getByText('Створити код').click()
  await expect(android.getByLabel('Код для Android')).toBeVisible()
  expect(auth).not.toBe(oldAuth)
  expect(levels.map(row => row.target)).toEqual([120, 110])
  expect(uploads).toEqual(['100', '110,100', '110', '120,110', '120,110'])
  await second.close()
})
