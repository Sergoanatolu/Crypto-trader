import { analyzeMarket } from '../src/analysis/engine.ts'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
const fixture = JSON.parse(readFileSync(new URL('../tests/fixtures/btcusdt-5m.json', import.meta.url)))
const iterations = 1200, times = [], scores = [], cpu = process.cpuUsage(), start = performance.now()
const heapBefore = process.memoryUsage().heapUsed
for (let i = 0; i < iterations; i++) {
  const at = performance.now()
  const report = analyzeMarket({ symbol: `BENCH${i % 600}USDT`, frame: '5m', bars: fixture.bars, now: Date.parse(fixture.fetchedAt) })
  times.push(performance.now() - at); if (i === 0) scores.push(...report.levels.map((z) => z.score))
}
times.sort((a, b) => a - b)
const usage = process.cpuUsage(cpu)
const result = { label: process.argv[2] ?? 'current', workload: '1200 full analyses; same real BTC fixture copied across 600 test symbols; not independent market observations', iterations, elapsedMs: performance.now() - start, cpuMs: (usage.user + usage.system) / 1000, heapBeforeBytes: heapBefore, heapAfterBytes: process.memoryUsage().heapUsed, rssBytes: process.memoryUsage().rss, p50Ms: times[600], p95Ms: times[1140], levelScores: scores, saturatedLevels: scores.filter((s) => s >= 95).length }
mkdirSync('docs/performance', { recursive: true }); writeFileSync(`docs/performance/engine-${result.label}.json`, JSON.stringify(result, null, 2)); console.log(JSON.stringify(result))
