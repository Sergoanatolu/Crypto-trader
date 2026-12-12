/// <reference lib="webworker" />
import type { ScanRow } from '../analysis/types.ts'
import type { LiveFacts } from '../market/facts.ts'
import { beforeBoundaryCenter, isPreBreakout } from '../analysis/hunter.ts'
import { isWarning } from '../analysis/preBreakout.ts'
import { candlesAt, Collector, get, getAll, put, saveFlow, stats, visit, type FlowMinute, type LiveExample, type MarketHistory } from './storage.ts'
import { featureNames, labelPattern, learnPatterns, learningFrames, makePattern, type Example, type Series } from './patterns.ts'
import { learningDataVersion, metrics, outcome, predict, trainModel, type Model } from './model.ts'
import { batchPaper, paperMetrics, plan, profile, similar, simulateTrade, type PaperPolicy, type PaperTrade } from './research.ts'

type Market = { symbol: string; tickSize?: number }
export type Task = { markets: Market[]; days: number; budget: number }
export type Command = { type: 'collect' | 'train' | 'retrain'; task: Task } | { type: 'stats' | 'pause' | 'resume' | 'stop' | 'restore' }
  | { type: 'activate'; id: string } | { type: 'analyze'; symbol: string; row: ScanRow | null; request: number }
  | { type: 'candidate'; row: ScanRow } | { type: 'flow'; facts: LiveFacts } | { type: 'rawFlow'; symbol: string; sample: FlowMinute }
  | { type: 'paperLive'; policy: PaperPolicy | null }
  | { type: 'backtest' | 'paper'; policy: PaperPolicy }
type Checkpoint = { action: 'collect' | 'train' | 'retrain'; task: Task }
let controller: AbortController | undefined, paused = false, activeId: string | undefined, lastTask: Checkpoint | undefined
let modelPromise: Promise<Model | undefined> | undefined, examplesPromise: Promise<Example[]> | undefined
let nextCollect: ReturnType<typeof setTimeout> | undefined
let virtualPolicy: PaperPolicy | null | undefined
const announce = (stage: string, progress = 0) => postMessage({ type: 'status', stage, progress, busy: Boolean(controller), paused })
async function allExamples() {
  return examplesPromise ??= (async () => {
    let sample: { rank: number; row: Example }[] = []
    const add = (row: Example) => {
      if (row.features.length !== featureNames.length) return
      let rank = 2166136261
      for (const char of row.id) rank = Math.imul(rank ^ char.charCodeAt(0), 16777619)
      sample.push({ rank: rank >>> 0, row })
      if (sample.length >= 25000) sample = sample.sort((a, b) => a.rank - b.rank).slice(0, 24000)
    }
    await visit<Example[]>('examples', (rows) => rows.forEach(add))
    await visit<LiveExample>('predictions', ({ outcome }) => { if (outcome) add(outcome) })
    return [...new Map(sample.map(({ row }) => [row.id, row])).values()].sort((a, b) => a.at - b.at)
  })()
}
const selected = async () => modelPromise ??= (async () => {
  activeId ??= await get<string>('settings', 'active')
  const model = activeId ? await get<Model>('models', activeId) : undefined
  return model?.dataVersion === learningDataVersion ? model : undefined
})()
const status = async () => postMessage({ type: 'stats', stats: await stats(), active: await selected(),
  unfinished: await get<Checkpoint>('settings', 'job'), paperLive: Boolean(await get<PaperPolicy>('settings', 'paper-live')) })
