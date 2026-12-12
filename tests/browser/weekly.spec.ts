import { test, expect } from '@playwright/test'
import { existsSync, readFileSync } from 'node:fs'
import { mockWorkerSockets } from './workerSockets'
import { aggregateClosed } from '../../src/analysis/weeklyStructure'
import type { Bar } from '../../src/levels'

const fixture = JSON.parse(readFileSync(new URL('../fixtures/weekly-btcusdt.json', import.meta.url), 'utf8'))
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
  await expect.poll(() => canvas.evaluate((element: HTMLCanvasElement) => {
    const pixels = element.getContext('2d')!.getImageData(0, 0, element.width, element.height).data
    const columns = new Set<number>()
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i] > 215 && pixels[i + 1] > 215 && pixels[i + 2] > 215 && pixels[i + 3] > 100) columns.add((i / 4) % element.width)
    }
    const sorted = [...columns].sort((a, b) => a - b)
    return sorted.length ? (sorted.at(-1)! - sorted[0]) / element.width : 0
  })).toBeGreaterThan(0.65)
  await page.screenshot({ path: 'artifacts/weekly-three-tests.png' })
  await selector.selectOption('5m:low:1795465500')
  await expect(canvas).toHaveAttribute('data-valid-touches', '4')
  await expect(canvas).toHaveAttribute('data-mark-at', '1795485900000')
  await expect(canvas).toHaveAttribute('data-mark-price', '60750.6')
})

const archive = new URL('../../artifacts/structure-BTCUSDT-1796860800.json', import.meta.url)
if (existsSync(archive)) test('full 7-day worker backfill and live quote select the same BTC support as the chart', async ({ context, page }) => {
  const at = 1795584660, symbol = 'BTCUSDT'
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
    const data = series.filter((b) => b.time * 1000 >= start && b.time * 1000 <= end).slice(-Number(url.searchParams.get('limit')))
    await route.fulfill({ json: data.map((b) => [b.time * 1000, b.open, b.high, b.low, b.close, b.volume, null, b.quoteVolume, null, b.takerBuyVolume]) })
  })
  await page.goto('./')
  await page.getByRole('button', { name: /^Біля рівня/ }).click()
  const worker = page.workers()[0]
  await worker.evaluate((time) => {
    const origin = performance.now()
    Date.now = () => time + Math.floor(performance.now() - origin)
  }, at * 1000)
  await page.getByRole('button', { name: 'Сканувати всі пари' }).click()
  await expect(page.locator('.scanner-progress')).toContainText('історія 1/1', { timeout: 23000 })
  await worker.evaluate(({ symbol, last, at }) => {
    const sockets = (globalThis as unknown as { __testSockets: { url: string; onmessage: (e: { data: string }) => void }[] }).__testSockets
    const market = sockets.find((s) => s.url.includes('btcusdt@kline_5m'))!
    market.onmessage({ data: JSON.stringify({ data: { s: symbol, E: at * 1000, k: {
      i: '5m', t: last.time * 1000, o: last.open, h: last.high, l: last.low, c: last.close, v: last.volume, x: false,
    } } }) })
  }, { symbol, last, at })
  const row = page.locator('[data-model-id="BTCUSDT:5m:low:1795328700"]')
  await expect(row).toContainText('3 дот.')
  await row.click()
  await expect(page.locator('canvas.technical-canvas')).toHaveAttribute('data-valid-touches', '3')
  await expect(page.locator('.chart-structure-tools')).toContainText('SHORT · 58,943')
})
