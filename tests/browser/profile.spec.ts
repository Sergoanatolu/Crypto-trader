import { mockWorkerSockets } from './workerSockets'
import { test, expect } from '@playwright/test'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { analysisConfig } from '../../src/analysis/config'
test('profile fixed 600 pairs by two timeframes', async ({ page, context }) => {
  test.skip(!process.env.PROFILE, 'Explicit profiling workload')
  test.setTimeout(180000)
  await mockWorkerSockets(context)
  await context.addInitScript(() => {
    const state = globalThis as unknown as { __profileGaps: number[] }; state.__profileGaps = []
    let previous = performance.now()
    const tick = (time: number) => { if (time > previous && state.__profileGaps.length < 20000) state.__profileGaps.push(time - previous); previous = time; requestAnimationFrame(tick) }
    requestAnimationFrame(tick)
  })
  const fixture = JSON.parse(readFileSync(new URL('../fixtures/btcusdt-5m.json', import.meta.url), 'utf8'))
  const symbols = ['BTCUSDT', 'ETHUSDT', ...Array.from({ length: 598 }, (_, i) => `TEST${i}USDT`)]
  let requests = 0, firstAt = 0
  const errors: string[] = []
  await context.addInitScript((config) => localStorage.setItem('vanta-scanner-v2', JSON.stringify({ frames: ['5m', '15m'], config })), { ...analysisConfig, requestSpacingMs: 1, cyclePauseMs: 60000 })
  await context.routeWebSocket(/fstream/, () => {})
  await context.route('https://fapi.binance.com/**', async (route) => {
    const url = new URL(route.request().url()); requests++
    await new Promise((resolve) => setTimeout(resolve, 20))
    if (url.pathname.endsWith('exchangeInfo')) return route.fulfill({ json: { symbols: symbols.map((symbol) => ({ symbol, baseAsset: symbol, quoteAsset: 'USDT', contractType: 'PERPETUAL', status: 'TRADING' })) } })
    if (url.pathname.endsWith('ticker/24hr')) return route.fulfill({ json: symbols.map((symbol) => ({ symbol, lastPrice: String(fixture.bars.at(-1).close), priceChangePercent: '1', quoteVolume: '100000000' })) })
    const f = url.searchParams.get('interval') ?? '5m', seconds = Number.parseInt(f) * (f.endsWith('h') ? 3600 : f.endsWith('d') ? 86400 : 60), last = Math.floor(Date.now() / 1000 / seconds) * seconds
    return route.fulfill({ json: fixture.bars.map((b: number[], i: number) => { const bar = b as unknown as Record<string, number>; return [(last - (498 - i) * seconds) * 1000, bar.open, bar.high, bar.low, bar.close, bar.volume] }) })
  })
  page.on('pageerror', (e) => errors.push(e.message))
  const cdp = await context.newCDPSession(page); await cdp.send('Performance.enable')
  const start = Date.now(); await page.goto('./'); await page.locator('.open-scanner').click()
  await page.getByRole('button', { name: 'Сканувати всі пари', exact: true }).click()
  await expect(page.locator('button.scanner-table-row').first()).toBeVisible({ timeout: 30000 }); firstAt = Date.now() - start
  const before = await cdp.send('Performance.getMetrics')
  await expect(page.locator('.scanner-progress')).toContainText('1200/1200', { timeout: 160000 })
  const after = await cdp.send('Performance.getMetrics')
  const metrics = Object.fromEntries(after.metrics.map((m) => [m.name, m.value])), initial = Object.fromEntries(before.metrics.map((m) => [m.name, m.value]))
  const responsiveness = await page.evaluate(async () => { const start = performance.now(); await new Promise(requestAnimationFrame); return performance.now() - start })
  const gaps = await page.evaluate(() => (globalThis as unknown as { __profileGaps: number[] }).__profileGaps.sort((a, b) => a - b))
  const result = { workload: '600 synthetic symbols, 2 TF, real fixture replayed, 20ms HTTP latency, 1ms pacing; not live throughput', label: process.env.PROFILE, elapsedMs: Date.now() - start, firstResultMs: firstAt, pageTaskCpuSeconds: metrics.TaskDuration - initial.TaskDuration, pageJSHeapBytes: metrics.JSHeapUsedSize, requests, errors, uiFrameLatencyMs: responsiveness, frameGaps: { count: gaps.length, p50: gaps[Math.floor(gaps.length * .5)], p95: gaps[Math.floor(gaps.length * .95)], max: gaps.at(-1) }, progress: await page.locator('.scanner-progress').innerText() }
  mkdirSync('docs/performance', { recursive: true }); writeFileSync(`docs/performance/browser-${process.env.PROFILE}.json`, JSON.stringify(result, null, 2))
  await page.getByRole('button', { name: 'Зупинити', exact: true }).click()
  expect(errors).toEqual([])
})
