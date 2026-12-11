import { chromium, expect } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'

const browser = await chromium.launch({ channel: process.platform === 'win32' ? 'chrome' : undefined, headless: true })
const page = await browser.newPage({ viewport: { width: 1440, height: 950 } })
const evidence = { javascriptErrors: [] }
page.on('pageerror', (error) => evidence.javascriptErrors.push(error.message))
try {
  await page.goto(process.env.BREAKOUT_URL ?? 'http://127.0.0.1:5173/Crypto-trader/')
  const run = page.getByRole('button', { name: 'Сканувати всі пари', exact: true })
  await expect(run).toBeEnabled({ timeout: 35000 })
  const count = Number((await page.locator('.hunter-feed').innerText()).match(/\/(\d+) пар/)?.[1])
  if (!count) throw new Error('No real perpetual contracts')
  evidence.pairs = count
  const start = Date.now()
  await run.click()
  await expect(page.locator('.hunter-feed')).toContainText(/\b[1-9]\d*\/\d+ пар/, { timeout: 40000 })
  evidence.firstCoveredMs = Date.now() - start
  await expect(page.locator('.scanner-progress')).toContainText(`${count}/${count}`, { timeout: 180000 })
  evidence.baseCycleMs = Date.now() - start
  evidence.status = await page.locator('.scanner-progress').innerText()
  evidence.diagnostics = await page.locator('.scanner-diagnostics').innerText()
  evidence.modes = await page.locator('.hunter-modes').innerText()
  console.log(JSON.stringify({ pairs: count, baseCycleMs: evidence.baseCycleMs, diagnostics: evidence.diagnostics }))
  await page.getByRole('button', { name: /^Біля рівня/ }).click()
  const selection = page.locator('button.scanner-table-row').first()
  if (await selection.count()) {
    await selection.click()
    await expect(page.locator('.hunter-detail')).toContainText('Стежити за рівнем')
  }
  await page.getByRole('button', { name: 'Зупинити', exact: true }).click()
  mkdirSync('artifacts', { recursive: true })
  await expect(page.locator('.chart-loading')).toHaveCount(0, { timeout: 25000 })
  await page.screenshot({ path: 'artifacts/v4-scanner.png' })
  await page.getByRole('button', { name: 'Ліквідність', exact: true }).click()
  await page.locator('.terminal-nav select').selectOption('BTCUSDT')
  await expect(page.locator('.liquidity-panel')).toContainText('Потік синхронізовано', { timeout: 30000 })
  await expect(page.locator('.liquidity-panel')).toHaveAttribute('data-tape-ready', 'true', { timeout: 20000 })
  evidence.depthAndTrades = true
  await page.getByRole('button', { name: 'Статистика', exact: true }).click()
  await page.getByRole('button', { name: 'Запустити бектест', exact: true }).click()
  await expect(page.locator('.metric-cards')).toBeVisible({ timeout: 60000 })
  evidence.backtest = await page.locator('.metric-cards').innerText()
  await page.getByRole('button', { name: 'Сповіщення', exact: true }).click()
  await expect(page.locator('.terminal-panel h2')).toHaveText('Сповіщення')
} catch (error) { evidence.failure = String(error).slice(0, 1600) }
finally {
  evidence.observedAt = new Date().toISOString()
  mkdirSync('docs/validation', { recursive: true })
  writeFileSync('docs/validation/browser-live-smoke-v4.json', JSON.stringify(evidence, null, 2))
  console.log(JSON.stringify(evidence))
  await browser.close()
}
if (evidence.failure || evidence.javascriptErrors.length) process.exitCode = 1
