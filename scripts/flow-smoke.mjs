import { chromium, expect } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'

const browser = await chromium.launch({ headless: true, channel: process.platform === 'win32' ? 'chrome' : undefined })
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
const result = { errors: [], pairs: {} }
page.on('pageerror', (error) => result.errors.push(error.message))
await page.addInitScript(() => {
  const Socket = window.WebSocket
  window.depthSockets = []
  window.WebSocket = class extends Socket {
    constructor(url, protocols) {
      super(url, protocols)
      if (String(url).includes('@depth@100ms')) window.depthSockets.push(this)
    }
  }
})
try {
  await page.goto(process.env.BREAKOUT_URL ?? 'http://127.0.0.1:5173/Crypto-trader/')
  const synced = async (symbol) => {
    const panel = page.getByRole('region', { name: `Стакан та угоди ${symbol}` })
    const start = Date.now()
    await expect(panel.locator('[data-book-ready]')).toHaveAttribute('data-book-ready', 'true', { timeout: 20000 })
    await expect(panel.locator('.flow-trade').first()).toBeVisible({ timeout: 20000 })
    result.pairs[symbol] = { synchronizedMs: Date.now() - start, bids: await panel.locator('.depth-row.bid').count(),
      asks: await panel.locator('.depth-row.ask').count(), spread: await panel.locator('[data-book-ready]').innerText() }
    return panel
  }
  const btc = await synced('BTCUSDT')
  const start = Date.now()
  await page.evaluate(() => window.depthSockets.at(-1).close())
  await expect(btc.locator('[data-book-ready]')).toHaveAttribute('data-book-ready', 'false')
  await expect(btc.locator('[data-book-ready]')).toHaveAttribute('data-book-ready', 'true', { timeout: 20000 })
  result.reconnectedMs = Date.now() - start
  await page.getByRole('textbox', { name: 'Знайти пару' }).fill('ETHUSDT')
  await page.locator('.manual-market-list .market-row').filter({ hasText: 'ETHUSDT' }).click()
  await synced('ETHUSDT')
  await expect(page.locator('.local-chart-tools strong')).toHaveText('ETHUSDT')
  await expect(page.locator('.hunter-detail')).toHaveCount(0)
} catch (error) { result.failure = String(error) }
finally {
  mkdirSync('artifacts', { recursive: true })
  writeFileSync('artifacts/flow-smoke-v6.json', JSON.stringify({ ...result, at: new Date().toISOString() }, null, 2))
  console.log(JSON.stringify(result))
  await browser.close()
}
if (result.failure || result.errors.length) process.exitCode = 1
