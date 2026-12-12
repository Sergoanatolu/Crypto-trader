import { chromium, expect } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'

const version = process.argv.includes('--quality-control') ? 'quality-control' : process.argv.includes('--strict') ? 'radar-strict' : process.argv.includes('--deep') ? 'radar-deep' : process.argv.includes('--v5') ? 'v5' : 'v4'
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
  if (version === 'radar-deep' || version === 'radar-strict' || version === 'quality-control') {
    const state = page.locator('.scanner-progress')
    await expect.poll(async () => {
      const counts = JSON.parse(await state.getAttribute('data-radar-filters') ?? '{}')
      return counts.total ?? 0
    }).toBeGreaterThan(0)
    evidence.radarFilters = JSON.parse(await state.getAttribute('data-radar-filters'))
  }
  evidence.status = await page.locator('.scanner-progress').innerText()
  evidence.diagnostics = await page.locator('.scanner-progress').evaluate((node) => ({ ...node.dataset }))
  delete evidence.diagnostics.radarFilters
  evidence.modes = await page.locator('.hunter-modes').innerText()
  console.log(JSON.stringify({ pairs: count, baseCycleMs: evidence.baseCycleMs, diagnostics: evidence.diagnostics }))
  await page.getByRole('button', { name: /^Біля рівня/ }).click()
  const selection = page.locator('button.scanner-table-row').first()
  if (await selection.count()) {
    const symbol = await selection.getAttribute('data-symbol')
    await selection.click()
    await expect(page.locator('.local-chart-tools strong')).toHaveText(symbol)
  }
  await page.getByRole('button', { name: 'Зупинити', exact: true }).click()
  mkdirSync('artifacts', { recursive: true })
  await expect(page.locator('.chart-loading')).toHaveCount(0, { timeout: 25000 })
  await page.screenshot({ path: `artifacts/${version}-scanner.png` })
  await expect(page.getByRole('button', { name: 'Ліквідність', exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: 'Пари', exact: true }).click()
  await page.getByRole('textbox', { name: 'Знайти пару' }).fill('ETHUSDT')
  await page.locator('.manual-market-list .market-row').filter({ hasText: 'ETHUSDT' }).click()
  await expect(page.locator('.local-chart-tools strong')).toHaveText('ETHUSDT')
  evidence.manualMarketSelection = true
} catch (error) { evidence.failure = String(error).slice(0, 1600) }
finally {
  evidence.observedAt = new Date().toISOString()
  mkdirSync('docs/validation', { recursive: true })
  writeFileSync(`docs/validation/browser-live-smoke-${version}.json`, JSON.stringify(evidence, null, 2))
  console.log(JSON.stringify(evidence))
  await browser.close()
}
if (evidence.failure || evidence.javascriptErrors.length) process.exitCode = 1