const issue = (error: unknown) => postMessage({ type: 'error', error: error instanceof Error ? error.message : String(error) })
async function readSeries(symbol: string, frame: string) {
  return (await get<Series>('series', symbol + ':' + frame))?.bars ?? []
}
function marketFacts(market: MarketHistory | undefined, at: number) {
  if (!market) return {}
  // A one-hour OI bucket is usable only after its endpoint interval has elapsed.
  const oi = market.oi.filter((item) => item.time + 3600 <= at).slice(-2)
  return { oi: oi.length === 2 && oi[1].time - oi[0].time === 3600 ? (oi[1].value / oi[0].value - 1) * 100 / 12 : null,
    funding: market.funding.findLast((item) => item.time <= at)?.rate }
}
const checkYield = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
async function start(action: Checkpoint['action'], task: Task) {
  if (controller) return
  clearTimeout(nextCollect)
  const run = new AbortController()
  controller = run; paused = false
  const { signal } = run
  task = { markets: [...new Map(task.markets.filter((market) => /^[A-Z0-9]{3,30}USDT$/.test(market.symbol)).map((market) => [market.symbol, market])).values()],
    days: Math.max(2, Math.min(180, Math.floor(task.days) || 30)), budget: Math.max(64, Math.min(4096, Math.floor(task.budget) || 512)) }
  lastTask = { action, task }
  let progress = 0, lastAnnounced = 0, completed = false
  const checkQuota = async () => {
    const usage = await navigator.storage.estimate().catch(() => undefined)
    const budget = Math.min(task.budget * 2 ** 20, (usage?.quota ?? Infinity) * .75)
    if ((usage?.usage ?? 0) > budget) throw new Error('Вичерпано бюджет локального сховища')
  }
  const checkpoint = async (stage: string) => {
    if (Date.now() - lastAnnounced >= 250 || paused) { announce(stage, progress); lastAnnounced = Date.now() }
    await checkYield()
    while (paused && !signal.aborted) await new Promise((resolve) => setTimeout(resolve, 150))
    signal.throwIfAborted()
  }
  announce('Підготовка')
  try {
    await put('settings', 'job', lastTask)
    const collector = new Collector(signal, checkpoint)
    if (action !== 'train') {
      if (!task.markets.length) throw new Error('Список ф’ючерсів ще не завантажено')
      let done = 0
      for (const market of task.markets) {
        for (const frame of learningFrames) {
          await checkQuota()
          await collector.candles(market.symbol, frame, task.days)
          progress = ++done / (task.markets.length * learningFrames.length)
          announce(market.symbol + ' · ' + frame, progress)
        }
        try { await collector.financials(market.symbol) }
        catch (error) { signal.throwIfAborted(); issue(error) }
      }
    }
    if (action !== 'collect') {
      const btc = await readSeries('BTCUSDT', '1m'), eth = await readSeries('ETHUSDT', '1m')
      for (const [index, market] of task.markets.entries()) {
        const items = await Promise.all(learningFrames.map((frame) => readSeries(market.symbol, frame)))
        const series = Object.fromEntries(learningFrames.map((frame, i) => [frame, items[i]]))
        const financing = await get<MarketHistory>('market', market.symbol)
        const examples = new Map((await get<Example[]>('examples', market.symbol) ?? []).filter((item) =>
          item.features.length === featureNames.length && item.at >= (items[0][0]?.time ?? 0))
          .map((item) => [item.id, item]))
        let steps = 0
        for (const batch of learnPatterns(market.symbol, series, btc, eth, market.tickSize, (at) => marketFacts(financing, at))) {
          for (const example of batch) if (!examples.has(example.id)) examples.set(example.id, example)
          if (++steps % 16 === 0) {
            progress = index / task.markets.length * 0.75
            await checkpoint('Формації · ' + market.symbol)
          }
        }
        await checkQuota()
        await put('examples', market.symbol, [...examples.values()].sort((a, b) => a.at - b.at).slice(-1200))
      }
      examplesPromise = undefined
      const data = await allExamples()
      if (data.filter((row) => outcome(row, '10') !== null).length < 60) throw new Error('Недостатньо перевірених формацій для незалежного навчання')
      progress = 0.75
      const factor = Math.max(1, Math.ceil(data.length / 24000))
      const model = await trainModel(data.filter((_, i) => i % factor === 0), async (stage) => {
        progress = Math.min(.98, progress + .018); await checkpoint(stage)
      })
      await put('models', model.id, model)
      await put('settings', 'last-fit', model.trainedAt)
      // Validation is on each model's unseen set. A later challenger needs a
      // dedicated common untouched comparison before replacing an active model.
      if (model.approved && !await selected()) await activate(model)
      postMessage({ type: 'model', model })
    }
    const live = (await getAll<LiveExample>('predictions')).sort((a, b) => a.pattern.at - b.pattern.at)
    const paperTrades = await get<PaperTrade[]>('paper', 'live') ?? []
    for (const item of live) if ((!item.outcome || item.paper && !item.paperProcessed) && item.pattern.at + 3600 <= Date.now() / 1000) {
      const result = item.outcome ?? labelPattern(item.pattern, candlesAt(await readSeries(item.pattern.symbol, '1m'), item.pattern.at, 60))
      if (!result) continue
      let paperProcessed = item.paperProcessed
      if (item.paper && item.model && !item.paperProcessed) {
        const history = await get<MarketHistory>('market', item.pattern.symbol), policy = item.paper.rules
        if (history && history.funding.length && history.funding[0].time <= result.at && history.checked / 1000 >= result.at + 3600) {
          const open = paperTrades.filter((trade) => trade.exit > result.at)
          const balance = policy.balance + paperTrades.filter((trade) => trade.exit <= result.at).reduce((sum, trade) => sum + trade.pnl, 0)
          if (open.length < policy.maxOpen && !open.some((trade) => trade.symbol === result.symbol)
            && open.reduce((sum, trade) => sum + trade.risk, 0) + balance * policy.tradeRisk <= balance * policy.totalRisk) {
            const trade = simulateTrade(result, item.paper.plan, item.forecast, item.model, balance, policy, history.funding)
            if (trade && !paperTrades.some((previous) => previous.id === trade.id)) paperTrades.push(trade)
          }
          paperProcessed = true
        }
      }
      await put('paper', 'live', paperTrades)
      await put('predictions', item.pattern.id, { ...item, outcome: result, paperProcessed })
      examplesPromise = undefined
    }
    const simulation = virtualPolicy ?? await get<PaperPolicy | null>('settings', 'paper-live')
    if (simulation) postMessage({ type: 'paper', result: { trades: paperTrades, stats: paperMetrics(paperTrades, simulation.balance) } })
    const incumbent = await selected()
    if (incumbent && action === 'collect') {
      const challenger = (await getAll<Model>('models')).filter((model) => model.approved && model.dataVersion === learningDataVersion && model.trainedAt > incumbent.trainedAt)
        .sort((a, b) => b.trainedAt - a.trainedAt)[0]
      if (challenger) await activate(challenger).catch(() => undefined)
    }
    await put('settings', 'job', null)
    completed = true
    await status()
  } catch (error) {
    if (!signal.aborted) issue(error)
  } finally {
    controller = undefined; paused = false
    announce(completed ? 'Завершено' : signal.aborted ? 'Зупинено' : 'Потрібна увага', completed ? 1 : progress)
    if (completed && action !== 'train') nextCollect = setTimeout(() => {
      void get<number>('settings', 'last-fit').then((fit) => start(fit && Date.now() - fit >= 86400000 ? 'retrain' : 'collect', task)).catch(issue)
    }, 30 * 60000)
  }
}
async function activate(model: Model) {
  if (!model.approved || model.dataVersion !== learningDataVersion) throw new Error('Модель не пройшла перевірку для поточної версії ознак')
  const current = await selected()
  if (current && current.id !== model.id && current.trainedAt < model.trainedAt) {
    const rows = (await allExamples()).filter((row) => row.at * 1000 > model.trainedAt)
    const comparisons = rows.flatMap((row) => {
      const proposed = predict(model, row.features)['10'], prior = predict(current, row.features)['10']
      if (proposed === undefined || prior === undefined) return []
      return [{ y: outcome(row, '10')!, proposed, prior }]
    })
    if (comparisons.length < 60 || new Set(comparisons.map(({ y }) => y)).size < 2
      || metrics(comparisons.map(({ y, proposed }) => ({ y, p: proposed }))).brier >= metrics(comparisons.map(({ y, prior }) => ({ y, p: prior }))).brier * .98) {
      throw new Error('Нова модель ще не покращила Brier на спільних нових даних')
    }
  }
  if (current && current.id !== model.id) await put('settings', 'previous', current.id)
  await put('settings', 'active', model.id)
  activeId = model.id; modelPromise = Promise.resolve(model)
  await status()
}
function eligible(row: ScanRow, time: number) {
  const price = row.livePrice ?? row.price
  return isPreBreakout(row) && beforeBoundaryCenter(row, price, time / 1000)
    && isWarning(row.status) && row.radar?.rejected.length === 0 && time <= row.radar.validUntil && row.radar.crossedAt === undefined
}

