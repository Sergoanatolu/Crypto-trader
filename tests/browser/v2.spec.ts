import { mockWorkerSockets } from './workerSockets'
import { test, expect, type BrowserContext, type WebSocketRoute } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { aggregateClosed, structureFromMinutes, structureWindows } from '../../src/analysis/weeklyStructure'
import { analysisConfig } from '../../src/analysis/config'
import { analyzeMarket } from '../../src/analysis/engine'
import { beforeBoundaryCenter, hunterDefaults, isPreBreakout } from '../../src/analysis/hunter'
import { crossedInBars, episodeId, priorImpulse } from '../../src/analysis/preBreakout'
import type { Bar } from '../../src/levels'
const fixture = JSON.parse(readFileSync(new URL('../fixtures/btcusdt-5m.json', import.meta.url), 'utf8'))
const crossingBars = JSON.parse(gunzipSync(readFileSync(new URL('../fixtures/btcusdt-crossing-1m.json.gz', import.meta.url))).toString()) as Bar[]
const crossAt = crossingBars.at(-1)!.time
async function provider(context: BrowserContext, options: { count?: number; socket?: (socket: WebSocketRoute) => void; onBase?: (bars: Bar[]) => void; onWeekly?: () => void } = {}) {
  await mockWorkerSockets(context)
  const symbols = ['BTCUSDT', 'ETHUSDT', ...Array.from({ length: Math.max(0, (options.count ?? 2) - 2) }, (_, i) => `LOAD${i}USDT`)]
  await context.routeWebSocket(/fstream/, (socket) => options.socket?.(socket))
  await context.route('https://fapi.binance.com/**', async (route) => {
    const url = new URL(route.request().url())
    await new Promise((r) => setTimeout(r, 15))
    if (url.pathname.endsWith('exchangeInfo')) return route.fulfill({ json: { symbols: symbols.map((symbol) => ({ symbol, baseAsset: symbol, quoteAsset: 'USDT', contractType: 'PERPETUAL', status: 'TRADING' })) } })
    if (url.pathname.endsWith('ticker/24hr')) return route.fulfill({ json: symbols.map((symbol) => ({ symbol, lastPrice: '47300', priceChangePercent: '1', quoteVolume: '100000000' })) })
    if (url.pathname.endsWith('depth')) return route.fulfill({ json: { lastUpdateId: 100, bids: [['47000', '10'], ['46000', '20']], asks: [['47100', '10'], ['48000', '20']] } })
    if (url.pathname.endsWith('openInterestHist')) return route.fulfill({ json: [] })
    if (url.pathname.endsWith('premiumIndex')) return route.fulfill({ json: { lastFundingRate: '0.0001', nextFundingTime: Date.now() + 3600000, markPrice: '47300' } })
    if (url.pathname.endsWith('fundingRate')) return route.fulfill({ json: [] })
    const frame = url.searchParams.get('interval') ?? '5m', seconds = Number.parseInt(frame) * (frame.endsWith('h') ? 3600 : frame.endsWith('d') ? 86400 : frame.endsWith('w') ? 604800 : 60)
    if (frame === '1m' && url.searchParams.has('startTime')) options.onWeekly?.()
    const last = Math.floor(Number(url.searchParams.get('endTime') ?? Date.now()) / 1000 / seconds) * seconds
    const base = frame === '5m' && !url.searchParams.has('endTime') && url.searchParams.get('symbol') === 'BTCUSDT'
    if (options.onBase && url.searchParams.get('symbol') === 'BTCUSDT') {
      const series = frame === '1m' ? crossingBars.slice(0, -1) : aggregateClosed(crossingBars, frame.replace('h', 'H'), crossAt, 42)
      const start = Number(url.searchParams.get('startTime') ?? 0)
      const data = series.filter((b) => b.time >= start / 1000 && b.time <= last).slice(-Number(url.searchParams.get('limit')))
      if (base) options.onBase(data)
      return route.fulfill({ json: data.map((b) => [b.time * 1000, b.open, b.high, b.low, b.close, b.volume, null, b.quoteVolume, null, b.takerBuyVolume]) })
    }
    const data = fixture.bars
    const timestamp = (i: number) => last - (data.length - 1 - i) * seconds
    return route.fulfill({ json: data.map((b: Record<string, number>, i: number) => [timestamp(i) * 1000, b.open, b.high, b.low, b.close, b.volume, 0, 0, 0, b.volume * 0.55]) })
  })
}
test('structure coverage survives scanner restart and the chart can switch periods', async ({ context, page }) => {
  let pages = 0
  await provider(context, { onWeekly: () => { pages++ } })
  await context.addInitScript(() => localStorage.setItem('crypto-structure-windows', JSON.stringify({ historyHours: 24 })))
  await page.goto('./')
  const chartHistory = page.getByRole('combobox', { name: 'Глибина історії' })
  await expect(chartHistory).toHaveValue('168')
  await chartHistory.selectOption('72')
  await expect(chartHistory).toHaveValue('72')
  const toggle = page.locator('.hunter-bar > button').first()
  await toggle.click()
  await page.getByRole('button', { name: 'Налаштування', exact: true }).click()
  await page.getByText('Додаткові налаштування', { exact: true }).click()
  await page.getByText('Діагностика відбору пробоїв', { exact: true }).click()
  await expect(page.getByText(/Повна історія 2\/2/)).toBeVisible({ timeout: 20000 })
  expect(pages).toBeGreaterThan(4)
  await toggle.click()
  const loaded = pages
  await toggle.click()
  await expect(page.getByText(/Повна історія 2\/2/)).toBeVisible({ timeout: 20000 })
  expect(pages - loaded).toBeLessThanOrEqual(2)
})
test('closed kline updates during cold bootstrap without waiting for the whole market', async ({ context, page }) => {
  await provider(context, { count: 600 })
  await context.addInitScript((config) => localStorage.setItem('vanta-scanner-v2', JSON.stringify({ config })), { ...analysisConfig, requestSpacingMs: 1 })
  await page.goto('./'); await page.getByRole('button', { name: 'Сканувати всі пари', exact: true }).click()
  await expect(page.locator('.scanner-progress')).toHaveAttribute('data-processing-lag', /\d+/)
  const activeWorker = await (async () => { for (const worker of page.workers()) if (await worker.evaluate(() => Boolean((globalThis as unknown as { __testSockets?: unknown[] }).__testSockets?.length))) return worker; throw new Error('Scanner worker socket missing') })()
  const time = (Math.floor(Date.now() / 300000) - 1) * 300000
  await activeWorker.evaluate((message) => { const sockets = (globalThis as unknown as { __testSockets: { url: string; onmessage: (e: {data: string}) => void }[] }).__testSockets; sockets.find((s) => s.url.includes('btcusdt@kline_5m'))!.onmessage({ data: JSON.stringify(message) }) }, { data: { s: 'BTCUSDT', k: { i: '5m', t: time, o: '47300', h: '47500', l: '47200', c: '47450', v: '8000', V: '5000', x: true } } })
  await expect.poll(async () => Number(await page.locator('.scanner-progress').getAttribute('data-processing-lag'))).toBeGreaterThan(0)
  expect(Number(await page.locator('.scanner-progress').getAttribute('data-processing-lag'))).toBeLessThan(2000)
  await page.getByRole('button', { name: 'Зупинити', exact: true }).click()
})
test('the signal archive is accessible after a quiet bootstrap', async ({ context, page }) => {
  await provider(context)
  await page.goto('./')
  await page.locator('.hunter-bar > button').first().click()
  await expect(page.locator('.scanner-progress')).toContainText('2/2')
  await page.getByText('Історія сигналів', { exact: true }).click()
  await expect(page.getByText('На цій сторінці немає збережених сигналів.')).toBeVisible()
})
test('chart has no market data or analysis buttons and drawings still persist', async ({ context, page }) => {
  await provider(context); await page.goto('./')
  await expect(page.locator('.market-data-toggle, .analysis-toggle')).toHaveCount(0)
  await expect(page.locator('.technical-canvas')).toBeVisible()
  await page.getByRole('button', { name: 'Малювання', exact: true }).click()
  await page.getByRole('button', { name: 'Промінь вправо', exact: true }).click()
  await page.locator('.manual-drawing-canvas').click({ position: { x: 100, y: 100 } })
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('vanta-drawings-v2-BTCUSDT') ?? '[]'))
  expect(saved.some((s: { tool: string }) => s.tool === 'ray')).toBe(true)
  const line = saved.find((s: { tool: string }) => s.tool === 'ray')
  await page.getByRole('button', { name: 'Сповіщення для вибраної лінії' }).click()
  const alert = page.getByRole('dialog', { name: 'Сповіщення про рівень' })
  await expect(alert.getByLabel('Ціна рівня')).toHaveValue(String(line.points[0].price))
})
test('selected depth and tape synchronize, clear gaps and stop when the panel is hidden', async ({ context, page }) => {
  let depth: WebSocketRoute | undefined
  let tape: WebSocketRoute | undefined
  await provider(context, { socket: (socket) => {
    if (socket.url().includes('btcusdt@depth')) { depth = socket; socket.send(JSON.stringify({ U: 99, u: 101, pu: 98, E: Date.now(), b: [['47000', '20']], a: [] })) }
    if (socket.url().includes('btcusdt@aggTrade')) tape = socket
  } })
  await context.addInitScript(() => {
    window.addEventListener('breakout-market-facts', (event) => {
      const { symbol, book } = (event as CustomEvent).detail
      if (symbol === 'BTCUSDT') document.documentElement.dataset.testBook = book ? String(book.complete) : 'missing'
    })
  })
  await page.goto('./')
  const root = page.locator('html'), panel = page.getByRole('region', { name: 'Стакан та угоди BTCUSDT' })
  await expect(root).toHaveAttribute('data-test-book', 'true')
  await expect(panel.locator('.bid').first()).toBeVisible()
  await expect(panel.locator('.ask').first()).toBeVisible()
  tape!.send(JSON.stringify({ e: 'aggTrade', s: 'BTCUSDT', a: 1, T: Date.now(), p: '47100', q: '1', nq: '1', m: false }))
  await expect(panel.locator('.flow-trade.buy')).toHaveCount(1)
  tape!.send(JSON.stringify({ e: 'aggTrade', s: 'BTCUSDT', a: 3, T: Date.now(), p: '47000', q: '2', nq: '2', m: true }))
  await expect(panel.locator('.flow-trade.buy')).toHaveCount(0)
  await expect(panel.locator('.flow-trade.sell')).toHaveCount(1)
  await panel.locator('.depth-row strong').first().evaluate((cell) => { cell.textContent = '123 456 789 012 345 678 901 ' })
  const wide = await panel.locator('.depth-row strong').first().evaluate((cell) => cell.scrollWidth - cell.clientWidth)
  expect(wide).toBeLessThanOrEqual(1)
  const first = depth!
  depth!.send(JSON.stringify({ U: 104, u: 105, pu: 999, E: Date.now(), b: [], a: [] }))
  await expect(root).toHaveAttribute('data-test-book', 'missing')
  await expect.poll(() => depth !== first).toBe(true)
  await expect(root).toHaveAttribute('data-test-book', 'true')
  await panel.getByRole('button', { name: 'Сховати', exact: true }).click()
  await expect(root).toHaveAttribute('data-test-book', 'missing')
  await expect(panel).toHaveCount(0)
  await page.getByRole('textbox', { name: 'Знайти пару' }).fill('ETH')
  await page.locator('.market-list .market-row').filter({ hasText: 'ETHUSDT' }).click()
  await page.getByRole('button', { name: 'Стакан і стрічка', exact: true }).click()
  await expect(page.getByRole('region', { name: 'Стакан та угоди ETHUSDT' })).toBeVisible()
  await expect(page.locator('.local-chart-tools strong')).toHaveText('ETHUSDT')
})

