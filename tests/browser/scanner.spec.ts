import { mockWorkerSockets } from './workerSockets'
import { test, expect, type BrowserContext } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { analysisConfig } from '../../src/analysis/config'
const fixture = JSON.parse(readFileSync(new URL('../fixtures/btcusdt-5m.json', import.meta.url), 'utf8'))
async function markets(context: BrowserContext, count = 2, rateLimit = false) {
  await mockWorkerSockets(context)
  const symbols = ['BTCUSDT', 'ETHUSDT', ...Array.from({ length: Math.max(0, count - 2) }, (_, i) => `TEST${i}USDT`)]
  await context.routeWebSocket(/fstream\.binance\.com/, () => {})
  await context.route('https://fapi.binance.com/**', async (route) => {
    const url = new URL(route.request().url())
    if (url.pathname.endsWith('exchangeInfo')) return route.fulfill({ json: { symbols: symbols.map((symbol) => ({ symbol, baseAsset: symbol.replace('USDT', ''), quoteAsset: 'USDT', contractType: 'PERPETUAL', status: 'TRADING' })) } })
    if (url.pathname.endsWith('ticker/24hr')) return route.fulfill({ json: symbols.map((symbol) => ({ symbol, lastPrice: String(fixture.bars.at(-1).close), priceChangePercent: '1.5', quoteVolume: '100000000' })) })
    if (rateLimit) return route.fulfill({ status: 429, headers: { 'Retry-After': '60' }, body: '{}' })
    const frame = url.searchParams.get('interval') ?? '5m', unit = frame.slice(-1), seconds = Number.parseInt(frame) * (unit === 'w' ? 604800 : unit === 'd' ? 86400 : unit === 'h' ? 3600 : 60)
    const end = Number(url.searchParams.get('endTime') ?? Date.now()) / 1000, lastTime = Math.floor(end / seconds) * seconds
    const raw = fixture.bars.map((b: { open: number; high: number; low: number; close: number; volume: number }, i: number) => [(lastTime - (fixture.bars.length - 1 - i) * seconds) * 1000, b.open, b.high, b.low, b.close, b.volume])
    return route.fulfill({ json: raw })
  })
}
test('manual pair selection works without starting the scanner', async ({ page, context }) => {
  await markets(context)
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.goto('./')
  await expect(page.locator('.hunter-brand')).toHaveText('Crypto Trader')
  await expect(page.getByRole('button', { name: 'Ліквідність', exact: true })).toHaveCount(0)
  await expect(page.locator('.hunter-modes, [data-scanner-mode]')).toHaveCount(0)
  await expect(page.getByRole('button', { name: /^(Майбутні пробої|Рівні · |Біля рівня|Радар пробоїв|Ретести|Ситуації)/ })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Пробої', exact: true })).toHaveCount(1)
  await expect(page.locator('.local-chart')).toBeVisible()
  await expect(page.locator('.hunter-rvol')).toBeVisible()
  await page.getByRole('textbox', { name: 'Знайти пару' }).fill('ETH')
  await page.locator('.market-list .market-row').filter({ hasText: 'ETHUSDT' }).click()
  await expect(page.locator('.local-chart-tools strong')).toHaveText('ETHUSDT')
  await expect(page.locator('.scanner-progress')).toContainText('Сканування зупинено')
  await page.getByRole('button', { name: 'Пробої', exact: true }).click()
  await expect(page.locator('.market-list')).toBeHidden()
  await page.getByRole('button', { name: 'Пари', exact: true }).click()
  await expect(page.getByRole('textbox', { name: 'Знайти пару' })).toHaveValue('ETH')
  expect(errors).toEqual([])
})

test('AI Learning uses local state and returning preserves the selected chart', async ({ page, context }) => {
  await markets(context)
  await page.goto('./')
  await page.getByRole('textbox', { name: 'Знайти пару' }).fill('ETH')
  await page.locator('.market-list .market-row').filter({ hasText: 'ETHUSDT' }).click()
  await page.getByRole('button', { name: 'AI Навчання', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'AI Навчання' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Завантажити історію' })).toBeEnabled()
  await expect(page.getByText('Очікує незалежної перевірки')).toBeVisible()
  await expect(page.locator('.learning-center dd').first()).toHaveText('0 / 0 / 0')
  await page.getByRole('button', { name: 'Скринер', exact: true }).click()
  await expect(page.locator('.local-chart-tools strong')).toHaveText('ETHUSDT')
  await expect(page.getByRole('heading', { name: 'AI Навчання' })).toHaveCount(0)
})

test('the strict profile is saved, including a selected scan timeframe', async ({ page, context }) => {
  await markets(context)
  await page.goto('./')
  await page.getByRole('button', { name: 'Налаштування', exact: true }).click()
  await expect(page.getByLabel('Обсяг за 24 год, млн USDT', { exact: true })).toHaveValue('100')
  const advanced = page.getByText('Додаткові налаштування', { exact: true })
  await advanced.click()
  const frames = page.getByRole('group', { name: 'Глобальний цикл' })
  await frames.getByRole('checkbox', { name: '3m', exact: true }).check()
  await frames.getByRole('checkbox', { name: '5m', exact: true }).uncheck()
  await page.getByText('Перевірка дотиків', { exact: true }).click()
  await page.getByLabel('Мінімальна реакція, ATR', { exact: true }).fill('0.71')
  await page.getByRole('button', { name: 'Зберегти профіль' }).click()
  await page.reload()
  await page.getByRole('button', { name: 'Налаштування', exact: true }).click()
  await advanced.click()
  await expect(page.getByRole('group', { name: 'Глобальний цикл' }).getByRole('checkbox', { name: '3m', exact: true })).toBeChecked()
  await expect(page.getByRole('group', { name: 'Глобальний цикл' }).getByRole('checkbox', { name: '5m', exact: true })).not.toBeChecked()
  await page.getByText('Перевірка дотиків', { exact: true }).click()
  await expect(page.getByLabel('Мінімальна реакція, ATR', { exact: true })).toHaveValue('0.71')
})

test('saving the compact panel preserves custom rules and stores millions in exchange units', async ({ page, context }) => {
  await markets(context)
  const hunter = { minTouches: 4, readiness: 75, minNearQuality: 40, confirmations: 3, frames: ['3m', '5m'] }
  const radar = { minLiquidity: 1, tickBuffer: 3, selection: { leadersPct: 8, growthMax: 36 } }
  await context.addInitScript(({ hunter, radar }) => {
    if (!localStorage.getItem('breakout-hunter-v4')) localStorage.setItem('breakout-hunter-v4', JSON.stringify(hunter))
    if (!localStorage.getItem('breakout-hunter-radar-v5')) localStorage.setItem('breakout-hunter-radar-v5', JSON.stringify(radar))
  }, { hunter, radar })
  await page.goto('./')
  const open = page.getByRole('button', { name: 'Налаштування', exact: true })
  await open.click()
  const panel = page.locator('.hunter-settings')
  const field = (name: string) => panel.getByRole('spinbutton', { name, exact: true })
  await expect(field('Незалежні дотики')).toHaveValue('4')
  await expect(panel.getByText('Перевірка дотиків', { exact: true })).toBeHidden()
  await field('Обсяг за 24 год, млн USDT').fill('125.5')
  await field('Угод за 24 год, млн').fill('2.5')
  await field('Відстань до рівня, %').fill('0.4')
  await panel.getByRole('button', { name: 'Зберегти профіль' }).click()
  const saved = await page.evaluate(() => ({
    hunter: JSON.parse(localStorage.getItem('breakout-hunter-v4')!),
    radar: JSON.parse(localStorage.getItem('breakout-hunter-radar-v5')!),
  }))
  expect(saved.hunter).toMatchObject({ ...hunter, minVolume: 125_500_000 })
  expect(saved.radar).toMatchObject({ ...radar, maxDistancePct: 0.4, selection: { ...radar.selection, minTrades: 2_500_000 } })
  await page.reload()
  await open.click()
  await expect(field('Обсяг за 24 год, млн USDT')).toHaveValue('125.5')
  await expect(field('Угод за 24 год, млн')).toHaveValue('2.5')
  await expect(field('Відстань до рівня, %')).toHaveValue('0.4')
  await panel.getByText('Додаткові налаштування', { exact: true }).click()
  const activity = panel.getByRole('checkbox', { name: 'Відбір за активністю та старшими таймфреймами' })
  await activity.uncheck()
  await expect(field('Угод за 24 год, млн')).toBeHidden()
  await activity.check()
  await expect(field('Угод за 24 год, млн')).toHaveValue('2.5')
})

test('API limits are visible and scanning can be cancelled during cooldown', async ({ page, context }) => {
  await markets(context, 2, true)
  await page.goto('./')
  await expect(page.getByRole('alert')).toContainText('Binance')
  await page.locator('.hunter-bar > button').first().click()
  await expect(page.getByRole('button', { name: 'Пробої', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.locator('.scanner-progress')).toContainText('Binance', { timeout: 20000 })
  await page.locator('.hunter-bar > button').first().click()
  await expect(page.locator('.scanner-progress')).toContainText('Сканування зупинено')
})

test('mobile keeps the chart and dedicated controls reachable', async ({ page, context }) => {
  await markets(context)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('./')
  await expect(page.locator('.hunter-bar')).toBeVisible()
  await expect(page.locator('.technical-canvas')).toBeVisible()
  expect((await page.locator('.local-chart').boundingBox())?.height).toBeGreaterThan(150)
  await page.screenshot({ path: 'test-results/hunter-mobile.png' })
  await page.getByRole('button', { name: 'Налаштування', exact: true }).click()
  const panel = page.locator('.hunter-settings')
  await expect(panel.getByRole('spinbutton')).toHaveCount(4)
  await expect(panel.getByRole('button', { name: 'Зберегти профіль' })).toBeVisible()
  expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= window.innerWidth)).toBe(true)
})

test('Shift-drag measures rises and falls on the price chart', async ({ page, context }) => {
  await markets(context)
  await page.goto('./')
  await expect(page.locator('.local-chart canvas').first()).toBeVisible()
  await expect(page.locator('.chart-loading')).toHaveCount(0)
  // A web font swap can reflow the scanner toolbar and resize the plot.
  await page.evaluate(async () => { await document.fonts.ready })
  const chart = (await page.locator('.local-chart').boundingBox())!
  const x = chart.x + chart.width * 0.4, y = chart.y + 180
  const result = page.getByLabel('Зміна ціни', { exact: true })
  const measure = async (offset: number) => {
    await page.mouse.move(x, y)
    await page.keyboard.down('Shift')
    await page.mouse.down()
    await page.mouse.move(x + 80, y + offset, { steps: 4 })
    await page.mouse.up()
    await page.keyboard.up('Shift')
  }
  await measure(-65)
  await expect(result).toHaveText(/^\+\d+,\d{2}\s*%$/)
  await measure(65)
  await expect(result).toHaveText(/^[-−]\d+,\d{2}\s*%$/)
  await page.keyboard.press('Escape')
  await expect(result).toHaveCount(0)
  await page.mouse.move(x, y)
  await page.keyboard.down('Shift')
  await page.mouse.move(x, y - 55)
  await page.keyboard.up('Shift')
  await expect(result).toHaveText(/^\+\d+,\d{2}\s*%$/)
})

test('a complete 600-pair cycle is virtualized and deduplicated', async ({ page, context }) => {
  test.setTimeout(120000)
  await markets(context, 600)
  await context.addInitScript((config) => localStorage.setItem('vanta-scanner-v2', JSON.stringify({ config })), { ...analysisConfig, requestSpacingMs: 1, cyclePauseMs: 60000 })
  const errors: string[] = []; page.on('pageerror', (error) => errors.push(error.message))
  await page.goto('./')
  await page.locator('.hunter-bar > button').first().click()
  await expect(page.locator('.scanner-progress')).toContainText('600/600', { timeout: 100000 })
  expect(await page.locator('button.scanner-table-row').count()).toBeLessThanOrEqual(32)
  await page.getByRole('button', { name: 'Налаштування', exact: true }).click()
  await page.getByText('Додаткові налаштування', { exact: true }).click()
  await page.getByText('Діагностика відбору пробоїв', { exact: true }).click()
  await expect(page.locator('.radar-filter-counts')).toBeVisible()
  await expect(page.getByText('Валідні рівні', { exact: true })).toBeVisible()
  await expect(page.locator('.radar-filter-counts tr').filter({ hasText: 'Замало виміряних відкатів' })).toHaveCount(1)
  await expect(page.locator('.hunter-feed')).toContainText('600/600')
  await page.locator('.hunter-bar > button').first().click()
  expect(errors).toEqual([])
})

test('one list labels forecasts, watches, warnings, crossings and retests without duplicating one setup', async ({ page, context }) => {
  await markets(context)
  await context.addInitScript(() => {
    localStorage.setItem('breakout-hunter-radar-v5', JSON.stringify({ selection: { enabled: false } }))
    const NativeWorker = window.Worker
    window.Worker = class extends NativeWorker {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options)
        if (!String(url).includes('scanner.worker')) return
        const nativePost = this.postMessage.bind(this)
        this.postMessage = (message: { type: string }) => {
          if (message.type !== 'start') return nativePost(message)
          const now = Date.now()
          const row = {
            id: 'forecast-btc', symbol: 'BTCUSDT', frame: '5m', direction: 'LONG', status: 'WATCHING', price: 99.4,
            levelScore: 75, compressionScore: 85, updatedAt: now / 1000, checkedAt: now, volatilityPct: 1, level: {
              id: 'level', anchorTime: now / 1000 - 7200, price: 100, low: 99.9, high: 100, touches: 3, distancePct: .6, distanceATR: 2.4, breakTime: null, confirmedAt: null,
            },
            forecastMotion: { at: now - 20, ttlMs: 60000, speed: .015, atr: .25 },
          }
          const publish = (rows: unknown[]) => this.dispatchEvent(new MessageEvent('message', { data: {
            type: 'result', symbol: 'BTCUSDT', frame: '5m', rows, alerts: [],
            records: { snapshots: [], events: [] }, outcomes: [],
          } }))
          const warning = { ...row, status: 'PRE_BREAKOUT', livePrice: 99.8, confirmed: true,
            radar: { stage: 'PRE_BREAKOUT', rejected: [], firstAt: now, exchangeEventAt: now, validUntil: now + 10000,
              episodeId: row.id, distancePct: .2, distanceATR: .2, score: 85 } }
          const crossed = { ...row, status: 'BREAKOUT', firstCrossAt: now, livePrice: 100.1,
            level: { ...row.level, breakTime: now / 1000 } }
          const other = { ...crossed, symbol: 'ETHUSDT', id: 'other', status: 'CONFIRMED', confirmed: true }
          const retest = { ...other, status: 'RETEST', level: { ...other.level, retestAt: now / 1000 } }
          const near = { ...row, status: 'APPROACHING', radar: { ...warning.radar, stage: 'APPROACHING', nearEligible: true } }
          const excluded = ['LATE', 'INVALIDATED', 'FALSE_BREAKOUT'].map(status =>
            ({ ...crossed, status, id: status, symbol: status, level: { ...crossed.level, retestAt: now / 1000 } }))
          const wif = { ...row, id: 'wif-zero-compression', symbol: 'WIFUSDT', compressionScore: 0 }
          publish([row, wif, ...excluded, { ...crossed, id: 'old', firstCrossAt: now - 601000 },
            { ...retest, level: { ...retest.level, retestAt: now / 1000 - 601 } }])
          window.addEventListener('test-near', () => publish([row, near, other, retest]), { once: true })
          window.addEventListener('test-prepare', () => publish([warning, near, other, ...excluded]), { once: true })
          window.addEventListener('test-cross', () => publish([warning, crossed, other]), { once: true })
          window.addEventListener('test-return', () => publish([{ ...crossed, livePrice: row.price }, other]), { once: true })
        }
      }
    }
  })
  await page.goto('./')
  await page.getByRole('button', { name: 'Сканувати всі пари' }).click()
  const signals = page.locator('.scanner-table-row')
  const row = page.locator('[data-model-id=forecast-btc]')
  await expect(signals).toHaveCount(1)
  await expect(page.locator('[data-model-id=wif-zero-compression]')).toHaveCount(0)
  await expect(row).toContainText('Прогноз · 30–60 хв')
  await page.evaluate(() => window.dispatchEvent(new Event('test-near')))
  await expect(row).toContainText('Біля рівня')
  await expect(row).toContainText('прогноз 30–60 хв')
  await expect(signals).toHaveCount(2)
  await expect(signals.first()).toContainText('Ретест')
  await expect(page.locator('.scanner-progress')).toHaveAttribute('data-qualified-early', '0')
  await expect(page.locator('.scanner-progress')).toHaveAttribute('data-breakouts', '0')
  await page.evaluate(() => window.dispatchEvent(new Event('test-prepare')))
  await expect(signals).toHaveCount(2)
  await expect(signals.first()).toContainText('Підготовка')
  await expect(signals.last()).toContainText('Підтверджений пробій')
  await expect(page.locator('.scanner-progress')).toHaveAttribute('data-qualified-early', '1')
  await expect(page.locator('.scanner-progress')).toHaveAttribute('data-breakouts', '1')
  await page.evaluate(() => window.dispatchEvent(new Event('test-cross')))
  await expect(row).toHaveAttribute('data-status', 'BREAKOUT')
  await expect(signals).toHaveCount(2)
  await page.evaluate(() => window.dispatchEvent(new Event('test-return')))
  await expect(row).toHaveCount(0)
  await expect(signals).toHaveCount(1)
  await page.getByRole('button', { name: 'Зупинити' }).click()
  await expect(signals).toHaveCount(0)
})

test('a marked level sends one browser notification before the crossing', async ({ page, context }) => {
  await markets(context)
  await context.grantPermissions(['notifications'])
  let ticker: { send: (message: string) => void } | undefined
  await context.routeWebSocket(/fstream.*ticker@arr/, socket => { ticker = socket })
  await page.goto('./')
  await expect.poll(() => Boolean(ticker)).toBe(true)
  const pushPrice = async (price: number) => {
    const time = await page.evaluate(() => Date.now())
    ticker!.send(JSON.stringify([{ s: 'BTCUSDT', c: String(price), P: '1', q: '100000000', E: time }]))
  }
  await pushPrice(95)
  await page.getByRole('button', { name: 'Сповіщення про рівень', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Сповіщення про рівень' })
  await dialog.getByRole('button', { name: 'Тест сповіщення' }).click()
  await expect(dialog.getByRole('status')).toContainText('Тестове сповіщення надіслано')
  await dialog.getByLabel('Ціна рівня').fill('100')
  await dialog.getByLabel('Відстань до рівня, %').fill('0,3')
  await dialog.getByRole('button', { name: 'Стежити за рівнем' }).click()
  await expect(dialog.getByRole('listitem')).toContainText('Очікує')
  await pushPrice(99.4)
  await pushPrice(99.8)
  await expect(dialog.getByRole('listitem')).toContainText('Спрацювало')
  const notifications = () => page.evaluate(async () => (await (await navigator.serviceWorker.ready).getNotifications())
    .filter((item) => item.tag.startsWith('price-alert-') && item.tag !== 'price-alert-test').map((item) => item.title))
  await expect.poll(notifications).toEqual(['BTCUSDT наближається до рівня'])
  await pushPrice(100.3)
  await expect(dialog.getByRole('listitem')).toContainText('Спрацювало')
  await page.reload()
  await page.getByRole('button', { name: 'Сповіщення про рівень', exact: true }).click()
  await expect(dialog.getByRole('listitem')).toContainText('Спрацювало')
  await expect.poll(notifications).toEqual(['BTCUSDT наближається до рівня'])
})

test('scanner upgrades clustered touch spacing and saves a user-selected interval', async ({ page, context }) => {
  await markets(context)
  await context.addInitScript(() => {
    localStorage.setItem('breakout-hunter-geometry-v4', JSON.stringify({ independentBars: 3, zoneATR: 0.4 }))
  })
  await page.goto('./')
  const open = page.getByRole('button', { name: 'Налаштування', exact: true })
  const spacing = page.getByRole('spinbutton', { name: 'Мінімум свічок між тестами' })
  await open.click()
  await page.getByText('Додаткові налаштування', { exact: true }).click()
  await page.getByText('Перевірка дотиків', { exact: true }).click()
  await expect(spacing).toHaveValue('12')
  await expect(page.getByRole('spinbutton', { name: 'Допуск дотику, ATR' })).toHaveValue('0.4')
  await spacing.fill('10')
  await page.getByRole('button', { name: 'Зберегти профіль', exact: true }).click()
  await page.reload()
  await open.click()
  await page.getByText('Додаткові налаштування', { exact: true }).click()
  await page.getByText('Перевірка дотиків', { exact: true }).click()
  await expect(spacing).toHaveValue('10')
})
