import { test, expect, type WebSocketRoute, type Locator } from '@playwright/test'
import { existsSync, readFileSync } from 'node:fs'
import { mockWorkerSockets } from './workerSockets'
import { aggregateClosed } from '../../src/analysis/weeklyStructure'
import type { ScanRow } from '../../src/analysis/types'
import type { Bar } from '../../src/levels'

async function expectNumberedTouches(canvas: Locator) {
  await expect.poll(() => canvas.evaluate((element: HTMLCanvasElement) => {
    const pixels = element.getContext('2d')!.getImageData(0, 0, element.width, element.height).data
    const columns = new Set<number>()
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i] > 215 && pixels[i + 1] > 215 && pixels[i + 2] > 215 && pixels[i + 3] > 100) columns.add((i / 4) % element.width)
    }
    const sorted = [...columns].sort((a, b) => a - b)
    return sorted.length ? (sorted.at(-1)! - sorted[0]) / element.width : 0
  })).toBeGreaterThan(0.65)
}

const fixture = JSON.parse(readFileSync(new URL('../fixtures/weekly-btcusdt.json', import.meta.url), 'utf8'))
test('activity screening uses ticker counts, survives a reload and keeps three as the minimum', async ({ page, context }) => {
  await mockWorkerSockets(context)
  const rows = JSON.parse(readFileSync(new URL('../fixtures/usdtm-24h-20261213.json', import.meta.url), 'utf8')) as
    [string, number, number, number, number, number, number, number][]
  const symbols = rows.map(([symbol]) => ({ symbol, baseAsset: symbol.slice(0, -4), quoteAsset: 'USDT', contractType: 'PERPETUAL', status: 'TRADING' }))
  const tickers = rows.map(([symbol, lastPrice, quoteVolume, count, priceChangePercent, highPrice, openPrice]) =>
    ({ symbol, lastPrice, quoteVolume, count, priceChangePercent, highPrice, openPrice }))
  const eden = tickers.find((row) => row.symbol === 'EDENUSDT')!
  await context.addInitScript(() => {
    if (!localStorage.getItem('breakout-hunter-v4')) localStorage.setItem('breakout-hunter-v4', JSON.stringify({ minTouches: 2, minVolume: 1e7 }))
  })
  let ticker: WebSocketRoute | undefined
  await context.routeWebSocket(/fstream/, (socket) => { if (socket.url().includes('!ticker@arr')) ticker = socket })
  await context.route('https://fapi.binance.com/**', (route) => {
    const path = new URL(route.request().url()).pathname
    return route.fulfill({ json: path.endsWith('exchangeInfo') ? { symbols } : path.endsWith('ticker/24hr') ? tickers : [] })
  })
  await page.goto('./')
  await expect(page.locator('.activity-count')).toContainText('LONG 2 · SHORT 5')
  await expect.poll(() => Boolean(ticker)).toBe(true)
  const send = (n?: number) => ticker!.send(JSON.stringify([{ s: eden.symbol, E: Date.now(),
    c: eden.lastPrice, q: eden.quoteVolume, P: eden.priceChangePercent, n, o: eden.openPrice, h: eden.highPrice }]))
  send()
  await expect(page.locator('.activity-count')).toContainText('LONG 1 · SHORT 5')
  send(eden.count)
  await expect(page.locator('.activity-count')).toContainText('LONG 2 · SHORT 5')
  await page.getByRole('button', { name: 'Налаштування', exact: true }).click()
  const panel = page.locator('.hunter-settings')
  await expect(panel.getByRole('spinbutton')).toHaveCount(4)
  const touches = panel.getByRole('spinbutton', { name: 'Незалежні дотики', exact: true })
  const trades = panel.getByRole('spinbutton', { name: 'Угод за 24 год, млн', exact: true })
  await expect(touches).toHaveValue('3')
  await expect(panel.getByRole('spinbutton', { name: 'Обсяг за 24 год, млн USDT', exact: true })).toHaveValue('100')
  await expect(trades).toHaveValue('2')
  await expect(panel.getByRole('spinbutton', { name: 'Відстань до рівня, %', exact: true })).toHaveValue('0.5')
  await panel.screenshot({ path: 'artifacts/activity-filters.png' })
  await trades.fill('3')
  await touches.fill('2')
  await page.getByRole('button', { name: 'Зберегти профіль' }).click()
  await expect(page.locator('.activity-count')).toContainText('LONG 1 · SHORT 3')
  await page.reload()
  await expect(page.locator('.activity-count')).toContainText('LONG 1 · SHORT 3')
  await page.getByRole('button', { name: 'Налаштування', exact: true }).click()
  await expect(touches).toHaveValue('3')
  await expect(trades).toHaveValue('3')
})