test('an unprepared crossing stays out of strict radar and preserves the trade coordinates', async ({ context, page }) => {
  let ticker: WebSocketRoute | undefined
  let base: Bar[] = []
  await page.clock.install({ time: new Date(crossAt * 1000) })
  await context.addInitScript(() => localStorage.setItem('crypto-structure-windows', JSON.stringify({ historyHours: 24 })))
  await provider(context, { count: 600, onBase: (bars) => { base = bars }, socket: (socket) => { if (socket.url().includes('!ticker@arr')) ticker = socket } })
  await context.addInitScript(() => localStorage.setItem('breakout-hunter-v4', JSON.stringify({
    distancePct: 2, minNearQuality: 20, levelScore: 0, compression: 0, rangeScore: 0,
    minTouches: 2, readiness: 0, freeSpace: 0, minVolume: 0,
  })))
  await page.goto('./')
  await page.getByRole('button', { name: /^Біля рівня/ }).click()
  await page.workers()[0].evaluate((at) => {
    const origin = performance.now()
    Date.now = () => at + Math.floor(performance.now() - origin)
  }, crossAt * 1000)
  await page.locator('.hunter-bar > button').first().click()
  await expect.poll(() => base.length).toBeGreaterThan(0)
  const now = crossAt * 1000
  const policy = { ...hunterDefaults, distancePct: 2, minNearQuality: 20, levelScore: 0, compression: 0, rangeScore: 0, minTouches: 3, readiness: 0, freeSpace: 0, minVolume: 0 }
  const report = analyzeMarket({ bars: base, now, symbol: 'BTCUSDT', frame: '5m', earlyTracking: true, hunterPolicy: policy,
    structureWindows: { ...structureWindows, historyHours: 24 }, weekly: structureFromMinutes(crossingBars, crossAt, 0, analysisConfig, 24) })
  const closed = base.filter((bar) => (bar.time + 300) * 1000 <= now)
  const model = report.setups.find((row) => row.boundaryType === 'horizontal' && row.level.price === 47577 && isPreBreakout(row) && row.levelScore >= 20
    && row.level.distancePct < 1 && beforeBoundaryCenter(row, row.price, now / 1000)
    && !priorImpulse(row, closed, 300) && !crossedInBars(row, closed, 300))!
  expect(model).toBeDefined()
  expect(model.level.touches).toBe(3)
  await page.getByRole('button', { name: /^Рівні · 3\+/ }).click()
  await expect(page.locator(`button[data-model-id="${model.id}"]`)).toContainText('3 дот.', { timeout: 18000 })
  await expect.poll(async () => {
    for (const worker of page.workers()) {
      if (await worker.evaluate(() => (globalThis as unknown as { __testSockets: { url: string }[] }).__testSockets.some((s) => s.url.includes('btcusdt@aggTrade')))) return true
    }
    return false
  }).toBe(true)
  const scanner = page.workers()[0]
  const send = (price: number) => scanner.evaluate((price) => {
    const sockets = (globalThis as unknown as { __testSockets: { url: string; onmessage: (e: { data: string }) => void }[] }).__testSockets
    const socket = sockets.find((item) => item.url.includes('btcusdt@aggTrade'))!
    const now = Date.now()
    socket.onmessage({ data: JSON.stringify({ data: {
      e: 'aggTrade', s: 'BTCUSDT', T: now, E: now, p: String(price),
    } }) })
    return { now, price }
  }, price)
  expect(ticker).toBeDefined()
  ticker!.send(JSON.stringify([{ s: 'BTCUSDT', c: String(model.price), E: await scanner.evaluate(() => Date.now()), P: '1', q: '100000000' }]))
  await page.getByRole('button', { name: /^Радар пробоїв/ }).click()
  await page.getByRole('textbox', { name: 'Знайти ситуацію' }).fill('BTCUSDT')
  await expect(page.locator('button.scanner-table-row[data-symbol="BTCUSDT"]')).toHaveCount(0)
  const id = episodeId(model)
  await page.getByRole('button', { name: /^Біля рівня/ }).click()
  // A valid 3-touch watch is not a qualified early warning.
  await expect(page.locator(`button.scanner-table-row[data-episode="${id}"]`)).toContainText('3 дот.')
  const episode = page.locator(`button.scanner-table-row[data-episode="${id}"]`)
  const recorded = () => page.evaluate((key) => new Promise<{ type: string; status: string; at: number }[]>((resolve, reject) => {
    const open = indexedDB.open('breakout-terminal')
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const db = open.result
      const request = db.transaction('radar').objectStore('radar').getAll()
      request.onerror = () => { db.close(); reject(request.error) }
      request.onsuccess = () => {
        db.close()
        resolve(request.result.filter((item) => item.row.radar?.episodeId === key)
          .map((item) => ({ type: item.type, status: item.row.status, at: item.observedAt })))
      }
    }
  }), id)
  await expect.poll(async () => (await recorded()).map((event) => event.status)).toContain('APPROACHING')
  const trade = await send(crossingBars.at(-1)!.close)
  await page.getByRole('button', { name: /^Пробої/ }).click()
  await expect(episode).toBeVisible()
  const signalId = await episode.getAttribute('data-signal-id')
  expect(signalId).toMatch(/^signal:BTCUSDT:5m:/)
  await expect(episode).toContainText(/Попередній|Запізно/)
  await episode.click()
  const canvas = page.locator('.technical-canvas')
  await expect(canvas).toHaveAttribute('data-mark-source', 'trade')
  await expect(canvas).toHaveAttribute('data-mark-price', String(trade.price))
  await expect(canvas).toHaveAttribute('data-mark-at', String(trade.now))
  await expect(canvas).toHaveAttribute('data-valid-touches', '3')
  await expect.poll(async () => (await recorded()).filter((entry) => entry.type === 'stage' && ['BREAKOUT', 'LATE'].includes(entry.status))).toHaveLength(1)
  const audit = await recorded()
  expect(audit.some((entry) => entry.type === 'display')).toBe(false)
  await expect(page.locator('.scanner-progress')).not.toContainText('600/600')
  await send(model.price)
  await page.getByRole('button', { name: /^Радар пробоїв/ }).click()
  await expect(episode).toHaveCount(0)
  await scanner.evaluate(() => {
    const sockets = (globalThis as unknown as { __testSockets: { url: string; close: () => void }[] }).__testSockets
    sockets.find((item) => item.url.includes('btcusdt@kline_5m'))!.close()
  })
  await page.getByRole('button', { name: /^Пробої/ }).click()
  await expect(episode).toHaveCount(0)
  await page.reload()
  await page.getByRole('button', { name: 'Ситуації', exact: true }).click()
  await page.getByText('Історія сигналів', { exact: true }).click()
  await page.locator(`.radar-row-decision button[data-signal-id="${signalId}"]`).click()
  const entry = page.locator('.radar-row-decision').filter({ hasText: 'Історія сигналів' })
  await expect(entry.locator('[title]').filter({ hasText: 'BTCUSDT' })).toHaveAttribute('title', signalId!)
  await expect(entry.getByRole('list', { name: 'Зміни сигналу' })).toContainText(/Перетин межі|Запізно/)
  const archived = await page.evaluate((snapshotId) => new Promise<boolean>((resolve, reject) => {
    const open = indexedDB.open('breakout-terminal')
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const db = open.result
      const query = db.transaction('events').objectStore('events').getAll()
      query.onerror = () => { db.close(); reject(query.error) }
      query.onsuccess = () => { db.close(); resolve(query.result.some((event) => event.snapshotId === snapshotId)) }
    }
  }), signalId)
  expect(archived).toBe(true)
})
