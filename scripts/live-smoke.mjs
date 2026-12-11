import { chromium, expect } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
mkdirSync('artifacts', { recursive: true })
const browser = await chromium.launch({ channel: process.platform === 'win32' ? 'chrome' : undefined, headless: true })
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } })
const version = process.argv.includes('--v3') ? 'v3' : 'v2'
const errors = [], checks = {}, start = Date.now(); page.on('pageerror', (e) => errors.push(e.message))
try {
  await page.goto(process.env.BREAKOUT_URL ?? 'http://127.0.0.1:5173/Crypto-trader/')
  await expect(page.locator('.filters')).toContainText(/[1-9]\d+/)
  checks.marketList = await page.locator('.filters').innerText()
  await page.locator('.open-scanner').click(); await page.getByRole('button', { name: 'Сканувати всі пари', exact: true }).click()
  await page.locator('button.scanner-table-row').first().waitFor({ timeout: 30000 })
  checks.firstResultMs = Date.now() - start
  if (version === 'v3') {
    const total = Number(checks.marketList.match(/\d+/)?.[0])
    if (total > 0) await expect(page.locator('.scanner-progress')).toContainText(`${total}/${total}`, { timeout: 180000 })
    checks.baseCycleMs = Date.now() - start
    checks.baseCycleProgress = await page.locator('.scanner-progress').innerText()
    checks.diagnostics = await page.locator('.scanner-diagnostics').innerText()
    await page.getByRole('button', { name: 'Ранній радар', exact: true }).click()
    checks.radarRows = await page.locator('.scanner-progress').innerText()
    await page.getByRole('button', { name: 'Усі стадії', exact: true }).click()
    console.log(JSON.stringify({ baseCycleMs: checks.baseCycleMs, diagnostics: checks.diagnostics }))
  }
  await page.getByRole('button', { name: 'Зупинити', exact: true }).click()
  await page.locator('button.scanner-table-row').first().click()
  await expect(page.locator('.chart-loading')).toHaveCount(0, { timeout: 30000 })
  await page.screenshot({ path: `artifacts/${version}-live-scanner.png` })
  await page.locator('.market-data-toggle').click()
  await expect(page.locator('.market-analytics-panel')).toContainText('CVD', { timeout: 20000 })
  await expect(page.locator('.market-analytics-panel dd').first()).not.toHaveText('N/A / N/A', { timeout: 20000 })
  checks.analytics = await page.locator('.market-analytics-panel').innerText()
  await page.getByRole('button', { name: 'Volume / OI / CVD', exact: false }).click()
  await page.screenshot({ path: `artifacts/${version}-live-analytics.png` })
  await page.locator('.chart-timeframes button').filter({ hasText: /^15m$/ }).click()
  await page.getByRole('button', { name: 'Ліквідність', exact: true }).click()
  try { await expect(page.locator('.liquidity-panel')).toContainText('Потік синхронізовано', { timeout: 20000 }); await expect(page.locator('.liquidity-panel')).toContainText(/(?:[5-9]|[1-9]\d+) знімків/, { timeout: 10000 }); checks.bookSynchronized = true } catch (e) { checks.bookSynchronized = false; checks.bookFailure = String(e).slice(0, 400) }
  if (version === 'v3') {
    await expect(page.locator('.liquidity-panel')).toHaveAttribute('data-tape-ready', 'true', { timeout: 20000 })
    checks.tradeTape = true
  }
  checks.liquidity = await page.locator('.liquidity-panel').innerText()
  await page.screenshot({ path: `artifacts/${version}-live-heatmap.png` })
  await page.getByRole('button', { name: 'Бектест', exact: true }).click(); await page.getByRole('button', { name: 'Запустити бектест', exact: true }).click()
  await page.locator('.metric-cards').waitFor({ timeout: 30000 }); checks.backtest = await page.locator('.metric-cards').innerText()
  await page.screenshot({ path: `artifacts/${version}-live-backtest.png` })
} catch (e) { checks.failure = String(e).slice(0, 800) }
checks.jsErrors = errors; checks.fetchedAt = new Date().toISOString()
writeFileSync(`docs/validation/browser-live-smoke${version === 'v3' ? '-v3' : ''}.json`, JSON.stringify(checks, null, 2)); console.log(JSON.stringify({ marketList: checks.marketList, firstResultMs: checks.firstResultMs, baseCycleMs: checks.baseCycleMs, bookSynchronized: checks.bookSynchronized, tradeTape: checks.tradeTape, jsErrors: errors, failure: checks.failure }))
await browser.close()

if (checks.failure || !checks.bookSynchronized || errors.length) process.exitCode = 1