test('the weekly chart fits all three historical tests and distinguishes a pending wick and an actual crossing', async ({ context, page }) => {
  await mockWorkerSockets(context)
  await page.clock.setFixedTime(new Date(fixture.at * 1000))
  await context.routeWebSocket(/fstream/, () => {})
  const symbol = fixture.symbol
  const bars = (fixture.bars as number[][]).filter(([time]) => time + 300 <= fixture.at)
  await context.route('https://fapi.binance.com/**', async (route) => {
    const url = new URL(route.request().url())
    if (url.pathname.endsWith('exchangeInfo')) return route.fulfill({ json: { symbols: [{ symbol, baseAsset: 'BTC', quoteAsset: 'USDT',
      contractType: 'PERPETUAL', status: 'TRADING', filters: [{ filterType: 'PRICE_FILTER', tickSize: fixture.tickSize }] }] } })
    if (url.pathname.endsWith('ticker/24hr')) return route.fulfill({ json: [{ symbol, lastPrice: bars.at(-1)![4] }] })
    if (url.searchParams.get('interval') !== '5m') return route.fulfill({ json: [] })
    const end = Number(url.searchParams.get('endTime') ?? fixture.at * 1000)
    const limit = Number(url.searchParams.get('limit'))
    return route.fulfill({ json: bars.filter(([time]) => time * 1000 <= end).slice(-limit)
      .map(([time, open, high, low, close, volume, quote, taker]) => [time * 1000, open, high, low, close, volume, (time + 300) * 1000 - 1, quote, null, taker]) })
  })
  await page.goto('./')
  await expect(page.locator('.market-row').first()).toContainText('59,068.1')
  const selector = page.getByRole('combobox', { name: 'Значущі рівні' }), canvas = page.locator('canvas.technical-canvas')
  await selector.selectOption('5m:low:1795328700')
  await expect(canvas).toHaveAttribute('data-valid-touches', '3')
  await expect(canvas).toHaveAttribute('data-pending-touch', '1795584900')
  await expectNumberedTouches(canvas)
  await page.screenshot({ path: 'artifacts/weekly-three-tests.png' })
  await selector.selectOption('5m:low:1795465500')
  await expect(canvas).toHaveAttribute('data-valid-touches', '4')
  await expect(canvas).toHaveAttribute('data-mark-at', '1795485900000')
  await expect(canvas).toHaveAttribute('data-mark-price', '60750.6')
})