const flowMinute = new Map<string, number>(), candidates = new Set<string>()
self.onmessage = ({ data }: MessageEvent<Command>) => {
  if (data.type === 'collect' || data.type === 'train' || data.type === 'retrain') { void start(data.type, data.task); return }
  if (data.type === 'pause') { if (controller) { paused = true; announce('Призупинено') }; clearTimeout(nextCollect); return }
  if (data.type === 'resume') {
    if (controller) { paused = false; announce('Продовження') }
    else void get<Checkpoint>('settings', 'job').then((job) => { const task = job ?? lastTask; if (task) void start(task.action, task.task) }).catch(issue)
    return
  }
  if (data.type === 'stop') { clearTimeout(nextCollect); controller?.abort(); return }
  void (async () => {
    if (data.type === 'stats') { await status(); return }
    if (data.type === 'paperLive') {
      virtualPolicy = data.policy
      await put('settings', 'paper-live', virtualPolicy)
      return
    }
    if (data.type === 'restore' || data.type === 'activate') {
      const id = data.type === 'activate' ? data.id : await get<string>('settings', 'previous')
      const model = id && await get<Model>('models', id)
      if (model) await activate(model)
      return
    }
    if (data.type === 'flow' || data.type === 'rawFlow') {
      const book = data.type === 'flow' ? data.facts.book : data.sample.facts?.book
      const at = data.type === 'flow' ? data.facts.book?.availableAt : data.sample.time
      const symbol = data.type === 'flow' ? data.facts.symbol : data.symbol
      if (!at || (data.type === 'flow' && (!book?.complete || at - book.receivedAt > 5000))) return
      const slot = Math.floor(at / 60000), key = data.type + ':' + symbol
      if ((flowMinute.get(key) ?? 0) >= slot) return
      flowMinute.set(key, slot)
      if (data.type === 'flow') await saveFlow(symbol, at, data.facts)
      else await put('flow', 'raw:' + symbol + ':' + slot, data.sample)
      return
    }
    if (data.type === 'candidate') {
      const now = Date.now(), row = data.row, id = row.signalId
      if (!id || !eligible(row, now) || candidates.has(id)) return
      candidates.add(id)
      if (candidates.size > 5000) candidates.delete(candidates.values().next().value!)
      if (await get('predictions', id)) return
      const model = await selected()
      const pattern = makePattern(row, now / 1000, row.livePrice ?? row.price, { turnover: row.quoteVolume })
      const forecast = predict(model, pattern.features)
      if (forecast['10'] !== undefined) postMessage({ type: 'ranking', signalId: id, probability: forecast['10'], at: now })
      if (virtualPolicy === undefined) virtualPolicy = await get<PaperPolicy | null>('settings', 'paper-live') ?? null
      const proposal = virtualPolicy && forecast['10'] !== undefined
        ? plan(pattern, forecast, similar(pattern, await allExamples()).map(({ row }) => row), virtualPolicy) : null
      await put<LiveExample>('predictions', id, { pattern: { ...pattern, id, quality: { validity: 'valid', reasons: [] }, at: Math.ceil(now / 60000) * 60 }, forecast, model: model?.id,
        paper: proposal && virtualPolicy ? { plan: proposal, rules: virtualPolicy } : undefined })
      return
    }
    if (data.type === 'analyze') {
      const rows = await allExamples(), now = Date.now(), row = data.row
      const model = await selected()
      const pattern = row && isPreBreakout(row) && beforeBoundaryCenter(row, row.livePrice ?? row.price, now / 1000)
        ? makePattern(row, Math.floor(now / 1000), row.livePrice ?? row.price, { turnover: row.quoteVolume }) : null
      const forecast = pattern && row && eligible(row, now) ? predict(model, pattern.features) : {}
      const analogues = pattern ? similar(pattern, rows) : []
      postMessage({ type: 'analysis', request: data.request, symbol: data.symbol, forecast,
        plan: pattern ? plan(pattern, forecast, analogues.map(({ row }) => row)) : null,
        profile: profile(rows.filter((item) => item.symbol === data.symbol)), analogues: profile(analogues.map(({ row }) => row)),
        matches: analogues.slice(0, 12), model: model?.id, factsAt: row?.radar?.exchangeEventAt })
      return
    }
    if (data.type === 'backtest' || data.type === 'paper') {
      const rows = await allExamples()
      const active = await selected()
      const test = active ? rows.filter((row) => row.at >= active.testStart) : []
      if (data.type === 'backtest' && !active) {
        const models = await getAll<Model>('models')
        postMessage({ type: 'model', model: models.sort((a, b) => b.trainedAt - a.trainedAt)[0] }); return
      }
      const book = new Map<string, MarketHistory>()
      for (const symbol of new Set(test.map((row) => row.symbol))) {
        const finance = await get<MarketHistory>('market', symbol)
        if (finance) book.set(symbol, finance)
      }
      const result = batchPaper(test, active, book, data.policy)
      await put('paper', 'latest', result)
      postMessage({ type: 'paper', result })
    }
  })().catch(issue)
}
