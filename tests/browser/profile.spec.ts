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
  await context.addInitScript(() => localStorage.setItem('breakout-hunter-v4', JSON.stringify({ frames: ['5m', '15m'] })))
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
  const start = Date.now(); await page.goto('./'); await page.getByRole('button', { name: /^Біля рівня/ }).click()
  await page.getByRole('button', { name: 'Сканувати всі пари', exact: true }).click()
  await expect(page.locator('.hunter-feed')).not.toContainText('0/600', { timeout: 30000 }); firstAt = Date.now() - start
  const before = await cdp.send('Performance.getMetrics')
  await expect(page.locator('.scanner-progress')).toContainText('1200/1200', { timeout: 160000 })
  const after = await cdp.send('Performance.getMetrics')
  const metrics = Object.fromEntries(after.metrics.map((m) => [m.name, m.value])), initial = Object.fromEntries(before.metrics.map((m) => [m.name, m.value]))
  const responsiveness = await page.evaluate(async () => { const start = performance.now(); await new Promise(requestAnimationFrame); return performance.now() - start })
  const gaps = await page.evaluate(() => (globalThis as unknown as { __profileGaps: number[] }).__profileGaps.sort((a, b) => a - b))
  const result = { workload: '600 synthetic symbols, 2 TF, real fixture replayed, 20ms HTTP latency, 1ms pacing; not live throughput', label: process.env.PROFILE, elapsedMs: Date.now() - start, firstResultMs: firstAt, pageTaskCpuSeconds: metrics.TaskDuration - initial.TaskDuration, pageJSHeapBytes: metrics.JSHeapUsedSize, requests, errors, uiFrameLatencyMs: responsiveness, frameGaps: { count: gaps.length, p50: gaps[Math.floor(gaps.length * .5)], p95: gaps[Math.floor(gaps.length * .95)], max: gaps.at(-1) }, progress: await page.locator('.scanner-progress').innerText() }
  mkdirSync('docs/performance', { recursive: true }); writeFileSync(`docs/performance/browser-${process.env.PROFILE}.json`, JSON.stringify(result, null, 2))
  if (process.env.PROFILE === 'v5-final' || process.env.PROFILE?.startsWith('v4-final')) {
    const diagnostics = page.locator('.scanner-progress')
    await expect(diagnostics).toHaveAttribute('data-context-ready', 'true', { timeout: 60000 })
    await expect(diagnostics).toHaveAttribute('data-queue', '0')
    const readyMs = Date.now() - start
    const totalRequestsAfterContext = requests
    const worker = page.workers().find((worker) => worker.url().startsWith('blob:'))
    if (!worker) throw new Error('Scanner worker missing')
    const batchStart = Date.now()
    await worker.evaluate(({ symbols, time }) => {
      type TestSocket = { url: string; onmessage: (e: { data: string }) => void }
      const sockets = (globalThis as unknown as { __testSockets: TestSocket[] }).__testSockets
      for (const symbol of symbols) {
        const socket = sockets.find((item) => item.url.includes(symbol.toLowerCase() + '@kline_5m'))
        socket?.onmessage({ data: JSON.stringify({ data: { s: symbol, k: {
          i: '5m', t: time, o: '47300', h: '47500', l: '47200', c: '47450', v: '8000', V: '5000', x: true,
        } } }) })
      }
    }, { symbols, time: (Math.floor(Date.now() / 300000) - 1) * 300000 })
    await expect(diagnostics).toHaveAttribute('data-closed-updates', '600', { timeout: 15000 })
    await expect(diagnostics).toHaveAttribute('data-queue', '0')
    const p95Ms = Number(await diagnostics.getAttribute('data-lag-p95'))
    const warm = { readyMs, totalRequestsAfterContext, batchSize: symbols.length, elapsedMs: Date.now() - batchStart, p95Ms }
    writeFileSync(`docs/performance/browser-${process.env.PROFILE}-warm.json`, JSON.stringify(warm, null, 2))
    expect(p95Ms).toBeLessThan(4000)
  }
  await page.getByRole('button', { name: 'Зупинити', exact: true }).click()
  expect(errors).toEqual([])
})