const archive = new URL('../../artifacts/structure-BTCUSDT-1796860800.json', import.meta.url)
if (existsSync(archive)) test('the unified list opens the monitored weekly support with all three touches', async ({ context, page }) => {
  const at = 1795584660, symbol = 'BTCUSDT'
  const levelId = '5m:low:1795328700', modelId = `${symbol}:${levelId}`
  const minutes = (JSON.parse(readFileSync(archive, 'utf8')) as Bar[]).filter((b) => b.time < at)
  const last = minutes.at(-1)!
  const quoteVolume = minutes.slice(-1440).reduce((sum, b) => sum + b.quoteVolume!, 0)
  await mockWorkerSockets(context)
  await page.clock.setFixedTime(new Date(at * 1000))
  await context.routeWebSocket(/fstream/, () => {})
  await context.route('https://fapi.binance.com/**', async (route) => {
    const url = new URL(route.request().url())
    if (url.pathname.endsWith('exchangeInfo')) return route.fulfill({ json: { symbols: [{ symbol, baseAsset: 'BTC', quoteAsset: 'USDT',
      contractType: 'PERPETUAL', status: 'TRADING', filters: [{ filterType: 'PRICE_FILTER', tickSize: fixture.tickSize }] }] } })
    if (url.pathname.endsWith('ticker/24hr')) return route.fulfill({ json: [{ symbol, lastPrice: last.close, quoteVolume,
      priceChangePercent: (last.close / minutes.at(-1440)!.open - 1) * 100 }] })
    const frame = url.searchParams.get('interval')?.replace('h', 'H')
    if (!frame) return route.fulfill({ json: [] })
    const series = frame === '1m' ? minutes : aggregateClosed(minutes, frame, at, 38 * 24)
    const end = Number(url.searchParams.get('endTime') ?? at * 1000)
    const start = Number(url.searchParams.get('startTime') ?? 0)
    // Let the chart render between backfill pages to catch viewport races.
    if (frame === '5m' && url.searchParams.has('endTime') && end < (at - 1100 * 300) * 1000) {
      await new Promise((resolve) => setTimeout(resolve, 120))
    }
    const data = series.filter((b) => b.time * 1000 >= start && b.time * 1000 <= end).slice(-Number(url.searchParams.get('limit')))
    await route.fulfill({ json: data.map((b) => [b.time * 1000, b.open, b.high, b.low, b.close, b.volume, null, b.quoteVolume, null, b.takerBuyVolume]) })
  })
  // Observe the scanner's internal model without changing the worker or its messages.
  await page.addInitScript((id) => {
    window.Worker = class extends Worker {
      constructor(...args: ConstructorParameters<typeof Worker>) {
        super(...args)
        this.addEventListener('message', ({ data }) => {
          if (data.type !== 'result' || data.symbol !== 'BTCUSDT') return
          const row = (data.rows as ScanRow[]).find((item) => item.id === id)
          if (row?.weeklyContext?.complete) {
            document.documentElement.dataset.testSupport = [row.status, row.direction, row.level.price, row.level.touches].join('/')
          }
        })
      }
    }
  }, modelId)
  await page.goto('./')
  await expect.poll(() => page.workers().length).toBeGreaterThan(0)
  const worker = page.workers()[0]
  await worker.evaluate((time) => {
    const origin = performance.now()
    Date.now = () => time + Math.floor(performance.now() - origin)
  }, at * 1000)
  await page.getByRole('button', { name: 'Сканувати всі пари' }).click()
  await expect(page.locator('.scanner-progress')).toContainText('історія 1/1', { timeout: 23000 })
  const root = page.locator('html')
  await expect(root).toHaveAttribute('data-test-support', 'WATCHING/SHORT/58943/3')
  await worker.evaluate(({ symbol, last, at }) => {
    const sockets = (globalThis as unknown as { __testSockets: { url: string; onmessage: (e: { data: string }) => void }[] }).__testSockets
    const market = sockets.find((s) => s.url.includes('btcusdt@kline_5m'))!
    market.onmessage({ data: JSON.stringify({ data: { s: symbol, E: at * 1000, k: {
      i: '5m', t: last.time * 1000, o: last.open, h: last.high, l: last.low, c: last.close, v: last.volume, x: false,
    } } }) })
  }, { symbol, last, at })
  await expect(root).toHaveAttribute('data-test-support', 'APPROACHING/SHORT/58943/3')
  await expect(page.getByRole('button', { name: 'Пробої', exact: true })).toHaveAttribute('aria-pressed', 'true')
  const row = page.locator(`[data-model-id="${modelId}"]`)
  await expect(row).toContainText('Біля рівня')
  await expect(row).toContainText('58,943 · 3 дот.')
  await expect(page.locator('[data-stage="level"]').first()).toContainText('Рівень опору')
  await row.click()
  await expect(page.locator('.chart-structure-tools')).toContainText('SHORT · 58,943 · 3 дот.')
  await expect(page.locator('canvas.technical-canvas')).toHaveAttribute('data-valid-touches', '3')
  await expectNumberedTouches(page.locator('canvas.technical-canvas'))
  await page.screenshot({ path: 'artifacts/activity-levels.png' })
})
