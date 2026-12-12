import { chromium, expect } from '@playwright/test'
import { writeFileSync } from 'node:fs'

const browser = await chromium.launch({ channel: process.platform === 'win32' ? 'chrome' : undefined, headless: true })
const page = await browser.newPage()
const errors = []
page.on('pageerror', (error) => errors.push(error.message))
try {
  const start = Date.now()
  await page.goto(process.env.BREAKOUT_URL ?? 'http://127.0.0.1:4173/Crypto-trader/')
  await page.getByRole('button', { name: 'AI Навчання', exact: true }).click()
  const center = page.getByRole('region', { name: 'AI Навчання' })
  await center.getByLabel(/^Пар/).fill('1')
  await center.getByLabel('Днів').fill('2')
  await center.getByRole('button', { name: 'Завантажити історію' }).click({ timeout: 30000 })
  await expect(center.getByRole('status')).toContainText('Завершено', { timeout: 120000 })
  const counts = await center.locator('dd').first().innerText()
  if (!/^1\s*\//.test(counts) || errors.length) throw new Error(JSON.stringify({ counts, errors }))
  const warnings = await center.getByRole('alert').allTextContents()
  await page.getByRole('button', { name: 'Скринер', exact: true }).click()
  await expect(page.locator('.local-chart-tools strong')).toHaveText('BTCUSDT')
  const output = { counts, started: new Date(start).toISOString(), elapsedMs: Date.now() - start, errors, warnings }
  writeFileSync('docs/validation/v7-browser-live.json', JSON.stringify(output, null, 2) + '\n')
  console.log(JSON.stringify(output))
} finally {
  await browser.close()
}
